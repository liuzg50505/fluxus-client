import assert from 'node:assert/strict'
import test from 'node:test'
import path from 'node:path'

import { fluxusExecPlugin } from '../dist/vite-plugin/vite-plugin-fluxus-exec.js'

const workspaceRoot = path.resolve(process.cwd(), '../EnWorkspace')

function createPlugin(command) {
  const plugin = fluxusExecPlugin('../EnServer')
  plugin.configResolved({
    root: workspaceRoot,
    command
  })
  return plugin
}

async function transformSource(command, sourceCode, id) {
  const plugin = createPlugin(command)
  const transformed = await plugin.transform(sourceCode, id)
  assert.ok(transformed, `expected ${command} transform to return code for ${id}`)
  return transformed.code
}

function extractFunctionId(code) {
  const match = code.match(/__fluxusExec__\("([^"]+)"/)
  assert.ok(match, 'expected transformed code to contain a fluxusExec function id')
  return match[1]
}

test('fluxusExec transforms raw .vue files the same way in build and dev', async () => {
  const sourceCode = `
<template>
  <div class="demo">demo</div>
</template>
<script setup lang="ts">
import { fluxusExec } from '../main'

const id = 'abc123'

const result = await fluxusExec.fluxusExec(async (ctx) => {
  const { fluxusdb } = ctx
  return await fluxusdb.NCEEReading.findOne({ uid: id }).exec()
})
</script>
`

  const buildCode = await transformSource(
    'build',
    sourceCode,
    path.resolve(workspaceRoot, 'src/views/FluxusExecRawVueRepro.vue')
  )
  const devCode = await transformSource(
    'serve',
    sourceCode,
    path.resolve(workspaceRoot, 'src/views/FluxusExecRawVueRepro.vue')
  )

  assert.match(buildCode, /__fluxusExec__\("fn_[a-f0-9]+", \{ id \}\)/)
  assert.match(devCode, /__fluxusExec__\("fn_[a-f0-9]+", \{ id \}\)/)
  assert.ok(buildCode.includes('<template>'), 'raw .vue output should keep the template block')
  assert.equal(extractFunctionId(buildCode), extractFunctionId(devCode))
})

test('fluxusExec transforms Vue script virtual modules the same way in build and dev', async () => {
  const sourceCode = `
import { fluxusExec } from '../main'

const id = 'abc123'

const result = await fluxusExec.fluxusExec(async (ctx) => {
  const { fluxusdb } = ctx
  return await fluxusdb.NCEEReading.findOne({ uid: id }).exec()
})
`

  const scriptId = path.resolve(
    workspaceRoot,
    'src/views/FluxusExecVirtualScriptRepro.vue?vue&type=script&setup=true&lang.ts'
  )

  const buildCode = await transformSource('build', sourceCode, scriptId)
  const devCode = await transformSource('serve', sourceCode, scriptId)

  assert.match(buildCode, /__fluxusExec__\("fn_[a-f0-9]+", \{ id \}\)/)
  assert.match(devCode, /__fluxusExec__\("fn_[a-f0-9]+", \{ id \}\)/)
  assert.equal(extractFunctionId(buildCode), extractFunctionId(devCode))
})

test('raw .vue and Vue script virtual modules produce the same transformed function id', async () => {
  const rawVueSource = `
<template>
  <div class="demo">demo</div>
</template>
<script setup lang="ts">
import { fluxusExec } from '../main'

const id = 'abc123'

const result = await fluxusExec.fluxusExec(async (ctx) => {
  const { fluxusdb } = ctx
  return await fluxusdb.NCEEReading.findOne({ uid: id }).exec()
})
</script>
`

  const scriptSource = `
import { fluxusExec } from '../main'

const id = 'abc123'

const result = await fluxusExec.fluxusExec(async (ctx) => {
  const { fluxusdb } = ctx
  return await fluxusdb.NCEEReading.findOne({ uid: id }).exec()
})
`

  const rawCode = await transformSource(
    'build',
    rawVueSource,
    path.resolve(workspaceRoot, 'src/views/FluxusExecRawVueParityRepro.vue')
  )
  const scriptCode = await transformSource(
    'build',
    scriptSource,
    path.resolve(workspaceRoot, 'src/views/FluxusExecRawVueParityRepro.vue?vue&type=script&setup=true&lang.ts')
  )

  assert.equal(extractFunctionId(rawCode), extractFunctionId(scriptCode))
})
