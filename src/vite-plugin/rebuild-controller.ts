import * as fs from 'node:fs'
import * as path from 'node:path'
import { performance } from 'node:perf_hooks'
import * as ts from 'typescript'
import type { ResolvedConfig, ViteDevServer } from 'vite'
import { normalizePath } from 'vite'
import { FluxusRegistryBuilder } from './registry-builder.js'
import {
  analyzeFluxusSourceFile,
  extractAnalysisSource,
  extractVueScriptBlock,
  getAnalysisSourceFilePath,
  transformAnalyzedFluxusExecCalls,
  type FluxusSourceAnalysis
} from './analysis.js'
import {
  FluxusCaptureValidationError,
  type UnsupportedCaptureIssue,
  formatUnsupportedCaptureIssues
} from './validation.js'
import {
  type ServerFunctionCallIssue,
  formatServerFunctionCallIssues
} from './server-function-call-validation.js'
import { type FluxusConstantIssue } from './call-collector.js'
import {
  type FluxusFuncValidationIssue,
  formatFluxusFuncValidationIssues
} from './fluxus-function-resolver.js'
import { resolveRegistryFileName, writeRegistrySnapshotToServer } from './registry-writer.js'

const SOURCE_FILE_EXTENSIONS = new Set(['.ts', '.tsx', '.vue'])
const PERF_DEBUG_ENABLED = isPerfDebugEnabled()
const registryBuilder = new FluxusRegistryBuilder()

type SourceModuleKind = 'ts' | 'vue' | 'vue-script'

interface SourceModuleDescriptor {
  normalizedId: string
  sourceFilePath: string
  analysisSourceFilePath: string
  moduleKind: SourceModuleKind
  sourceText: string
  originalCode: string
  isVueSourceFile: boolean
}

interface SourceAnalysisRecord {
  sourceFilePath: string
  registrySourceFilePath: string
  analysis: FluxusSourceAnalysis
}

export class FluxusExecPluginController {
  private config: ResolvedConfig | null = null
  private projectRoot = ''
  private serverRoot: string | null = null
  private registryFileName: string | null = null
  private namespace = ''
  private registryRebuildTimer: ReturnType<typeof setTimeout> | null = null
  private registryRebuildInProgress = false
  private registryRebuildPending = false
  private sourceTreeAnalysisFresh = false
  private pendingBuildValidationIssues = new Map<string, UnsupportedCaptureIssue>()
  private pendingBuildServerFunctionCallIssues = new Map<string, ServerFunctionCallIssue>()
  private pendingBuildFluxusFuncIssues = new Map<string, FluxusFuncValidationIssue>()
  private pendingBuildConstantIssues = new Map<string, FluxusConstantIssue>()
  private sourceAnalysisRecords = new Map<string, SourceAnalysisRecord>()

  constructor(private readonly serverPath: string) {}

  configResolved(resolvedConfig: ResolvedConfig) {
    this.config = resolvedConfig
    this.projectRoot = resolvedConfig.root
    this.pendingBuildValidationIssues = new Map<string, UnsupportedCaptureIssue>()
    this.pendingBuildServerFunctionCallIssues = new Map<string, ServerFunctionCallIssue>()
    this.pendingBuildFluxusFuncIssues = new Map<string, FluxusFuncValidationIssue>()
    this.pendingBuildConstantIssues = new Map<string, FluxusConstantIssue>()

    if (!this.serverPath) {
      console.error('[fluxus-exec] Error: serverPath is required')
      console.error('[fluxus-exec] Please provide serverPath to the plugin:')
      console.error('[fluxus-exec]   fluxusExecPlugin({ serverPath: "../your-server-path" })')
      this.serverRoot = null
      this.registryFileName = null
      return
    }

    try {
      this.serverRoot = path.resolve(this.projectRoot, this.serverPath)
    } catch (error: any) {
      console.error('[fluxus-exec] Error: Failed to resolve serverPath:', error?.message || error)
      this.serverRoot = null
      this.registryFileName = null
      return
    }

    try {
      this.registryFileName = resolveRegistryFileName(this.projectRoot)
      this.namespace = resolveRegistryNamespace(this.projectRoot)
    } catch (error: any) {
      console.error('[fluxus-exec] Error: Failed to resolve registry file name:', error?.message || error)
      this.serverRoot = null
      this.registryFileName = null
      this.namespace = ''
      return
    }

    registryBuilder.clear()
    this.sourceAnalysisRecords.clear()
    this.sourceTreeAnalysisFresh = false
  }

  async configureServer(server: ViteDevServer) {
    if (!this.serverRoot) {
      return
    }

    const invalidateAnalysisCache = () => {
      this.sourceAnalysisRecords.clear()
      this.sourceTreeAnalysisFresh = false
    }

    const scheduleRegistryRebuild = () => {
      if (this.registryRebuildTimer) {
        clearTimeout(this.registryRebuildTimer)
      }

      this.registryRebuildTimer = setTimeout(() => {
        this.registryRebuildTimer = null
        void this.runRegistryRebuild()
      }, 1000)
    }

    const shouldRebuildForFile = (filePath: string) => {
      const normalizedPath = normalizePath(filePath)

      if (normalizedPath.includes('node_modules')) {
        return false
      }

      if (normalizedPath.includes('fluxus_exec_registry')) {
        return false
      }

      return SOURCE_FILE_EXTENSIONS.has(path.extname(normalizedPath))
    }

    server.watcher.on('add', (filePath) => {
      if (shouldRebuildForFile(filePath)) {
        invalidateAnalysisCache()
        scheduleRegistryRebuild()
      }
    })

    server.watcher.on('change', (filePath) => {
      if (shouldRebuildForFile(filePath)) {
        invalidateAnalysisCache()
        scheduleRegistryRebuild()
      }
    })

    server.watcher.on('unlink', (filePath) => {
      if (shouldRebuildForFile(filePath)) {
        invalidateAnalysisCache()
        scheduleRegistryRebuild()
      }
    })

    await measurePerfAsync('initial registry rebuild (dev)', async () => {
      await this.runRegistryRebuild()
    })
  }

  buildStart() {
    if (this.config?.command === 'build') {
      this.pendingBuildValidationIssues = new Map<string, UnsupportedCaptureIssue>()
      this.pendingBuildServerFunctionCallIssues = new Map<string, ServerFunctionCallIssue>()
      this.pendingBuildFluxusFuncIssues = new Map<string, FluxusFuncValidationIssue>()
      this.pendingBuildConstantIssues = new Map<string, FluxusConstantIssue>()
      registryBuilder.clear()
      this.sourceAnalysisRecords.clear()
      this.sourceTreeAnalysisFresh = false
    }
  }

  async transform(code: string, id: string) {
    if (!this.serverRoot || !this.config) {
      return null
    }

    const transformStartedAt = PERF_DEBUG_ENABLED ? performance.now() : 0
    const moduleDescriptor = this.createSourceModuleDescriptor(code, id)
    if (!moduleDescriptor) {
      return null
    }

    console.log(`[fluxus-exec] Processing (${this.config.command}): ${moduleDescriptor.normalizedId}`)

    try {
      const analysisRecord = measurePerf(`load fluxus source analysis in ${moduleDescriptor.moduleKind}`, () => this.getSourceAnalysisRecordForTransform(moduleDescriptor))
      const result = measurePerf(`transform analyzed fluxus source in ${moduleDescriptor.moduleKind}`, () => transformAnalyzedFluxusExecCalls(
        moduleDescriptor.sourceText,
        analysisRecord.analysis
      ))

      if (result.changed) {
        console.log(`[fluxus-exec] Transformed ${result.functionCount} function(s), captured vars: [${result.capturedVars?.join(', ') || 'none'}]`)
        const transformedCode = moduleDescriptor.isVueSourceFile && moduleDescriptor.sourceText !== moduleDescriptor.originalCode
          ? moduleDescriptor.originalCode.replace(moduleDescriptor.sourceText, result.code)
          : result.code
        return {
          code: transformedCode,
          map: null
        }
      }
    } catch (error: any) {
      if (this.config.command === 'build') {
        throw error
      }
      console.warn(`[fluxus-exec] Transform error in ${id}: ${error?.message || error}`)
    } finally {
      if (PERF_DEBUG_ENABLED) {
        perfDebug(`transform file ${moduleDescriptor.normalizedId} (${moduleDescriptor.moduleKind}) total ${formatPerfMs(performance.now() - transformStartedAt)}`)
      }
    }

    return null
  }

  buildEnd() {
    return
  }

  closeBundle() {
    if (this.serverRoot && this.config?.command === 'build') {
      if (!this.sourceTreeAnalysisFresh) {
        this.refreshSourceAnalysisRecords()
      }

      this.generateRegistryFileFromSourceTree()

      if (this.pendingBuildValidationIssues.size > 0 || this.pendingBuildServerFunctionCallIssues.size > 0 || this.pendingBuildFluxusFuncIssues.size > 0 || this.pendingBuildConstantIssues.size > 0) {
        throw new FluxusCaptureValidationError(
          formatBuildValidationErrors(
            Array.from(this.pendingBuildValidationIssues.values()),
            Array.from(this.pendingBuildServerFunctionCallIssues.values()),
            Array.from(this.pendingBuildFluxusFuncIssues.values()),
            Array.from(this.pendingBuildConstantIssues.values())
          )
        )
      }
    }
  }

  private createSourceModuleDescriptor(code: string, id: string): SourceModuleDescriptor | null {
    const normalizedId = normalizePath(id)

    if (normalizedId.includes('node_modules')) {
      return null
    }

    if (normalizedId.includes('fluxus_exec_registry')) {
      return null
    }

    if (!code.includes('fluxusExec') && !code.includes('fluxusTask') && !code.includes('fluxusFunc')) {
      return null
    }

    const isVueScript = normalizedId.includes('.vue') && normalizedId.includes('vue&type=script')
    const isTypeScript = normalizedId.endsWith('.ts') || normalizedId.endsWith('.tsx')
    const isVueSourceFile = normalizedId.endsWith('.vue') && !isVueScript
    const isSupportedModule = isVueScript || isTypeScript || isVueSourceFile

    if (!isSupportedModule) {
      return null
    }

    const sourceFilePath = isVueScript ? normalizedId.replace(/\?.*$/, '') : normalizedId
    const sourceText = isVueSourceFile
      ? (extractVueScriptBlock(code)?.scriptContent ?? code)
      : code

    return {
      normalizedId,
      sourceFilePath,
      analysisSourceFilePath: getAnalysisSourceFilePath(sourceFilePath),
      moduleKind: isVueSourceFile ? 'vue' : (isVueScript ? 'vue-script' : 'ts'),
      sourceText,
      originalCode: code,
      isVueSourceFile
    }
  }

  private getSourceAnalysisRecordForTransform(descriptor: SourceModuleDescriptor): SourceAnalysisRecord {
    const cached = this.sourceAnalysisRecords.get(descriptor.sourceFilePath)
    if (cached) {
      return cached
    }

    return this.analyzeSourceModule(descriptor, {
      buildMode: this.config?.command === 'build',
      onBuildValidationIssue: noopBuildIssueSink,
      onBuildServerFunctionCallIssue: noopBuildIssueSink,
      onBuildFluxusFuncIssue: noopBuildIssueSink
    })
  }

  private analyzeSourceModule(
    descriptor: SourceModuleDescriptor,
    options: Parameters<typeof analyzeFluxusSourceFile>[3]
  ): SourceAnalysisRecord {
    const registrySourceFilePath = getRelativeSourceFilePath(this.projectRoot, descriptor.sourceFilePath)
    const analysis = analyzeFluxusSourceFile(
      descriptor.sourceText,
      descriptor.analysisSourceFilePath,
      descriptor.sourceFilePath,
      {
        ...options,
        namespace: this.namespace
      },
      registrySourceFilePath
    )
    const record = {
      sourceFilePath: descriptor.sourceFilePath,
      registrySourceFilePath,
      analysis
    }

    this.sourceAnalysisRecords.set(descriptor.sourceFilePath, record)
    return record
  }

  private registerRegistryEntriesFromAnalysisRecord(record: SourceAnalysisRecord) {
    for (const call of record.analysis.calls) {
      const entry = {
        code: call.code,
        capturedVars: call.capturedVars,
        capturedFunctionRefs: call.capturedFunctionRefs ?? {},
        capturedConstantRefs: call.capturedConstantRefs ?? {},
        params: call.params ?? [],
        kind: call.kind,
        sourceFile: record.registrySourceFilePath
      }

      if (call.kind === 'exec') {
        registryBuilder.registerExec(call.functionId, entry)
      } else if (call.kind === 'task') {
        registryBuilder.registerTask(call.functionId, entry)
      } else {
        registryBuilder.registerFunc(call.functionId, entry)
      }
    }

    for (const constant of record.analysis.constants) {
      registryBuilder.registerConstant(constant.constantKey, {
        constantKey: constant.constantKey,
        constantVersion: constant.constantVersion,
        value: constant.value,
        sourceFile: getRelativeSourceFilePath(this.projectRoot, constant.sourceFile),
        declaredName: constant.declaredName,
        kind: 'const'
      })
    }
  }

  private async runRegistryRebuild() {
    if (!this.serverRoot || !this.projectRoot) {
      return
    }

    if (this.registryRebuildInProgress) {
      this.registryRebuildPending = true
      return
    }

    this.registryRebuildInProgress = true
    try {
      this.pendingBuildValidationIssues = new Map<string, UnsupportedCaptureIssue>()
      this.pendingBuildServerFunctionCallIssues = new Map<string, ServerFunctionCallIssue>()
      this.pendingBuildFluxusFuncIssues = new Map<string, FluxusFuncValidationIssue>()
      this.pendingBuildConstantIssues = new Map<string, FluxusConstantIssue>()
      do {
        this.registryRebuildPending = false
        measurePerf('generate registry file', () => {
          this.refreshSourceAnalysisRecords()
          this.generateRegistryFileFromSourceTree()
        })
      } while (this.registryRebuildPending)
    } finally {
      this.registryRebuildInProgress = false
    }
  }

  private generateRegistryFileFromSourceTree() {
    if (!this.serverRoot || !this.registryFileName) {
      return
    }
    const registry = measurePerf('build registry from source analysis', () => this.buildRegistryFromSourceAnalysisRecords())
    if (this.pendingBuildValidationIssues.size > 0 || this.pendingBuildServerFunctionCallIssues.size > 0 || this.pendingBuildFluxusFuncIssues.size > 0 || this.pendingBuildConstantIssues.size > 0) {
      return
    }

    measurePerf('write registry snapshot', () => writeRegistrySnapshotToServer(this.serverRoot!, this.registryFileName!, registry, registryBuilder.size))
  }

  private buildRegistryFromSourceAnalysisRecords() {
    registryBuilder.clear()

    const records = Array.from(this.sourceAnalysisRecords.values())
      .sort((left, right) => left.registrySourceFilePath.localeCompare(right.registrySourceFilePath))

    for (const record of records) {
      this.registerRegistryEntriesFromAnalysisRecord(record)
    }

    return registryBuilder.snapshot()
  }

  private refreshSourceAnalysisRecords() {
    if (!this.projectRoot) {
      return
    }

    return measurePerf('refresh source analysis records', () => {
      this.sourceAnalysisRecords.clear()
      this.sourceTreeAnalysisFresh = false

      const srcRoot = getSourceRoot(this.projectRoot)
      if (!fs.existsSync(srcRoot) || !fs.statSync(srcRoot).isDirectory()) {
        return
      }

      const files = measurePerf('collect source files', () => collectSourceFiles(srcRoot))
      const typeProgram = measurePerf('create capture type program', () => createCaptureTypeProgram(this.projectRoot, files))
      const typeChecker = typeProgram?.getTypeChecker() ?? null
      for (const filePath of files) {
        measurePerf(`analyze source file ${formatDisplayPath(this.projectRoot, filePath)}`, () => {
          const sourceCode = fs.readFileSync(filePath, 'utf-8')
          const analysisSource = extractAnalysisSource(filePath, sourceCode)
          if (!analysisSource) {
            return
          }
          const analysisSourceFilePath = getAnalysisSourceFilePath(filePath)
          const typedSourceFile = typeProgram?.getSourceFile(analysisSourceFilePath) ?? null
          const descriptor: SourceModuleDescriptor = {
            normalizedId: normalizePath(filePath),
            sourceFilePath: filePath,
            analysisSourceFilePath,
            moduleKind: /\.vue$/i.test(filePath) ? 'vue' : 'ts',
            sourceText: analysisSource,
            originalCode: sourceCode,
            isVueSourceFile: /\.vue$/i.test(filePath)
          }

          const record = this.analyzeSourceModule(
            descriptor,
            {
              buildMode: true,
              captureTypeContext: typeChecker && typedSourceFile
                ? { checker: typeChecker, sourceFile: typedSourceFile }
                : null,
              onBuildValidationIssue: (issue) => {
                this.pendingBuildValidationIssues.set(formatBuildIssueKey(issue), issue)
              },
              onBuildServerFunctionCallIssue: (issue) => {
                this.pendingBuildServerFunctionCallIssues.set(formatServerFunctionCallIssueKey(issue), issue)
              },
              onBuildFluxusFuncIssue: (issue) => {
                this.pendingBuildFluxusFuncIssues.set(formatBuildFluxusFuncIssueKey(issue), issue)
              }
            }
          )

          for (const issue of record.analysis.constantIssues ?? []) {
            this.pendingBuildConstantIssues.set(formatBuildConstantIssueKey(issue), issue)
          }
        })
      }

      this.sourceTreeAnalysisFresh = true
    })
  }
}

export function createFluxusExecPluginController(serverPath: string) {
  return new FluxusExecPluginController(serverPath)
}

function createCaptureTypeProgram(projectRoot: string, files: string[]): ts.Program | null {
  const tsconfigPath = findTsConfigPath(projectRoot)
  let compilerOptions: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2020,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    skipLibCheck: true,
    allowSyntheticDefaultImports: true,
    esModuleInterop: true
  }

  if (tsconfigPath) {
    const parsedConfig = readTsConfig(tsconfigPath)
    if (parsedConfig) {
      compilerOptions = {
        ...parsedConfig.options,
        noEmit: true
      }
    }
  }

  const rootNames = files.map(filePath => getAnalysisSourceFilePath(filePath))
  const vueSourceByAnalysisPath = new Map<string, string>()
  for (const filePath of files) {
    if (!/\.vue$/i.test(filePath)) {
      continue
    }

    const sourceCode = fs.readFileSync(filePath, 'utf-8')
    const analysisSource = extractAnalysisSource(filePath, sourceCode)
    if (analysisSource) {
      vueSourceByAnalysisPath.set(getAnalysisSourceFilePath(filePath), analysisSource)
    }
  }

  const host = ts.createCompilerHost(compilerOptions, true)
  const originalFileExists = host.fileExists.bind(host)
  const originalReadFile = host.readFile.bind(host)
  const originalGetSourceFile = host.getSourceFile.bind(host)

  host.fileExists = (fileName) => vueSourceByAnalysisPath.has(fileName) || originalFileExists(fileName)
  host.readFile = (fileName) => vueSourceByAnalysisPath.get(fileName) ?? originalReadFile(fileName)
  host.getSourceFile = (fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile) => {
    const vueSource = vueSourceByAnalysisPath.get(fileName)
    if (vueSource != null) {
      const languageVersion = typeof languageVersionOrOptions === 'object'
        ? languageVersionOrOptions.languageVersion
        : languageVersionOrOptions
      return ts.createSourceFile(fileName, vueSource, languageVersion, true, ts.ScriptKind.TS)
    }

    return originalGetSourceFile(fileName, languageVersionOrOptions as any, onError, shouldCreateNewSourceFile)
  }

  try {
    return ts.createProgram(rootNames, compilerOptions, host)
  } catch (error) {
    console.warn(`[fluxus-exec] Failed to create capture type program: ${error}`)
    return null
  }
}

function findTsConfigPath(projectRoot: string): string | null {
  for (const fileName of ['tsconfig.app.json', 'tsconfig.json']) {
    const configPath = path.join(projectRoot, fileName)
    if (fs.existsSync(configPath)) {
      return configPath
    }
  }

  return null
}

function readTsConfig(tsconfigPath: string): ts.ParsedCommandLine | null {
  const configFile = ts.readConfigFile(tsconfigPath, ts.sys.readFile)
  if (configFile.error) {
    return null
  }

  return ts.parseJsonConfigFileContent(
    configFile.config,
    ts.sys,
    path.dirname(tsconfigPath)
  )
}

function collectSourceFiles(rootDir: string): string[] {
  const results: string[] = []

  function walk(currentDir: string) {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true })
    } catch (error) {
      console.warn(`[fluxus-exec] Failed to read directory ${currentDir}: ${error}`)
      return
    }

    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') {
        continue
      }

      const fullPath = path.join(currentDir, entry.name)

      if (entry.isDirectory()) {
        walk(fullPath)
        continue
      }

      if (!entry.isFile()) {
        continue
      }

      const normalizedPath = normalizePath(fullPath)
      if (normalizedPath.includes('fluxus_exec_registry')) {
        continue
      }

      if (SOURCE_FILE_EXTENSIONS.has(path.extname(normalizedPath))) {
        results.push(fullPath)
      }
    }
  }

  walk(rootDir)
  results.sort((a, b) => normalizePath(a).localeCompare(normalizePath(b)))
  return results
}

function getSourceRoot(projectRoot: string): string {
  return path.join(projectRoot, 'src')
}

function getRelativeSourceFilePath(projectRoot: string, filePath: string): string {
  return projectRoot
    ? normalizePath(path.relative(projectRoot, filePath))
    : normalizePath(filePath)
}

function resolveRegistryNamespace(rootDir: string): string {
  const packageJsonPath = path.join(rootDir, 'package.json')
  const rawContent = fs.readFileSync(packageJsonPath, 'utf-8')
  const pkg = JSON.parse(rawContent)
  const name = typeof pkg.name === 'string' ? pkg.name.trim() : ''
  const version = typeof pkg.version === 'string' ? pkg.version.trim() : ''

  if (!name) {
    throw new Error(`Invalid package name in ${packageJsonPath}`)
  }

  if (!version) {
    throw new Error(`Invalid package version in ${packageJsonPath}`)
  }

  return `${name}@${version}`
}

function formatDisplayPath(projectRoot: string, filePath: string): string {
  return projectRoot
    ? normalizePath(path.relative(projectRoot, filePath))
    : normalizePath(filePath)
}

function formatBuildIssueKey(issue: UnsupportedCaptureIssue): string {
  return `${issue.filePath}:${issue.line}:${issue.column}:${issue.varName}:${issue.category}:${issue.reason}`
}

function formatServerFunctionCallIssueKey(issue: ServerFunctionCallIssue): string {
  return `${issue.filePath}:${issue.line}:${issue.column}:${issue.functionName}:${issue.reason}`
}

function formatBuildFluxusFuncIssueKey(issue: FluxusFuncValidationIssue): string {
  return `${issue.filePath}:${issue.line}:${issue.column}:${issue.functionName}:${issue.reason}`
}

function formatBuildValidationErrors(
  captureIssues: UnsupportedCaptureIssue[],
  serverFunctionCallIssues: ServerFunctionCallIssue[],
  fluxusFuncIssues: FluxusFuncValidationIssue[],
  constantIssues: FluxusConstantIssue[]
): string {
  const sections: string[] = []

  if (captureIssues.length > 0) {
    sections.push(formatUnsupportedCaptureIssues(captureIssues))
  }

  if (serverFunctionCallIssues.length > 0) {
    sections.push(formatServerFunctionCallIssues(serverFunctionCallIssues))
  }

  if (fluxusFuncIssues.length > 0) {
    sections.push(formatFluxusFuncValidationIssues(fluxusFuncIssues))
  }

  if (constantIssues.length > 0) {
    sections.push(formatFluxusConstantIssues(constantIssues))
  }

  return sections.join('\n\n')
}

function formatFluxusConstantIssues(issues: FluxusConstantIssue[]): string {
  const grouped = new Map<string, FluxusConstantIssue[]>()

  for (const issue of issues) {
    const bucket = grouped.get(issue.filePath) ?? []
    bucket.push(issue)
    grouped.set(issue.filePath, bucket)
  }

  const fileCount = grouped.size
  const issueCount = issues.length
  const lines = [
    '[fluxus-exec] error FLX1003: invalid fluxusConstant declarations found during build',
    `Found ${issueCount} issue${issueCount === 1 ? '' : 's'} in ${fileCount} file${fileCount === 1 ? '' : 's'}.`,
    'Only JSON-safe literals and direct top-level const references are supported.',
    ''
  ]

  for (const [filePath, fileIssues] of Array.from(grouped.entries()).sort(([left], [right]) => left.localeCompare(right))) {
    lines.push(`${filePath}:`)
    for (const issue of fileIssues.sort((left, right) => left.line - right.line || left.column - right.column || left.constantName.localeCompare(right.constantName))) {
      lines.push(`  ${issue.line}:${issue.column}  error FLX1003 ${issue.reason}`)
      lines.push(`    constant: \`${issue.constantName}\``)
      lines.push(`    help: ${issue.suggestion}`)
    }
  }

  return lines.join('\n')
}

function formatBuildConstantIssueKey(issue: FluxusConstantIssue): string {
  return `${issue.filePath}:${issue.line}:${issue.column}:${issue.constantName}:${issue.reason}`
}

function noopBuildIssueSink() {
  return
}

function isPerfDebugEnabled(): boolean {
  const value = String(process.env.FLUXUS_EXEC_PERF_DEBUG ?? process.env.FLUXUS_PERF_DEBUG ?? '')
    .trim()
    .toLowerCase()
  return value === '1' || value === 'true' || value === 'yes' || value === 'on'
}

function perfDebug(message: string) {
  if (!PERF_DEBUG_ENABLED) {
    return
  }

  console.log(`[fluxus-exec:perf] ${message}`)
}

function formatPerfMs(ms: number): string {
  return `${ms.toFixed(ms >= 100 ? 0 : 1)}ms`
}

function measurePerf<T>(label: string, fn: () => T): T {
  if (!PERF_DEBUG_ENABLED) {
    return fn()
  }

  const startedAt = performance.now()
  try {
    return fn()
  } finally {
    perfDebug(`${label} took ${formatPerfMs(performance.now() - startedAt)}`)
  }
}

async function measurePerfAsync<T>(label: string, fn: () => Promise<T>): Promise<T> {
  if (!PERF_DEBUG_ENABLED) {
    return await fn()
  }

  const startedAt = performance.now()
  try {
    return await fn()
  } finally {
    perfDebug(`${label} took ${formatPerfMs(performance.now() - startedAt)}`)
  }
}
