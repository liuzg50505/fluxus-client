import * as ts from 'typescript'

export type UnsupportedCaptureCategory =
  | 'function'
  | 'vue-reactive'
  | 'symbol'
  | 'bigint'
  | 'non-serializable'

export interface UnsupportedCaptureIssue {
  filePath: string
  line: number
  column: number
  varName: string
  typeName: string
  category: UnsupportedCaptureCategory
  reason: string
  suggestion: string
}

export interface CaptureRiskContext {
  declarationsByName: Map<string, ts.Node[]>
  vueReactiveLocalNames: Set<string>
  vueNamespaceNames: Set<string>
}

export type CaptureSyntaxContext = CaptureRiskContext

export interface CaptureTypeContext {
  checker: ts.TypeChecker
  sourceFile: ts.SourceFile
}

export class FluxusCaptureValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FluxusCaptureValidationError'
  }
}

const VUE_REACTIVE_APIS = new Set([
  'ref',
  'computed',
  'reactive',
  'readonly',
  'shallowRef',
  'shallowReactive',
  'shallowReadonly',
  'customRef'
])

export function buildCaptureRiskContext(sourceFile: ts.SourceFile): CaptureRiskContext {
  const declarationsByName = new Map<string, ts.Node[]>()
  const vueReactiveLocalNames = new Set<string>()
  const vueNamespaceNames = new Set<string>()

  const addDeclaration = (name: string, node: ts.Node) => {
    const list = declarationsByName.get(name)
    if (list) {
      list.push(node)
      return
    }

    declarationsByName.set(name, [node])
  }

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text === 'vue') {
      const clause = node.importClause
      if (clause) {
        const namedBindings = clause.namedBindings
        if (namedBindings && ts.isNamespaceImport(namedBindings)) {
          vueNamespaceNames.add(namedBindings.name.text)
        }

        if (namedBindings && ts.isNamedImports(namedBindings)) {
          for (const element of namedBindings.elements) {
            const localName = element.name.text
            const importedName = element.propertyName?.text ?? element.name.text
            if (VUE_REACTIVE_APIS.has(importedName)) {
              vueReactiveLocalNames.add(localName)
            }
          }
        }
      }
    }

    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      addDeclaration(node.name.text, node)
    } else if (ts.isFunctionDeclaration(node) && node.name) {
      addDeclaration(node.name.text, node)
    } else if (ts.isParameter(node) && ts.isIdentifier(node.name)) {
      addDeclaration(node.name.text, node)
    } else if (ts.isImportDeclaration(node)) {
      const clause = node.importClause
      if (clause?.name) {
        addDeclaration(clause.name.text, clause.name)
      }

      const namedBindings = clause?.namedBindings
      if (namedBindings && ts.isNamespaceImport(namedBindings)) {
        addDeclaration(namedBindings.name.text, namedBindings.name)
      }

      if (namedBindings && ts.isNamedImports(namedBindings)) {
        for (const element of namedBindings.elements) {
          addDeclaration(element.name.text, element)
        }
      }
    }

    ts.forEachChild(node, visit)
  }

  visit(sourceFile)

  return {
    declarationsByName,
    vueReactiveLocalNames,
    vueNamespaceNames
  }
}

export function validateCapturedVariables(
  capturedVariableReferences: Array<{ name: string; node: ts.Identifier }>,
  capturedVars: string[],
  sourceFile: ts.SourceFile,
  sourceFilePath: string,
  captureSyntaxContext: CaptureSyntaxContext | null,
  captureTypeContext: CaptureTypeContext | null,
  buildMode: boolean
): UnsupportedCaptureIssue[] {
  const referenceByName = new Map(capturedVariableReferences.map(reference => [reference.name, reference] as const))
  const issues: UnsupportedCaptureIssue[] = []

  for (const varName of capturedVars) {
    const reference = referenceByName.get(varName)
    if (!reference) {
      continue
    }

    const issue = classifyCapturedValueBySyntax(reference.node, captureSyntaxContext, sourceFile, sourceFilePath, varName)
      ?? classifyCapturedValueByType(reference.node, captureTypeContext, sourceFile, sourceFilePath, varName)
    if (!issue) {
      continue
    }

    issues.push(issue)
  }

  if (issues.length > 0 && !buildMode) {
    throw new FluxusCaptureValidationError(formatUnsupportedCaptureIssues(issues))
  }

  return issues
}

export function formatUnsupportedCaptureIssues(issues: UnsupportedCaptureIssue[]): string {
  const grouped = new Map<string, UnsupportedCaptureIssue[]>()

  for (const issue of issues) {
    const bucket = grouped.get(issue.filePath) ?? []
    bucket.push(issue)
    grouped.set(issue.filePath, bucket)
  }

  const fileCount = grouped.size
  const issueCount = issues.length
  const categoryCounts = new Map<UnsupportedCaptureCategory, number>()
  for (const issue of issues) {
    categoryCounts.set(issue.category, (categoryCounts.get(issue.category) ?? 0) + 1)
  }

  const header = [
    '[fluxus-exec] error FLX1001: unsupported captured variables found during build',
    `Found ${issueCount} issue${issueCount === 1 ? '' : 's'} in ${fileCount} file${fileCount === 1 ? '' : 's'}.`,
    `Categories: ${Array.from(categoryCounts.entries()).map(([category, count]) => `${category}=${count}`).join(', ')}`,
    'Only capture plain JSON-safe values. Vue ref/reactive/computed values must be unwrapped before calling `fluxusExec`.'
  ]

  const lines: string[] = [...header, '']

  for (const [filePath, fileIssues] of Array.from(grouped.entries()).sort(([left], [right]) => left.localeCompare(right))) {
    lines.push(`${filePath}:`)
    for (const issue of fileIssues.sort((left, right) => left.line - right.line || left.column - right.column || left.varName.localeCompare(right.varName))) {
      lines.push(`  ${issue.line}:${issue.column}  error FLX1001 [${issue.category}] ${issue.reason}`)
      lines.push(`    captured: \`${issue.varName}\` (${issue.typeName})`)
      lines.push(`    help: ${issue.suggestion}`)
    }
  }

  return lines.join('\n')
}

function classifyCapturedValueBySyntax(
  referenceNode: ts.Identifier,
  captureSyntaxContext: CaptureSyntaxContext | null,
  sourceFile: ts.SourceFile,
  sourceFilePath: string,
  varName: string
): UnsupportedCaptureIssue | null {
  if (!captureSyntaxContext) {
    return null
  }

  const declarations = captureSyntaxContext.declarationsByName.get(varName)
  if (!declarations?.length) {
    return null
  }

  for (const declaration of declarations) {
    if (isFunctionLikeDeclaration(declaration)) {
      return buildUnsupportedCaptureIssueByTypeName(
        referenceNode,
        sourceFile,
        sourceFilePath,
        varName,
        'function',
        'function values cannot be captured',
        'Move the function logic outside `fluxusExec`, or pass a plain value instead.',
        'function'
      )
    }

    if (!ts.isVariableDeclaration(declaration)) {
      continue
    }

    if (declaration.initializer) {
      const initializer = declaration.initializer

      if (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)) {
        return buildUnsupportedCaptureIssueByTypeName(
          referenceNode,
          sourceFile,
          sourceFilePath,
          varName,
          'function',
          'function values cannot be captured',
          'Move the function logic outside `fluxusExec`, or pass a plain value instead.',
          'function'
        )
      }

      if (ts.isCallExpression(initializer)) {
        if (isPotentialVueReactiveCall(initializer.expression, captureSyntaxContext)) {
          const apiName = getSimpleCallExpressionName(initializer.expression) || 'reactive'
          const vueReactiveCapture = createVueReactiveCapture(apiName)
          return buildUnsupportedCaptureIssueByTypeName(
            referenceNode,
            sourceFile,
            sourceFilePath,
            varName,
            'vue-reactive',
            vueReactiveCapture.reason,
            vueReactiveCapture.suggestion,
            'Vue reactive'
          )
        }

        const calleeName = getSimpleCallExpressionName(initializer.expression)
        if (calleeName === 'Symbol') {
          return buildUnsupportedCaptureIssueByTypeName(
            referenceNode,
            sourceFile,
            sourceFilePath,
            varName,
            'symbol',
            'Symbol values are not JSON-serializable',
            'Convert the symbol to a string before calling `fluxusExec`.',
            'symbol'
          )
        }

        if (calleeName === 'BigInt') {
          return buildUnsupportedCaptureIssueByTypeName(
            referenceNode,
            sourceFile,
            sourceFilePath,
            varName,
            'bigint',
            'BigInt values are not JSON-serializable',
            'Convert the value to a string or number before calling `fluxusExec`.',
            'bigint'
          )
        }
      }

      if (ts.isBigIntLiteral(initializer)) {
        return buildUnsupportedCaptureIssueByTypeName(
          referenceNode,
          sourceFile,
          sourceFilePath,
          varName,
          'bigint',
          'BigInt values are not JSON-serializable',
          'Convert the value to a string or number before calling `fluxusExec`.',
          'bigint'
        )
      }
    }

    if (declaration.type) {
      const typeText = declaration.type.getText(sourceFile)
      if (/\b(?:Ref|ComputedRef|ShallowRef|WritableComputedRef|UnwrapNestedRefs)\b/.test(typeText)) {
        return buildUnsupportedCaptureIssueByTypeName(
          referenceNode,
          sourceFile,
          sourceFilePath,
          varName,
          'vue-reactive',
          'Vue reactive value cannot be captured directly',
          'Extract a plain value before calling `fluxusExec`, for example `const plainValue = value.value`.',
          typeText
        )
      }

      if (/\bsymbol\b/i.test(typeText)) {
        return buildUnsupportedCaptureIssueByTypeName(
          referenceNode,
          sourceFile,
          sourceFilePath,
          varName,
          'symbol',
          'Symbol values are not JSON-serializable',
          'Convert the symbol to a string before calling `fluxusExec`.',
          'symbol'
        )
      }

      if (/\bbigint\b/i.test(typeText)) {
        return buildUnsupportedCaptureIssueByTypeName(
          referenceNode,
          sourceFile,
          sourceFilePath,
          varName,
          'bigint',
          'BigInt values are not JSON-serializable',
          'Convert the value to a string or number before calling `fluxusExec`.',
          'bigint'
        )
      }
    }
  }

  return null
}

function classifyCapturedValueByType(
  referenceNode: ts.Identifier,
  captureTypeContext: CaptureTypeContext | null,
  fallbackSourceFile: ts.SourceFile,
  sourceFilePath: string,
  varName: string
): UnsupportedCaptureIssue | null {
  if (!captureTypeContext) {
    return null
  }

  const checker = captureTypeContext.checker
  const typedReferenceNode = findNodeAtPosition(
    captureTypeContext.sourceFile,
    referenceNode.getStart(fallbackSourceFile),
    ts.isIdentifier
  )
  if (!typedReferenceNode) {
    return null
  }

  const type = checker.getTypeAtLocation(typedReferenceNode)
  const serializability = classifyJsonSerializability(type, checker)
  if (!serializability) {
    return null
  }

  return buildUnsupportedCaptureIssueByTypeName(
    referenceNode,
    fallbackSourceFile,
    sourceFilePath,
    varName,
    serializability.category,
    serializability.reason,
    serializability.suggestion,
    checker.typeToString(type)
  )
}

function classifyJsonSerializability(
  type: ts.Type,
  checker: ts.TypeChecker,
  seen = new Set<ts.Type>()
): Pick<UnsupportedCaptureIssue, 'category' | 'reason' | 'suggestion'> | null {
  if (seen.has(type)) {
    return null
  }
  seen.add(type)

  if (type.isUnion()) {
    for (const subtype of type.types) {
      const issue = classifyJsonSerializability(subtype, checker, seen)
      if (issue) {
        return issue
      }
    }
    return null
  }

  if (type.flags & ts.TypeFlags.Any || type.flags & ts.TypeFlags.Unknown || type.flags & ts.TypeFlags.Never) {
    return null
  }

  if (type.flags & ts.TypeFlags.BigIntLike) {
    return {
      category: 'bigint',
      reason: 'BigInt values are not JSON-serializable',
      suggestion: 'Convert the value to a string or number before calling `fluxusExec`.'
    }
  }

  if (type.flags & ts.TypeFlags.ESSymbolLike) {
    return {
      category: 'symbol',
      reason: 'Symbol values are not JSON-serializable',
      suggestion: 'Convert the symbol to a string before calling `fluxusExec`.'
    }
  }

  if (checker.getSignaturesOfType(type, ts.SignatureKind.Call).length > 0) {
    return {
      category: 'function',
      reason: 'function values cannot be captured',
      suggestion: 'Move the function logic outside `fluxusExec`, or pass a plain value instead.'
    }
  }

  if (isKnownNonJsonObjectType(type, checker)) {
    return {
      category: 'non-serializable',
      reason: 'captured value is not a plain JSON-serializable value',
      suggestion: 'Extract a plain string/number/boolean/null/array/object value before calling `fluxusExec`.'
    }
  }

  return null
}

function isKnownNonJsonObjectType(type: ts.Type, checker: ts.TypeChecker): boolean {
  const symbolName = type.getSymbol()?.getName()
  if (symbolName && NON_JSON_OBJECT_TYPE_NAMES.has(symbolName)) {
    return true
  }

  const baseTypeNames = type.getBaseTypes()?.map(baseType => baseType.getSymbol()?.getName()).filter(Boolean) ?? []
  if (baseTypeNames.some(name => name && NON_JSON_OBJECT_TYPE_NAMES.has(name))) {
    return true
  }

  const typeText = checker.typeToString(type)
  return /\b(?:Date|RegExp|Error|Map|Set|WeakMap|WeakSet|Promise|ArrayBuffer|Blob|File|FormData|URL|URLSearchParams|Response|Request|Headers)\b/.test(typeText)
}

const NON_JSON_OBJECT_TYPE_NAMES = new Set([
  'Date',
  'RegExp',
  'Error',
  'Map',
  'Set',
  'WeakMap',
  'WeakSet',
  'Promise',
  'ArrayBuffer',
  'Blob',
  'File',
  'FormData',
  'URL',
  'URLSearchParams',
  'Response',
  'Request',
  'Headers'
])

function findNodeAtPosition<T extends ts.Node>(
  root: ts.Node,
  position: number,
  predicate: (node: ts.Node) => node is T
): T | null {
  let found: T | null = null

  function visit(node: ts.Node) {
    if (position < node.getFullStart() || position > node.getEnd()) {
      return
    }

    if (predicate(node) && node.getStart() === position) {
      found = node
      return
    }

    ts.forEachChild(node, visit)
  }

  visit(root)
  return found
}

function createVueReactiveCapture(apiName: string): { reason: string; suggestion: string } {
  const isRefLike = apiName === 'ref'
    || apiName === 'computed'
    || apiName === 'shallowRef'
    || apiName === 'customRef'

  if (isRefLike) {
    return {
      reason: `Vue ${apiName} value cannot be captured directly`,
      suggestion: 'Extract `.value` into a plain variable before calling `fluxusExec`.'
    }
  }

  return {
    reason: `Vue ${apiName} value cannot be captured directly`,
    suggestion: 'Extract the plain fields you need before calling `fluxusExec`; reactive proxies should not be passed across the boundary.'
  }
}

function isPotentialVueReactiveCall(expression: ts.Expression, captureSyntaxContext: CaptureSyntaxContext): boolean {
  const calleeName = getSimpleCallExpressionName(expression)
  if (calleeName && (VUE_REACTIVE_APIS.has(calleeName) || captureSyntaxContext.vueReactiveLocalNames.has(calleeName))) {
    return true
  }

  if (ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.expression)) {
    return captureSyntaxContext.vueNamespaceNames.has(expression.expression.text)
      && VUE_REACTIVE_APIS.has(expression.name.text)
  }

  return false
}

function getSimpleCallExpressionName(expression: ts.Expression): string | null {
  if (ts.isIdentifier(expression)) {
    return expression.text
  }

  if (ts.isPropertyAccessExpression(expression)) {
    return expression.name.text
  }

  return null
}

function isFunctionLikeDeclaration(node: ts.Node): boolean {
  return ts.isFunctionDeclaration(node)
    || ts.isFunctionExpression(node)
    || ts.isArrowFunction(node)
    || ts.isMethodDeclaration(node)
    || ts.isConstructorDeclaration(node)
    || ts.isGetAccessorDeclaration(node)
    || ts.isSetAccessorDeclaration(node)
}

function buildUnsupportedCaptureIssueByTypeName(
  referenceNode: ts.Identifier,
  sourceFile: ts.SourceFile,
  sourceFilePath: string,
  varName: string,
  category: UnsupportedCaptureCategory,
  reason: string,
  suggestion: string,
  typeName: string
): UnsupportedCaptureIssue {
  const pos = sourceFile.getLineAndCharacterOfPosition(referenceNode.getStart(sourceFile))
  return {
    filePath: sourceFilePath,
    line: pos.line + 1,
    column: pos.character + 1,
    varName,
    typeName,
    category,
    reason,
    suggestion
  }
}
