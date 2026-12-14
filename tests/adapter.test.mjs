import test from 'node:test'
import assert from 'node:assert/strict'
import {
  extractCuaEvents,
  isTargetCuaTool,
} from '../dist/adapter.js'
import { DETECTED_BRANCH, resolveAdapterBranch } from '../dist/probe.js'

test('probe default selects branch A and allows explicit fallback', () => {
  assert.equal(DETECTED_BRANCH, 'A')
  assert.equal(resolveAdapterBranch('auto'), 'A')
  assert.equal(resolveAdapterBranch('B'), 'B')
})

test('branch A targets only the atomic cua tool and maps { method, params }', () => {
  assert.equal(isTargetCuaTool('cua', {}), true)
  assert.equal(isTargetCuaTool('cua_run_code', { code: 'await cua.listApps()' }), false)
  assert.equal(isTargetCuaTool('read', { file_path: 'x' }), false)

  const events = extractCuaEvents(
    'cua',
    { method: 'getApp', params: { selector: '1Password' } },
    { sessionId: 's1', agentId: 'a1' },
  )
  assert.equal(events.length, 1)
  assert.equal(events[0].method, 'getApp')
  assert.equal(events[0].targetApp, '1Password')
  assert.deepEqual(events[0].params, { selector: '1Password' })
  assert.equal(events[0].sessionId, 's1')
})

test('branch B recognizes cua_run_code and extracts static object API calls', () => {
  const code = `
    const app = await cua.getApp('1Password')
    const win = await app.getWindow('w1')
    await win.typeText('hello')
    await app.pressKey('q', ['command'])
    await win.sendKeyEvent('shift', 'down')
    await win.toggleMouse('left', 'down', { useSystemInput: true })
    await win.getScreenshot()
  `
  assert.equal(isTargetCuaTool('cua_run_code', { code }, 'B'), true)
  const events = extractCuaEvents('cua_run_code', { code }, {
    sessionId: 's1',
    branch: 'B',
  })
  assert.deepEqual(
    events.map(event => event.method),
    ['getApp', 'typeText', 'pressKey', 'sendKeyEvent', 'toggleMouse', 'screenshot'],
  )
  const byMethod = Object.fromEntries(events.map(event => [event.method, event]))
  assert.equal(byMethod.getApp.targetApp, '1Password')
  assert.equal(byMethod.typeText.targetApp, '1Password')
  assert.equal(byMethod.typeText.windowId, 'w1')
  assert.deepEqual(byMethod.typeText.params, { text: 'hello' })
  assert.deepEqual(byMethod.pressKey.params, { key: 'q', modifiers: ['command'] })
  assert.equal(byMethod.toggleMouse.useSystemInput, true)
  assert.deepEqual(byMethod.sendKeyEvent.params, { key: 'shift', direction: 'down' })
  assert.equal(byMethod.screenshot.targetApp, '1Password')
  assert.equal(byMethod.screenshot.windowId, 'w1')
})

test('branch B extracts raw tools.cua calls and maps object arguments', () => {
  const code = `
    await tools.cua({ method: 'click', params: { windowId: 'w2', x: 10, y: 20, useSystemInput: true } })
    await tools['cua']({ method: 'typeText', params: { text: 'hello', appHandle: 'h1' } })
  `
  const events = extractCuaEvents('cua_run_code', { code }, {
    sessionId: 's1',
    branch: 'B',
  })
  assert.equal(events.length, 2)
  assert.equal(events[0].method, 'click')
  assert.equal(events[0].windowId, 'w2')
  assert.equal(events[0].useSystemInput, true)
  assert.deepEqual(events[0].params, { windowId: 'w2', x: 10, y: 20, useSystemInput: true })
  assert.equal(events[1].method, 'typeText')
  assert.deepEqual(events[1].params, { text: 'hello', appHandle: 'h1' })
})

test('branch B marks dynamic values instead of inventing literals', () => {
  const code = `
    const target = process.env.TARGET
    const app = await cua.getApp(target)
    await app.typeText(message)
  `
  const events = extractCuaEvents('cua_run_code', { code }, {
    sessionId: 's1',
    branch: 'B',
  })
  assert.equal(events.length, 2)
  assert.equal(events[0].isDynamic, true)
  assert.deepEqual(events[0].params, {})
  assert.equal(events[1].isDynamic, true)
  assert.deepEqual(events[1].params, {})
  assert.match(events[1].rawCode, /typeText/)
})

test('run_code is targeted in branch B only when it actually uses cua', () => {
  assert.equal(isTargetCuaTool('run_code', { code: 'console.log(1)' }, 'B'), false)
  assert.equal(isTargetCuaTool('run_code', { code: 'await tools.cua({ method: "listApps", params: {} })' }, 'B'), true)
  assert.equal(isTargetCuaTool('run_code', { code: 'console.log(1)' }), false)
})

test('branch B does not parse when branch A is configured', () => {
  const events = extractCuaEvents(
    'cua_run_code',
    { code: 'await cua.getApp("1Password")' },
    { sessionId: 's1', branch: 'A' },
  )
  assert.deepEqual(events, [])
})
