import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { collectFluxusCallInfo } from './call-collector.js'

test('collects fluxus constants and references them from fluxusExec', () => {
  const sourceCode = `
    const DEFAULT_NAME = 'Alice'
    const DEFAULT_PERSON = { name: DEFAULT_NAME, age: 22 }
    const SERVER_CONST_PERSON = fluxus.fluxusConstant(DEFAULT_PERSON)

    const result = fluxus.fluxusExec(async () => {
      return {
        name: SERVER_CONST_PERSON.name,
        upperName: SERVER_CONST_PERSON.name.toUpperCase(),
        age: SERVER_CONST_PERSON.age + 1
      }
    })
  `

  const analysis = collectFluxusCallInfo(sourceCode, 'src/main.ts', 'src/main.ts', {
    buildMode: true
  })

  assert.equal(analysis.constants.length, 1)
  assert.deepEqual(analysis.constants[0], {
    constantKey: 'const:src/main.ts:SERVER_CONST_PERSON',
    constantVersion: analysis.constants[0].constantVersion,
    value: {
      name: 'Alice',
      age: 22
    },
    sourceFile: 'src/main.ts',
    declaredName: 'SERVER_CONST_PERSON'
  })

  assert.equal(analysis.calls.length, 1)
  assert.deepEqual(analysis.calls[0].capturedVars, [])
  assert.deepEqual(analysis.calls[0].capturedConstantRefs, {
    SERVER_CONST_PERSON: 'const:src/main.ts:SERVER_CONST_PERSON'
  })
})

test('collectFluxusCallInfo resolves aliased imported fluxusConstant values for fluxusFunc', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fluxus-alias-constant-'))
  const tsconfigPath = path.join(root, 'tsconfig.app.json')
  const constantsPath = path.join(root, 'src/fluxus_constants/superadmin.ts')
  const sourcePath = path.join(root, 'src/fluxus_funcs/pages/superadminShops.ts')

  fs.mkdirSync(path.dirname(constantsPath), { recursive: true })
  fs.mkdirSync(path.dirname(sourcePath), { recursive: true })

  fs.writeFileSync(tsconfigPath, JSON.stringify({
    compilerOptions: {
      baseUrl: '.',
      paths: {
        '@/*': ['src/*']
      }
    }
  }))

  fs.writeFileSync(constantsPath, `
    import { fluxus } from '../main'

    export const DEFAULT_SHOP_ADMIN_USERNAME = fluxus.fluxusConstant('admin')
    export const DEFAULT_SHOP_ADMIN_PASSWORD = fluxus.fluxusConstant('admin123456')
  `)

  const source = `
    import { fluxus } from '../main'
    import { DEFAULT_SHOP_ADMIN_PASSWORD, DEFAULT_SHOP_ADMIN_USERNAME } from '@/fluxus_constants/superadmin'

    export const upsertShop = fluxus.fluxusFunc(async (ctx) => {
      return {
        username: DEFAULT_SHOP_ADMIN_USERNAME,
        password: DEFAULT_SHOP_ADMIN_PASSWORD
      }
    })
  `
  fs.writeFileSync(sourcePath, source)

  const analysis = collectFluxusCallInfo(
    source,
    sourcePath,
    sourcePath,
    { buildMode: true },
    sourcePath
  )

  assert.equal(analysis.constantIssues.length, 0)
  assert.equal(analysis.calls.length, 1)
  assert.deepEqual(analysis.calls[0].capturedVars, [])
  assert.deepEqual(analysis.calls[0].capturedConstantRefs, {
    DEFAULT_SHOP_ADMIN_USERNAME: `const:${constantsPath.replace(/\\/g, '/')}:DEFAULT_SHOP_ADMIN_USERNAME`,
    DEFAULT_SHOP_ADMIN_PASSWORD: `const:${constantsPath.replace(/\\/g, '/')}:DEFAULT_SHOP_ADMIN_PASSWORD`
  })
})
