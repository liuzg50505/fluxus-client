import * as ts from 'typescript'

const GLOBAL_IDENTIFIERS = new Set([
  'undefined', 'null', 'NaN', 'Infinity',
  'Object', 'Function', 'Array', 'String', 'Boolean', 'Number',
  'Math', 'Date', 'RegExp', 'Error', 'TypeError', 'ReferenceError',
  'JSON', 'Promise', 'Map', 'Set', 'WeakMap', 'WeakSet',
  'Symbol', 'Proxy', 'Reflect',
  'console', 'window', 'document', 'globalThis',
  'parseInt', 'parseFloat', 'isNaN', 'isFinite',
  'encodeURI', 'decodeURI', 'encodeURIComponent', 'decodeURIComponent',
  'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval',
  'fetch', 'Request', 'Response', 'Headers',
  'require', 'module', 'exports', '__dirname', '__filename',
  'push', 'pop', 'shift', 'unshift', 'slice', 'splice',
  'map', 'filter', 'reduce', 'forEach', 'find', 'findIndex',
  'includes', 'indexOf', 'lastIndexOf', 'some', 'every',
  'keys', 'values', 'entries', 'from', 'of',
  'join', 'split', 'replace', 'match', 'search', 'trim',
  'toLowerCase', 'toUpperCase', 'charAt', 'charCodeAt',
  'startsWith', 'endsWith', 'repeat', 'padStart', 'padEnd',
  'bind', 'call', 'apply',
  'hasOwnProperty', 'isPrototypeOf', 'toString', 'valueOf'
])

type ScopeFrame = {
  names: Set<string>
}

const callbackCaptureAnalysisCache = new WeakMap<ts.Node, CallbackCaptureAnalysis>()

export interface CapturedVariableReference {
  name: string
  node: ts.Identifier
}

export interface CallbackCaptureAnalysis {
  capturedVariableReferences: CapturedVariableReference[]
  thisAccesses: string[]
}

export function collectThisAccesses(callbackNode: ts.Node): string[] {
  return analyzeCallbackCaptures(callbackNode).thisAccesses
}

export function rewriteThisAccess(code: string): string {
  const sourceFile = ts.createSourceFile(
    'fluxus-this-rewrite.ts',
    code,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  )
  const transformer: ts.TransformerFactory<ts.SourceFile> = (context) => {
    const factory = context.factory

    function visit(node: ts.Node, rewriteOuterThis: boolean): ts.Node {
      if (isThisBindingBoundary(node)) {
        return ts.visitEachChild(node, child => visit(child, false), context)
      }

      if (rewriteOuterThis && ts.isPropertyAccessExpression(node) && isThisExpression(node.expression)) {
        return factory.createIdentifier(`__this_${node.name.text}`)
      }

      return ts.visitEachChild(node, child => visit(child, rewriteOuterThis), context)
    }

    return (rootNode) => ts.visitEachChild(rootNode, child => visit(child, true), context)
  }

  const result = ts.transform(sourceFile, [transformer])
  const printer = ts.createPrinter({
    newLine: ts.NewLineKind.LineFeed,
    removeComments: false
  })
  const transformed = printer.printFile(result.transformed[0])
  result.dispose()
  return transformed
}

export function collectCapturedVariablesFromCallback(callbackNode: ts.Node): string[] {
  return analyzeCallbackCaptures(callbackNode).capturedVariableReferences.map(reference => reference.name)
}

export function collectCapturedVariableReferencesFromCallback(callbackNode: ts.Node): CapturedVariableReference[] {
  return analyzeCallbackCaptures(callbackNode).capturedVariableReferences
}

export function analyzeCallbackCaptures(callbackNode: ts.Node): CallbackCaptureAnalysis {
  const cached = callbackCaptureAnalysisCache.get(callbackNode)
  if (cached) {
    return cached
  }

  const capturedVars = new Map<string, ts.Identifier>()
  const thisAccesses = new Set<string>()

  function visit(node: ts.Node, scopeStack: ScopeFrame[], collectOuterThis: boolean) {
    if (isScopeBoundary(node)) {
      const scope = createScopeFrame(node)
      const nextScopeStack = [...scopeStack, scope]
      const nextCollectOuterThis = collectOuterThis && (node === callbackNode || !isThisBindingBoundary(node))

      ts.forEachChild(node, child => visit(child, nextScopeStack, nextCollectOuterThis))
      return
    }

    if (ts.isPropertyAccessExpression(node)) {
      if (collectOuterThis && isThisExpression(node.expression)) {
        thisAccesses.add(node.name.text)
      }
    }

    if (ts.isIdentifier(node)) {
      const name = node.text

      if (isCapturedVariableReference(node) && !isDeclaredInScopeChain(name, scopeStack)) {
        if (!capturedVars.has(name)) {
          capturedVars.set(name, node)
        }
      }
    }

    ts.forEachChild(node, child => visit(child, scopeStack, collectOuterThis))
  }

  visit(callbackNode, [], true)
  const analysis = {
    capturedVariableReferences: Array.from(capturedVars.entries()).map(([name, node]) => ({ name, node })),
    thisAccesses: Array.from(thisAccesses)
  }

  callbackCaptureAnalysisCache.set(callbackNode, analysis)
  return analysis
}

function isCapturedVariableReference(node: ts.Identifier): boolean {
  if (isInTypePosition(node)) {
    return false
  }

  if (isDeclarationName(node)) {
    return false
  }

  const parent = node.parent
  if (parent && ts.isPropertyAccessExpression(parent) && parent.name === node) {
    return false
  }

  if (parent && ts.isPropertyAssignment(parent) && parent.name === node) {
    return false
  }

  if (parent && ts.isJsxAttribute(parent) && parent.name === node) {
    return false
  }

  if (parent && ts.isBindingElement(parent) && parent.propertyName === node) {
    return false
  }

  if (isGlobalIdentifier(node.text)) {
    return false
  }

  return true
}

function isScopeBoundary(node: ts.Node): boolean {
  return ts.isSourceFile(node)
    || ts.isBlock(node)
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

function isThisBindingBoundary(node: ts.Node): boolean {
  return ts.isFunctionDeclaration(node)
    || ts.isFunctionExpression(node)
    || ts.isMethodDeclaration(node)
    || ts.isConstructorDeclaration(node)
    || ts.isGetAccessorDeclaration(node)
    || ts.isSetAccessorDeclaration(node)
    || ts.isClassDeclaration(node)
    || ts.isClassExpression(node)
}

function isThisExpression(node: ts.Node): boolean {
  return node.kind === ts.SyntaxKind.ThisKeyword
}

function createScopeFrame(node: ts.Node): ScopeFrame {
  const names = new Set<string>()

  if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)
    || ts.isMethodDeclaration(node) || ts.isConstructorDeclaration(node)
    || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) {
    if (node.name && ts.isIdentifier(node.name)) {
      names.add(node.name.text)
    }

    for (const param of node.parameters) {
      collectBindingNames(param.name, names)
    }

    const body = getFunctionBody(node)
    if (body) {
      collectVarNamesInFunctionBody(body, names)
    }

    return { names }
  }

  if (ts.isCatchClause(node)) {
    collectBindingNames(node.variableDeclaration?.name, names)
    return { names }
  }

  if (ts.isForStatement(node)) {
    if (node.initializer && ts.isVariableDeclarationList(node.initializer) && isBlockScopedDeclarationList(node.initializer)) {
      for (const declaration of node.initializer.declarations) {
        collectBindingNames(declaration.name, names)
      }
    }
    return { names }
  }

  if (ts.isForInStatement(node) || ts.isForOfStatement(node)) {
    const initializer = node.initializer
    if (ts.isVariableDeclarationList(initializer) && isBlockScopedDeclarationList(initializer)) {
      for (const declaration of initializer.declarations) {
        collectBindingNames(declaration.name, names)
      }
    }
    return { names }
  }

  if (ts.isBlock(node) || ts.isSourceFile(node) || ts.isModuleBlock(node)) {
    collectBlockScopeNames(node, names)
    return { names }
  }

  return { names }
}

function collectBlockScopeNames(node: ts.Block | ts.SourceFile | ts.ModuleBlock, names: Set<string>) {
  function visit(child: ts.Node) {
    if (child !== node && isNestedScopeBoundaryInBlock(child)) {
      return
    }

    if (ts.isVariableStatement(child)) {
      const declarationList = child.declarationList
      if (isBlockScopedDeclarationList(declarationList)) {
        for (const declaration of declarationList.declarations) {
          collectBindingNames(declaration.name, names)
        }
      }
    } else if (ts.isFunctionDeclaration(child) && child.name) {
      names.add(child.name.text)
    } else if (ts.isClassDeclaration(child) && child.name) {
      names.add(child.name.text)
    } else if (ts.isEnumDeclaration(child)) {
      names.add(child.name.text)
    }

    ts.forEachChild(child, visit)
  }

  ts.forEachChild(node, visit)
}

function isNestedScopeBoundaryInBlock(node: ts.Node): boolean {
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

function collectVarNamesInFunctionBody(node: ts.Node, names: Set<string>) {
  function visit(child: ts.Node) {
    if (child !== node && isNestedFunctionBoundary(child)) {
      return
    }

    if (ts.isVariableStatement(child)) {
      const declarationList = child.declarationList
      if (isVarDeclarationList(declarationList)) {
        for (const declaration of declarationList.declarations) {
          collectBindingNames(declaration.name, names)
        }
      }
    }

    ts.forEachChild(child, visit)
  }

  visit(node)
}

function isNestedFunctionBoundary(node: ts.Node): boolean {
  return ts.isFunctionDeclaration(node)
    || ts.isFunctionExpression(node)
    || ts.isArrowFunction(node)
    || ts.isMethodDeclaration(node)
    || ts.isConstructorDeclaration(node)
    || ts.isGetAccessorDeclaration(node)
    || ts.isSetAccessorDeclaration(node)
}

function collectBindingNames(name: ts.BindingName | ts.Identifier | undefined, names: Set<string>) {
  if (!name) {
    return
  }

  if (ts.isIdentifier(name)) {
    names.add(name.text)
    return
  }

  for (const element of name.elements) {
    if (ts.isBindingElement(element)) {
      collectBindingNames(element.name, names)
    }
  }
}

function isVarDeclarationList(declarationList: ts.VariableDeclarationList): boolean {
  return (declarationList.flags & ts.NodeFlags.BlockScoped) === 0
}

function isBlockScopedDeclarationList(declarationList: ts.VariableDeclarationList): boolean {
  return (declarationList.flags & ts.NodeFlags.Let) !== 0 || (declarationList.flags & ts.NodeFlags.Const) !== 0
}

function getFunctionBody(node: ts.FunctionLikeDeclaration): ts.Node | undefined {
  if (ts.isArrowFunction(node)) {
    return node.body
  }

  return node.body
}

function isDeclaredInScopeChain(name: string, scopeStack: ScopeFrame[]): boolean {
  for (let index = scopeStack.length - 1; index >= 0; index--) {
    if (scopeStack[index].names.has(name)) {
      return true
    }
  }

  return false
}

function isDeclarationName(node: ts.Identifier): boolean {
  const parent = node.parent

  if (ts.isVariableDeclaration(parent) && parent.name === node) return true
  if (ts.isParameter(parent) && parent.name === node) return true
  if (ts.isBindingElement(parent) && parent.name === node) return true
  if ((ts.isFunctionDeclaration(parent) || ts.isFunctionExpression(parent) || ts.isClassDeclaration(parent) || ts.isEnumDeclaration(parent)) && parent.name === node) return true
  if (ts.isTypeParameterDeclaration(parent) && parent.name === node) return true
  if (ts.isImportClause(parent) && parent.name === node) return true
  if (ts.isImportSpecifier(parent) && (parent.name === node || parent.propertyName === node)) return true
  if (ts.isNamespaceImport(parent) && parent.name === node) return true
  if (ts.isCatchClause(parent) && parent.variableDeclaration?.name === node) return true
  if (ts.isPropertyDeclaration(parent) && parent.name === node) return true
  if (ts.isMethodDeclaration(parent) && parent.name === node) return true
  if (ts.isPropertySignature(parent) && parent.name === node) return true
  if (ts.isMethodSignature(parent) && parent.name === node) return true
  if (ts.isEnumMember(parent) && parent.name === node) return true
  if (ts.isNamespaceExport(parent) && parent.name === node) return true
  return false
}

function isInTypePosition(node: ts.Identifier): boolean {
  let current: ts.Node = node
  let parent = current.parent

  while (parent) {
    if (ts.isTypeReferenceNode(parent) && parent.typeName === current) {
      return true
    }

    if (ts.isTypeReferenceNode(parent) && parent.typeName === node) {
      return true
    }

    if (ts.isTypeReferenceNode(parent)) {
      if (parent.typeName === node || (ts.isQualifiedName(parent.typeName) && parent.typeName.right === node)) {
        return true
      }
    }

    if (ts.isPropertySignature(parent) && parent.type === current) {
      return true
    }

    if (ts.isVariableDeclaration(parent) && parent.type === current) {
      return true
    }

    if (ts.isParameter(parent) && parent.type === current) {
      return true
    }

    if ((ts.isFunctionDeclaration(parent) || ts.isArrowFunction(parent) || ts.isFunctionExpression(parent)) && parent.type === current) {
      return true
    }

    if (ts.isTypeAliasDeclaration(parent) || ts.isInterfaceDeclaration(parent)) {
      return true
    }

    current = parent
    parent = current.parent
  }

  return false
}

function isGlobalIdentifier(name: string): boolean {
  return GLOBAL_IDENTIFIERS.has(name)
}
