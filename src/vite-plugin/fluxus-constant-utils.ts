import * as ts from 'typescript'

export function isFluxusConstantCall(call: ts.CallExpression): boolean {
  return ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === 'fluxusConstant'
}
