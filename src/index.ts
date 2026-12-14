import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { adapterSummary, extractCuaEvents, isTargetCuaTool } from './adapter.js'
import {
  AuditLogger,
  extractScreenshotRefs,
  sanitize,
  sanitizeEvent,
  sanitizeEventPayload,
} from './audit.js'
import { DesktopMutex, resolveLock } from './mutex.js'
import {
  DEFAULT_CONFIG_PATH,
  PolicyEngine,
  RULE_IDS,
  defaultGuardConfig,
  loadGuardConfig,
} from './policy.js'
import { resolveAdapterBranch } from './probe.js'
import { generateReport } from './report.js'
import type {
  AdapterBranch,
  AuditDecision,
  AuditRecord,
  CuaActionEvent,
  GuardConfig,
  GuardMode,
  LockLevel,
  LockTicket,
  PolicyContext,
  PolicyDecision,
} from './types.js'
import {
  DesktopBusyError,
  type AgentLike,
} from './types.js'
import { InputWatchdog } from './watchdog.js'

export const name = 'dsh-cua-guard'
export const inject = ['tools']

interface ToolExecutionLike {
  callId?: string
  rootCallId?: string
  name: string
  arguments: unknown
  agent?: AgentLike
  signal?: AbortSignal
}

interface ToolResultLike {
  isError: boolean
  value?: unknown
  content?: unknown
  error?: {
    message?: string
    info?: { name?: string; code?: string }
  }
}

type Listener = (...args: any[]) => any

interface HostContextLike {
  logger?: {
    warn?: (message: string, ...args: unknown[]) => void
    info?: (message: string, ...args: unknown[]) => void
    error?: (message: string, ...args: unknown[]) => void
  }
  on?: (event: string, listener: Listener) => (() => void) | void
  effect?: (callback: () => void | (() => void | Promise<void>)) => unknown
  get?: (name: string) => unknown
  tools?: {
    register: (tool: ToolDefinitionLike) => (() => void) | void
  }
}

interface ToolDefinitionLike {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: {
    schema: Record<string, unknown>
    render: (args: unknown, value: unknown) => unknown[]
  }
  execute: (args: Record<string, unknown>, exec: ToolExecutionLike) => Promise<unknown>
}

interface RuntimeSkillLike {
  register?: (skill: Record<string, unknown>) => (() => void) | void
}

interface AttachmentServiceLike {
  imageHostPath?: (ref: unknown) => string | undefined
}

interface CuaProgramsLike {
  release?: (agent: AgentLike) => Promise<void> | void
  releaseInputs?: (agent: AgentLike) => Promise<void> | void
}

interface AgentsServiceLike {
  list?: () => AgentLike[]
}

interface PendingCall {
  exec: ToolExecutionLike
  events: CuaActionEvent[]
  policy: PolicyDecision
  branch: AdapterBranch
  startedAt: number
  lockLevel?: LockLevel
  busy?: DesktopBusyError
}

interface CachedApp {
  displayName?: string
  id?: string
  identity?: string
}

interface CachedWindow {
  title: string
  appName?: string
  isOnScreen?: boolean
}

interface SessionCache {
  apps: Map<string, string>
  knownApps: Map<string, CachedApp>
  windows: Map<string, CachedWindow>
  appWindows: Map<string, Set<string>>
  appLastWindow: Map<string, string>
}

export interface GuardInstallOptions {
  config?: GuardConfig
  configPath?: string
}

export interface GuardController {
  config: GuardConfig
  policy: PolicyEngine
  mutex: DesktopMutex
  watchdog: InputWatchdog
  audit: AuditLogger
  toolDefinitions: ToolDefinitionLike[]
  dispose: () => Promise<void>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function getService<T>(ctx: HostContextLike, name: string): T | undefined {
  if (typeof ctx.get !== 'function') return undefined
  try {
    return ctx.get(name) as T | undefined
  } catch {
    return undefined
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function toolCallKey(exec: ToolExecutionLike): string {
  const session = exec.agent?.id ?? ''
  return `${session}:${String(exec.callId ?? exec.rootCallId ?? '')}`
}

function sessionIdOf(exec: ToolExecutionLike): string {
  return exec.agent?.id ?? 'unknown'
}

function renderValue(_args: unknown, value: unknown): unknown[] {
  return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }]
}

function objectOutput(): Record<string, unknown> {
  return { type: 'object', additionalProperties: true }
}

function boolResult(isError: boolean, error: DesktopBusyError): ToolResultLike {
  const message = error.message
  return {
    isError,
    content: [{ type: 'text', text: `Error: ${message}` }],
    error: { message, info: { name: error.name, code: error.code } },
  }
}

function isBusyResult(result: ToolResultLike): boolean {
  const code = result.error?.info?.code
  return code === 'ERR_DESKTOP_BUSY' || code === 'ERR_DESKTOP_TIMEOUT' || code === 'ERR_DESKTOP_RELEASED'
}

const POLICY_WRITE_ACTIONS = new Set([
  'set_mode',
  'allow_rule',
  'revoke_rule',
  'reset_session',
])

const APP_LEVEL_WINDOW_METHODS = new Set([
  'activate',
  'show',
  'launchApp',
  'click',
  'drag',
  'mouseMove',
  'toggleMouse',
  'scroll',
  'invoke',
  'performAction',
  'setValue',
  'selectText',
  'typeText',
  'paste',
  'pressKey',
  'sendKeyEvent',
])

function policyWriteReason(
  action: string,
  args: Record<string, unknown>,
): { en: string; zh: string } {
  const mode = typeof args.mode === 'string' ? args.mode : undefined
  const ruleId = typeof args.ruleId === 'string' ? args.ruleId : undefined
  if (action === 'set_mode' && mode === 'audit') {
    return {
      en: 'Approval required to switch dsh-cua-guard to audit mode: policy ASK gates are downgraded to logged allows. Sensitive-app and dangerous-shortcut hard denies remain active unless auditModeKeepsHardDeny is false [cua-guard-policy]',
      zh: '需要审批：将 dsh-cua-guard 切换到 audit 模式会把大部分 ASK 审批降级为记录放行；敏感应用与高危快捷键硬拒绝默认仍有效，除非将 auditModeKeepsHardDeny 设为 false [cua-guard-policy]',
    }
  }
  if (action === 'set_mode') {
    return {
      en: `Approval required to switch dsh-cua-guard mode to ${mode ?? 'unknown'} [cua-guard-policy]`,
      zh: `需要审批：将 dsh-cua-guard 模式切换为 ${mode ?? '未知'} [cua-guard-policy]`,
    }
  }
  const detail = ruleId ? `: ${ruleId}` : ''
  const zhDetail = ruleId ? `：${ruleId}` : ''
  return {
    en: `Approval required to modify dsh-cua-guard session policy (${action}${detail}) [cua-guard-policy]`,
    zh: `需要审批：修改 dsh-cua-guard 会话策略（${action}${zhDetail}）[cua-guard-policy]`,
  }
}

function policyDisplayReason(decision: PolicyDecision): string {
  const suffix = decision.ruleId ? ` [${decision.ruleId}]` : ''
  return `${decision.reason ?? 'Blocked by dsh-cua-guard'}${suffix}`
}

function askDisplayReason(decision: PolicyDecision): { en: string; zh: string } {
  const en = policyDisplayReason(decision)
  const zhMap: Record<string, string> = {
    [RULE_IDS.highRiskWindow]: '需要审批：高风险窗口标题（支付、转账、删除或生产环境）',
    [RULE_IDS.dangerousText]: '需要审批：危险命令或输入文本',
    [RULE_IDS.highRiskIntent]: '需要审批：高风险操作语义（转账、付款、删除或注销账号）',
    [RULE_IDS.strictTypeText]: '严格模式需要审批：文本输入',
    [RULE_IDS.strictSystemClick]: '严格模式需要审批：系统输入点击',
    [RULE_IDS.confirmBeforeSend]: '发送消息前需要审批',
  }
  return {
    en,
    zh: `${zhMap[decision.ruleId ?? ''] ?? '需要审批：命中 dsh-cua-guard 敏感规则'}${decision.ruleId ? ` [${decision.ruleId}]` : ''}`,
  }
}

function stripFrontmatter(markdown: string): { body: string; description?: string; whenToUse?: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(markdown)
  if (!match) return { body: markdown }
  const body = markdown.slice(match[0].length)
  const metadata = match[1] ?? ''
  const description = /^description:\s*(.+)$/m.exec(metadata)?.[1]?.trim().replace(/^["']|["']$/g, '')
  const whenToUse = /^when-to-use:\s*(.+)$/m.exec(metadata)?.[1]?.trim().replace(/^["']|["']$/g, '')
  return {
    body,
    ...(description ? { description } : {}),
    ...(whenToUse ? { whenToUse } : {}),
  }
}

export function installGuard(
  ctx: HostContextLike,
  options: GuardInstallOptions = {},
): GuardController {
  const logWarn = (message: string): void => {
    try {
      ctx.logger?.warn?.(message)
    } catch {
      // Logging must never affect guard installation.
    }
  }

  let config: GuardConfig
  if (options.config) {
    config = {
      ...defaultGuardConfig(),
      ...options.config,
      sensitiveApps: [...options.config.sensitiveApps],
      dangerousShortcuts: [...options.config.dangerousShortcuts],
      sensitiveWindowPatterns: [...options.config.sensitiveWindowPatterns],
      dangerousTextPatterns: [...options.config.dangerousTextPatterns],
      sensitiveIntentPatterns: [...options.config.sensitiveIntentPatterns],
    }
  } else {
    const loaded = loadGuardConfig(options.configPath ?? DEFAULT_CONFIG_PATH, { warn: logWarn })
    config = loaded.config
  }

  const branch = resolveAdapterBranch(config.adapter)
  const policy = new PolicyEngine(config)
  const mutex = new DesktopMutex()
  const audit = new AuditLogger(config, {
    onError: error => logWarn(`dsh-cua-guard audit write failed: ${errorMessage(error)}`),
  })
  const watchdog = new InputWatchdog({
    idleMs: config.watchdogIdleMs,
    onReleased: info => {
      const record: AuditRecord = {
        timestamp: new Date().toISOString(),
        sessionId: info.sessionId,
        toolName: 'cua',
        method: 'release',
        decision: 'WATCHDOG_RELEASE',
        ruleId: 'watchdog.idle',
        reason: info.error
          ? `Watchdog release failed after ${config.watchdogIdleMs}ms idle: ${errorMessage(info.error)}`
          : `Released held inputs after ${config.watchdogIdleMs}ms idle: ${info.heldInputs.join(', ')}`,
        sanitizedPayload: JSON.stringify({ heldInputs: info.heldInputs, idleMs: config.watchdogIdleMs }),
        success: !info.error,
      }
      void audit.append(record)
    },
  })

  const disposers: Array<() => void | Promise<void>> = []
  const pending = new Map<string, PendingCall>()
  const sessionAgents = new Map<string, AgentLike>()
  const sessionCache = new Map<string, SessionCache>()
  let disposed = false

  const addListener = (event: string, listener: Listener): void => {
    if (typeof ctx.on !== 'function') return
    try {
      const dispose = ctx.on(event, listener)
      if (typeof dispose === 'function') disposers.push(dispose)
    } catch (error) {
      logWarn(`dsh-cua-guard could not register ${event}: ${errorMessage(error)}`)
    }
  }

  const cacheFor = (sessionId: string): SessionCache => {
    let cache = sessionCache.get(sessionId)
    if (!cache) {
      cache = {
        apps: new Map(),
        knownApps: new Map(),
        windows: new Map(),
        appWindows: new Map(),
        appLastWindow: new Map(),
      }
      sessionCache.set(sessionId, cache)
    }
    return cache
  }

  const enrichEvents = (sessionId: string, events: CuaActionEvent[]): CuaActionEvent[] => {
    const cache = sessionCache.get(sessionId)
    if (!cache) return events
    return events.map(event => {
      let targetApp = event.targetApp
      let windowTitle = event.windowTitle
      const appHandle = typeof event.params.appHandle === 'string' ? event.params.appHandle : undefined
      if (event.method === 'getApp' && typeof event.params.selector === 'string') {
        const selector = event.params.selector
        const known = cache.knownApps.get(selector)
        if (known) {
          targetApp = [...new Set([
            selector,
            known.displayName,
            known.id,
            known.identity,
          ].filter((value): value is string => typeof value === 'string' && value.length > 0))].join(' ')
        }
      }
      if (!targetApp && appHandle) targetApp = cache.apps.get(appHandle)
      if (!windowTitle && event.windowId) windowTitle = cache.windows.get(event.windowId)?.title
      if (!targetApp && event.windowId) targetApp = cache.windows.get(event.windowId)?.appName
      if (!windowTitle && appHandle && APP_LEVEL_WINDOW_METHODS.has(event.method)) {
        const lastWindow = cache.appLastWindow.get(appHandle)
        const lastTitle = lastWindow ? cache.windows.get(lastWindow)?.title : undefined
        if (lastTitle) {
          windowTitle = lastTitle
        } else {
          const ids = [...(cache.appWindows.get(appHandle) ?? [])]
          if (ids.length === 1) {
            windowTitle = cache.windows.get(ids[0]!)?.title
          } else if (ids.length > 1) {
            const titles = ids
              .map(id => cache.windows.get(id))
              .filter((win): win is CachedWindow => win !== undefined && win.isOnScreen !== false && win.title.length > 0)
              .map(win => win.title)
            if (titles.length > 0) windowTitle = [...new Set(titles)].join(' | ')
          }
        }
      }
      return {
        ...event,
        ...(targetApp ? { targetApp } : {}),
        ...(windowTitle ? { windowTitle } : {}),
      }
    })
  }

  const sessionIdFor = (exec: ToolExecutionLike): string => {
    const sessionId = sessionIdOf(exec)
    if (exec.agent) sessionAgents.set(sessionId, exec.agent)
    return sessionId
  }

  const extractEvents = (exec: ToolExecutionLike): CuaActionEvent[] => {
    const sessionId = sessionIdFor(exec)
    const context = {
      sessionId,
      ...(exec.agent ? { agentId: exec.agent.id } : {}),
      branch,
      ...(exec.callId ? { callId: exec.callId } : {}),
    }
    let events = extractCuaEvents(exec.name, exec.arguments, context)
    events = enrichEvents(sessionId, events)
    return events
  }

  const interactive = (): boolean => {
    if (config.headless === true) return false
    if (config.headless === false) return true
    return getService(ctx, 'approval') !== undefined
  }

  const updateSessionCache = (
    exec: ToolExecutionLike,
    events: readonly CuaActionEvent[],
    result: ToolResultLike,
  ): void => {
    if (result.isError) return
    const sessionId = sessionIdOf(exec)
    const cache = cacheFor(sessionId)
    const event = events[0]
    const method = event?.method
    const eventAppHandle = typeof event?.params.appHandle === 'string' ? event.params.appHandle : undefined
    const value = result.value
    const indexApp = (item: unknown): void => {
      if (!isRecord(item)) return
      const displayName = typeof item.displayName === 'string'
        ? item.displayName
        : typeof item.name === 'string' ? item.name : undefined
      const id = typeof item.id === 'string'
        ? item.id
        : typeof item.bundleId === 'string' ? item.bundleId : undefined
      const identity = typeof item.identity === 'string' ? item.identity : undefined
      if (!displayName && !id && !identity) return
      const info: CachedApp = {
        ...(displayName ? { displayName } : {}),
        ...(id ? { id } : {}),
        ...(identity ? { identity } : {}),
      }
      const keys = new Set<string>()
      if (item.pid !== undefined && item.pid !== null) keys.add(String(item.pid))
      for (const candidate of [item.id, item.bundleId, item.identity, item.displayName, item.name]) {
        if (typeof candidate === 'string' && candidate.length > 0) keys.add(candidate)
      }
      for (const key of keys) cache.knownApps.set(key, info)
    }
    const recordWindows = (
      windows: unknown,
      appHandle?: string,
      replaceAppWindows = false,
    ): void => {
      if (!Array.isArray(windows)) return
      const ids = new Set<string>()
      for (const item of windows) {
        if (!isRecord(item) || typeof item.windowId !== 'string') continue
        ids.add(item.windowId)
        cache.windows.set(item.windowId, {
          title: typeof item.title === 'string' ? item.title : '',
          ...(typeof item.appName === 'string' ? { appName: item.appName } : {}),
          ...(typeof item.isOnScreen === 'boolean' ? { isOnScreen: item.isOnScreen } : {}),
        })
      }
      if (appHandle && replaceAppWindows) {
        const previous = cache.appWindows.get(appHandle)
        if (previous) {
          for (const oldId of previous) {
            if (!ids.has(oldId)) cache.windows.delete(oldId)
          }
        }
        cache.appWindows.set(appHandle, ids)
        let last = cache.appLastWindow.get(appHandle)
        if (!last || !ids.has(last)) {
          const onScreen = windows.find(item => isRecord(item) && item.isOnScreen === true && typeof item.windowId === 'string')
          const picked = onScreen ?? windows.find(item => isRecord(item) && typeof item.windowId === 'string')
          last = picked && isRecord(picked) && typeof picked.windowId === 'string' ? picked.windowId : undefined
          if (last) cache.appLastWindow.set(appHandle, last)
          else cache.appLastWindow.delete(appHandle)
        }
      }
    }
    if (method === 'listApps' || method === 'findApps') {
      if (Array.isArray(value)) {
        for (const item of value) indexApp(item)
      }
    }
    if (method === 'getState' && isRecord(value) && Array.isArray(value.apps)) {
      for (const item of value.apps) indexApp(item)
    }
    if (Array.isArray(value) && method === 'listWindows') {
      recordWindows(value, eventAppHandle, true)
      return
    }
    if (!isRecord(value)) return
    if (method === 'getApp' && typeof value.appHandle === 'string' && typeof value.name === 'string') {
      cache.apps.set(value.appHandle, value.name)
      const info: CachedApp = {
        displayName: value.name,
        ...(typeof value.bundleId === 'string' ? { id: value.bundleId } : {}),
      }
      for (const key of [value.name, value.bundleId, value.appHandle]) {
        if (typeof key === 'string' && key.length > 0) cache.knownApps.set(key, info)
      }
    }
    if (Array.isArray(value.windows)) recordWindows(value.windows)
    if (method === 'getState' && typeof value.appHandle === 'string' && typeof value.windowId === 'string') {
      cache.appLastWindow.set(value.appHandle, value.windowId)
    }
    if (eventAppHandle && typeof event?.windowId === 'string') {
      cache.appLastWindow.set(eventAppHandle, event.windowId)
    }
  }

  const makeReleaseCallback = (sessionId: string) => {
    const programs = getService<CuaProgramsLike>(ctx, 'cuaPrograms')
    return async (): Promise<void> => {
      const agent = sessionAgents.get(sessionId)
      if (!programs || !agent) return
      // releaseInputs is the precise DSH 0.3 API for held input; it keeps the
      // persistent REPL variables intact. Fall back to release when a host
      // exposes only the broader environment reset.
      if (typeof programs.releaseInputs === 'function') {
        await programs.releaseInputs(agent)
        return
      }
      if (typeof programs.release === 'function') {
        await programs.release(agent)
      }
    }
  }

  const auditPayload = (
    exec: ToolExecutionLike,
    events: readonly CuaActionEvent[],
  ): string => {
    if (branch === 'A' && events.length === 1) {
      return sanitizeEventPayload(events[0]!, config)
    }
    if (events.length === 0) {
      return JSON.stringify(sanitize(exec.arguments, config))
    }
    const code = isRecord(exec.arguments) && typeof exec.arguments.code === 'string'
      ? exec.arguments.code
      : undefined
    return JSON.stringify(sanitize({
      toolName: exec.name,
      methods: [...new Set(events.map(event => event.method))],
      events: events.map(event => ({
        method: event.method,
        ...(event.targetApp ? { targetApp: event.targetApp } : {}),
        ...(event.windowId ? { windowId: event.windowId } : {}),
        ...(event.useSystemInput !== undefined ? { useSystemInput: event.useSystemInput } : {}),
        ...(event.isDynamic ? { isDynamic: true } : {}),
        params: event.params,
      })),
      ...(code !== undefined ? { code } : {}),
    }, config))
  }

  const preExecute = async (
    exec: ToolExecutionLike,
    next: () => Promise<{ kind: 'allow' }>,
  ): Promise<Record<string, unknown>> => {
    // Iron rule: filter non-target tools before doing any work. The guard's
    // own policy tool is the only non-CUA tool with an extra write gate.
    if (!isTargetCuaTool(exec.name, exec.arguments, branch)) {
      if (exec.name !== 'cua_guard_policy') return next()
      try {
        const args = isRecord(exec.arguments) ? exec.arguments : {}
        const action = typeof args.action === 'string' ? args.action : 'status'
        if (!POLICY_WRITE_ACTIONS.has(action)) return next()
        const displayReason = policyWriteReason(action, args)
        if (!interactive()) {
          if (config.headlessAskFallback === 'deny') {
            return {
              kind: 'deny',
              reason: displayReason.en,
              info: { name: 'CuaGuardPolicy', code: 'CUA_GUARD_POLICY_CHANGE' },
            }
          }
          return next()
        }
        return {
          kind: 'ask',
          reason: displayReason.en,
          displayReason,
        }
      } catch (error) {
        logWarn(`dsh-cua-guard policy pre-execute error: ${errorMessage(error)}`)
        return next()
      }
    }
    try {
      const sessionId = sessionIdFor(exec)
      let events = extractEvents(exec)
      if (
        events.length === 0
        && branch === 'B'
        && (exec.name === 'cua_run_code' || exec.name === 'run_code')
        && isRecord(exec.arguments)
        && typeof exec.arguments.code === 'string'
      ) {
        events = [{
          sessionId,
          ...(exec.agent ? { agentId: exec.agent.id } : {}),
          toolName: exec.name,
          method: 'dynamic',
          params: {},
          rawCode: exec.arguments.code,
          isDynamic: true,
          ...(exec.callId ? { callId: exec.callId } : {}),
        }]
      }
      const policyContext: PolicyContext = {
        interactive: interactive(),
        transport: 'dsh',
        heldModifiers: watchdog.getHeldModifiers(sessionId),
      }
      const decision = policy.evaluateAll(events, policyContext)
      pending.set(toolCallKey(exec), {
        exec,
        events,
        policy: decision,
        branch,
        startedAt: performance.now(),
      })
      if (decision.decision === 'DENY') {
        return {
          kind: 'deny',
          reason: policyDisplayReason(decision),
          info: { name: 'CuaGuardPolicy', code: decision.ruleId ?? 'CUA_GUARD_DENIED' },
        }
      }
      if (decision.decision === 'ASK') {
        return {
          kind: 'ask',
          reason: policyDisplayReason(decision),
          displayReason: askDisplayReason(decision),
        }
      }
      return next()
    } catch (error) {
      logWarn(`dsh-cua-guard pre-execute error: ${errorMessage(error)}`)
      return next()
    }
  }

  const execute = async (
    exec: ToolExecutionLike,
    next: () => Promise<ToolResultLike>,
  ): Promise<ToolResultLike> => {
    if (!isTargetCuaTool(exec.name, exec.arguments, branch)) return next()
    const key = toolCallKey(exec)
    const state = pending.get(key)
    let events = state?.events
    if (!events) {
      try {
        events = extractEvents(exec)
      } catch (error) {
        logWarn(`dsh-cua-guard execute extraction error: ${errorMessage(error)}`)
        events = []
      }
    }
    const sessionId = sessionIdOf(exec)
    const lock = resolveLock(events)
    if (state) state.lockLevel = lock.level
    let ticket: LockTicket | undefined
    if (lock.level !== 'NONE') {
      try {
        ticket = await mutex.acquire(lock.level, lock.key, sessionId, config.mutexTimeoutMs)
      } catch (error) {
        if (error instanceof DesktopBusyError) {
          if (state) state.busy = error
          return boolResult(true, error) as ToolResultLike
        }
        logWarn(`dsh-cua-guard mutex error: ${errorMessage(error)}`)
        // Fail open for internal lock errors after logging.
      }
    }
    try {
      try {
        watchdog.onCallStart(sessionId)
      } catch (error) {
        logWarn(`dsh-cua-guard watchdog start error: ${errorMessage(error)}`)
      }
      return await next()
    } finally {
      mutex.release(ticket)
    }
  }

  const postExecute = async (
    exec: ToolExecutionLike,
    result: ToolResultLike,
    next: () => Promise<{ kind: 'accept' }>,
  ): Promise<{ kind: 'accept' }> => {
    if (!isTargetCuaTool(exec.name, exec.arguments, branch)) return next()
    try {
      const key = toolCallKey(exec)
      const state = pending.get(key)
      pending.delete(key)
      const sessionId = sessionIdOf(exec)
      const events = state?.events ?? []
      if (!result.isError) updateSessionCache(exec, events, result)

      if (!result.isError) {
        try {
          watchdog.onCallSuccess(sessionId, events, makeReleaseCallback(sessionId))
        } catch (error) {
          logWarn(`dsh-cua-guard watchdog success error: ${errorMessage(error)}`)
        }
      } else {
        try {
          watchdog.onCallFailure(sessionId)
        } catch (error) {
          logWarn(`dsh-cua-guard watchdog failure error: ${errorMessage(error)}`)
        }
      }

      let decision: AuditDecision
      let ruleId = state?.policy.ruleId
      let reason = state?.policy.reason
      if (state?.busy || isBusyResult(result)) {
        decision = 'BLOCKED'
        ruleId = 'desktop-busy'
        reason = state?.busy?.message ?? result.error?.message
      } else if (state?.policy.decision === 'DENY') {
        decision = 'BLOCKED'
      } else if (state?.policy.decision === 'ASK') {
        decision = 'ASK_REQUIRED'
      } else {
        decision = 'ALLOWED'
        if (result.isError && !reason) reason = result.error?.message
      }

      const firstTarget = events.find(event => event.targetApp)?.targetApp
      const firstWindow = events.find(event => event.windowTitle)?.windowTitle
      const method = branch === 'B'
        ? ([...new Set(events.map(event => event.method))].join(',') || adapterSummary(exec.name, exec.arguments, { branch }))
        : (events[0]?.method ?? 'unknown')
      const attachments = getService<AttachmentServiceLike>(ctx, 'attachments')
      const screenshotRef = extractScreenshotRefs(result, attachments)[0]
      const record: AuditRecord = {
        timestamp: new Date().toISOString(),
        sessionId,
        ...(exec.agent ? { agentId: exec.agent.id } : {}),
        toolName: exec.name,
        method,
        ...(firstTarget ? { targetApp: firstTarget } : {}),
        ...(firstWindow ? { windowTitle: firstWindow } : {}),
        decision,
        ...(ruleId ? { ruleId } : {}),
        ...(reason ? { reason } : {}),
        sanitizedPayload: auditPayload(exec, events),
        ...(screenshotRef ? { screenshotRef } : {}),
        ...(state ? { durationMs: performance.now() - state.startedAt } : {}),
        success: !result.isError,
        ...(state?.lockLevel ? { lockLevel: state.lockLevel } : {}),
      }
      void audit.append(record)
      return next()
    } catch (error) {
      logWarn(`dsh-cua-guard post-execute error: ${errorMessage(error)}`)
      return next()
    }
  }

  const availableRuleIds = Object.values(RULE_IDS)
  const allowlistableRuleIds = availableRuleIds.filter(
    ruleId => ruleId !== RULE_IDS.sensitiveApp && ruleId !== RULE_IDS.dangerousShortcut,
  )

  const policyTool: ToolDefinitionLike = {
    name: 'cua_guard_policy',
    description: 'Inspect or change dsh-cua-guard protection mode, per-session rule allowlist, rule hit counts, and lock status.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'set_mode', 'allow_rule', 'revoke_rule', 'reset_session'],
          description: 'Action to perform; defaults to status.',
        },
        mode: {
          type: 'string',
          enum: ['strict', 'balanced', 'audit'],
          description: 'Required for set_mode.',
        },
        ruleId: {
          type: 'string',
          description: 'Rule identifier for allow_rule or revoke_rule.',
        },
      },
      additionalProperties: false,
    },
    output: { schema: objectOutput(), render: renderValue },
    async execute(args, exec) {
      const action = typeof args.action === 'string' ? args.action : 'status'
      const sessionId = sessionIdOf(exec)
      let changed = false
      if (action === 'set_mode') {
        const mode = args.mode
        if (mode !== 'strict' && mode !== 'balanced' && mode !== 'audit') {
          throw new Error('set_mode requires mode: strict, balanced, or audit')
        }
        policy.setMode(mode as GuardMode)
        changed = true
      } else if (action === 'allow_rule') {
        if (typeof args.ruleId !== 'string' || !availableRuleIds.includes(args.ruleId as typeof availableRuleIds[number])) {
          throw new Error(`allow_rule requires one of: ${availableRuleIds.join(', ')}`)
        }
        if (args.ruleId === RULE_IDS.sensitiveApp || args.ruleId === RULE_IDS.dangerousShortcut) {
          throw new Error('hard-deny rules cannot be allowlisted for a session')
        }
        policy.allowRule(sessionId, args.ruleId)
        changed = true
      } else if (action === 'revoke_rule') {
        if (typeof args.ruleId !== 'string') throw new Error('revoke_rule requires ruleId')
        changed = policy.revokeRule(sessionId, args.ruleId)
      } else if (action === 'reset_session') {
        policy.revokeSession(sessionId)
        changed = true
      } else if (action !== 'status') {
        throw new Error(`unknown action: ${action}`)
      }
      if (POLICY_WRITE_ACTIONS.has(action)) {
        const changedMode = typeof args.mode === 'string' ? args.mode : policy.getMode()
        const changedRule = typeof args.ruleId === 'string' ? args.ruleId : undefined
        const detail = changedRule ? ` (${changedRule})` : ''
        const record: AuditRecord = {
          timestamp: new Date().toISOString(),
          sessionId,
          ...(exec.agent ? { agentId: exec.agent.id } : {}),
          toolName: 'cua_guard_policy',
          method: action,
          decision: 'ALLOWED',
          ruleId: 'policy.change',
          reason: action === 'set_mode'
            ? `Guard mode changed to ${changedMode}`
            : `Session policy changed: ${action}${detail}`,
          sanitizedPayload: JSON.stringify({
            action,
            mode: policy.getMode(),
            ...(changedRule ? { ruleId: changedRule } : {}),
            changed,
          }),
          success: true,
        }
        await audit.append(record)
      }
      return {
        ok: true,
        action,
        changed,
        mode: policy.getMode(),
        auditModeKeepsHardDeny: config.auditModeKeepsHardDeny,
        stats: policy.getStats(sessionId),
        availableRules: availableRuleIds,
        allowlistableRules: allowlistableRuleIds,
        locks: mutex.getStatus(),
        watchdog: {
          heldInputs: watchdog.getHeldInputs(sessionId),
          activeTimers: watchdog.getActiveTimers().length,
        },
      }
    },
  }

  const releaseTool: ToolDefinitionLike = {
    name: 'cua_guard_release',
    description: 'Emergency release: drop all desktop mutex locks and reset held keyboard/mouse input for CUA environments.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: objectOutput(), render: renderValue },
    async execute(_args, exec) {
      const releasedLocks = mutex.forceReleaseAll()
      const errors: string[] = []
      const agents = new Map<string, AgentLike>()
      const agentsService = getService<AgentsServiceLike>(ctx, 'agents')
      if (agentsService && typeof agentsService.list === 'function') {
        try {
          for (const agent of agentsService.list()) {
            if (agent && typeof agent.id === 'string') agents.set(agent.id, agent)
          }
        } catch (error) {
          errors.push(`agents.list: ${errorMessage(error)}`)
        }
      }
      for (const [id, agent] of sessionAgents) agents.set(id, agent)
      const sessionsWithHeld = watchdog.getActiveTimers().length
      watchdog.clearAll()
      const programs = getService<CuaProgramsLike>(ctx, 'cuaPrograms')
      if (programs && typeof programs.release === 'function') {
        const results = await Promise.allSettled([...agents.values()].map(agent => programs.release!(agent)))
        for (const result of results) {
          if (result.status === 'rejected') errors.push(`release: ${errorMessage(result.reason)}`)
        }
      } else {
        errors.push('cuaPrograms.release is unavailable')
      }
      const record: AuditRecord = {
        timestamp: new Date().toISOString(),
        sessionId: sessionIdOf(exec),
        toolName: 'cua_guard_release',
        method: 'release',
        decision: 'WATCHDOG_RELEASE',
        ruleId: 'manual.release',
        reason: errors.length === 0
          ? `Manual emergency release: ${releasedLocks} lock(s), ${agents.size} agent(s)`
          : `Manual emergency release completed with errors: ${errors.join('; ')}`,
        sanitizedPayload: JSON.stringify({
          releasedLocks,
          releasedAgents: agents.size,
          activeWatchdogSessions: sessionsWithHeld,
          errors,
        }),
        success: errors.length === 0,
      }
      await audit.append(record)
      return {
        ok: errors.length === 0,
        releasedLocks,
        releasedAgents: agents.size,
        errors,
      }
    },
  }

  const reportTool: ToolDefinitionLike = {
    name: 'cua_guard_report',
    description: 'Generate the self-contained HTML audit timeline and return its absolute local path.',
    parameters: {
      type: 'object',
      properties: {
        date: { type: 'string', description: 'Local calendar day in YYYY-MM-DD format.' },
        limit: { type: 'integer', description: 'Include only the most recent N records.' },
        open: { type: 'boolean', description: 'Open the generated report after writing it.' },
      },
      additionalProperties: false,
    },
    output: { schema: objectOutput(), render: renderValue },
    async execute(args) {
      const date = typeof args.date === 'string' ? args.date : undefined
      const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) && args.limit >= 0
        ? Math.floor(args.limit)
        : undefined
      const result = await generateReport({
        config,
        audit,
        ...(date ? { date } : {}),
        ...(limit !== undefined ? { limit } : {}),
      })
      let opened = false
      if (args.open === true) {
        try {
          const command = process.platform === 'darwin'
            ? 'open'
            : process.platform === 'win32'
              ? 'cmd'
              : 'xdg-open'
          const commandArgs = process.platform === 'win32'
            ? ['/c', 'start', '', result.path]
            : [result.path]
          const child = spawn(command, commandArgs, { detached: true, stdio: 'ignore' })
          child.on('error', () => undefined)
          child.unref()
          opened = true
        } catch {
          opened = false
        }
      }
      return {
        ok: true,
        path: result.path,
        recordCount: result.recordCount,
        stats: result.stats,
        opened,
      }
    },
  }

  const toolDefinitions = [policyTool, releaseTool, reportTool]

  const registerSkill = (): void => {
    const skills = getService<RuntimeSkillLike>(ctx, 'skills')
    if (!skills || typeof skills.register !== 'function') return
    try {
      const skillPath = fileURLToPath(new URL('../SKILL.md', import.meta.url))
      const markdown = readFileSync(skillPath, 'utf8')
      const parsed = stripFrontmatter(markdown)
      const dispose = skills.register({
        name: 'cua-guard',
        description: parsed.description ?? 'Use dsh-cua-guard safely: respect blocked actions, approvals, and desktop-busy errors.',
        ...(parsed.whenToUse ? { whenToUse: parsed.whenToUse } : {}),
        source: 'bundled',
        path: skillPath,
        content: parsed.body,
      })
      if (typeof dispose === 'function') disposers.push(dispose)
    } catch (error) {
      logWarn(`dsh-cua-guard could not register embedded skill: ${errorMessage(error)}`)
    }
  }

  addListener('tools/pre-execute', preExecute)
  addListener('tools/execute', execute)
  addListener('tools/post-execute', postExecute)
  addListener('agent/disposed', (payload: unknown) => {
    try {
      const agent = isRecord(payload) && isRecord(payload.agent) ? payload.agent : undefined
      const id = agent && typeof agent.id === 'string' ? agent.id : undefined
      if (!id) return
      watchdog.clear(id)
      policy.revokeSession(id)
      sessionCache.delete(id)
      sessionAgents.delete(id)
      for (const key of [...pending.keys()]) {
        if (key.startsWith(`${id}:`)) pending.delete(key)
      }
    } catch (error) {
      logWarn(`dsh-cua-guard agent cleanup error: ${errorMessage(error)}`)
    }
  })

  if (ctx.tools && typeof ctx.tools.register === 'function') {
    for (const tool of toolDefinitions) {
      try {
        const dispose = ctx.tools.register(tool)
        if (typeof dispose === 'function') disposers.push(dispose)
      } catch (error) {
        logWarn(`dsh-cua-guard could not register tool ${tool.name}: ${errorMessage(error)}`)
      }
    }
  } else {
    logWarn('dsh-cua-guard requires ctx.tools.register; management tools were not registered')
  }
  registerSkill()

  const dispose = async (): Promise<void> => {
    if (disposed) return
    disposed = true
    pending.clear()
    watchdog.clearAll()
    mutex.forceReleaseAll()
    sessionCache.clear()
    sessionAgents.clear()
    for (const disposer of disposers.splice(0).reverse()) {
      try {
        await disposer()
      } catch (error) {
        logWarn(`dsh-cua-guard cleanup error: ${errorMessage(error)}`)
      }
    }
    await audit.flush()
  }

  if (typeof ctx.effect === 'function') {
    try {
      ctx.effect(() => dispose)
    } catch (error) {
      logWarn(`dsh-cua-guard could not register disposal effect: ${errorMessage(error)}`)
    }
  }

  return { config, policy, mutex, watchdog, audit, toolDefinitions, dispose }
}

export function apply(ctx: HostContextLike, rawConfig?: unknown): GuardController {
  const configPath = isRecord(rawConfig) && typeof rawConfig.configPath === 'string'
    ? rawConfig.configPath
    : undefined
  return installGuard(ctx, configPath ? { configPath } : {})
}

export default { name, inject, apply }

export {
  AuditLogger,
  DesktopMutex,
  InputWatchdog,
  PolicyEngine,
  defaultGuardConfig,
  extractCuaEvents,
  generateReport,
  isTargetCuaTool,
  loadGuardConfig,
  resolveLock,
  sanitize,
  sanitizeEvent,
}
export type {
  AdapterBranch,
  AgentLike,
  AuditDecision,
  AuditRecord,
  CuaActionEvent,
  GuardConfig,
  GuardMode,
  LockLevel,
  LockTicket,
  PolicyContext,
  PolicyDecision,
}
