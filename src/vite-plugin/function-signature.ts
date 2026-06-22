import * as crypto from 'node:crypto'
import * as ts from 'typescript'

export function normalizeFunctionCode(code: string): string {
  return code.replace(/'([^'\\]*(\\.[^'\\]*)*)'/g, '"$1"')
}

export function canonicalizeFunctionCode(code: string): string {
  const sourceFile = ts.createSourceFile(
    'fluxus-function-signature.ts',
    code,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  )

  if ((sourceFile as { parseDiagnostics?: ts.Diagnostic[] }).parseDiagnostics?.length) {
    return normalizeFunctionCode(code).trim()
  }

  const printer = ts.createPrinter({
    newLine: ts.NewLineKind.LineFeed,
    removeComments: true
  })

  return tokenizeCanonicalCode(printer.printFile(sourceFile))
}

function tokenizeCanonicalCode(code: string): string {
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    true,
    ts.LanguageVariant.Standard,
    code
  )
  const tokens: string[] = []

  let token = scanner.scan()
  while (token !== ts.SyntaxKind.EndOfFileToken) {
    tokens.push(formatCanonicalToken(scanner, token))
    token = scanner.scan()
  }

  return removeTrailingCommaTokens(tokens).join('|')
}

function formatCanonicalToken(scanner: ts.Scanner, token: ts.SyntaxKind): string {
  if (token === ts.SyntaxKind.StringLiteral) {
    return `${token}:${JSON.stringify(scanner.getTokenValue())}`
  }

  return `${token}:${scanner.getTokenText()}`
}

function removeTrailingCommaTokens(tokens: string[]): string[] {
  return tokens.filter((token, index) => {
    if (!token.startsWith(`${ts.SyntaxKind.CommaToken}:`)) {
      return true
    }

    const nextToken = tokens[index + 1]
    return !nextToken
      || (
        !nextToken.startsWith(`${ts.SyntaxKind.CloseBraceToken}:`)
        && !nextToken.startsWith(`${ts.SyntaxKind.CloseBracketToken}:`)
        && !nextToken.startsWith(`${ts.SyntaxKind.CloseParenToken}:`)
      )
  })
}

export function generateStableFunctionId(
  code: string,
  capturedVars: string[],
  params: string[] = [],
  kind = 'exec',
  namespace = ''
): string {
  const normalizedCode = canonicalizeFunctionCode(code)
  const sortedCapturedVars = [...capturedVars].sort((a, b) => a.localeCompare(b))
  const suffix = kind === 'exec' && params.length === 0
    ? ''
    : `|kind:${kind}|params:${params.join(',')}`
  const normalizedNamespace = namespace.trim()
  const namespacePrefix = normalizedNamespace ? `ns:${normalizedNamespace}|` : ''
  const content = `${namespacePrefix}${normalizedCode}|${sortedCapturedVars.join(',')}${suffix}`
  const hash = crypto.createHash('sha256').update(content).digest('hex')
  return 'fn_' + hash
}
