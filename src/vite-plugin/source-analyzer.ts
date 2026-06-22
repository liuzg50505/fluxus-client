import {
  collectFluxusCallInfo,
  type FluxusAnalysisOptions
} from './call-collector.js'

export function analyzeFluxusSourceFile(
  sourceCode: string,
  analysisSourceFilePath: string,
  sourceFilePath: string,
  options: FluxusAnalysisOptions,
  registrySourceFilePath: string = sourceFilePath
) {
  return collectFluxusCallInfo(
    sourceCode,
    analysisSourceFilePath,
    sourceFilePath,
    options,
    registrySourceFilePath
  )
}
