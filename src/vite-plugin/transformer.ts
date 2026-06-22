import * as ts from 'typescript'
import {
  type FluxusAnalysisOptions,
  type FluxusCallInfo,
  type FluxusConstantInfo,
  type FluxusConstantIssue
} from './call-collector.js'
import { analyzeFluxusSourceFile } from './source-analyzer.js'
import { isFluxusConstantCall } from './fluxus-constant-utils.js'

export interface FluxusSourceAnalysis {
  sourceFile: ts.SourceFile
  calls: FluxusCallInfo[]
  constants: FluxusConstantInfo[]
  constantIssues: FluxusConstantIssue[]
}

export interface TransformResult {
  code: string
  changed: boolean
  functionCount: number
  functionIds?: string[]
  capturedVars?: string[]
  constants?: Array<{
    constantKey: string
    constantVersion: string
    value: unknown
    sourceFile: string
    declaredName: string
  }>
  constantIssues?: Array<{
    filePath: string
    line: number
    column: number
    constantName: string
    reason: string
    suggestion: string
  }>
  calls: FluxusCallInfo[]
}

export function transformFluxusExecCalls(
  sourceCode: string,
  analysisSourceFilePath: string,
  sourceFilePath: string,
  options: FluxusAnalysisOptions,
  registrySourceFilePath: string = sourceFilePath
): TransformResult {
  const collected = analyzeFluxusSourceFile(
    sourceCode,
    analysisSourceFilePath,
    sourceFilePath,
    options,
    registrySourceFilePath
  )
  return transformAnalyzedFluxusExecCalls(sourceCode, collected)
}

export function transformAnalyzedFluxusExecCalls(
  sourceCode: string,
  collected: FluxusSourceAnalysis
): TransformResult {
  const sourceFile = collected.sourceFile
  const callInfos = collected.calls
  const functionCount = callInfos.length
  let changed = false

  if (callInfos.length === 0) {
    return {
      code: sourceCode,
      changed: false,
      functionCount: 0,
      functionIds: [],
      constants: collected.constants,
      constantIssues: collected.constantIssues,
      calls: [],
    }
  }

  const callInfoByNode = new Map<ts.CallExpression, FluxusCallInfo>()
  for (const callInfo of callInfos) {
    callInfoByNode.set(callInfo.node, callInfo)
  }

  const transformer: ts.TransformerFactory<ts.SourceFile> = (context) => {
    const factory = context.factory

    return (rootNode) => {
      function visit(node: ts.Node): ts.Node {
        if (ts.isVariableStatement(node) && (node.declarationList.flags & ts.NodeFlags.Const)) {
          const remainingDeclarations = node.declarationList.declarations.filter((declaration) => {
            return !isFluxusConstantDeclaration(declaration)
          })

          if (remainingDeclarations.length !== node.declarationList.declarations.length) {
            changed = true

            if (remainingDeclarations.length === 0) {
              return undefined as unknown as ts.Node
            }

            const updatedDeclarationList = factory.updateVariableDeclarationList(
              node.declarationList,
              remainingDeclarations
            )

            return factory.updateVariableStatement(
              node,
              node.modifiers,
              updatedDeclarationList
            )
          }
        }

        if (ts.isCallExpression(node)) {
          const expression = node.expression

          if (ts.isPropertyAccessExpression(expression)) {
            const callInfo = callInfoByNode.get(node)
            if (callInfo) {
              changed = true

              if (callInfo.kind === 'exec') {
                const properties: ts.ObjectLiteralElementLike[] = []

                callInfo.capturedVars.forEach(varName => {
                  properties.push(createCapturedVarProperty(varName, factory))
                })

                const capturedVarsObject = factory.createObjectLiteralExpression(properties)
                const newExpression = factory.updatePropertyAccessExpression(
                  expression,
                  expression.expression,
                  factory.createIdentifier('__fluxusExec__')
                )
                const newArgs: ts.Expression[] = [
                  factory.createStringLiteral(callInfo.functionId),
                  capturedVarsObject
                ]

                return factory.updateCallExpression(
                  node,
                  newExpression,
                  undefined,
                  factory.createNodeArray(newArgs)
                )
              }

              if (callInfo.kind === 'func') {
                const newExpression = factory.updatePropertyAccessExpression(
                  expression,
                  expression.expression,
                  factory.createIdentifier('__fluxusFunc__')
                )
                const newArgs: ts.Expression[] = [
                  factory.createStringLiteral(callInfo.functionId)
                ]

                return factory.updateCallExpression(
                  node,
                  newExpression,
                  undefined,
                  factory.createNodeArray(newArgs)
                )
              }

              if (callInfo.kind === 'task') {
                const properties: ts.ObjectLiteralElementLike[] = []

                callInfo.capturedVars.forEach(varName => {
                  properties.push(createCapturedVarProperty(varName, factory))
                })

                const capturedVarsObject = factory.createObjectLiteralExpression(properties)
                const newExpression = factory.updatePropertyAccessExpression(
                  expression,
                  expression.expression,
                  factory.createIdentifier('__fluxusTask__')
                )
                const newArgs: ts.Expression[] = [
                  factory.createStringLiteral(callInfo.functionId),
                  capturedVarsObject
                ]

                return factory.updateCallExpression(
                  node,
                  newExpression,
                  undefined,
                  factory.createNodeArray(newArgs)
                )
              }
            }
          }
        }

        return ts.visitEachChild(node, visit, context)
      }

      return ts.visitEachChild(rootNode, visit, context)
    }
  }

  const result = ts.transform(sourceFile, [transformer])
  const printer = ts.createPrinter()
  const transformed = printer.printFile(result.transformed[0])

  const allCapturedVars = [...new Set(callInfos.flatMap(c => c.capturedVars))]
  const functionIds = callInfos.map(callInfo => callInfo.functionId)

  return {
    code: transformed,
    changed,
    functionCount,
    functionIds,
    capturedVars: allCapturedVars,
    constants: collected.constants,
    constantIssues: collected.constantIssues,
    calls: callInfos
  }
}

function isFluxusConstantDeclaration(declaration: ts.VariableDeclaration): boolean {
  if (!ts.isIdentifier(declaration.name)) {
    return false
  }

  const initializer = declaration.initializer
  if (!initializer || !ts.isCallExpression(initializer)) {
    return false
  }

  return isFluxusConstantCall(initializer)
}

function createCapturedVarProperty(
  varName: string,
  factory: ts.NodeFactory
): ts.ObjectLiteralElementLike {
  if (!varName.startsWith('__this_')) {
    return factory.createShorthandPropertyAssignment(
      factory.createIdentifier(varName)
    )
  }

  const propertyName = varName.slice('__this_'.length)
  return factory.createPropertyAssignment(
    factory.createIdentifier(varName),
    factory.createPropertyAccessExpression(
      factory.createThis(),
      factory.createIdentifier(propertyName)
    )
  )
}
