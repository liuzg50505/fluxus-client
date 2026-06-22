import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as ts from 'typescript'
import { discoverFluxusCalls } from './call-discovery.js'
import {
  analyzeCallbackCaptures,
  rewriteThisAccess
} from './capture-analysis.js'
import { extractFunctionBody as extractCallbackBody } from './function-body-extractor.js'
import { generateStableFunctionId } from './function-signature.js'
import {
  FluxusFunctionResolver,
  extractFluxusFuncParamNames,
  type FluxusFuncValidationIssue,
  type FluxusFunctionRefMap
} from './fluxus-function-resolver.js'
import {
  validateServerFunctionCallSites,
  type ServerFunctionCallIssue
} from './server-function-call-validation.js'
import {
  buildCaptureRiskContext,
  type CaptureTypeContext,
  type CaptureSyntaxContext,
  type UnsupportedCaptureIssue,
  validateCapturedVariables
} from './validation.js'
import { isFluxusConstantCall } from './fluxus-constant-utils.js'

export interface FluxusCallInfo {
  kind: 'exec' | 'task' | 'func'
  node: ts.CallExpression
  functionId: string
  code: string
  capturedVars: string[]
  capturedConstantRefs: Record<string, string>
  params: string[]
  capturedFunctionRefs: FluxusFunctionRefMap
}

interface ClassifiedCapturedReferences {
  capturedVars: string[]
  capturedConstantRefs: Record<string, string>
  capturedFunctionRefs: FluxusFunctionRefMap
  invalidFunctionCaptureNames: Set<string>
}

export interface FluxusConstantInfo {
  constantKey: string
  constantVersion: string
  value: unknown
  sourceFile: string
  declaredName: string
}

export interface FluxusConstantIssue {
  filePath: string
  line: number
  column: number
  constantName: string
  reason: string
  suggestion: string
}

interface FluxusConstantBinding {
  constantKey: string
  value: unknown
  declaration: ts.VariableDeclaration | null
  sourceFilePath: string
  declaredName: string
}

interface ModuleConstantAnalysis {
  constantBindingsByName: Record<string, FluxusConstantBinding>
  exportedConstantBindingsByName: Record<string, FluxusConstantBinding>
  constants: FluxusConstantInfo[]
  issues: FluxusConstantIssue[]
}

export interface FluxusAnalysisOptions {
  buildMode: boolean
  namespace?: string
  captureTypeContext?: CaptureTypeContext | null
  onBuildValidationIssue?: (issue: UnsupportedCaptureIssue) => void
  onBuildServerFunctionCallIssue?: (issue: ServerFunctionCallIssue) => void
  onBuildFluxusFuncIssue?: (issue: FluxusFuncValidationIssue) => void
}

export function collectFluxusCallInfo(
  sourceCode: string,
  analysisSourceFilePath: string,
  sourceFilePath: string,
  options: FluxusAnalysisOptions,
  registrySourceFilePath: string = sourceFilePath
): {
  sourceFile: ts.SourceFile
  calls: FluxusCallInfo[]
  constants: FluxusConstantInfo[]
  constantIssues: FluxusConstantIssue[]
} {
  const discovery = discoverFluxusCalls(sourceCode, analysisSourceFilePath)
  const sourceFile = discovery.sourceFile
  const constantAnalysis = collectFluxusConstants(
    sourceFile,
    sourceFilePath,
    registrySourceFilePath,
    options.namespace ?? ''
  )
  const captureSyntaxContext: CaptureSyntaxContext | null = options.buildMode
    ? buildCaptureRiskContext(sourceFile)
    : null
  const functionResolver = new FluxusFunctionResolver(sourceFilePath, sourceCode, options.namespace ?? '')
  const localFunctionRefs = functionResolver.resolveLocalFunctionRefs(sourceCode, sourceFilePath, {
    buildMode: options.buildMode,
    onIssue: options.onBuildFluxusFuncIssue
  })
  const serverFunctionCallIssues = validateServerFunctionCallSites(
    sourceFile,
    sourceFilePath,
    localFunctionRefs,
    options.buildMode
  )
  if (options.buildMode && serverFunctionCallIssues.length > 0) {
    for (const issue of serverFunctionCallIssues) {
      options.onBuildServerFunctionCallIssue?.(issue)
    }
  }

  const calls: FluxusCallInfo[] = []
  for (const discovered of discovery.calls) {
    const callbackAnalysis = analyzeCallbackCaptures(discovered.callback)
    const thisAccesses = callbackAnalysis.thisAccesses
    const capturedVariableReferences = callbackAnalysis.capturedVariableReferences
    const captureClassification = classifyCapturedReferences(
      capturedVariableReferences,
      localFunctionRefs,
      constantAnalysis.constantBindingsByName,
      sourceFile,
      sourceFilePath,
      options.buildMode,
      options.onBuildFluxusFuncIssue
    )
    const { capturedVars, capturedConstantRefs, capturedFunctionRefs, invalidFunctionCaptureNames } = captureClassification

    let functionIdBody = extractCallbackBody(discovered.callback, sourceFile)
    let functionBody = extractCallbackBody(discovered.callback, sourceFile, capturedFunctionRefs)

    if (thisAccesses.length > 0) {
      functionIdBody = rewriteThisAccess(functionIdBody)
      functionBody = rewriteThisAccess(functionBody)
    }

    const params = discovered.kind === 'func'
      ? extractFluxusFuncParamNames(
        discovered.callback,
        sourceFile,
        sourceFilePath,
        {
          buildMode: options.buildMode,
          onIssue: options.onBuildFluxusFuncIssue
        },
        discovered.node.expression.getText(sourceFile)
      )
      : []

    if (discovered.kind === 'func' && capturedVars.length > 0) {
      if (options.buildMode) {
        const position = sourceFile.getLineAndCharacterOfPosition(discovered.callback.getStart(sourceFile))
        options.onBuildFluxusFuncIssue?.({
          filePath: sourceFilePath,
          line: position.line + 1,
          column: position.character + 1,
          functionName: discovered.node.expression.getText(sourceFile),
          reason: `Capturing external variables is not supported: ${capturedVars.join(', ')}`,
          suggestion: 'Pass values as parameters instead.'
        })
      } else {
        throw new Error(`[fluxusFunc] Capturing external variables is not supported: ${capturedVars.join(', ')}. Pass values as parameters instead.`)
      }

      if (options.buildMode) {
        continue
      }
    }

    if (capturedVars.length > 0) {
      const issues = validateCapturedVariables(
        capturedVariableReferences,
        capturedVars,
        sourceFile,
        sourceFilePath,
        captureSyntaxContext,
        options.captureTypeContext ?? null,
        options.buildMode
      )

      if (options.buildMode && issues.length > 0) {
        for (const issue of issues) {
          options.onBuildValidationIssue?.(issue)
        }
      }
    }

    const thisVarNames = thisAccesses.map(name => `__this_${name}`)
    const allCapturedVars = [...capturedVars, ...thisVarNames]
    const functionId = generateStableFunctionId(
      functionIdBody,
      allCapturedVars,
      params,
      discovered.kind,
      options.namespace ?? ''
    )

    calls.push({
      kind: discovered.kind,
      node: discovered.node,
      functionId,
      code: functionBody,
      capturedVars: allCapturedVars,
      capturedConstantRefs,
      params,
      capturedFunctionRefs
    })
  }

  return {
    sourceFile,
    calls,
    constants: constantAnalysis.constants,
    constantIssues: constantAnalysis.issues
  }
}

function collectFluxusConstants(
  sourceFile: ts.SourceFile,
  sourceFilePath: string,
  registrySourceFilePath: string = sourceFilePath,
  namespace = ''
): {
  constantBindingsByName: Record<string, FluxusConstantBinding>
  constants: FluxusConstantInfo[]
  issues: FluxusConstantIssue[]
} {
  const analysis = analyzeConstantModule(sourceFile, sourceFilePath, registrySourceFilePath, namespace)
  return {
    constantBindingsByName: analysis.constantBindingsByName,
    constants: analysis.constants,
    issues: analysis.issues,
  }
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

function classifyCapturedReferences(
  capturedVariableReferences: Array<{ name: string; node: ts.Identifier }>,
  localFunctionRefs: FluxusFunctionRefMap,
  constantBindingsByName: Record<string, FluxusConstantBinding>,
  sourceFile: ts.SourceFile,
  sourceFilePath: string,
  buildMode: boolean,
  onIssue?: (issue: FluxusFuncValidationIssue) => void
): ClassifiedCapturedReferences {
  const capturedVars: string[] = []
  const capturedConstantRefs: Record<string, string> = {}
  const capturedFunctionRefs: FluxusFunctionRefMap = {}
  const invalidFunctionCaptureNames = new Set<string>()

  for (const reference of capturedVariableReferences) {
    const functionId = localFunctionRefs[reference.name]
    if (functionId) {
      if (!isDirectFunctionCall(reference.node)) {
        if (buildMode) {
          onIssue?.(buildServerFunctionReferenceIssue(reference.node, sourceFile, sourceFilePath))
          invalidFunctionCaptureNames.add(reference.name)
          continue
        }

        throw new Error(`[fluxusFunc] Server function reference \`${reference.name}\` must be called directly. Dynamic aliases, object wrappers, and conditional function references are not supported.`)
      }

      capturedFunctionRefs[reference.name] = functionId
      continue
    }

    const binding = constantBindingsByName[reference.name]
    if (binding && isReferenceToTopLevelConstant(reference.node, binding.declaration)) {
      capturedConstantRefs[reference.name] = binding.constantKey
      continue
    }

    if (!invalidFunctionCaptureNames.has(reference.name)) {
      capturedVars.push(reference.name)
    }
  }

  return {
    capturedVars,
    capturedConstantRefs,
    capturedFunctionRefs,
    invalidFunctionCaptureNames
  }
}

function isReferenceToTopLevelConstant(reference: ts.Identifier, declaration: ts.VariableDeclaration | null): boolean {
  if (!declaration) {
    return true
  }

  const referencePosition = reference.getStart()
  const declarationPosition = declaration.name.getStart()

  let current: ts.Node | undefined = reference
  while (current && current.parent) {
    const parent: ts.Node = current.parent

    if (parent.kind === ts.SyntaxKind.SourceFile) {
      return true
    }

    if (isScopeBoundaryNode(parent) && declaresNameInScopeBeforeUse(parent, reference.text, referencePosition, declarationPosition)) {
      return false
    }

    current = parent
  }

  return true
}

function isScopeBoundaryNode(node: ts.Node): boolean {
  return ts.isBlock(node)
    || ts.isFunctionDeclaration(node)
    || ts.isFunctionExpression(node)
    || ts.isArrowFunction(node)
    || ts.isMethodDeclaration(node)
    || ts.isConstructorDeclaration(node)
    || ts.isGetAccessorDeclaration(node)
    || ts.isSetAccessorDeclaration(node)
    || ts.isCatchClause(node)
    || ts.isForStatement(node)
    || ts.isForInStatement(node)
    || ts.isForOfStatement(node)
    || ts.isModuleBlock(node)
}

function declaresNameInScopeBeforeUse(
  scope: ts.Node,
  name: string,
  referencePosition: number,
  topLevelDeclarationPosition: number
): boolean {
  let shadowed = false

  const checkBindingName = (bindingName: ts.BindingName | undefined) => {
    if (bindingName && bindingNameDeclaresName(bindingName, name) && bindingName.getStart() !== topLevelDeclarationPosition) {
      shadowed = true
    }
  }

  if (ts.isFunctionDeclaration(scope) || ts.isFunctionExpression(scope) || ts.isArrowFunction(scope)
    || ts.isMethodDeclaration(scope) || ts.isConstructorDeclaration(scope)
    || ts.isGetAccessorDeclaration(scope) || ts.isSetAccessorDeclaration(scope)) {
    if (scope.name && ts.isIdentifier(scope.name) && scope.name.text === name && scope.name.getStart() !== topLevelDeclarationPosition) {
      return true
    }

    for (const parameter of scope.parameters) {
      checkBindingName(parameter.name)
      if (shadowed) {
        return true
      }
    }
  }

  if (ts.isCatchClause(scope)) {
    checkBindingName(scope.variableDeclaration?.name)
    return shadowed
  }

  function visit(node: ts.Node) {
    if (shadowed || node.getStart() > referencePosition) {
      return
    }

    if (node !== scope && isNestedScopeForShadowCheck(node)) {
      return
    }

    if (ts.isVariableDeclaration(node)) {
      checkBindingName(node.name)
      return
    }

    if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isEnumDeclaration(node))
      && node.name?.text === name
      && node.name.getStart() !== topLevelDeclarationPosition) {
      shadowed = true
      return
    }

    ts.forEachChild(node, visit)
  }

  ts.forEachChild(scope, visit)
  return shadowed
}

function bindingNameDeclaresName(bindingName: ts.BindingName, name: string): boolean {
  if (ts.isIdentifier(bindingName)) {
    return bindingName.text === name
  }

  return bindingName.elements.some((element) => {
    return ts.isBindingElement(element) && bindingNameDeclaresName(element.name, name)
  })
}

function isNestedScopeForShadowCheck(node: ts.Node): boolean {
  return ts.isBlock(node)
    || ts.isFunctionDeclaration(node)
    || ts.isFunctionExpression(node)
    || ts.isArrowFunction(node)
    || ts.isMethodDeclaration(node)
    || ts.isConstructorDeclaration(node)
    || ts.isGetAccessorDeclaration(node)
    || ts.isSetAccessorDeclaration(node)
    || ts.isCatchClause(node)
    || ts.isForStatement(node)
    || ts.isForInStatement(node)
    || ts.isForOfStatement(node)
    || ts.isModuleBlock(node)
}

function buildConstantKey(sourceFilePath: string, declaredName: string, namespace = ''): string {
  const normalizedNamespace = namespace.trim()
  const namespacePrefix = normalizedNamespace ? `${normalizedNamespace}:` : ''
  return `const:${namespacePrefix}${sourceFilePath.replace(/\\/g, '/')}:${declaredName}`
}

function generateConstantVersion(value: unknown, namespace = ''): string {
  const serialized = stableSerializeConstant(value)
  const normalizedNamespace = namespace.trim()
  const namespacePrefix = normalizedNamespace ? `ns:${normalizedNamespace}|` : ''
  const hash = crypto.createHash('sha256').update(`${namespacePrefix}${serialized}`).digest('hex')
  return `cver_${hash}`
}

function stableSerializeConstant(value: unknown): string {
  if (value === null) {
    return 'null'
  }

  const valueType = typeof value
  if (valueType === 'string' || valueType === 'number' || valueType === 'boolean') {
    return JSON.stringify(value)
  }

  if (Array.isArray(value)) {
    return `[${value.map(item => stableSerializeConstant(item)).join(',')}]`
  }

  if (valueType === 'object') {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record).sort()
    return `{${keys.map(key => `${JSON.stringify(key)}:${stableSerializeConstant(record[key])}`).join(',')}}`
  }

  throw new Error('[fluxusConstant] Only JSON-safe constants are supported.')
}

function resolveInitializerValue(
  initializer: ts.Expression,
  resolveConstantValue: (name: string) => unknown,
  sourceFile: ts.SourceFile,
  sourceFilePath: string,
  constantName: string,
  issues: FluxusConstantIssue[]
): unknown {
  if (ts.isCallExpression(initializer)) {
    if (!isFluxusConstantCall(initializer)) {
      const position = sourceFile.getLineAndCharacterOfPosition(initializer.getStart(sourceFile))
      issues.push({
        filePath: sourceFilePath,
        line: position.line + 1,
        column: position.character + 1,
        constantName,
        reason: 'Only direct static values are supported.',
        suggestion: 'Pass a literal or a direct top-level const reference into `fluxus.fluxusConstant(...)`.'
      })
      return INVALID_CONSTANT_VALUE
    }

    const valueNode = initializer.arguments[0]
    if (!valueNode) {
      return INVALID_CONSTANT_VALUE
    }

    return evaluateConstantExpression(valueNode, resolveConstantValue, sourceFile, sourceFilePath, constantName, issues)
  }

  return evaluateConstantExpression(initializer, resolveConstantValue, sourceFile, sourceFilePath, constantName, issues)
}

function evaluateConstantExpression(
  node: ts.Expression,
  resolveConstantValue: (name: string) => unknown,
  sourceFile: ts.SourceFile,
  sourceFilePath: string,
  constantName: string,
  issues: FluxusConstantIssue[]
): unknown {
  if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
    return evaluateConstantExpression(node.expression, resolveConstantValue, sourceFile, sourceFilePath, constantName, issues)
  }

  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text
  }

  if (ts.isNumericLiteral(node)) {
    return Number(node.text)
  }

  if (node.kind === ts.SyntaxKind.TrueKeyword) {
    return true
  }

  if (node.kind === ts.SyntaxKind.FalseKeyword) {
    return false
  }

  if (node.kind === ts.SyntaxKind.NullKeyword) {
    return null
  }

  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.map((element) => {
      if (ts.isSpreadElement(element)) {
        const position = sourceFile.getLineAndCharacterOfPosition(element.getStart(sourceFile))
        issues.push({
          filePath: sourceFilePath,
          line: position.line + 1,
          column: position.character + 1,
          constantName,
          reason: 'Spread elements are not supported in constants.',
          suggestion: 'Use a plain literal array instead of array spreads inside `fluxus.fluxusConstant(...)`.'
        })
        return INVALID_CONSTANT_VALUE
      }
      return evaluateConstantExpression(element as ts.Expression, resolveConstantValue, sourceFile, sourceFilePath, constantName, issues)
    })
  }

  if (ts.isObjectLiteralExpression(node)) {
    const result: Record<string, unknown> = {}
    for (const property of node.properties) {
      if (!ts.isPropertyAssignment(property)) {
        const position = sourceFile.getLineAndCharacterOfPosition(property.getStart(sourceFile))
        issues.push({
          filePath: sourceFilePath,
          line: position.line + 1,
          column: position.character + 1,
          constantName,
          reason: 'Only plain object literals are supported.',
          suggestion: 'Replace spreads, shorthands, and computed properties with direct key/value literals.'
        })
        return INVALID_CONSTANT_VALUE
      }

      const key = getPropertyNameText(property.name)
      if (!key) {
        const position = sourceFile.getLineAndCharacterOfPosition(property.getStart(sourceFile))
        issues.push({
          filePath: sourceFilePath,
          line: position.line + 1,
          column: position.character + 1,
          constantName,
          reason: 'Only plain object literals are supported.',
          suggestion: 'Replace computed property names with static string or numeric keys.'
        })
        return INVALID_CONSTANT_VALUE
      }

      const value = evaluateConstantExpression(property.initializer, resolveConstantValue, sourceFile, sourceFilePath, constantName, issues)
      if (value === INVALID_CONSTANT_VALUE) {
        return INVALID_CONSTANT_VALUE
      }
      result[key] = value
    }
    return result
  }

  if (ts.isIdentifier(node)) {
    const resolved = resolveConstantValue(node.text)
    if (resolved === INVALID_CONSTANT_VALUE) {
      return INVALID_CONSTANT_VALUE
    }
    return resolved
  }

  const position = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
  issues.push({
    filePath: sourceFilePath,
    line: position.line + 1,
    column: position.character + 1,
    constantName,
    reason: 'Only JSON-safe literals and direct constant references are supported.',
    suggestion: 'Use a plain string, number, boolean, null, array, object, or a reference to another top-level const.'
  })
  return INVALID_CONSTANT_VALUE
}

const INVALID_CONSTANT_VALUE = Symbol('INVALID_CONSTANT_VALUE')

function getPropertyNameText(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text
  }
  return null
}

function analyzeConstantModule(
  sourceFile: ts.SourceFile,
  sourceFilePath: string,
  registrySourceFilePath: string,
  namespace: string
): ModuleConstantAnalysis {
  const moduleCache = new Map<string, ModuleConstantAnalysis>()
  const resolving = new Set<string>()
  const registryRoot = inferRegistryRoot(sourceFilePath, registrySourceFilePath)

  const analyzeModule = (
    modulePath: string,
    moduleRegistryPath: string,
    sourceOverride?: string,
    sourceFileOverride?: ts.SourceFile
  ): ModuleConstantAnalysis => {
    const normalizedPath = path.normalize(modulePath)
    const normalizedRegistryPath = normalizeRegistryPath(moduleRegistryPath)
    const cached = moduleCache.get(normalizedPath)
    if (cached && sourceOverride === undefined && sourceFileOverride === undefined) {
      return cached
    }

    if (resolving.has(normalizedPath)) {
      return {
        constantBindingsByName: {},
        exportedConstantBindingsByName: {},
        constants: [],
        issues: [],
      }
    }

    const sourceCode = sourceOverride ?? readSourceFile(normalizedPath)
    const moduleSourceFile = sourceFileOverride ?? ts.createSourceFile(
      normalizedPath,
      sourceCode ?? '',
      ts.ScriptTarget.Latest,
      true
    )

    resolving.add(normalizedPath)
    try {
      const topLevelConstDeclarations = new Map<string, ts.VariableDeclaration>()
      const localConstantBindings: Record<string, FluxusConstantBinding> = {}
      const importedConstantBindings: Record<string, FluxusConstantBinding> = {}
      const exportedConstantBindings: Record<string, FluxusConstantBinding> = {}
      const constants: FluxusConstantInfo[] = []
      const issues: FluxusConstantIssue[] = []
      const resolvingValues = new Set<string>()

      for (const statement of moduleSourceFile.statements) {
        if (ts.isVariableStatement(statement) && (statement.declarationList.flags & ts.NodeFlags.Const)) {
          for (const declaration of statement.declarationList.declarations) {
            if (ts.isIdentifier(declaration.name)) {
              topLevelConstDeclarations.set(declaration.name.text, declaration)
            }
          }
        }
      }

      const resolveValue = (name: string, ownerName?: string): unknown => {
        const importedBinding = importedConstantBindings[name]
        if (importedBinding) {
          return importedBinding.value
        }

        const declaration = topLevelConstDeclarations.get(name)
        if (!declaration || !declaration.initializer) {
          const position = declaration?.name
            ? moduleSourceFile.getLineAndCharacterOfPosition(declaration.name.getStart(moduleSourceFile))
            : { line: 0, character: 0 }
          issues.push({
            filePath: normalizedPath,
            line: position.line + 1,
            column: position.character + 1,
            constantName: ownerName ?? name,
            reason: `Cannot resolve constant reference: ${name}`,
            suggestion: 'Declare the constant at top level before it is referenced, or inline the literal value.'
          })
          return INVALID_CONSTANT_VALUE
        }

        if (resolvingValues.has(name)) {
          const position = moduleSourceFile.getLineAndCharacterOfPosition(declaration.name.getStart(moduleSourceFile))
          issues.push({
            filePath: normalizedPath,
            line: position.line + 1,
            column: position.character + 1,
            constantName: ownerName ?? name,
            reason: `Circular constant reference detected: ${name}`,
            suggestion: 'Break the reference cycle and use a plain literal or a one-way constant reference.'
          })
          return INVALID_CONSTANT_VALUE
        }

        resolvingValues.add(name)
        try {
          const value = resolveInitializerValue(
            declaration.initializer,
            (refName) => resolveValue(refName, ownerName ?? name),
            moduleSourceFile,
            normalizedPath,
            ownerName ?? name,
            issues
          )
          return value
        } finally {
          resolvingValues.delete(name)
        }
      }

      for (const statement of moduleSourceFile.statements) {
        if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) {
          continue
        }

        const namedBindings = statement.importClause?.namedBindings
        if (!namedBindings || !ts.isNamedImports(namedBindings)) {
          continue
        }

        const resolvedModulePath = resolveModuleSpecifier(normalizedPath, statement.moduleSpecifier.text)
        if (!resolvedModulePath) {
          continue
        }

        const importedModule = analyzeModule(
          resolvedModulePath,
          toRegistrySourceFilePath(resolvedModulePath, registryRoot)
        )
        for (const element of namedBindings.elements) {
          const importedName = element.propertyName?.text ?? element.name.text
          const localName = element.name.text
          const importedConstantBinding = importedModule.exportedConstantBindingsByName[importedName]
          if (importedConstantBinding) {
            importedConstantBindings[localName] = importedConstantBinding
          }
        }
      }

      const registerConstantDeclaration = (
        declaration: ts.VariableDeclaration,
        isExportedDeclaration: boolean
      ) => {
        if (!ts.isIdentifier(declaration.name) || !declaration.initializer) {
          return
        }

        const name = declaration.name.text
        const isFluxusConstantDeclaration = ts.isCallExpression(declaration.initializer) && isFluxusConstantCall(declaration.initializer)
        if (!isFluxusConstantDeclaration) {
          return
        }

        if (!isTopLevelVariableDeclaration(declaration)) {
          const position = moduleSourceFile.getLineAndCharacterOfPosition(declaration.name.getStart(moduleSourceFile))
          issues.push({
            filePath: normalizedRegistryPath,
            line: position.line + 1,
            column: position.character + 1,
            constantName: name,
            reason: 'fluxusConstant must be declared as a top-level const.',
            suggestion: 'Move the `fluxus.fluxusConstant(...)` declaration to the module root.'
          })
          return
        }

        const value = resolveInitializerValue(
          declaration.initializer,
          (refName) => resolveValue(refName, name),
          moduleSourceFile,
          normalizedRegistryPath,
          name,
          issues
        )
        if (value === INVALID_CONSTANT_VALUE) {
          return
        }

        const constantKey = buildConstantKey(normalizedRegistryPath, name, namespace)
        const constantBinding: FluxusConstantBinding = {
          constantKey,
          value,
          declaration,
          sourceFilePath: normalizedRegistryPath,
          declaredName: name,
        }
        localConstantBindings[name] = constantBinding
        if (isExportedDeclaration) {
          exportedConstantBindings[name] = constantBinding
        }
        constants.push({
          constantKey,
          constantVersion: generateConstantVersion(value, namespace),
          value,
          sourceFile: normalizedRegistryPath,
          declaredName: name,
        })
      }

      const visitStatement = (statement: ts.Statement, isExportedStatement: boolean) => {
        if (ts.isVariableStatement(statement) && (statement.declarationList.flags & ts.NodeFlags.Const)) {
          for (const declaration of statement.declarationList.declarations) {
            registerConstantDeclaration(declaration, isExportedStatement)
          }
        }

        if (ts.isExportDeclaration(statement) && !statement.moduleSpecifier && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
          for (const element of statement.exportClause.elements) {
            const localName = element.propertyName?.text ?? element.name.text
            const exportedName = element.name.text
            const localConstantBinding = localConstantBindings[localName] || importedConstantBindings[localName]
            if (localConstantBinding) {
              exportedConstantBindings[exportedName] = localConstantBinding
            }
          }
        }

        if (ts.isBlock(statement) || ts.isModuleBlock(statement)) {
          for (const nestedStatement of statement.statements) {
            visitStatement(nestedStatement, false)
          }
        }
      }

      for (const statement of moduleSourceFile.statements) {
        visitStatement(statement, hasExportModifier(statement))
      }

      const analysis: ModuleConstantAnalysis = {
        constantBindingsByName: {
          ...importedConstantBindings,
          ...localConstantBindings,
        },
        exportedConstantBindingsByName: exportedConstantBindings,
        constants,
        issues,
      }

      moduleCache.set(normalizedPath, analysis)
      return analysis
    } finally {
      resolving.delete(normalizedPath)
    }
  }

  const currentAnalysis = analyzeModule(sourceFilePath, registrySourceFilePath, sourceFile.text, sourceFile)

  return currentAnalysis
}

function inferRegistryRoot(sourceFilePath: string, registrySourceFilePath: string): string | null {
  if (path.isAbsolute(registrySourceFilePath)) {
    return null
  }

  const absoluteSourcePath = path.resolve(sourceFilePath)
  const registryPath = path.normalize(registrySourceFilePath)
  const suffix = `${path.sep}${registryPath}`

  if (absoluteSourcePath.endsWith(suffix)) {
    return absoluteSourcePath.slice(0, absoluteSourcePath.length - suffix.length)
  }

  return null
}

function toRegistrySourceFilePath(filePath: string, registryRoot: string | null): string {
  if (!registryRoot) {
    return filePath
  }

  return normalizeRegistryPath(path.relative(registryRoot, filePath))
}

function normalizeRegistryPath(filePath: string): string {
  return filePath.replace(/\\/g, '/')
}

function resolveModuleSpecifier(containingFilePath: string, moduleSpecifier: string): string | null {
  if (!moduleSpecifier.startsWith('.')) {
    const tsconfigResolved = resolveModuleSpecifierByTsConfig(containingFilePath, moduleSpecifier)
    if (tsconfigResolved) {
      return tsconfigResolved
    }

    return null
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

function resolveModuleSpecifierByTsConfig(containingFilePath: string, moduleSpecifier: string): string | null {
  const projectRoot = findProjectRoot(path.dirname(containingFilePath))
  if (!projectRoot) {
    return null
  }

  const tsconfig = readProjectTsConfig(projectRoot)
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

function readProjectTsConfig(projectRoot: string): ts.ParsedCommandLine | null {
  const tsconfigPath = findTsConfigPath(projectRoot)
  if (!tsconfigPath) {
    return null
  }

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

function readSourceFile(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf-8')
  } catch {
    return null
  }
}

function isDirectFunctionCall(node: ts.Identifier): boolean {
  return Boolean(node.parent && ts.isCallExpression(node.parent) && node.parent.expression === node)
}

function buildServerFunctionReferenceIssue(
  node: ts.Identifier,
  sourceFile: ts.SourceFile,
  sourceFilePath: string
): FluxusFuncValidationIssue {
  const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
  return {
    filePath: sourceFilePath,
    line: pos.line + 1,
    column: pos.character + 1,
    functionName: node.text,
    reason: `server function reference \`${node.text}\` must be called directly`,
    suggestion: 'Call the server function directly inside `fluxusExec(...)` or another `fluxusFunc(...)`.'
  }
}

function hasExportModifier(node: ts.Node): boolean {
  return Boolean(ts.canHaveModifiers(node) && ts.getModifiers(node)?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword))
}
