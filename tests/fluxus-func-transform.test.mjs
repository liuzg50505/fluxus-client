import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { FluxusExec } from '../dist/core/fluxus_exec.js'
import { transformFluxusExecCalls } from '../dist/vite-plugin/transformer.js'
import { fluxusExecPlugin } from '../dist/vite-plugin/vite-plugin-fluxus-exec.js'

function createWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fluxus-func-workspace-'))
  fs.mkdirSync(path.join(root, 'src'), { recursive: true })
  return root
}

function createPluginWorkspace() {
  const root = createWorkspace()
  fs.mkdirSync(path.join(root, 'EnServer'), { recursive: true })
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name: 'fluxus-func-test-workspace',
    version: '1.0.0'
  }))
  return root
}

test('fluxusFunc declaration transforms to a server-only placeholder', () => {
  const root = createWorkspace()
  const sourcePath = path.join(root, 'src/main.ts')
  const source = `
    const findUser = fluxus.fluxusFunc(async (ctx, name: string) => {
      return await ctx.db.User.findOne({ name }).exec()
    })
  `

  const result = transformFluxusExecCalls(source, sourcePath, sourcePath, { buildMode: true })

  assert.equal(result.functionCount, 1)
  assert.match(result.code, /__fluxusFunc__\("fn_[a-f0-9]+"\)/)
  assert.equal(result.calls[0].kind, 'func')
  assert.deepEqual(result.calls[0].params, ['name'])
  assert.deepEqual(result.calls[0].capturedVars, [])
})

test('fluxusTask transforms to async task enqueue call with captured vars', () => {
  const root = createWorkspace()
  const sourcePath = path.join(root, 'src/main.ts')
  const source = `
    const limit = 3

    export async function enqueueTask() {
      return await fluxus.fluxusTask(async (ctx) => {
        return await ctx.db.User.find({}).limit(limit).exec()
      })
    }
  `

  const result = transformFluxusExecCalls(source, sourcePath, sourcePath, { buildMode: true })

  assert.equal(result.functionCount, 1)
  assert.match(result.code, /__fluxusTask__\("fn_[a-f0-9]+", \{ limit \}\)/)
  assert.doesNotMatch(result.code, /\.taskId/)
  assert.equal(result.calls[0].kind, 'task')
  assert.deepEqual(result.calls[0].capturedVars, ['limit'])
})

test('vite transform does not write registry until bundle close', async () => {
  const root = createPluginWorkspace()
  const sourcePath = path.join(root, 'src/main.ts')
  const registryDir = path.join(root, 'EnServer/fluxus_exec_registry')
  const registryPath = path.join(registryDir, 'fluxus-func-test-workspace-1.0.0.json')
  const plugin = fluxusExecPlugin('./EnServer')

  plugin.configResolved({
    root,
    command: 'build'
  })

  const source = `
    export async function loadUsers() {
      return await fluxus.fluxusExec(async (ctx) => {
        return await ctx.db.User.find({}).exec()
      })
    }
  `

  fs.writeFileSync(sourcePath, source)
  const transformed = await plugin.transform(source, sourcePath)

  assert.ok(transformed, 'expected transform to rewrite the fluxusExec call')
  assert.equal(fs.existsSync(registryDir), false, 'transform must not create the registry directory')
  assert.equal(fs.existsSync(registryPath), false, 'transform must not write the registry file')

  await plugin.closeBundle()

  assert.equal(fs.existsSync(registryPath), true, 'closeBundle should write the registry file')
  const registry = JSON.parse(fs.readFileSync(registryPath, 'utf-8'))
  assert.equal(Object.keys(registry.fluxusExec).length, 1)
})

test('fluxusFunc nested declarations are rejected during build', async () => {
  const root = createPluginWorkspace()
  const sourcePath = path.join(root, 'src/main.ts')
  const plugin = fluxusExecPlugin('../EnServer')

  plugin.configResolved({
    root,
    command: 'build'
  })

  const source = `
    import { fluxus } from '@/fluxus_context'

    export function createSuperadminQueries() {
      const searchShops = fluxus.fluxusFunc(async (ctx, keyword: string) => {
        const q = keyword.trim()
        return await ctx.db.Shop.find(q ? { englishName: { $regex: q, $options: 'i' } } : {}).exec()
      })

      return { searchShops }
    }
  `

  fs.writeFileSync(sourcePath, source)

  return assert.rejects(
    async () => {
      await plugin.transform(source, sourcePath)
      await plugin.closeBundle()
    },
    (error) => {
      assert.match(error.message, /FLX1004/)
      assert.match(error.message, /must be declared as top-level consts/)
      assert.match(error.message, /src\/main\.ts/)
      assert.match(error.message, /5:13/)
      return true
    }
  )
})

test('fluxusFunc can be called inside fluxusExec', () => {
  const root = createWorkspace()
  const sourcePath = path.join(root, 'src/main.ts')
  const source = `
    const findUser = fluxus.fluxusFunc(async (ctx, name: string) => {
      return await ctx.db.User.findOne({ name }).exec()
    })

    export async function loadUser(name: string) {
      return await fluxus.fluxusExec(async (ctx) => {
        return await findUser(name)
      })
    }
  `

  const result = transformFluxusExecCalls(source, sourcePath, sourcePath, { buildMode: true })
  const execCall = result.calls.find(call => call.kind === 'exec')

  assert.ok(execCall)
  assert.deepEqual(Object.keys(execCall.capturedFunctionRefs), ['findUser'])
  assert.match(execCall.code, /__fluxusCallFunc__\("fn_[a-f0-9]+", \[name\]\)/)
})

test('fluxusFunc rejects direct client calls', () => {
  const root = createWorkspace()
  const sourcePath = path.join(root, 'src/main.ts')
  const source = `
    const findUser = fluxus.fluxusFunc(async (ctx, name: string) => {
      return await ctx.db.User.findOne({ name }).exec()
    })

    export async function loadUser(name: string) {
      return await findUser(name)
    }
  `

  assert.throws(
    () => transformFluxusExecCalls(source, sourcePath, sourcePath, { buildMode: false }),
    /cannot be called directly from client code/
  )
})

test('fluxusFunc inline direct client calls are rejected', () => {
  const root = createPluginWorkspace()
  const sourcePath = path.join(root, 'src/main.ts')
  const plugin = fluxusExecPlugin('../EnServer')
  const source = `
    fluxus.fluxusFunc(async (ctx, name: string) => {
      return await ctx.db.User.findOne({ name }).exec()
    })('jason')
  `

  plugin.configResolved({
    root,
    command: 'build'
  })

  fs.writeFileSync(sourcePath, source)

  return assert.rejects(
    async () => {
      await plugin.transform(source, sourcePath)
      await plugin.closeBundle()
    },
    (error) => {
      assert.match(error.message, /FLX1002/)
      assert.match(error.message, /fluxusFunc declarations cannot be called directly from client code/)
      return true
    }
  )
})

test('imported fluxusFunc rejects direct client calls', () => {
  const root = createWorkspace()
  const importedPath = path.join(root, 'src/server-functions.ts')
  const sourcePath = path.join(root, 'src/main.ts')

  fs.writeFileSync(importedPath, `
    export const findUser = fluxus.fluxusFunc(async (ctx, name: string) => {
      return await ctx.db.User.findOne({ name }).exec()
    })
  `)

  const source = `
    import { findUser } from './server-functions'

    export async function loadUser(name: string) {
      return await findUser(name)
    }
  `

  assert.throws(
    () => transformFluxusExecCalls(source, sourcePath, sourcePath, { buildMode: false }),
    /cannot be called directly from client code/
  )
})

test('aliased fluxusFunc imports from @/fluxus_funcs are rejected during build', async () => {
  const root = createPluginWorkspace()
  const serverFunctionsPath = path.join(root, 'src/fluxus_funcs/commons/search.ts')
  const sourcePath = path.join(root, 'src/views/Dashboard.vue')
  const plugin = fluxusExecPlugin('../EnServer')

  plugin.configResolved({
    root,
    command: 'build'
  })

  fs.mkdirSync(path.dirname(serverFunctionsPath), { recursive: true })
  fs.mkdirSync(path.dirname(sourcePath), { recursive: true })
  fs.writeFileSync(path.join(root, 'tsconfig.app.json'), JSON.stringify({
    extends: './tsconfig.json',
    compilerOptions: {
      baseUrl: '.',
      paths: {
        '@/*': ['src/*']
      }
    }
  }))

  fs.writeFileSync(serverFunctionsPath, `
    export const searchShops = fluxus.fluxusFunc(async (ctx, keyword: string) => {
      return await ctx.db.Shop.find({}).exec()
    })
  `)

  const source = `
    <script setup lang="ts">
    import { searchShops } from '@/fluxus_funcs/commons/search'

    const keyword = 'demo'

    async function loadShops() {
      return await searchShops(keyword)
    }
    </script>
  `

  fs.writeFileSync(sourcePath, source)

  return assert.rejects(
    async () => {
      await plugin.transform(source, sourcePath)
      await plugin.closeBundle()
    },
    (error) => {
      assert.match(error.message, /FLX1002/)
      assert.match(error.message, /server function `searchShops` cannot be called directly from client code/)
      assert.match(error.message, /src\/views\/Dashboard\.vue/)
      return true
    }
  )
})

test('fluxusFunc direct client call issues are aggregated during build', async () => {
  const root = createPluginWorkspace()
  const firstPath = path.join(root, 'src/first.ts')
  const secondPath = path.join(root, 'src/second.ts')
  const plugin = fluxusExecPlugin('../EnServer')

  plugin.configResolved({
    root,
    command: 'build'
  })

  fs.writeFileSync(firstPath, `
    const saveVocabularyWord = fluxus.fluxusFunc(async (ctx, word: string) => {
      return await ctx.db.Vocabulary.insertOne({ word })
    })

    export async function save(word: string) {
      return await saveVocabularyWord(word)
    }
  `)

  fs.writeFileSync(secondPath, `
    const loadVocabularyWord = fluxus.fluxusFunc(async (ctx, word: string) => {
      return await ctx.db.Vocabulary.findOne({ word }).exec()
    })

    export async function load(word: string) {
      return await loadVocabularyWord(word)
    }
  `)

  await assert.rejects(
    async () => {
      await plugin.closeBundle()
    },
    (error) => {
      assert.match(error.message, /FLX1002/)
      assert.match(error.message, /Found 2 issues in 2 files/)
      assert.match(error.message, /saveVocabularyWord/)
      assert.match(error.message, /loadVocabularyWord/)
      assert.match(error.message, /src\/first\.ts/)
      assert.match(error.message, /src\/second\.ts/)
      return true
    }
  )
})

test('fluxusFunc build diagnostics aggregate multiple declaration issues', async () => {
  const root = createPluginWorkspace()
  const firstPath = path.join(root, 'src/first.ts')
  const secondPath = path.join(root, 'src/second.ts')
  const plugin = fluxusExecPlugin('../EnServer')

  plugin.configResolved({
    root,
    command: 'build'
  })

  fs.writeFileSync(firstPath, `
    const role = 'admin'

    export const queryOne = fluxus.fluxusFunc(async (ctx, name: string, filters: { active: boolean }) => {
      return await ctx.db.User.find({ role, name, filters }).exec()
    })
  `)

  fs.writeFileSync(secondPath, `
    const helper = fluxus.fluxusFunc(async (ctx) => {
      return 1
    })

    export const queryTwo = fluxus.fluxusFunc(async (ctx) => {
      const alias = helper
      return await alias()
    })
  `)

  await plugin.transform(fs.readFileSync(firstPath, 'utf-8'), firstPath)
  await plugin.transform(fs.readFileSync(secondPath, 'utf-8'), secondPath)

  await assert.rejects(
    async () => {
      await plugin.closeBundle()
    },
    (error) => {
      assert.match(error.message, /FLX1004/)
      assert.match(error.message, /Found [23] issues in 2 files/)
      assert.match(error.message, /Capturing external variables is not supported: role/)
      assert.match(error.message, /must be called directly/)
      assert.match(error.message, /src\/first\.ts/)
      assert.match(error.message, /src\/second\.ts/)
      return true
    }
  )
})

test('fluxusFunc runtime placeholder rejects direct calls', async () => {
  const fluxus = new FluxusExec('/api')
  const findUser = fluxus.__fluxusFunc__('fn_test')

  await assert.rejects(
    async () => findUser('jason'),
    /cannot be called directly from client code/
  )
})

test('fluxusFunc rejects ordinary external captures', () => {
  const root = createPluginWorkspace()
  const sourcePath = path.join(root, 'src/main.ts')
  const source = `
    const role = 'admin'
    const findUsers = fluxus.fluxusFunc(async (ctx) => {
      return await ctx.db.User.find({ role }).exec()
    })
  `

  const plugin = fluxusExecPlugin('../EnServer')
  plugin.configResolved({
    root,
    command: 'build'
  })

  fs.writeFileSync(sourcePath, source)

  return assert.rejects(
    async () => {
      await plugin.transform(source, sourcePath)
      await plugin.closeBundle()
    },
    (error) => {
      assert.match(error.message, /FLX1004/)
      assert.match(error.message, /Capturing external variables is not supported: role/)
      return true
    }
  )
})

test('fluxusFunc import aliases are rewritten to internal server calls', () => {
  const root = createWorkspace()
  const importedPath = path.join(root, 'src/server-functions.ts')
  const sourcePath = path.join(root, 'src/main.ts')

  fs.writeFileSync(importedPath, `
    export const createUser = fluxus.fluxusFunc(async (ctx, name: string, age: number) => {
      return await ctx.db.User.insertOne({ name, age })
    })
  `)

  const source = `
    import { createUser as addUser } from './server-functions'

    export const registerDemoUser = fluxus.fluxusFunc(async (ctx) => {
      return await addUser('jason', 24)
    })
  `

  const result = transformFluxusExecCalls(source, sourcePath, sourcePath, { buildMode: true })
  const funcCall = result.calls.find(call => call.kind === 'func')

  assert.ok(funcCall)
  assert.deepEqual(Object.keys(funcCall.capturedFunctionRefs), ['addUser'])
  assert.match(funcCall.capturedFunctionRefs.addUser, /^fn_[a-f0-9]+$/)
  assert.match(funcCall.code, /__fluxusCallFunc__\("fn_[a-f0-9]+", \['jason', 24\]\)/)
  assert.deepEqual(funcCall.capturedVars, [])
})

test('fluxusFunc rejects dynamic server function aliases', () => {
  const root = createPluginWorkspace()
  const sourcePath = path.join(root, 'src/main.ts')
  const source = `
    const createUser = fluxus.fluxusFunc(async (ctx, name: string) => {
      return await ctx.db.User.insertOne({ name })
    })

    const registerUser = fluxus.fluxusFunc(async (ctx) => {
      const f = createUser
      return await f('jason')
    })
  `

  const plugin = fluxusExecPlugin('../EnServer')
  plugin.configResolved({
    root,
    command: 'build'
  })

  fs.writeFileSync(sourcePath, source)

  return assert.rejects(
    async () => {
      await plugin.transform(source, sourcePath)
      await plugin.closeBundle()
    },
    (error) => {
      assert.match(error.message, /FLX1004/)
      assert.match(error.message, /must be called directly/)
      return true
    }
  )
})
