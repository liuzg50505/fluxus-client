import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as ts from 'typescript'
import { collectCapturedVariablesFromCallback, rewriteThisAccess } from '../dist/vite-plugin/capture-analysis.js'
import { collectFluxusCallInfo } from '../dist/vite-plugin/call-collector.js'
import { generateStableFunctionId } from '../dist/vite-plugin/function-signature.js'
import { transformFluxusExecCalls } from '../dist/vite-plugin/transformer.js'
import { fluxusExecPlugin } from '../dist/vite-plugin/vite-plugin-fluxus-exec.js'

function createTestWorkspace() {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fluxus-client-workspace-'))
  fs.mkdirSync(path.join(workspaceRoot, 'src/views'), { recursive: true })
  fs.mkdirSync(path.join(workspaceRoot, 'EnServer'), { recursive: true })
  fs.writeFileSync(path.join(workspaceRoot, 'package.json'), JSON.stringify({
    name: 'fluxus-client-test-workspace',
    version: '1.0.0'
  }))
  return workspaceRoot
}

function findFirstFluxusExecCallback(sourceCode) {
  const sourceFile = ts.createSourceFile(
    'fluxus-exec-repro.ts',
    sourceCode,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  )

  let callback = null

  function visit(node) {
    if (callback) return

    if (ts.isCallExpression(node)) {
      const expression = node.expression
      if (ts.isPropertyAccessExpression(expression) && expression.name.text === 'fluxusExec') {
        callback = node.arguments[0] || null
        return
      }
    }

    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return callback
}

test('collectCapturedVariablesFromCallback captures an ordinary id variable', () => {
  const source = `
    async () => {
      const id = route.params.id as string
      return await fluxusExec.fluxusExec(async (ctx) => {
        const { fluxusdb } = ctx
        return await fluxusdb.NCEEReading.findOne({ uid: id }).exec()
      })
    }
  `

  const callback = findFirstFluxusExecCallback(source)
  assert.ok(callback, 'expected to find the inner fluxusExec callback')

  const capturedVars = collectCapturedVariablesFromCallback(callback)
  assert.deepEqual(capturedVars, ['id'])
})

test('rewriteThisAccess only rewrites real outer this property accesses', () => {
  const code = `
    const label = "this.title"
    const message = this.title
    const nested = () => this.subtitle
    function local() {
      return this.localTitle
    }
    return { label, message, nested, local }
  `

  const rewritten = rewriteThisAccess(code)

  assert.match(rewritten, /const label = "this.title"/)
  assert.match(rewritten, /const message = __this_title/)
  assert.match(rewritten, /const nested = \(\) => __this_subtitle/)
  assert.match(rewritten, /return this.localTitle/)
})

test('vite plugin transform injects id into the captured vars payload', async () => {
  const workspaceRoot = createTestWorkspace()
  const plugin = fluxusExecPlugin('../EnServer')
  plugin.configResolved({
    root: workspaceRoot,
    command: 'build'
  })

  const source = `
    <script setup lang="ts">
    import { fluxusExec } from '../main'

    const route = { params: { id: 'abc123' } }

    async function loadData() {
      const id = route.params.id as string
      const response = await fluxusExec.fluxusExec(async (ctx) => {
        const { fluxusdb } = ctx
        return await fluxusdb.NCEEReading.findOne({ uid: id }).exec()
      })
      return response
    }
    </script>
  `

  const transformed = await plugin.transform(
    source,
    path.resolve(workspaceRoot, 'src/views/FluxusExecRepro.vue')
  )

  assert.ok(transformed, 'expected the plugin to transform the source')
  assert.match(
    transformed.code,
    /__fluxusExec__\("fn_[a-f0-9]+", \{ id \}\)/,
    'expected the transformed call to pass id as a captured var'
  )
})

test('vite plugin transform passes this property captures to the runtime call', async () => {
  const workspaceRoot = createTestWorkspace()
  const plugin = fluxusExecPlugin('../EnServer')
  plugin.configResolved({
    root: workspaceRoot,
    command: 'build'
  })

  const source = `
    <script lang="ts">
    import { fluxusExec } from '../main'

    export default {
      methods: {
        async loadData() {
          return await fluxusExec.fluxusExec(async () => {
            return this.userId
          })
        }
      }
    }
    </script>
  `

  const transformed = await plugin.transform(
    source,
    path.resolve(workspaceRoot, 'src/views/ThisCaptureRepro.vue')
  )

  assert.ok(transformed, 'expected the plugin to transform the source')
  assert.match(
    transformed.code,
    /__fluxusExec__\("fn_[a-f0-9]+", \{ __this_userId: this\.userId \}\)/,
    'expected this.userId to be passed as __this_userId'
  )
})

test('vite plugin treats fluxusConstant values as compile-time constants', async () => {
  const workspaceRoot = createTestWorkspace()
  const plugin = fluxusExecPlugin('../EnServer')
  plugin.configResolved({
    root: workspaceRoot,
    command: 'build'
  })

  const sourcePath = path.resolve(workspaceRoot, 'src/views/FluxusConstantRepro.vue')
  const source = `
    <script setup lang="ts">
    import { fluxusExec } from '../main'

    const serverCount = fluxus.fluxusConstant(7)
    const serverName = fluxus.fluxusConstant('alpha')

    async function loadData() {
      return await fluxusExec.fluxusExec(async (ctx) => {
        return serverCount + serverName.length
      })
    }
    </script>
  `

  fs.writeFileSync(sourcePath, source)
  const transformed = await plugin.transform(source, sourcePath)

  assert.ok(transformed, 'expected the plugin to transform the source')
  assert.match(transformed.code, /__fluxusExec__\("fn_[a-f0-9]+", \{\}\)/)

  const analysis = collectFluxusCallInfo(
    source,
    sourcePath,
    sourcePath,
    { buildMode: true, namespace: 'fluxus-client-test-workspace@1.0.0' }
  )

  assert.equal(analysis.constants.length, 2)
  assert.ok(analysis.constants.every((item) => item.constantKey.startsWith('const:fluxus-client-test-workspace@1.0.0:')))
  assert.deepEqual(
    analysis.constants.map((item) => item.declaredName).sort(),
    ['serverCount', 'serverName']
  )

  await plugin.closeBundle()
})

test('generateStableFunctionId uses namespace to separate identical code across projects', () => {
  const code = 'return await getPortalSnapshotByQueryCode(queryCode)'
  const capturedVars = ['queryCode']

  const turnitinId = generateStableFunctionId(code, capturedVars, [], 'exec', 'platformhub-user-turnitin@0.0.0')
  const zhiwangId = generateStableFunctionId(code, capturedVars, [], 'exec', 'platformhub-user-zhiwang@0.0.0')

  assert.notEqual(turnitinId, zhiwangId)
})

test('collectFluxusCallInfo classifies ordinary captures separately from fluxusConstant refs', () => {
  const workspaceRoot = createTestWorkspace()
  const sourcePath = path.resolve(workspaceRoot, 'src/views/MixedCaptureRepro.vue')
  const source = `
    <script setup lang="ts">
    import { fluxusExec } from '../main'

    const serverCount = fluxus.fluxusConstant(7)
    const localLabel = 'beta'

    async function loadData() {
      return await fluxusExec.fluxusExec(async (ctx) => {
        return serverCount + localLabel.length
      })
    }
    </script>
  `

  const analysis = collectFluxusCallInfo(
    source,
    sourcePath,
    sourcePath,
    { buildMode: true }
  )

  assert.equal(analysis.calls.length, 1)
  assert.deepEqual(analysis.calls[0].capturedConstantRefs, {
    serverCount: `const:${sourcePath.replace(/\\/g, '/')}:serverCount`
  })
  assert.deepEqual(analysis.calls[0].capturedVars, ['localLabel'])
})

test('collectFluxusCallInfo resolves imported fluxusConstant values from another module', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fluxus-imported-constant-'))
  const constantsPath = path.join(root, 'src/constants.ts')
  const sourcePath = path.join(root, 'src/views/ImportedConstantRepro.vue')
  fs.mkdirSync(path.dirname(constantsPath), { recursive: true })
  fs.mkdirSync(path.dirname(sourcePath), { recursive: true })

  fs.writeFileSync(constantsPath, `
    export const HOME_LEVEL_LABELS = fluxus.fluxusConstant({
      4: '高考模拟'
    })
  `)

  const source = `
    <script setup lang="ts">
    import { fluxusExec } from '../main'
    import { HOME_LEVEL_LABELS } from '../constants'

    async function loadData() {
      return await fluxusExec.fluxusExec(async () => {
        return HOME_LEVEL_LABELS[4]
      })
    }
    </script>
  `
  fs.writeFileSync(sourcePath, source)

  const analysis = collectFluxusCallInfo(
    source,
    sourcePath,
    sourcePath,
    { buildMode: true },
    sourcePath
  )

  assert.equal(analysis.constants.length, 0)
  assert.equal(analysis.calls.length, 1)
  assert.deepEqual(analysis.calls[0].capturedVars, [])
  assert.deepEqual(analysis.calls[0].capturedConstantRefs, {
    HOME_LEVEL_LABELS: `const:${constantsPath.replace(/\\/g, '/')}:HOME_LEVEL_LABELS`
  })
})

test('collectFluxusCallInfo uses registry-relative keys for imported fluxusConstants', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fluxus-relative-imported-constant-'))
  const constantsPath = path.join(root, 'src/fluxus_constants/skillGrowth.ts')
  const sourcePath = path.join(root, 'src/fluxus_funcs/pages/skillGrowthMvpService.ts')
  fs.mkdirSync(path.dirname(constantsPath), { recursive: true })
  fs.mkdirSync(path.dirname(sourcePath), { recursive: true })

  fs.writeFileSync(constantsPath, `
    export const FLUXUS_SKILL_GROWTH_PRACTICE_TYPE_ORDER = fluxus.fluxusConstant([
      'reading',
      'cloze'
    ])
  `)

  const source = `
    import { FLUXUS_SKILL_GROWTH_PRACTICE_TYPE_ORDER } from '../../fluxus_constants/skillGrowth'

    export const loadSkillGrowthMvpDataset = fluxus.fluxusFunc(async () => {
      return FLUXUS_SKILL_GROWTH_PRACTICE_TYPE_ORDER.map((item) => item)
    })
  `
  fs.writeFileSync(sourcePath, source)

  const analysis = collectFluxusCallInfo(
    source,
    sourcePath,
    sourcePath,
    { buildMode: true },
    'src/fluxus_funcs/pages/skillGrowthMvpService.ts'
  )

  assert.equal(analysis.constantIssues.length, 0)
  assert.deepEqual(analysis.calls[0].capturedConstantRefs, {
    FLUXUS_SKILL_GROWTH_PRACTICE_TYPE_ORDER: 'const:src/fluxus_constants/skillGrowth.ts:FLUXUS_SKILL_GROWTH_PRACTICE_TYPE_ORDER'
  })
})

test('vite plugin resolves fluxusConstant by declaration instead of shadowed name', async () => {
  const workspaceRoot = createTestWorkspace()
  const plugin = fluxusExecPlugin('../EnServer')
  plugin.configResolved({
    root: workspaceRoot,
    command: 'build'
  })

  const sourcePath = path.resolve(workspaceRoot, 'src/views/ShadowedConstantRepro.vue')
  const source = `
    <script setup lang="ts">
    import { fluxusExec } from '../main'

    const serverCount = fluxus.fluxusConstant(7)

    async function loadData() {
      const serverCount = 1
      return await fluxusExec.fluxusExec(async (ctx) => {
        return serverCount + 1
      })
    }
    </script>
  `

  fs.writeFileSync(sourcePath, source)

  const transformed = await plugin.transform(source, sourcePath)

  assert.ok(transformed, 'expected the plugin to transform the source')
  assert.match(transformed.code, /__fluxusExec__\("fn_[a-f0-9]+", \{ serverCount \}\)/)

  await plugin.closeBundle()
})

test('collectFluxusCallInfo reports non-top-level fluxusConstant declarations', () => {
  const workspaceRoot = createTestWorkspace()
  const sourcePath = path.resolve(workspaceRoot, 'src/views/NestedConstantRepro.vue')
  const source = `
    <script setup lang="ts">
    import { fluxusExec } from '../main'

    const serverCount = fluxus.fluxusConstant(7)

    {
      const nestedCount = fluxus.fluxusConstant(9)
    }

    function loadData() {
      return fluxusExec.fluxusExec(async (ctx) => {
        return serverCount
      })
    }
    </script>
  `

  const analysis = collectFluxusCallInfo(
    source,
    sourcePath,
    sourcePath,
    { buildMode: true }
  )

  assert.equal(analysis.constantIssues.length, 1)
  assert.equal(analysis.constantIssues[0].constantName, 'nestedCount')
  assert.match(analysis.constantIssues[0].reason, /must be declared as a top-level const/)
})

test('vite plugin treats block-shadowed fluxusConstant names as ordinary captures', () => {
  const workspaceRoot = createTestWorkspace()
  const sourcePath = path.resolve(workspaceRoot, 'src/views/BlockShadowedConstantRepro.vue')
  const source = `
    <script setup lang="ts">
    import { fluxusExec } from '../main'

    const serverCount = fluxus.fluxusConstant(7)

    async function loadData() {
      {
        const serverCount = 2
        return await fluxusExec.fluxusExec(async (ctx) => {
          return serverCount + 1
        })
      }
    }
    </script>
  `

  const analysis = collectFluxusCallInfo(
    source,
    sourcePath,
    sourcePath,
    { buildMode: true }
  )

  assert.deepEqual(analysis.calls[0].capturedConstantRefs, {})
  assert.deepEqual(analysis.calls[0].capturedVars, ['serverCount'])
})

test('vite plugin defers build capture errors until bundle close', async () => {
  const workspaceRoot = createTestWorkspace()
  const sourcePath = path.resolve(workspaceRoot, 'src/views/FunctionCaptureRepro.vue')
  const plugin = fluxusExecPlugin('../EnServer')
  plugin.configResolved({
    root: workspaceRoot,
    command: 'build'
  })

  const source = `
    <script setup lang="ts">
    import { fluxusExec } from '../main'

    const handler = () => {
      return 'ok'
    }

    async function loadData() {
      return await fluxusExec.fluxusExec(async (ctx) => {
        const { fluxusdb } = ctx
        handler()
        return await fluxusdb.NCEEReading.findOne({ uid: 'abc123' }).exec()
      })
    }
    </script>
  `

  fs.writeFileSync(sourcePath, source)

  const transformed = await plugin.transform(source, sourcePath)

  assert.ok(transformed, 'expected the plugin to transform the source even when validation fails')
  assert.match(
    transformed.code,
    /__fluxusExec__\("fn_[a-f0-9]+", \{ handler \}\)/,
    'expected the transformed call to still inject the captured var payload'
  )

  await assert.rejects(
    async () => {
      await plugin.closeBundle()
    },
    /Unsupported captured variables found during build|function values cannot be captured/i
  )
})

test('vite plugin flags vue reactive captures with specific guidance', async () => {
  const workspaceRoot = createTestWorkspace()
  const sourcePath = path.resolve(workspaceRoot, 'src/views/VueReactiveCaptureRepro.vue')
  const plugin = fluxusExecPlugin('../EnServer')
  plugin.configResolved({
    root: workspaceRoot,
    command: 'build'
  })

  const source = `
    <script setup lang="ts">
    import { computed, reactive, ref } from 'vue'
    import { fluxusExec } from '../main'

    const count = ref(0)
    const state = reactive({ total: 1 })
    const label = computed(() => count.value + state.total)

    async function loadData() {
      return await fluxusExec.fluxusExec(async (ctx) => {
        const { fluxusdb } = ctx
        count.value
        state.total
        label.value
        return await fluxusdb.NCEEReading.findOne({ uid: 'xyz789' }).exec()
      })
    }
    </script>
  `

  fs.writeFileSync(sourcePath, source)

  await plugin.transform(source, sourcePath)

  await plugin.buildEnd?.()

  await assert.rejects(
    async () => {
      await plugin.closeBundle()
    },
    /Vue ref value cannot be captured directly|Vue reactive value cannot be captured directly|Vue computed value cannot be captured directly/
  )
})

test('vite plugin reports all build capture errors at once', async () => {
  const workspaceRoot = createTestWorkspace()
  const sourceOnePath = path.resolve(workspaceRoot, 'src/views/FirstCaptureRepro.vue')
  const sourceTwoPath = path.resolve(workspaceRoot, 'src/views/SecondCaptureRepro.vue')
  const plugin = fluxusExecPlugin('../EnServer')
  plugin.configResolved({
    root: workspaceRoot,
    command: 'build'
  })

  const sourceOne = `
    <script setup lang="ts">
    import { fluxusExec } from '../main'

    const handlerOne = () => 'one'

    async function loadData() {
      return await fluxusExec.fluxusExec(async (ctx) => {
        const { fluxusdb } = ctx
        handlerOne()
        return await fluxusdb.NCEEReading.findOne({ uid: 'abc123' }).exec()
      })
    }
    </script>
  `

  const sourceTwo = `
    <script setup lang="ts">
    import { fluxusExec } from '../main'

    const handlerTwo = () => 'two'

    async function loadData() {
      return await fluxusExec.fluxusExec(async (ctx) => {
        const { fluxusdb } = ctx
        handlerTwo()
        return await fluxusdb.NCEEReading.findOne({ uid: 'xyz789' }).exec()
      })
    }
    </script>
  `

  fs.writeFileSync(sourceOnePath, sourceOne)
  fs.writeFileSync(sourceTwoPath, sourceTwo)

  await plugin.transform(sourceOne, sourceOnePath)
  await plugin.transform(sourceTwo, sourceTwoPath)

  await plugin.buildEnd?.()

  await assert.rejects(
    async () => {
      await plugin.closeBundle()
    },
    /Unsupported captured variables found during build.*Found 2 issues in 2 files|FirstCaptureRepro\.vue|SecondCaptureRepro\.vue/s
  )
})

test('collectFluxusCallInfo reports all invalid fluxusConstant issues with file context', () => {
  const workspaceRoot = createTestWorkspace()
  const sourcePath = path.resolve(workspaceRoot, 'src/views/ConstantErrorsRepro.vue')
  const source = `
    <script setup lang="ts">
    import { fluxusExec } from '../main'

    const brokenA = fluxus.fluxusConstant({
      name: someMissingRef
    })

    {
      const brokenB = fluxus.fluxusConstant([1, ...extraValues])
    }

    async function loadData() {
      return await fluxusExec.fluxusExec(async () => {
        return brokenA
      })
    }
    </script>
  `

  const analysis = collectFluxusCallInfo(source, sourcePath, sourcePath, {
    buildMode: true
  })

  assert.equal(analysis.constantIssues.length, 2)
  assert.ok(analysis.constantIssues.every((issue) => issue.filePath.endsWith('ConstantErrorsRepro.vue')))
  assert.deepEqual(
    analysis.constantIssues.map((issue) => issue.constantName).sort(),
    ['brokenA', 'brokenB']
  )
})

test('type checker flags imported function captures', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fluxus-capture-import-'))
  const helperPath = path.join(tempDir, 'helper.ts')
  const sourcePath = path.join(tempDir, 'source.ts')

  fs.writeFileSync(helperPath, `
    export function formatFailureReason(value: string | null | undefined) {
      return value || ''
    }
  `)

  const source = `
    import { formatFailureReason } from './helper'
    const fluxus = {} as any

    export async function loadData() {
      return await fluxus.fluxusExec(async (ctx: any) => {
        return formatFailureReason(ctx.task.failedReason)
      })
    }
  `
  fs.writeFileSync(sourcePath, source)

  const program = ts.createProgram([sourcePath, helperPath], {
    target: ts.ScriptTarget.ES2020,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Node10,
    strict: true,
    skipLibCheck: true
  })
  const checker = program.getTypeChecker()
  const sourceFile = program.getSourceFile(sourcePath)
  assert.ok(sourceFile, 'expected test source file in program')

  const issues = []
  const result = transformFluxusExecCalls(source, sourcePath, sourcePath, {
    buildMode: true,
    captureTypeContext: { checker, sourceFile },
    onBuildValidationIssue: issue => issues.push(issue)
  })

  assert.match(result.code, /__fluxusExec__\("fn_[a-f0-9]+", \{ formatFailureReason \}\)/)
  assert.equal(issues.length, 1)
  assert.equal(issues[0].varName, 'formatFailureReason')
  assert.equal(issues[0].category, 'function')
})

test('type checker flags known non-json object captures', () => {
  const sourcePath = path.join(os.tmpdir(), `fluxus-capture-date-${Date.now()}.ts`)
  const source = `
    const fluxus = {} as any
    const submittedAt = new Date()

    export async function loadData() {
      return await fluxus.fluxusExec(async (ctx: any) => {
        return { submittedAt }
      })
    }
  `
  fs.writeFileSync(sourcePath, source)

  const program = ts.createProgram([sourcePath], {
    target: ts.ScriptTarget.ES2020,
    module: ts.ModuleKind.ESNext,
    strict: true,
    skipLibCheck: true,
    lib: ['lib.es2020.d.ts']
  })
  const checker = program.getTypeChecker()
  const sourceFile = program.getSourceFile(sourcePath)
  assert.ok(sourceFile, 'expected test source file in program')

  const issues = []
  transformFluxusExecCalls(source, sourcePath, sourcePath, {
    buildMode: true,
    captureTypeContext: { checker, sourceFile },
    onBuildValidationIssue: issue => issues.push(issue)
  })

  assert.equal(issues.length, 1)
  assert.equal(issues[0].varName, 'submittedAt')
  assert.equal(issues[0].category, 'non-serializable')
})
