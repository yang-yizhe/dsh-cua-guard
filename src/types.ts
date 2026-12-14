/**
 * Shared types for dsh-cua-guard. This module deliberately has no Cordis or
 * DSH runtime imports so it can be exercised by standalone unit tests.
 */

export type GuardMode = 'strict' | 'balanced' | 'audit'

export type AdapterBranch = 'A' | 'B'

export type PolicyOutcome = 'ALLOW' | 'ASK' | 'DENY'

export type LockLevel = 'NONE' | 'WINDOW' | 'GLOBAL'

/** Levels as numeric constants are avoided; the string union is the public API. */
export const LockLevel = {
  NONE: 'NONE',
  WINDOW: 'WINDOW',
  GLOBAL: 'GLOBAL',
} as const satisfies Record<string, LockLevel>

export type HeadlessAskFallback = 'deny' | 'allow'

export type AuditDecision = 'ALLOWED' | 'BLOCKED' | 'ASK_REQUIRED' | 'WATCHDOG_RELEASE'

export type AgentLike = {
  readonly id: string
}

export interface GuardConfig {
  /** Runtime protection mode. `balanced` is the documented default. */
  mode: GuardMode
  /** What to do with an ASK when the host has no interactive approval path. */
  headlessAskFallback: HeadlessAskFallback
  /** Backwards-compatible alias for {@link redactAllTypedText}. */
  redactTypeText: boolean
  /** Mask all typeText/paste payloads, not only credential-looking ones. */
  redactAllTypedText: boolean
  /**
   * In audit mode, still enforce Tier 1 hard deny rules (sensitive apps and
   * dangerous shortcuts). Default true so audit mode cannot disable the hard
   * safety floor.
   */
  auditModeKeepsHardDeny: boolean
  /** Built-in process/application deny list, merged additively with user rules. */
  sensitiveApps: string[]
  /** Built-in physical shortcut deny list, merged additively with user rules. */
  dangerousShortcuts: string[]
  /** Built-in high-risk window title patterns, merged additively. */
  sensitiveWindowPatterns: string[]
  /** Built-in dangerous text patterns, merged additively. */
  dangerousTextPatterns: string[]
  /** Built-in high-risk interaction semantics, merged additively. */
  sensitiveIntentPatterns: string[]
  /** Ask before pressing Enter in a messaging application. */
  confirmBeforeSend: boolean
  /** Idle delay before held keys/buttons are released. */
  watchdogIdleMs: number
  /** Same-session FIFO wait budget before a lock request times out. */
  mutexTimeoutMs: number
  /** `auto` resolves to the probe-confirmed branch on this DSH release. */
  adapter: 'auto' | AdapterBranch
  /** Explicit headless override; otherwise inferred from the approval service. */
  headless: boolean | null
  /** Optional audit output directory; defaults to `~/.dsh/cua-guard`. */
  auditDir: string | null
  /** Optional report output path; defaults to `<auditDir>/audit-report.html`. */
  reportPath: string | null
  /** Maximum screenshot bytes embedded into a self-contained report. */
  maxEmbeddedScreenshotBytes: number
}

export interface CuaActionEvent {
  sessionId: string
  agentId?: string
  toolName: string
  /** Canonical CUA operation, e.g. getApp, click, typeText, pressKey. */
  method: string
  targetApp?: string
  windowId?: string
  windowTitle?: string
  useSystemInput?: boolean
  params: Record<string, unknown>
  rawCode?: string
  /** True when branch B encountered a value it could not evaluate statically. */
  isDynamic?: boolean
  /** Stable identifier used for pairing and audit correlation. */
  callId?: string
}

export interface PolicyContext {
  /** Whether an interactive approval surface is available. */
  interactive?: boolean
  /** Explicit headless flag; takes precedence over `interactive`. */
  headless?: boolean
  /** Optional transport hint used for diagnostics. */
  transport?: string
  /** Modifier keys currently held down by this session. */
  heldModifiers?: readonly string[]
}

export interface PolicyDecision {
  decision: PolicyOutcome
  ruleId?: string
  reason?: string
  ruleIds?: string[]
  tier?: 1 | 2 | 3
  /** Present in audit mode when a rule would otherwise have intervened. */
  wouldBe?: PolicyOutcome
}

export interface AuditRecord {
  timestamp: string
  sessionId: string
  agentId?: string
  toolName: string
  method?: string
  targetApp?: string
  windowTitle?: string
  decision: AuditDecision
  ruleId?: string
  reason?: string
  sanitizedPayload: string
  screenshotRef?: string
  durationMs?: number
  /**
   * Optional outcome metadata; existing consumers can ignore it.
   * True when the tool call completed without an error.
   */
  success?: boolean
  /** Lock level used for the call, if applicable. */
  lockLevel?: LockLevel
}

export interface LockTicket {
  id: string
  level: LockLevel
  key: string
  sessionId: string
  acquiredAt: number
}

export interface LockStatus {
  locks: Array<{ id: string; level: LockLevel; key: string; sessionId: string; acquiredAt: number }>
  waiting: Array<{ sessionId: string; level: LockLevel; key: string; queuedAt: number }>
}

export class DesktopBusyError extends Error {
  readonly code: string
  readonly sessionId: string
  readonly level: LockLevel
  readonly key: string
  readonly holder?: { sessionId: string; level: LockLevel; key: string }

  constructor(message: string, details: {
    code?: string
    sessionId: string
    level: LockLevel
    key: string
    holder?: { sessionId: string; level: LockLevel; key: string }
  }) {
    super(message)
    this.name = 'DesktopBusyError'
    this.code = details.code ?? 'ERR_DESKTOP_BUSY'
    this.sessionId = details.sessionId
    this.level = details.level
    this.key = details.key
    this.holder = details.holder
  }
}

export class DesktopTimeoutError extends DesktopBusyError {
  constructor(message: string, details: {
    sessionId: string
    level: LockLevel
    key: string
    holder?: { sessionId: string; level: LockLevel; key: string }
  }) {
    super(message, { ...details, code: 'ERR_DESKTOP_TIMEOUT' })
    this.name = 'DesktopTimeoutError'
  }
}

export class DesktopReleasedError extends DesktopBusyError {
  constructor(message: string, details: {
    sessionId: string
    level: LockLevel
    key: string
  }) {
    super(message, { ...details, code: 'ERR_DESKTOP_RELEASED' })
    this.name = 'DesktopReleasedError'
  }
}
