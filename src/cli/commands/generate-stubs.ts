/**
 * CLI命令: generate-stubs
 */

import fs from 'fs'
import path from 'path'

export const generateStubsCommand = {
  command: 'generate-stubs',
  description: 'Generate TypeScript stubs from Fluxus server',
  builder: (yargs: any) => {
    return yargs
      .option('server-url', {
        alias: 's',
        description: 'Fluxus server URL',
        type: 'string',
        default: 'http://localhost:3000'
      })
      .option('output', {
        alias: 'o',
        description: 'Output directory',
        type: 'string',
        default: './src/fluxus_stubs'
      })
  },
  handler: async (argv: any) => {
    try {
      console.log('🚀 Generating stubs from server...')
      console.log(`   Server URL: ${argv.serverUrl}`)
      console.log(`   Output: ${argv.output}`)

      // 调用/fluxusapi端点
      const response = await fetch(`${argv.serverUrl}/fluxusapi`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          // 不传apis参数，获取所有API
        }),
      })

      const data: any = await response.json()

      if (!data.success) {
        throw new Error(data.error || 'Failed to generate stubs')
      }

      // 确保输出目录存在
      const outputDir = argv.output
      if (!fs.existsSync(outputDir)) {
        fs.mkdirSync(outputDir, { recursive: true })
        console.log(`   Created directory: ${outputDir}`)
      }

      // 保存类型定义文件
      const typesPath = path.join(outputDir, 'fluxus.ts')
      fs.writeFileSync(typesPath, data.content)

      console.log('✅ Stubs generated successfully!')
      console.log(`   📄 Types: ${typesPath}`)

    } catch (error: any) {
      console.error('❌ Failed to generate stubs:')
      console.error(`   ${error.message}`)

      if (error.cause?.code === 'ECONNREFUSED' || error.message.includes('fetch failed')) {
        console.error('\n💡 Make sure the Fluxus server is running:')
        console.error(`   ${argv.serverUrl}`)
      }

      process.exit(1)
    }
  }
}
