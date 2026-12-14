import test from 'node:test'
import assert from 'node:assert/strict'
import { InputWatchdog } from '../dist/watchdog.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function keyEvent(key, direction) {
  return {
    sessionId: 's1',
    toolName: 'cua',
    method: 'sendKeyEvent',
    params: { key, direction },
  }
}

function mouseEvent(button, direction, windowId = 'w1') {
  return {
    sessionId: 's1',
    toolName: 'cua',
    method: 'toggleMouse',
    windowId,
    params: { mouseButton: button, direction, windowId },
  }
}

test('a new call cancels the idle timer and a matching up clears held input', async () => {
  const released = []
  const watchdog = new InputWatchdog({
    idleMs: 25,
    onReleased: info => { released.push(info) },
  })
  const callback = () => { released.push('callback') }
  watchdog.onCallSuccess('s1', [keyEvent('shift', 'down')], callback)
  assert.deepEqual(watchdog.getHeldInputs('s1'), ['key:shift'])
  assert.deepEqual(watchdog.getActiveTimers(), ['s1'])

  watchdog.onCallStart('s1')
  assert.deepEqual(watchdog.getActiveTimers(), [])
  watchdog.onCallSuccess('s1', [keyEvent('shift', 'up')], callback)
  assert.deepEqual(watchdog.getHeldInputs('s1'), [])
  assert.deepEqual(watchdog.getActiveTimers(), [])
  await sleep(50)
  assert.deepEqual(released, [])
})

test('idle timeout triggers release callback and reports held inputs', async () => {
  const events = []
  let calls = 0
  const watchdog = new InputWatchdog({
    idleMs: 20,
    onReleased: info => { events.push(info) },
  })
  watchdog.onCallSuccess('s1', [keyEvent('shift', 'down')], () => {
    calls += 1
  })
  await sleep(55)
  assert.equal(calls, 1)
  assert.equal(events.length, 1)
  assert.equal(events[0].sessionId, 's1')
  assert.deepEqual(events[0].heldInputs, ['key:shift'])
  assert.equal(events[0].error, undefined)
  assert.deepEqual(watchdog.getHeldInputs('s1'), [])
  assert.deepEqual(watchdog.getActiveTimers(), [])
})

test('mouse down/up pairs per target window', async () => {
  let calls = 0
  const watchdog = new InputWatchdog({ idleMs: 20 })
  const callback = () => { calls += 1 }
  watchdog.onCallSuccess('s1', [mouseEvent('left', 'down', 'w1')], callback)
  assert.deepEqual(watchdog.getHeldInputs('s1'), ['mouse:w1:left'])
  watchdog.onCallSuccess('s1', [mouseEvent('left', 'up', 'w1')], callback)
  assert.deepEqual(watchdog.getHeldInputs('s1'), [])
  await sleep(45)
  assert.equal(calls, 0)
})

test('a failed call rearms the timer for previously held inputs', async () => {
  let calls = 0
  const watchdog = new InputWatchdog({ idleMs: 20 })
  watchdog.onCallSuccess('s1', [keyEvent('shift', 'down')], () => {
    calls += 1
  })
  watchdog.onCallStart('s1')
  assert.deepEqual(watchdog.getActiveTimers(), [])
  watchdog.onCallFailure('s1')
  assert.deepEqual(watchdog.getActiveTimers(), ['s1'])
  await sleep(50)
  assert.equal(calls, 1)
})

test('clear and clearAll remove timers and held state', async () => {
  let calls = 0
  const watchdog = new InputWatchdog({ idleMs: 20 })
  watchdog.onCallSuccess('s1', [keyEvent('shift', 'down')], () => { calls += 1 })
  watchdog.onCallSuccess('s2', [mouseEvent('left', 'down')], () => { calls += 1 })
  watchdog.clear('s1')
  assert.deepEqual(watchdog.getHeldInputs('s1'), [])
  assert.deepEqual(watchdog.getActiveTimers(), ['s2'])
  watchdog.clearAll()
  assert.deepEqual(watchdog.getActiveTimers(), [])
  assert.deepEqual(watchdog.getHeldInputs('s2'), [])
  await sleep(40)
  assert.equal(calls, 0)
})

test('release failures are reported to the audit callback', async () => {
  const events = []
  const watchdog = new InputWatchdog({
    idleMs: 15,
    onReleased: info => { events.push(info) },
  })
  watchdog.onCallSuccess('s1', [keyEvent('shift', 'down')], () => {
    throw new Error('release failed')
  })
  await sleep(40)
  assert.equal(events.length, 1)
  assert.match(events[0].error.message, /release failed/)
  assert.deepEqual(watchdog.getHeldInputs('s1'), [])
})

test('getHeldModifiers exposes held modifier keys only', () => {
  const watchdog = new InputWatchdog({ idleMs: 1000 })
  watchdog.onCallSuccess('s1', [
    keyEvent('command', 'down'),
    keyEvent('q', 'down'),
    mouseEvent('left', 'down'),
  ], () => {})
  assert.deepEqual(watchdog.getHeldModifiers('s1'), ['command'])
  watchdog.onCallSuccess('s1', [keyEvent('command', 'up')], () => {})
  assert.deepEqual(watchdog.getHeldModifiers('s1'), [])
  watchdog.clearAll()
})
