/**
 * CLI命令: validate-config
 */

import fs from 'fs'
import path from 'path'

export const validateConfigCommand = {
  command: 'validate-config',
  description: 'Validate Fluxus client configuration',
  builder: (yargs: any) => {
    return yargs
      .option('config', {
        alias: 'c',
        description: 'Path to vite.config.ts',
        type: 'string',
        default: './vite.config.ts'
      })
  },
  handler: async (argv: any) => {
    try {
      console.log('🔍 Validating Fluxus client configuration...')
      console.log(`   Config file: ${argv.config}`)

      const configPath = path.resolve(argv.config)

      // 检查配置文件是否存在
      if (!fs.existsSync(configPath)) {
        throw new Error(`Config file not found: ${configPath}`)
      }

      // 读取配置文件内容
      const configContent = fs.readFileSync(configPath, 'utf-8')

      // 检查是否导入了 fluxusExecPlugin
      if (!configContent.includes('fluxusExecPlugin')) {
        console.warn('⚠️  Warning: fluxusExecPlugin not found in config')
        console.warn('   Make sure you have: import { fluxusExecPlugin } from \'@fluxus/client/vite-plugin\'')
      }

      // 检查 stub 路径。当前 Vite 插件不再接收 stubPath；这里兼容旧配置文件里的字段。
      const stubPathMatch = configContent.match(/stubPath:\s*['\"`]([^'\"`]+)['\"`]/)
      if (stubPathMatch) {
        const stubPath = path.resolve(path.dirname(configPath), stubPathMatch[1])
        console.log(`   ✓ Stub path: ${stubPath}`)

        // 检查stub文件是否存在
        const typesPath = path.join(stubPath, 'fluxus.ts')

        if (fs.existsSync(typesPath)) {
          console.log(`   ✓ Types file exists: ${typesPath}`)
        } else {
          console.warn(`   ⚠️  Types file not found: ${typesPath}`)
          console.warn('     Run: bunx fluxus-client generate-stubs')
        }
      } else {
        console.log('   ℹ Stub path is not configured in the Vite plugin; generate-stubs uses ./src/fluxus_stubs by default')
      }

      // 检查服务端路径。当前插件用 fluxusExecPlugin(serverPath) 配置；旧配置可能使用 serverRoot 字段。
      const serverRootMatch = configContent.match(/serverRoot:\s*['\"`]([^'\"`]+)['\"`]/)
      const pluginServerPathMatch = configContent.match(/fluxusExecPlugin\(\s*(?:path\.resolve\(\s*__dirname\s*,\s*)?['\"`]([^'\"`]+)['\"`]/)
      const serverPathValue = serverRootMatch?.[1] ?? pluginServerPathMatch?.[1]
      if (serverPathValue) {
        const serverRoot = path.resolve(path.dirname(configPath), serverPathValue)
        console.log(`   ✓ Server root: ${serverRoot}`)

        // 检查服务端注册表
        const registryDir = path.join(serverRoot, 'fluxus_exec_registry')
        if (fs.existsSync(registryDir) && fs.statSync(registryDir).isDirectory()) {
          const registryFiles = fs.readdirSync(registryDir).filter((name) => name.endsWith('.json'))
          console.log(`   ✓ Registry directory exists: ${registryDir}`)
          console.log(`   ✓ Registry files: ${registryFiles.length}`)
        } else {
          console.warn(`   ⚠️  Registry directory not found: ${registryDir}`)
        }
      } else {
        console.warn('   ⚠️  Server path not found')
        console.warn('     Expected usage: fluxusExecPlugin(path.resolve(__dirname, \'../EnServer\'))')
      }

      console.log('\n✅ Configuration validation completed!')

    } catch (error: any) {
      console.error('❌ Validation failed:')
      console.error(`   ${error.message}`)
      process.exit(1)
    }
  }
}
