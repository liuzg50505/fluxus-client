/**
 * fluxus-client 主入口（浏览器端）
 * 注意：Vite 插件需要从 @fluxus/client/vite-plugin 导入
 */
export { type FluxusDb } from './core/fluxusdb_client'

export { setFluxusJWTToken } from './core/fluxus_web.js'

export { initializeFluxus } from './core/fluxus_web.js'
export { registerFluxusRequestInterceptor } from './core/fluxus_web.js'
// 导出核心功能
export { FluxusExec } from './core/fluxus_exec.js'
export { FluxusTaskRunner } from './core/fluxus_task_runner.js'
export { CachedFluxusExec } from './core/cached_fluxus_exec.js'
export { createCachedFluxusExec } from './core/cached_fluxus_exec.js'
export { createDefaultFluxusCacheStore } from './core/cached_fluxus_exec.js'
export type { CachedFluxusExecOptions } from './core/cached_fluxus_exec.js'
export type { FluxusExecLike } from './core/cached_fluxus_exec.js'
