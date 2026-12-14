import {
  DesktopBusyError,
  DesktopReleasedError,
  DesktopTimeoutError,
  type CuaActionEvent,
  type LockLevel,
  type LockStatus,
  type LockTicket,
} from './types.js'

const READONLY_METHODS = new Set([
  'getCapabilities',
  'listApps',
  'findApps',
  'listWindows',
  'getWindows',
  'getState',
  'getAccessibilityTree',
  'screenshot',
  'getScreenshot',
  'listActions',
  'getActionSchema',
])

const INPUT_METHODS = new Set([
  'pressKey',
  'sendKeyEvent',
  'typeText',
  'paste',
  'toggleMouse',
  'mouseMove',
  'click',
  'drag',
  'scroll',
  'invoke',
  'performAction',
  'setValue',
  'selectText',
])

function stringParam(event: CuaActionEvent, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = event.params[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return undefined
}

export interface ResolvedLock {
  level: LockLevel
  key: string
}

/**
 * Derive the lock level and fine-grained key for a batch of events.
 *
 * Level 0: read-only observations.
 * Level 1: background operations with an explicit window or application key.
 * Level 2: explicit system input, activate, unknown targets, or multiple
 *          independent targets in one outer program call.
 */
export function resolveLock(events: readonly CuaActionEvent[]): ResolvedLock {
  if (events.length === 0) return { level: 'NONE', key: '' }

  const keys = new Set<string>()
  let needsGlobal = false

  for (const event of events) {
    if (READONLY_METHODS.has(event.method)) continue

    if (event.useSystemInput === true) {
      needsGlobal = true
      break
    }
    if (event.method === 'activate' || event.method === 'launchApp') {
      needsGlobal = true
      break
    }

    const windowId = event.windowId ?? stringParam(event, ['windowId'])
    const appId = event.targetApp
      ?? stringParam(event, ['appId', 'appName', 'appHandle', 'selector'])

    if (INPUT_METHODS.has(event.method) && !windowId) {
      needsGlobal = true
      break
    }
    if (event.params.dynamic === true || (event.isDynamic && !windowId && !appId)) {
      needsGlobal = true
      break
    }

    if (windowId) keys.add(`window:${windowId}`)
    else if (appId) keys.add(`app:${appId}`)
    else {
      needsGlobal = true
      break
    }
  }

  if (needsGlobal) return { level: 'GLOBAL', key: 'global' }
  if (keys.size === 0) return { level: 'NONE', key: '' }
  if (keys.size > 1) return { level: 'GLOBAL', key: 'global' }
  return { level: 'WINDOW', key: [...keys][0]! }
}

export function resolveLockLevel(events: readonly CuaActionEvent[]): LockLevel {
  return resolveLock(events).level
}

interface Waiter {
  sessionId: string
  level: LockLevel
  key: string
  queuedAt: number
  resolve: (ticket: LockTicket) => void
  reject: (error: unknown) => void
  timer?: NodeJS.Timeout
}

/**
 * Tiered desktop mutex.
 *
 * Same-session conflicting requests queue FIFO. Cross-session conflicts fail
 * immediately with ERR_DESKTOP_BUSY so a background session can never wait on
 * (or steal) the user's foreground desktop.
 */
export class DesktopMutex {
  private globalLock: LockTicket | undefined
  private readonly windowLocks = new Map<string, LockTicket>()
  private readonly waiters: Waiter[] = []
  private sequence = 0

  async acquire(
    level: LockLevel,
    key: string,
    sessionId: string,
    timeoutMs = 30_000,
  ): Promise<LockTicket> {
    const ticket: LockTicket = {
      id: `${sessionId}:${++this.sequence}`,
      level,
      key: level === 'NONE' ? key : level === 'GLOBAL' ? 'global' : key,
      sessionId,
      acquiredAt: Date.now(),
    }
    if (level === 'NONE') return ticket

    const normalizedKey = ticket.key
    const holders = this.conflictingHolders(level, normalizedKey)
    const other = holders.find(holder => holder.sessionId !== sessionId)
    if (other) {
      throw this.busyError(sessionId, level, normalizedKey, other)
    }
    const conflictingWaiter = this.waiters.some(waiter => waiter.sessionId === sessionId
      && this.requestsConflict(level, normalizedKey, waiter.level, waiter.key))
    if (holders.length === 0 && !conflictingWaiter) {
      this.install(ticket)
      return ticket
    }
    return this.enqueue(level, normalizedKey, sessionId, timeoutMs)
  }

  release(ticket: LockTicket | undefined): void {
    if (!ticket || ticket.level === 'NONE') return
    if (ticket.level === 'GLOBAL') {
      if (this.globalLock?.id === ticket.id) this.globalLock = undefined
    } else if (this.windowLocks.get(ticket.key)?.id === ticket.id) {
      this.windowLocks.delete(ticket.key)
    }
    this.drain()
  }

  forceReleaseAll(): number {
    const released = (this.globalLock ? 1 : 0) + this.windowLocks.size
    this.globalLock = undefined
    this.windowLocks.clear()
    const waiters = this.waiters.splice(0)
    for (const waiter of waiters) {
      if (waiter.timer) clearTimeout(waiter.timer)
      waiter.reject(new DesktopReleasedError(
        'ERR_DESKTOP_RELEASED: desktop locks were force-released',
        { sessionId: waiter.sessionId, level: waiter.level, key: waiter.key },
      ))
    }
    return released
  }

  getStatus(): LockStatus {
    const locks: LockStatus['locks'] = []
    if (this.globalLock) {
      locks.push({
        id: this.globalLock.id,
        level: this.globalLock.level,
        key: this.globalLock.key,
        sessionId: this.globalLock.sessionId,
        acquiredAt: this.globalLock.acquiredAt,
      })
    }
    for (const lock of this.windowLocks.values()) {
      locks.push({
        id: lock.id,
        level: lock.level,
        key: lock.key,
        sessionId: lock.sessionId,
        acquiredAt: lock.acquiredAt,
      })
    }
    return {
      locks,
      waiting: this.waiters.map(waiter => ({
        sessionId: waiter.sessionId,
        level: waiter.level,
        key: waiter.key,
        queuedAt: waiter.queuedAt,
      })),
    }
  }

  private install(ticket: LockTicket): void {
    if (ticket.level === 'GLOBAL') this.globalLock = ticket
    else this.windowLocks.set(ticket.key, ticket)
  }

  private conflictingHolders(level: LockLevel, key: string): LockTicket[] {
    const result: LockTicket[] = []
    if (level === 'GLOBAL') {
      if (this.globalLock) result.push(this.globalLock)
      result.push(...this.windowLocks.values())
      return result
    }
    if (this.globalLock) result.push(this.globalLock)
    const windowLock = this.windowLocks.get(key)
    if (windowLock) result.push(windowLock)
    return result
  }

  private enqueue(
    level: LockLevel,
    key: string,
    sessionId: string,
    timeoutMs: number,
  ): Promise<LockTicket> {
    return new Promise<LockTicket>((resolve, reject) => {
      const waiter: Waiter = {
        sessionId,
        level,
        key,
        queuedAt: Date.now(),
        resolve,
        reject,
      }
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          const index = this.waiters.indexOf(waiter)
          if (index >= 0) {
            this.waiters.splice(index, 1)
            this.drain()
          }
          const holder = this.conflictingHolders(level, key)[0]
          reject(new DesktopTimeoutError(
            `ERR_DESKTOP_TIMEOUT: timed out after ${timeoutMs}ms waiting for desktop lock ${key}`,
            {
              sessionId,
              level,
              key,
              ...(holder ? { holder: { sessionId: holder.sessionId, level: holder.level, key: holder.key } } : {}),
            },
          ))
        }, timeoutMs)
        waiter.timer.unref?.()
      }
      this.waiters.push(waiter)
    })
  }

  private drain(): void {
    let index = 0
    while (index < this.waiters.length) {
      const waiter = this.waiters[index]!
      const earlierConflict = this.waiters
        .slice(0, index)
        .some(other => other.sessionId === waiter.sessionId
          && this.requestsConflict(waiter.level, waiter.key, other.level, other.key))
      if (!earlierConflict && this.conflictingHolders(waiter.level, waiter.key).length === 0) {
        this.waiters.splice(index, 1)
        if (waiter.timer) clearTimeout(waiter.timer)
        const ticket: LockTicket = {
          id: `${waiter.sessionId}:${++this.sequence}`,
          level: waiter.level,
          key: waiter.key,
          sessionId: waiter.sessionId,
          acquiredAt: Date.now(),
        }
        this.install(ticket)
        waiter.resolve(ticket)
        // Restart scanning because the granted lock may block later waiters.
        index = 0
      } else {
        index += 1
      }
    }
  }

  private requestsConflict(
    leftLevel: LockLevel,
    leftKey: string,
    rightLevel: LockLevel,
    rightKey: string,
  ): boolean {
    if (leftLevel === 'GLOBAL' || rightLevel === 'GLOBAL') return true
    return leftLevel === 'WINDOW' && rightLevel === 'WINDOW' && leftKey === rightKey
  }

  private busyError(
    sessionId: string,
    level: LockLevel,
    key: string,
    holder: LockTicket,
  ): DesktopBusyError {
    return new DesktopBusyError(
      `ERR_DESKTOP_BUSY: desktop is busy (${holder.level} ${holder.key} held by session ${holder.sessionId})`,
      {
        sessionId,
        level,
        key,
        holder: { sessionId: holder.sessionId, level: holder.level, key: holder.key },
      },
    )
  }
}
