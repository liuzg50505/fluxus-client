export { extractAnalysisSource, extractVueScriptBlock, getAnalysisSourceFilePath } from './vue-source.js'
export { analyzeFluxusSourceFile } from './source-analyzer.js'
export {
  collectFluxusCallInfo,
  type FluxusAnalysisOptions,
  type FluxusCallInfo,
  type FluxusConstantInfo,
  type FluxusConstantIssue
} from './call-collector.js'
export {
  transformAnalyzedFluxusExecCalls,
  transformFluxusExecCalls,
  type FluxusSourceAnalysis,
  type TransformResult
} from './transformer.js'
