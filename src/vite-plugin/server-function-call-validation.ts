import * as ts from 'typescript'
import type { FluxusFunctionRefMap } from './fluxus-function-resolver.js'

export interface ServerFunctionCallIssue {
  filePath: string
  line: number
  column: number
  functionName: string
  reason: string
  suggestion: string
}

export class FluxusServerFunctionCallValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FluxusServerFunctionCallValidationError'
  }
}

export function validateServerFunctionCallSites(
  sourceFile: ts.SourceFile,
  sourceFilePath: string,
  localFunctionRefs: FluxusFunctionRefMap,
  buildMode: boolean
): ServerFunctionCallIssue[] {
  const serverFunctionNames = new Set(Object.keys(localFunctionRefs))
  const issues: ServerFunctionCallIssue[] = []

  function visit(node: ts.Node, insideServerCallback: boolean) {
    if (ts.isCallExpression(node)) {
      if (isFluxusServerCallbackCall(node)) {
        const callback = node.arguments[0]
        if (callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) {
          visit(callback.body, true)
        }
        return
      }

      if (isInlineFluxusFuncInvocation(node.expression)) {
        issues.push(buildInlineFluxusFuncInvocationIssue(node.expression, sourceFile, sourceFilePath))
      }

      if (ts.isIdentifier(node.expression) && serverFunctionNames.has(node.expression.text) && !insideServerCallback) {
        issues.push(buildServerFunctionCallIssue(node.expression, sourceFile, sourceFilePath))
      }
    }

    ts.forEachChild(node, child => visit(child, insideServerCallback))
  }

  visit(sourceFile, false)

  if (issues.length > 0 && !buildMode) {
    throw new FluxusServerFunctionCallValidationError(formatServerFunctionCallIssues(issues))
  }

  return issues
}

function isFluxusServerCallbackCall(node: ts.CallExpression): boolean {
  const expression = node.expression
  return ts.isPropertyAccessExpression(expression)
    && (expression.name.text === 'fluxusExec' || expression.name.text === 'fluxusFunc')
}

function isInlineFluxusFuncInvocation(node: ts.Expression): node is ts.CallExpression {
  if (!ts.isCallExpression(node)) {
    return false
  }

  const callee = node.expression
  if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== 'fluxusFunc') {
    return false
  }

  const callback = node.arguments[0]
  return Boolean(callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)))
}

function buildServerFunctionCallIssue(
  node: ts.Identifier,
  sourceFile: ts.SourceFile,
  sourceFilePath: string
): ServerFunctionCallIssue {
  const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
  return {
    filePath: sourceFilePath,
    line: pos.line + 1,
    column: pos.character + 1,
    functionName: node.text,
    reason: `server function \`${node.text}\` cannot be called directly from client code`,
    suggestion: 'Call it inside `fluxusExec(...)` or another `fluxusFunc(...)`.'
  }
}

function buildInlineFluxusFuncInvocationIssue(
  node: ts.CallExpression,
  sourceFile: ts.SourceFile,
  sourceFilePath: string
): ServerFunctionCallIssue {
  const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
  return {
    filePath: sourceFilePath,
    line: pos.line + 1,
    column: pos.character + 1,
    functionName: 'fluxusFunc',
    reason: 'fluxusFunc declarations cannot be called directly from client code',
    suggestion: 'Assign the fluxusFunc to a variable first, then call it inside `fluxusExec(...)` or another `fluxusFunc(...)`.'
  }
}

export function formatServerFunctionCallIssues(issues: ServerFunctionCallIssue[]): string {
  const grouped = new Map<string, ServerFunctionCallIssue[]>()

  for (const issue of issues) {
    const bucket = grouped.get(issue.filePath) ?? []
    bucket.push(issue)
    grouped.set(issue.filePath, bucket)
  }

  const fileCount = grouped.size
  const issueCount = issues.length
  const lines = [
    '[fluxus-exec] error FLX1002: invalid fluxusFunc client calls found during build',
    `Found ${issueCount} issue${issueCount === 1 ? '' : 's'} in ${fileCount} file${fileCount === 1 ? '' : 's'}.`,
    '`fluxusFunc` declares server-only reusable functions. They can only be called inside `fluxusExec(...)` or another `fluxusFunc(...)`.',
    ''
  ]

  for (const [filePath, fileIssues] of Array.from(grouped.entries()).sort(([left], [right]) => left.localeCompare(right))) {
    lines.push(`${filePath}:`)
    for (const issue of fileIssues.sort((left, right) => left.line - right.line || left.column - right.column || left.functionName.localeCompare(right.functionName))) {
      lines.push(`  ${issue.line}:${issue.column}  error FLX1002 ${issue.reason}`)
      lines.push(`    help: ${issue.suggestion}`)
    }
  }

  return lines.join('\n')
}
