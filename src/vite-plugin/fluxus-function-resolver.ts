import * as fs from 'node:fs'
import * as path from 'node:path'
import * as ts from 'typescript'
import { extractFunctionBody } from './function-body-extractor.js'
import { generateStableFunctionId } from './function-signature.js'
import { extractAnalysisSource, getAnalysisSourceFilePath } from './vue-source.js'

export type FluxusFunctionRefMap = Record<string, string>

export interface FluxusFuncValidationIssue {
  filePath: string
  line: number
  column: number
  functionName: string
  reason: string
  suggestion: string
}

interface FluxusFuncValidationContext {
  buildMode: boolean
  onIssue?: (issue: FluxusFuncValidationIssue) => void
}

interface ModuleInfo {
  localFunctionRefs: FluxusFunctionRefMap
  exportedFunctionRefs: FluxusFunctionRefMap
}

export class FluxusFunctionResolver {
  private readonly cache = new Map<string, ModuleInfo>()
  private readonly resolving = new Set<string>()
  private readonly tsconfigCache = new Map<string, ts.ParsedCommandLine | null>()

  constructor(
    private readonly currentFilePath: string,
    private readonly currentSourceCode: string,
    private readonly namespace: string = ''
  ) {}

  resolveLocalFunctionRefs(
    sourceCode: string,
    sourceFilePath: string,
    validationContext?: FluxusFuncValidationContext
  ): FluxusFunctionRefMap {
    return this.resolveModule(sourceFilePath, sourceCode, validationContext).localFunctionRefs
  }

  private resolveModule(
    filePath: string,
    sourceOverride?: string,
    validationContext?: FluxusFuncValidationContext
  ): ModuleInfo {
    const normalizedPath = path.normalize(filePath)
    const cached = this.cache.get(normalizedPath)
    if (cached && sourceOverride === undefined) {
      return cached
    }

    if (this.resolving.has(normalizedPath)) {
      return { localFunctionRefs: {}, exportedFunctionRefs: {} }
    }

    const sourceCode = sourceOverride ?? this.readSource(normalizedPath)
    if (sourceCode === null) {
      return { localFunctionRefs: {}, exportedFunctionRefs: {} }
    }

    this.resolving.add(normalizedPath)
    try {
      const analysisSource = extractAnalysisSource(normalizedPath, sourceCode) ?? sourceCode
      const analysisPath = getAnalysisSourceFilePath(normalizedPath)
      const sourceFile = ts.createSourceFile(
        analysisPath,
        analysisSource,
        ts.ScriptTarget.Latest,
        true
      )

      const importedRefs = this.collectImportedFunctionRefs(sourceFile, normalizedPath, validationContext)
      const localDeclaredRefs = this.collectLocalFluxusFunctionRefs(sourceFile, normalizedPath, validationContext)
      const localFunctionRefs = {
        ...importedRefs,
        ...localDeclaredRefs
      }
      const exportedFunctionRefs = {
        ...this.collectLocalExportedFunctionRefs(sourceFile, localDeclaredRefs),
        ...this.collectReExportedFunctionRefs(sourceFile, normalizedPath, validationContext)
      }

      const info = { localFunctionRefs, exportedFunctionRefs }
      this.cache.set(normalizedPath, info)
      return info
    } finally {
      this.resolving.delete(normalizedPath)
    }
  }

  private readSource(filePath: string): string | null {
    if (path.normalize(filePath) === path.normalize(this.currentFilePath)) {
      return this.currentSourceCode
    }

    try {
      return fs.readFileSync(filePath, 'utf-8')
    } catch {
      return null
    }
  }

  private collectImportedFunctionRefs(
    sourceFile: ts.SourceFile,
    containingFilePath: string,
    validationContext?: FluxusFuncValidationContext
  ): FluxusFunctionRefMap {
    const refs: FluxusFunctionRefMap = {}

    for (const statement of sourceFile.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) {
        continue
      }

      const namedBindings = statement.importClause?.namedBindings
      if (!namedBindings || !ts.isNamedImports(namedBindings)) {
        continue
      }

      const resolvedModule = this.resolveModuleSpecifier(containingFilePath, statement.moduleSpecifier.text)
      if (!resolvedModule) {
        continue
      }

      const importedModule = this.resolveModule(resolvedModule, undefined, validationContext)
      for (const element of namedBindings.elements) {
        const importedName = element.propertyName?.text ?? element.name.text
        const localName = element.name.text
        const functionId = importedModule.exportedFunctionRefs[importedName]
        if (functionId) {
          refs[localName] = functionId
        }
      }
    }

    return refs
  }

  private collectLocalFluxusFunctionRefs(
    sourceFile: ts.SourceFile,
    sourceFilePath: string,
    validationContext?: FluxusFuncValidationContext
  ): FluxusFunctionRefMap {
    const refs: FluxusFunctionRefMap = {}

    const visit = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node)) {
        if (!ts.isIdentifier(node.name) || !node.initializer || !ts.isCallExpression(node.initializer)) {
          return
        }

        const callback = getFluxusFunctionCallback(node.initializer)
        if (!callback) {
          return
        }

        if (!isTopLevelVariableDeclaration(node)) {
          if (validationContext?.buildMode && validationContext.onIssue) {
            const position = sourceFile.getLineAndCharacterOfPosition(node.name.getStart(sourceFile))
            validationContext.onIssue({
              filePath: sourceFilePath,
              line: position.line + 1,
              column: position.character + 1,
              functionName: node.name.text,
              reason: 'fluxusFunc declarations must be declared as top-level consts',
              suggestion: 'Move the fluxusFunc declaration to module scope.'
            })
            return
          }

          throw new Error(`[fluxusFunc] ${node.name.text} must be declared as a top-level const.`)
        }

        const params = extractFluxusFuncParamNames(callback, sourceFile, sourceFilePath, validationContext, node.name.text)
        const code = extractFunctionBody(callback, sourceFile)
        refs[node.name.text] = generateStableFunctionId(code, [], params, 'func', this.namespace)
      }

      ts.forEachChild(node, visit)
    }

    visit(sourceFile)

    return refs
  }

  private collectLocalExportedFunctionRefs(
    sourceFile: ts.SourceFile,
    localDeclaredRefs: FluxusFunctionRefMap
  ): FluxusFunctionRefMap {
    const refs: FluxusFunctionRefMap = {}

    for (const statement of sourceFile.statements) {
      if (ts.isVariableStatement(statement) && hasExportModifier(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name)) {
            const functionId = localDeclaredRefs[declaration.name.text]
            if (functionId) {
              refs[declaration.name.text] = functionId
            }
          }
        }
      }

      if (ts.isExportDeclaration(statement) && !statement.moduleSpecifier && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
        for (const element of statement.exportClause.elements) {
          const localName = element.propertyName?.text ?? element.name.text
          const exportedName = element.name.text
          const functionId = localDeclaredRefs[localName]
          if (functionId) {
            refs[exportedName] = functionId
          }
        }
      }
    }

    return refs
  }

  private collectReExportedFunctionRefs(
    sourceFile: ts.SourceFile,
    containingFilePath: string,
    validationContext?: FluxusFuncValidationContext
  ): FluxusFunctionRefMap {
    const refs: FluxusFunctionRefMap = {}

    for (const statement of sourceFile.statements) {
      if (!ts.isExportDeclaration(statement) || !statement.moduleSpecifier || !ts.isStringLiteral(statement.moduleSpecifier)) {
        continue
      }

      if (!statement.exportClause || !ts.isNamedExports(statement.exportClause)) {
        continue
      }

      const resolvedModule = this.resolveModuleSpecifier(containingFilePath, statement.moduleSpecifier.text)
      if (!resolvedModule) {
        continue
      }

      const targetModule = this.resolveModule(resolvedModule, undefined, validationContext)
      for (const element of statement.exportClause.elements) {
        const importedName = element.propertyName?.text ?? element.name.text
        const exportedName = element.name.text
        const functionId = targetModule.exportedFunctionRefs[importedName]
        if (functionId) {
          refs[exportedName] = functionId
        }
      }
    }

    return refs
  }

  private resolveModuleSpecifier(containingFilePath: string, moduleSpecifier: string): string | null {
    if (!moduleSpecifier.startsWith('.')) {
      const tsconfigResolved = this.resolveModuleSpecifierByTsConfig(containingFilePath, moduleSpecifier)
      if (tsconfigResolved) {
        return tsconfigResolved
      }

      return this.resolveModuleSpecifierByAlias(containingFilePath, moduleSpecifier)
    }

    const basePath = path.resolve(path.dirname(containingFilePath), moduleSpecifier)
    const candidates = [
      basePath,
      `${basePath}.ts`,
      `${basePath}.tsx`,
      `${basePath}.vue`,
      path.join(basePath, 'index.ts'),
      path.join(basePath, 'index.tsx'),
      path.join(basePath, 'index.vue')
    ]

    for (const candidate of candidates) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate
      }
    }

    return null
  }

  private resolveModuleSpecifierByTsConfig(containingFilePath: string, moduleSpecifier: string): string | null {
    const projectRoot = findProjectRoot(path.dirname(containingFilePath))
    if (!projectRoot) {
      return null
    }

    const tsconfig = this.readProjectTsConfig(projectRoot)
    if (!tsconfig) {
      return null
    }

    const compilerOptions = {
      ...tsconfig.options,
      moduleResolution: tsconfig.options.moduleResolution ?? ts.ModuleResolutionKind.Bundler,
      noEmit: true
    }

    const resolutionHost: ts.ModuleResolutionHost = {
      fileExists: fs.existsSync,
      readFile: (fileName: string) => {
        try {
          return fs.readFileSync(fileName, 'utf-8')
        } catch {
          return undefined
        }
      },
      directoryExists: (directoryName: string) => {
        try {
          return fs.statSync(directoryName).isDirectory()
        } catch {
          return false
        }
      },
      realpath: fs.realpathSync,
      getCurrentDirectory: () => projectRoot,
      getDirectories: (directoryName: string) => {
        try {
          return fs.readdirSync(directoryName, { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name)
        } catch {
          return []
        }
      }
    }

    const resolved = ts.resolveModuleName(moduleSpecifier, containingFilePath, compilerOptions, resolutionHost)
    const resolvedFileName = resolved.resolvedModule?.resolvedFileName
    return resolvedFileName && fs.existsSync(resolvedFileName) && fs.statSync(resolvedFileName).isFile()
      ? resolvedFileName
      : null
  }

  private resolveModuleSpecifierByAlias(containingFilePath: string, moduleSpecifier: string): string | null {
    if (!moduleSpecifier.startsWith('@/')) {
      return null
    }

    const projectRoot = findProjectRoot(path.dirname(containingFilePath))
    if (!projectRoot) {
      return null
    }

    const candidate = path.resolve(projectRoot, 'src', moduleSpecifier.slice(2))
    return resolveFileWithExtensions(candidate)
  }

  private readProjectTsConfig(projectRoot: string): ts.ParsedCommandLine | null {
    const cached = this.tsconfigCache.get(projectRoot)
    if (cached !== undefined) {
      return cached
    }

    const tsconfigPath = findTsConfigPath(projectRoot)
    if (!tsconfigPath) {
      this.tsconfigCache.set(projectRoot, null)
      return null
    }

    const configFile = ts.readConfigFile(tsconfigPath, ts.sys.readFile)
    if (configFile.error) {
      this.tsconfigCache.set(projectRoot, null)
      return null
    }

    const parsed = ts.parseJsonConfigFileContent(
      configFile.config,
      ts.sys,
      path.dirname(tsconfigPath)
    )

    this.tsconfigCache.set(projectRoot, parsed)
    return parsed
  }
}

function resolveFileWithExtensions(basePath: string): string | null {
  const candidates = [
    basePath,
    `${basePath}.ts`,
    `${basePath}.tsx`,
    `${basePath}.vue`,
    path.join(basePath, 'index.ts'),
    path.join(basePath, 'index.tsx'),
    path.join(basePath, 'index.vue')
  ]

  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate
    }
  }

  return null
}

function findProjectRoot(startDir: string): string | null {
  let currentDir = path.resolve(startDir)

  while (true) {
    if (findTsConfigPath(currentDir)) {
      return currentDir
    }

    const parentDir = path.dirname(currentDir)
    if (parentDir === currentDir) {
      return null
    }

    currentDir = parentDir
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

function getFluxusFunctionCallback(call: ts.CallExpression): ts.ArrowFunction | ts.FunctionExpression | null {
  if (!ts.isPropertyAccessExpression(call.expression) || call.expression.name.text !== 'fluxusFunc') {
    return null
  }

  const callback = call.arguments[0]
  if (!callback || (!ts.isArrowFunction(callback) && !ts.isFunctionExpression(callback))) {
    return null
  }

  return callback
}

function isTopLevelVariableDeclaration(declaration: ts.VariableDeclaration): boolean {
  const declarationList = declaration.parent
  const variableStatement = declarationList?.parent
  return Boolean(
    declarationList
      && ts.isVariableDeclarationList(declarationList)
      && variableStatement
      && ts.isVariableStatement(variableStatement)
      && variableStatement.parent
      && ts.isSourceFile(variableStatement.parent)
  )
}

export function extractFluxusFuncParamNames(
  callback: ts.ArrowFunction | ts.FunctionExpression,
  sourceFile?: ts.SourceFile,
  sourceFilePath?: string,
  validationContext?: FluxusFuncValidationContext,
  functionName = 'fluxusFunc'
): string[] {
  const params: string[] = []

  callback.parameters.slice(1).forEach((param, index) => {
    if (!ts.isIdentifier(param.name)) {
      if (validationContext?.buildMode && validationContext.onIssue && sourceFile && sourceFilePath) {
        const position = sourceFile.getLineAndCharacterOfPosition(param.getStart(sourceFile))
        validationContext.onIssue({
          filePath: sourceFilePath,
          line: position.line + 1,
          column: position.character + 1,
          functionName,
          reason: 'Only simple identifier parameters are supported.',
          suggestion: 'Use plain identifier parameters after the implicit `ctx` argument.'
        })
        params.push(`__fluxusParam${index}`)
        return
      }

      throw new Error('[fluxusFunc] Only simple identifier parameters are supported.')
    }

    params.push(param.name.text)
  })

  return params
}

function hasExportModifier(node: ts.Node): boolean {
  return Boolean(ts.canHaveModifiers(node) && ts.getModifiers(node)?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword))
}

export function formatFluxusFuncValidationIssues(issues: FluxusFuncValidationIssue[]): string {
  const grouped = new Map<string, FluxusFuncValidationIssue[]>()

  for (const issue of issues) {
    const bucket = grouped.get(issue.filePath) ?? []
    bucket.push(issue)
    grouped.set(issue.filePath, bucket)
  }

  const fileCount = grouped.size
  const issueCount = issues.length
  const lines = [
    '[fluxus-exec] error FLX1004: invalid fluxusFunc declarations found during build',
    `Found ${issueCount} issue${issueCount === 1 ? '' : 's'} in ${fileCount} file${fileCount === 1 ? '' : 's'}.`,
    'fluxusFunc declarations must use simple parameters and only capture values that can be resolved during build.',
    ''
  ]

  for (const [filePath, fileIssues] of Array.from(grouped.entries()).sort(([left], [right]) => left.localeCompare(right))) {
    lines.push(`${filePath}:`)
    for (const issue of fileIssues.sort((left, right) => left.line - right.line || left.column - right.column || left.functionName.localeCompare(right.functionName))) {
      lines.push(`  ${issue.line}:${issue.column}  error FLX1004 ${issue.reason}`)
      lines.push(`    help: ${issue.suggestion}`)
    }
  }

  return lines.join('\n')
}
