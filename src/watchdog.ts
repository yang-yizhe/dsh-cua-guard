import type { CuaActionEvent } from './types.js'

export type ReleaseCallback = () => Promise<void> | void

export interface WatchdogReleasedInfo {
  sessionId: string
  heldInputs: string[]
  error?: unknown
}

export interface WatchdogOptions {
  idleMs?: number
  onReleased?: (info: WatchdogReleasedInfo) => void | Promise<void>
}

const MODIFIER_KEYS = new Set([
  'command', 'cmd', 'meta', '⌘',
  'alt', 'option', '⌥',
  'control', 'ctrl', '⌃',
  'shift', '⇧',
  'win', 'windows', 'super', 'fn',
])

function inputKey(event: CuaActionEvent): string | undefined {
  const direction = typeof event.params.direction === 'string' ? event.params.direction : undefined
  if (!direction) return undefined
  if (event.method === 'sendKeyEvent') {
    const key = typeof event.params.key === 'string' ? event.params.key : 'unknown'
    return `key:${key}`
  }
  if (event.method === 'toggleMouse') {
    const button = typeof event.params.mouseButton === 'string' ? event.params.mouseButton : 'left'
    const target = event.windowId
      ?? (typeof event.params.windowId === 'string' ? event.params.windowId : undefined)
      ?? event.targetApp
      ?? (typeof event.params.appHandle === 'string' ? event.params.appHandle : 'unknown')
    return `mouse:${target}:${button}`
  }
  return undefined
}

/**
 * Idle watchdog for inputs left held after a successful program return.
 *
 * It intentionally does not duplicate DSH's single-call timeout or crash
 * cleanup; it only covers the "program returned normally while a key or mouse
 * button is still down and the model goes idle" gap.
 */
export class InputWatchdog {
  private readonly defaultIdleMs: number
  private readonly held = new Map<string, Set<string>>()
  private readonly timers = new Map<string, NodeJS.Timeout>()
  private readonly callbacks = new Map<string, ReleaseCallback>()
  private readonly onReleased?: (info: WatchdogReleasedInfo) => void | Promise<void>

  constructor(options: WatchdogOptions = {}) {
    this.defaultIdleMs = options.idleMs ?? 15_000
    this.onReleased = options.onReleased
  }

  get idleMs(): number {
    return this.defaultIdleMs
  }

  onCallStart(sessionId: string): void {
    this.cancelTimer(sessionId)
  }

  onCallSuccess(
    sessionId: string,
    events: readonly CuaActionEvent[],
    releaseCallback: ReleaseCallback,
  ): void {
    if (sessionId) this.callbacks.set(sessionId, releaseCallback)
    let inputs = this.held.get(sessionId)
    if (!inputs) {
      inputs = new Set()
      this.held.set(sessionId, inputs)
    }
    for (const event of events) {
      const key = inputKey(event)
      if (!key) continue
      if (event.params.direction === 'down') inputs.add(key)
      else if (event.params.direction === 'up') inputs.delete(key)
    }
    if (inputs.size === 0) {
      this.held.delete(sessionId)
      this.cancelTimer(sessionId)
      return
    }
    this.armTimer(sessionId)
  }

  /** Called after a failed call so previously held inputs still get a timer. */
  onCallFailure(sessionId: string): void {
    const inputs = this.held.get(sessionId)
    if (inputs && inputs.size > 0) this.armTimer(sessionId)
    else this.cancelTimer(sessionId)
  }

  clear(sessionId: string): void {
    this.cancelTimer(sessionId)
    this.held.delete(sessionId)
    this.callbacks.delete(sessionId)
  }

  clearAll(): void {
    for (const sessionId of new Set([
      ...this.timers.keys(),
      ...this.held.keys(),
      ...this.callbacks.keys(),
    ])) {
      this.clear(sessionId)
    }
  }

  getHeldInputs(sessionId: string): string[] {
    return [...(this.held.get(sessionId) ?? [])]
  }

  getHeldModifiers(sessionId: string): string[] {
    const inputs = this.held.get(sessionId)
    if (!inputs) return []
    return [...inputs]
      .filter(input => input.startsWith('key:'))
      .map(input => input.slice('key:'.length))
      .filter(key => MODIFIER_KEYS.has(key.toLowerCase()))
  }

  getActiveTimers(): string[] {
    return [...this.timers.keys()]
  }

  private armTimer(sessionId: string): void {
    this.cancelTimer(sessionId)
    const timer = setTimeout(() => {
      void this.fire(sessionId)
    }, this.defaultIdleMs)
    timer.unref?.()
    this.timers.set(sessionId, timer)
  }

  private cancelTimer(sessionId: string): void {
    const timer = this.timers.get(sessionId)
    if (!timer) return
    clearTimeout(timer)
    this.timers.delete(sessionId)
  }

  private async fire(sessionId: string): Promise<void> {
    if (!this.timers.has(sessionId)) return
    this.timers.delete(sessionId)
    const heldInputs = [...(this.held.get(sessionId) ?? [])]
    if (heldInputs.length === 0) return
    const callback = this.callbacks.get(sessionId)
    // Clear before awaiting release so a new call that arrives during cleanup
    // starts from a clean held-input set.
    this.held.delete(sessionId)
    try {
      if (!callback) throw new Error('No release callback registered')
      await callback()
      await this.onReleased?.({ sessionId, heldInputs })
    } catch (error) {
      await this.onReleased?.({ sessionId, heldInputs, error })
    }
  }
}
