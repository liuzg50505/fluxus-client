import { normalizePath } from 'vite'

export function extractAnalysisSource(filePath: string, sourceCode: string): string | null {
  const normalizedPath = normalizePath(filePath)
  return normalizedPath.endsWith('.vue')
    ? extractVueScriptContent(sourceCode)
    : sourceCode
}

export function getAnalysisSourceFilePath(sourceFilePath: string): string {
  if (/\.vue$/i.test(sourceFilePath)) {
    return sourceFilePath.replace(/\.vue$/i, '.ts')
  }

  return sourceFilePath
}

export function extractVueScriptBlock(sourceCode: string): {
  originalTag: string
  scriptContent: string
  closingTag: string
} | null {
  const scriptRegex = /(<script[^>]*>)([\s\S]*?)(<\/script>)/i
  const scriptMatch = sourceCode.match(scriptRegex)

  if (!scriptMatch) {
    return null
  }

  return {
    originalTag: scriptMatch[1],
    scriptContent: scriptMatch[2],
    closingTag: scriptMatch[3]
  }
}

function extractVueScriptContent(sourceCode: string): string | null {
  return extractVueScriptBlock(sourceCode)?.scriptContent ?? null
}

