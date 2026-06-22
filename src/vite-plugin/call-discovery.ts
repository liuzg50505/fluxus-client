import * as ts from 'typescript'

export type DiscoveredCallKind = 'exec' | 'task' | 'func'

export interface DiscoveredCall {
  kind: DiscoveredCallKind
  node: ts.CallExpression
  callback: ts.ArrowFunction | ts.FunctionExpression
  sourceFile: string
}

export interface DiscoverFluxusCallsResult {
  sourceFile: ts.SourceFile
  calls: DiscoveredCall[]
}

export function discoverFluxusCalls(sourceCode: string, sourceFilePath: string): DiscoverFluxusCallsResult {
  const sourceFile = ts.createSourceFile(
    sourceFilePath,
    sourceCode,
    ts.ScriptTarget.Latest,
    true
  )

  const calls: DiscoveredCall[] = []

  function visit(node: ts.Node) {
    if (ts.isCallExpression(node)) {
      const expression = node.expression
      if (ts.isPropertyAccessExpression(expression)) {
        const callName = expression.name.text
        if (callName === 'fluxusExec' || callName === 'fluxusTask' || callName === 'fluxusFunc') {
          const callback = node.arguments[0]
          if (callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) {
            calls.push({
              kind: callName === 'fluxusExec' ? 'exec' : (callName === 'fluxusTask' ? 'task' : 'func'),
              node,
              callback,
              sourceFile: sourceFilePath
            })
          }
        }
      }
    }

    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  calls.sort((a, b) => a.node.getStart(sourceFile) - b.node.getStart(sourceFile))

  return { sourceFile, calls }
}
