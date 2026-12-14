import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const Module = require('node:module')
const originalLoad = Module._load
let blockTypeScript = false
let typeScriptLoads = 0

Module._load = function load(request, parent, isMain) {
  if (request === 'typescript') {
    typeScriptLoads += 1
    if (blockTypeScript) throw new Error('typescript intentionally unavailable')
  }
  return originalLoad.apply(this, arguments)
}

const { extractCuaEvents } = await import('../dist/adapter.js')

test('Branch A does not load the optional typescript package', () => {
  blockTypeScript = true
  typeScriptLoads = 0
  const events = extractCuaEvents('cua', { method: 'listApps', params: {} }, { sessionId: 's1' })
  assert.equal(events.length, 1)
  assert.equal(events[0].method, 'listApps')
  assert.equal(typeScriptLoads, 0)
})

test('Branch B gracefully degrades to a dynamic event when typescript is missing', () => {
  blockTypeScript = true
  typeScriptLoads = 0
  const events = extractCuaEvents(
    'cua_run_code',
    { code: 'await cua.listApps()' },
    { sessionId: 's1', branch: 'B' },
  )
  assert.equal(events.length, 1)
  assert.equal(events[0].isDynamic, true)
  assert.equal(events[0].method, 'unknown')
  assert.match(events[0].rawCode, /listApps/)
  assert.ok(typeScriptLoads >= 1)
  Module._load = originalLoad
})
