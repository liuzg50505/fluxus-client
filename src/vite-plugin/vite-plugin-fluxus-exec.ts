/**
 * Vite 插件入口：仅保留轻量壳层，具体职责拆到 analysis / validation / registry-writer / rebuild-controller。
 */

import type { Plugin } from 'vite'
import { createFluxusExecPluginController } from './rebuild-controller.js'

export function fluxusExecPlugin(serverPath: string): Plugin {
  const controller = createFluxusExecPluginController(serverPath)

  return {
    name: 'fluxus-exec',
    enforce: 'pre',
    configResolved: controller.configResolved.bind(controller),
    configureServer: controller.configureServer.bind(controller),
    buildStart: controller.buildStart.bind(controller),
    transform: controller.transform.bind(controller),
    buildEnd: controller.buildEnd.bind(controller),
    closeBundle: controller.closeBundle.bind(controller)
  }
}
