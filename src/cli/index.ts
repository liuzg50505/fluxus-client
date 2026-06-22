#!/usr/bin/env node

/**
 * FluxusClient CLI工具
 */

import yargs from 'yargs'
import { hideBin } from 'yargs/helpers'
import { generateStubsCommand } from './commands/generate-stubs.js'
import { validateConfigCommand } from './commands/validate-config.js'

async function main() {
  const argv = await yargs(hideBin(process.argv))
    .scriptName('fluxus-client')
    .usage('$0 <command> [options]')
    .command(generateStubsCommand)
    .command(validateConfigCommand)
    .help()
    .alias('h', 'help')
    .version('1.0.0')
    .alias('v', 'version')
    .demandCommand(1, 'You need at least one command before moving on')
    .strict()
    .argv

  return argv
}

main().catch(error => {
  console.error('❌ CLI error:', error)
  process.exit(1)
})