import * as ts from 'typescript'

export function extractFunctionBody(
  callbackNode: ts.Node,
  sourceFile: ts.SourceFile,
  functionRefs: Record<string, string> = {},
): string {
  let bodyNode: ts.Node | undefined

  if (ts.isArrowFunction(callbackNode)) {
    bodyNode = callbackNode.body
  } else if (ts.isFunctionExpression(callbackNode)) {
    bodyNode = callbackNode.body
  }

  if (!bodyNode) {
    return ''
  }

  const printableBodyNode = Object.keys(functionRefs).length > 0
    ? rewriteServerFunctionCalls(bodyNode, sourceFile, functionRefs)
    : bodyNode

  const printer = ts.createPrinter({
    newLine: ts.NewLineKind.LineFeed,
    removeComments: true
  })

  if (ts.isBlock(printableBodyNode)) {
    return printableBodyNode.statements
      .map(statement => printer.printNode(ts.EmitHint.Unspecified, statement, sourceFile))
      .join('\n')
  }

  const exprText = printer.printNode(ts.EmitHint.Expression, printableBodyNode, sourceFile)
  return `return ${exprText}`
}

function rewriteServerFunctionCalls(
  bodyNode: ts.Node,
  sourceFile: ts.SourceFile,
  functionRefs: Record<string, string>
): ts.Node {
  const transformer: ts.TransformerFactory<ts.Node> = (context) => {
    const factory = context.factory

    function visit(node: ts.Node): ts.Node {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        const targetFunctionId = functionRefs[node.expression.text]
        if (targetFunctionId) {
          return factory.updateCallExpression(
            node,
            factory.createIdentifier('__fluxusCallFunc__'),
            undefined,
            [
              factory.createStringLiteral(targetFunctionId),
              factory.createArrayLiteralExpression(node.arguments)
            ]
          )
        }
      }

      return ts.visitEachChild(node, visit, context)
    }

    return (rootNode) => ts.visitNode(rootNode, visit) ?? rootNode
  }

  const result = ts.transform(bodyNode, [transformer])
  const transformed = result.transformed[0]
  result.dispose()
  return transformed ?? bodyNode
}
