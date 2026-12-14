import test from 'node:test'
import assert from 'node:assert/strict'
import { DesktopMutex, resolveLock, resolveLockLevel } from '../dist/mutex.js'

function event(overrides = {}) {
  return {
    sessionId: 's1',
    toolName: 'cua',
    method: 'listApps',
    params: {},
    ...overrides,
  }
}

test('resolveLock classifies read-only, window, and global operations', () => {
  assert.deepEqual(resolveLock([
    event({ method: 'listApps' }),
    event({ method: 'listWindows' }),
    event({ method: 'getState', windowId: 'w1', params: { windowId: 'w1' } }),
    event({ method: 'screenshot', windowId: 'w1', params: { windowId: 'w1' } }),
  ]), { level: 'NONE', key: '' })

  assert.deepEqual(resolveLock([
    event({ method: 'typeText', windowId: 'w1', targetApp: 'TextEdit', params: { windowId: 'w1', text: 'hi' } }),
  ]), { level: 'WINDOW', key: 'window:w1' })

  assert.deepEqual(resolveLock([
    event({ method: 'getApp', targetApp: 'TextEdit', params: { selector: 'TextEdit' } }),
  ]), { level: 'WINDOW', key: 'app:TextEdit' })

  assert.equal(resolveLockLevel([
    event({ method: 'click', useSystemInput: true, windowId: 'w1', params: { windowId: 'w1', x: 1, y: 2, useSystemInput: true } }),
  ]), 'GLOBAL')

  assert.equal(resolveLockLevel([
    event({ method: 'pressKey', targetApp: 'TextEdit', params: { key: 'a', modifiers: [] } }),
  ]), 'GLOBAL')

  assert.equal(resolveLockLevel([
    event({ method: 'activate', targetApp: 'TextEdit', params: { appHandle: 'h1' } }),
  ]), 'GLOBAL')

  assert.equal(resolveLockLevel([
    event({ method: 'typeText', windowId: 'w1', params: { windowId: 'w1', text: 'a' } }),
    event({ method: 'typeText', windowId: 'w2', params: { windowId: 'w2', text: 'b' } }),
  ]), 'GLOBAL')

  assert.equal(resolveLockLevel([
    event({ method: 'dynamic', isDynamic: true, params: {} }),
  ]), 'GLOBAL')
})

test('read-only calls never block and return NONE tickets', async () => {
  const mutex = new DesktopMutex()
  const global = await mutex.acquire('GLOBAL', 'global', 'A', 1000)
  const readOnly = await mutex.acquire('NONE', '', 'B', 1000)
  assert.equal(readOnly.level, 'NONE')
  assert.equal(mutex.getStatus().locks.length, 1)
  mutex.release(readOnly)
  mutex.release(global)
})

test('same-session global requests queue FIFO and release hands off to the waiter', async () => {
  const mutex = new DesktopMutex()
  const first = await mutex.acquire('GLOBAL', 'global', 'A', 1000)
  let secondDone = false
  const secondPromise = mutex.acquire('GLOBAL', 'global', 'A', 1000).then(ticket => {
    secondDone = true
    return ticket
  })
  await Promise.resolve()
  assert.equal(secondDone, false)
  assert.equal(mutex.getStatus().waiting.length, 1)
  mutex.release(first)
  const second = await secondPromise
  assert.equal(secondDone, true)
  assert.equal(second.level, 'GLOBAL')
  mutex.release(second)
  assert.equal(mutex.getStatus().locks.length, 0)
  assert.equal(mutex.getStatus().waiting.length, 0)
})

test('cross-session conflicts fail immediately with ERR_DESKTOP_BUSY', async () => {
  const mutex = new DesktopMutex()
  const global = await mutex.acquire('GLOBAL', 'global', 'A', 1000)
  await assert.rejects(
    mutex.acquire('GLOBAL', 'global', 'B', 1000),
    error => error.code === 'ERR_DESKTOP_BUSY' && /held by session A/.test(error.message),
  )
  mutex.release(global)

  const windowLock = await mutex.acquire('WINDOW', 'window:w1', 'A', 1000)
  await assert.rejects(
    mutex.acquire('WINDOW', 'window:w1', 'B', 1000),
    error => error.code === 'ERR_DESKTOP_BUSY',
  )
  await assert.rejects(
    mutex.acquire('GLOBAL', 'global', 'B', 1000),
    error => error.code === 'ERR_DESKTOP_BUSY',
  )
  mutex.release(windowLock)
})

test('window locks on different keys coexist across sessions', async () => {
  const mutex = new DesktopMutex()
  const first = await mutex.acquire('WINDOW', 'window:w1', 'A', 1000)
  const second = await mutex.acquire('WINDOW', 'window:w2', 'B', 1000)
  const third = await mutex.acquire('WINDOW', 'window:w3', 'A', 1000)
  assert.equal(mutex.getStatus().locks.length, 3)
  mutex.release(first)
  mutex.release(second)
  mutex.release(third)
  assert.equal(mutex.getStatus().locks.length, 0)
})

test('waiting for a same-session lock times out with ERR_DESKTOP_TIMEOUT', async () => {
  const mutex = new DesktopMutex()
  const held = await mutex.acquire('GLOBAL', 'global', 'A', 1000)
  await assert.rejects(
    mutex.acquire('GLOBAL', 'global', 'A', 20),
    error => error.code === 'ERR_DESKTOP_TIMEOUT' && /timed out/.test(error.message),
  )
  assert.equal(mutex.getStatus().waiting.length, 0)
  mutex.release(held)
})

test('forceReleaseAll clears locks and rejects waiters with ERR_DESKTOP_RELEASED', async () => {
  const mutex = new DesktopMutex()
  const held = await mutex.acquire('GLOBAL', 'global', 'A', 1000)
  const waiting = mutex.acquire('GLOBAL', 'global', 'A', 1000)
  await Promise.resolve()
  const released = mutex.forceReleaseAll()
  assert.equal(released, 1)
  await assert.rejects(waiting, error => error.code === 'ERR_DESKTOP_RELEASED')
  assert.equal(mutex.getStatus().locks.length, 0)
  assert.equal(mutex.getStatus().waiting.length, 0)
  mutex.release(held)
  const fresh = await mutex.acquire('GLOBAL', 'global', 'B', 1000)
  assert.equal(fresh.sessionId, 'B')
  mutex.release(fresh)
})

test('same-session waiters do not bypass cross-session busy or block an unrelated free window', async () => {
  const mutex = new DesktopMutex()
  const aW1 = await mutex.acquire('WINDOW', 'window:w1', 'A', 1000)
  const bW2 = await mutex.acquire('WINDOW', 'window:w2', 'B', 1000)
  const waitingW1 = mutex.acquire('WINDOW', 'window:w1', 'A', 1000)
  await Promise.resolve()
  assert.equal(mutex.getStatus().waiting.length, 1)
  await assert.rejects(
    mutex.acquire('WINDOW', 'window:w2', 'A', 1000),
    error => error.code === 'ERR_DESKTOP_BUSY',
  )
  const freeW3 = await mutex.acquire('WINDOW', 'window:w3', 'A', 1000)
  assert.equal(freeW3.level, 'WINDOW')
  assert.equal(freeW3.key, 'window:w3')
  mutex.release(aW1)
  const waitedW1 = await waitingW1
  assert.equal(waitedW1.key, 'window:w1')
  mutex.release(freeW3)
  mutex.release(waitedW1)
  mutex.release(bW2)
  assert.equal(mutex.getStatus().locks.length, 0)
  assert.equal(mutex.getStatus().waiting.length, 0)
})
