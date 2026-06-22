import assert from 'node:assert/strict'
import test from 'node:test'

import {
  canonicalizeFunctionCode,
  generateStableFunctionId
} from '../dist/vite-plugin/function-signature.js'

test('canonicalizeFunctionCode normalizes formatting-only differences', () => {
  const compact = "const user={name:'Ada',roles:['admin','staff']};return user.roles.includes('admin')"
  const expanded = `
    const user = {
      name: "Ada",
      roles: [
        "admin",
        "staff",
      ],
    }

    return user.roles.includes("admin")
  `

  assert.equal(
    canonicalizeFunctionCode(compact),
    canonicalizeFunctionCode(expanded)
  )
})

test('canonicalizeFunctionCode normalizes single and double quoted strings', () => {
  assert.equal(
    canonicalizeFunctionCode("const label = 'ready'; return label"),
    canonicalizeFunctionCode('const label = "ready"; return label')
  )
})

test('canonicalizeFunctionCode normalizes extra spaces', () => {
  assert.equal(
    canonicalizeFunctionCode('const total=count+1;return total>3'),
    canonicalizeFunctionCode('const    total   =   count   +   1 ; return    total   >   3')
  )
})

test('canonicalizeFunctionCode normalizes optional semicolons', () => {
  assert.equal(
    canonicalizeFunctionCode('const total = count + 1; return total;'),
    canonicalizeFunctionCode('const total = count + 1\nreturn total')
  )
})

test('canonicalizeFunctionCode normalizes blank lines', () => {
  assert.equal(
    canonicalizeFunctionCode('const active = true\nreturn active'),
    canonicalizeFunctionCode(`
      const active = true


      return active
    `)
  )
})

test('generateStableFunctionId ignores formatting-only differences', () => {
  const first = "const count=items.length\nreturn count>0"
  const second = `
    const count = items.length;

    return count > 0;
  `

  assert.equal(
    generateStableFunctionId(first, ['items']),
    generateStableFunctionId(second, ['items'])
  )
})

test('generateStableFunctionId still changes for semantic code differences', () => {
  const ascending = `
    const names = users.map(user => user.name)
    return names.sort()
  `
  const descending = `
    const names = users.map(user => user.name)
    return names.sort().reverse()
  `

  assert.notEqual(
    generateStableFunctionId(ascending, ['users']),
    generateStableFunctionId(descending, ['users'])
  )
})
