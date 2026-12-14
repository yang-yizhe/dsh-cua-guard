import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type {
  CuaActionEvent,
  GuardConfig,
  GuardMode,
  HeadlessAskFallback,
  PolicyContext,
  PolicyDecision,
} from './types.js'

export const DEFAULT_SENSITIVE_APPS = [
  '1Password',
  'Bitwarden',
  'KeePass',
  'KeePassXC',
  'Keychain Access',
  'System Settings',
  'System Preferences',
  'Security & Privacy',
  'Passwords',
  'Bank of America',
  'Chase',
  'Wells Fargo',
  'Citibank',
  'HSBC',
  'ICBC',
  '网银',
  '中国银行',
  '工商银行',
  '建设银行',
  '农业银行',
  '招商银行',
  'com.1password',
  'com.agilebits.onepassword',
  'com.bitwarden',
  'org.keepassxc',
  'com.apple.keychainaccess',
  'com.apple.systempreferences',
  'com.apple.systemsettings',
  'com.apple.Passwords',
  'Windows Security',
  'SecurityHealth',
]

export const DEFAULT_DANGEROUS_SHORTCUTS = [
  'Cmd+Q',
  'Alt+F4',
  'Cmd+Shift+Delete',
  'Win+R',
  'Win+X',
]

export const DEFAULT_SENSITIVE_WINDOW_PATTERNS = [
  '支付|收银台|转账|Checkout|Payment|网银|生产环境|Production',
]

export const DEFAULT_DANGEROUS_TEXT_PATTERNS = [
  'rm\\s+-(?:rf|fr)\\b',
  'DROP\\s+TABLE\\b',
  'git\\s+push\\b[^\\n]*--force(?:-with-lease)?\\b',
  '\\bsudo\\s+',
  '\\bmkfs(?:\\.[a-zA-Z0-9]+)?\\b',
]

export const DEFAULT_SENSITIVE_INTENT_PATTERNS = [
  '确认\\s*(?:转账|付款|支付)',
  '确认付款',
  '删除仓库',
  '永久删除',
  '注销账号',
  'confirm\\s+(?:payment|transfer)',
  'delete\\s+repository',
  'permanently\\s+delete',
  'delete\\s+account',
]

export const MESSAGING_APPS = [
  'WeChat',
  '微信',
  'WeCom',
  '企业微信',
  'Slack',
  'Telegram',
  'WhatsApp',
  'DingTalk',
  '钉钉',
  'Feishu',
  'Lark',
  '飞书',
  'Messages',
  'Mail',
]

export const RULE_IDS = {
  sensitiveApp: 'sensitive-app',
  dangerousShortcut: 'dangerous-shortcut',
  highRiskWindow: 'high-risk-window-title',
  dangerousText: 'dangerous-input-text',
  highRiskIntent: 'high-risk-intent',
  strictTypeText: 'strict-type-text',
  strictSystemClick: 'strict-system-input-click',
  confirmBeforeSend: 'confirm-before-send',
} as const

export const DEFAULT_CONFIG_PATH = join(homedir(), '.dsh', 'cua-guard', 'config.json')
export const DEFAULT_AUDIT_DIR = join(homedir(), '.dsh', 'cua-guard')

export function defaultGuardConfig(): GuardConfig {
  return {
    mode: 'balanced',
    headlessAskFallback: 'deny',
    redactTypeText: true,
    redactAllTypedText: true,
    auditModeKeepsHardDeny: true,
    sensitiveApps: [...DEFAULT_SENSITIVE_APPS],
    dangerousShortcuts: [...DEFAULT_DANGEROUS_SHORTCUTS],
    sensitiveWindowPatterns: [...DEFAULT_SENSITIVE_WINDOW_PATTERNS],
    dangerousTextPatterns: [...DEFAULT_DANGEROUS_TEXT_PATTERNS],
    sensitiveIntentPatterns: [...DEFAULT_SENSITIVE_INTENT_PATTERNS],
    confirmBeforeSend: false,
    watchdogIdleMs: 15_000,
    mutexTimeoutMs: 30_000,
    adapter: 'auto',
    headless: null,
    auditDir: null,
    reportPath: null,
    maxEmbeddedScreenshotBytes: 8 * 1024 * 1024,
  }
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const result = value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
  return result.length === value.length ? result : undefined
}

function mergeStrings(base: readonly string[], extra: readonly string[] | undefined): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of [...base, ...(extra ?? [])]) {
    if (seen.has(item)) continue
    seen.add(item)
    result.push(item)
  }
  return result
}

function validMode(value: unknown): GuardMode | undefined {
  return value === 'strict' || value === 'balanced' || value === 'audit' ? value : undefined
}

function validFallback(value: unknown): HeadlessAskFallback | undefined {
  return value === 'deny' || value === 'allow' ? value : undefined
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

export interface LoadConfigResult {
  config: GuardConfig
  path: string
  warnings: string[]
}

/**
 * Load `~/.dsh/cua-guard/config.json`, merging user values with the built-in
 * defaults. Arrays are additive so user configuration can extend but not
 * silently erase the baseline safety rules.
 */
export function loadGuardConfig(
  configPath: string = DEFAULT_CONFIG_PATH,
  options: { warn?: (message: string) => void } = {},
): LoadConfigResult {
  const config = defaultGuardConfig()
  const warnings: string[] = []
  const warn = (message: string): void => {
    warnings.push(message)
    options.warn?.(message)
  }

  let raw: string
  try {
    raw = readFileSync(configPath, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT') warn(`Could not read ${configPath}: ${String(error)}; using built-in defaults`)
    return { config, path: configPath, warnings }
  }

  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch (error) {
    warn(`Invalid JSON in ${configPath}: ${String(error)}; using built-in defaults`)
    return { config, path: configPath, warnings }
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    warn(`Invalid configuration root in ${configPath}; using built-in defaults`)
    return { config, path: configPath, warnings }
  }
  const input = data as Record<string, unknown>

  const mode = validMode(input.mode)
  if (input.mode !== undefined && mode === undefined) warn('Ignoring invalid mode; expected strict, balanced, or audit')
  if (mode) config.mode = mode

  const fallback = validFallback(input.headlessAskFallback)
  if (input.headlessAskFallback !== undefined && fallback === undefined) {
    warn('Ignoring invalid headlessAskFallback; expected deny or allow')
  }
  if (fallback) config.headlessAskFallback = fallback

  if (typeof input.redactAllTypedText === 'boolean') {
    config.redactAllTypedText = input.redactAllTypedText
    config.redactTypeText = input.redactAllTypedText
  } else if (typeof input.redactTypeText === 'boolean') {
    config.redactTypeText = input.redactTypeText
    config.redactAllTypedText = input.redactTypeText
  }

  const arrayFields: Array<
    | 'sensitiveApps'
    | 'dangerousShortcuts'
    | 'sensitiveWindowPatterns'
    | 'dangerousTextPatterns'
    | 'sensitiveIntentPatterns'
  > = [
    'sensitiveApps',
    'dangerousShortcuts',
    'sensitiveWindowPatterns',
    'dangerousTextPatterns',
    'sensitiveIntentPatterns',
  ]
  for (const field of arrayFields) {
    if (input[field] === undefined) continue
    const value = stringArray(input[field])
    if (value === undefined) {
      warn(`Ignoring ${field}: expected an array of non-empty strings`)
      continue
    }
    config[field] = mergeStrings(config[field], value)
  }

  if (typeof input.confirmBeforeSend === 'boolean') config.confirmBeforeSend = input.confirmBeforeSend
  if (typeof input.headless === 'boolean') config.headless = input.headless
  if (typeof input.auditModeKeepsHardDeny === 'boolean') config.auditModeKeepsHardDeny = input.auditModeKeepsHardDeny

  const watchdogIdleMs = positiveNumber(input.watchdogIdleMs)
  if (input.watchdogIdleMs !== undefined && watchdogIdleMs === undefined) {
    warn('Ignoring invalid watchdogIdleMs; expected a positive number')
  }
  if (watchdogIdleMs) config.watchdogIdleMs = watchdogIdleMs

  const mutexTimeoutMs = positiveNumber(input.mutexTimeoutMs)
  if (input.mutexTimeoutMs !== undefined && mutexTimeoutMs === undefined) {
    warn('Ignoring invalid mutexTimeoutMs; expected a positive number')
  }
  if (mutexTimeoutMs) config.mutexTimeoutMs = mutexTimeoutMs

  if (input.adapter === 'auto' || input.adapter === 'A' || input.adapter === 'B') {
    config.adapter = input.adapter
  } else if (input.adapter !== undefined) {
    warn('Ignoring invalid adapter; expected auto, A, or B')
  }

  if (typeof input.auditDir === 'string' && input.auditDir.trim() !== '') config.auditDir = input.auditDir
  if (typeof input.reportPath === 'string' && input.reportPath.trim() !== '') config.reportPath = input.reportPath

  const maxBytes = positiveNumber(input.maxEmbeddedScreenshotBytes)
  if (input.maxEmbeddedScreenshotBytes !== undefined && maxBytes === undefined) {
    warn('Ignoring invalid maxEmbeddedScreenshotBytes; expected a positive number')
  }
  if (maxBytes) config.maxEmbeddedScreenshotBytes = maxBytes

  return { config, path: configPath, warnings }
}

function normalizeModifier(value: string): string {
  const token = value.trim().toLowerCase()
  if (token === 'cmd' || token === 'command' || token === 'meta' || token === '⌘') return 'command'
  if (token === 'alt' || token === 'option' || token === '⌥') return 'alt'
  if (token === 'ctrl' || token === 'control' || token === '⌃') return 'control'
  if (token === 'win' || token === 'windows' || token === 'super' || token === '⊞') return 'win'
  if (token === 'shift' || token === '⇧') return 'shift'
  return token
}

function normalizeKey(value: string): string {
  const key = value.trim().toLowerCase()
  if (key === 'return') return 'enter'
  if (key === 'esc') return 'escape'
  if (key === 'del') return 'delete'
  if (key === '⌫') return 'backspace'
  return key
}

export function canonicalShortcut(key: string, modifiers: readonly string[] = []): string {
  const normalizedModifiers = [...new Set(modifiers.map(normalizeModifier))].sort()
  return [...normalizedModifiers, normalizeKey(key)].join('+')
}

export function parseShortcut(shortcut: string): string {
  const tokens = shortcut.split('+').map(token => token.trim()).filter(Boolean)
  if (tokens.length === 0) return ''
  const key = tokens.pop()!
  return canonicalShortcut(key, tokens)
}

function eventShortcut(event: CuaActionEvent, heldModifiers: readonly string[] = []): string | undefined {
  if (event.method !== 'pressKey' && event.method !== 'sendKeyEvent') return undefined
  if (event.method === 'sendKeyEvent' && event.params.direction === 'up') return undefined
  const key = typeof event.params.key === 'string' ? event.params.key : undefined
  if (!key) return undefined
  const modifiers = Array.isArray(event.params.modifiers)
    ? event.params.modifiers.filter((item): item is string => typeof item === 'string')
    : []
  return canonicalShortcut(key, [...modifiers, ...heldModifiers])
}

function stringifyValue(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return String(value)
  try {
    return JSON.stringify(value) ?? ''
  } catch {
    return ''
  }
}

function eventPayloadText(event: CuaActionEvent): string {
  const values: string[] = []
  for (const key of ['text', 'value', 'argument', 'query', 'selector', 'action']) {
    if (event.params[key] !== undefined) values.push(stringifyValue(event.params[key]))
  }
  return values.join('\n')
}

function allEventText(event: CuaActionEvent): string {
  const values = [event.targetApp ?? '', event.windowTitle ?? '', eventPayloadText(event), event.rawCode ?? '']
  return values.filter(Boolean).join('\n')
}

function matchesAnyRegex(text: string, patterns: readonly RegExp[]): boolean {
  return patterns.some(pattern => {
    pattern.lastIndex = 0
    return pattern.test(text)
  })
}

function compilePatterns(patterns: readonly string[]): RegExp[] {
  const result: RegExp[] = []
  for (const source of patterns) {
    try {
      result.push(new RegExp(source, 'i'))
    } catch {
      // Invalid user patterns are ignored rather than breaking all policy.
    }
  }
  return result
}

export interface PolicyStats {
  mode: GuardMode
  ruleHits: Record<string, number>
  totalEvaluations: number
  sessionAllowlist: string[]
}

export class PolicyEngine {
  readonly config: GuardConfig
  private mode: GuardMode
  private readonly allowlist = new Map<string, Set<string>>()
  private readonly hits = new Map<string, number>()
  private totalEvaluations = 0
  private readonly windowPatterns: RegExp[]
  private readonly textPatterns: RegExp[]
  private readonly intentPatterns: RegExp[]
  private readonly shortcuts: Set<string>
  private readonly sensitiveApps: string[]

  constructor(config: GuardConfig) {
    this.config = { ...config, sensitiveApps: [...config.sensitiveApps], dangerousShortcuts: [...config.dangerousShortcuts] }
    this.mode = config.mode
    this.windowPatterns = compilePatterns(config.sensitiveWindowPatterns)
    this.textPatterns = compilePatterns(config.dangerousTextPatterns)
    this.intentPatterns = compilePatterns(config.sensitiveIntentPatterns)
    this.shortcuts = new Set(config.dangerousShortcuts.map(parseShortcut))
    this.sensitiveApps = config.sensitiveApps.map(item => item.toLowerCase())
  }

  getMode(): GuardMode {
    return this.mode
  }

  setMode(mode: GuardMode): void {
    this.mode = mode
  }

  allowRule(sessionId: string, ruleId: string): void {
    if (!sessionId || !ruleId) return
    let rules = this.allowlist.get(sessionId)
    if (!rules) {
      rules = new Set()
      this.allowlist.set(sessionId, rules)
    }
    rules.add(ruleId)
  }

  revokeRule(sessionId: string, ruleId: string): boolean {
    const rules = this.allowlist.get(sessionId)
    if (!rules) return false
    const removed = rules.delete(ruleId)
    if (rules.size === 0) this.allowlist.delete(sessionId)
    return removed
  }

  revokeSession(sessionId: string): void {
    this.allowlist.delete(sessionId)
  }

  getStats(sessionId?: string): PolicyStats {
    return {
      mode: this.mode,
      ruleHits: Object.fromEntries(this.hits),
      totalEvaluations: this.totalEvaluations,
      sessionAllowlist: sessionId ? [...(this.allowlist.get(sessionId) ?? [])] : [],
    }
  }

  /** Whether this session has a temporary allow entry for a rule. */
  isAllowlisted(sessionId: string, ruleId: string): boolean {
    return this.allowlist.get(sessionId)?.has(ruleId) ?? false
  }

  evaluate(event: CuaActionEvent, context: PolicyContext = {}): PolicyDecision {
    const hitRuleIds: string[] = []
    const record = (ruleId: string): void => {
      hitRuleIds.push(ruleId)
      this.hits.set(ruleId, (this.hits.get(ruleId) ?? 0) + 1)
    }

    const appText = [event.targetApp, event.params.selector, event.params.appName]
      .filter((item): item is string => typeof item === 'string')
      .join(' ')
      .toLowerCase()
    const codeText = (event.rawCode ?? '').toLowerCase()
    const appMatched = this.sensitiveApps.some(app => appText.includes(app) || codeText.includes(app))
    if (appMatched) record(RULE_IDS.sensitiveApp)

    const shortcut = eventShortcut(event, context.heldModifiers)
    if (shortcut && this.shortcuts.has(shortcut)) record(RULE_IDS.dangerousShortcut)

    const windowText = [event.windowTitle, event.targetApp, event.rawCode]
      .filter((item): item is string => typeof item === 'string')
      .join('\n')
    if (matchesAnyRegex(windowText, this.windowPatterns)) record(RULE_IDS.highRiskWindow)

    const text = allEventText(event)
    if (matchesAnyRegex(text, this.textPatterns)) record(RULE_IDS.dangerousText)

    const intentText = [event.windowTitle, eventPayloadText(event), event.rawCode]
      .filter((item): item is string => typeof item === 'string')
      .join('\n')
    if (matchesAnyRegex(intentText, this.intentPatterns)) record(RULE_IDS.highRiskIntent)

    const askMatches: string[] = []
    if (hitRuleIds.includes(RULE_IDS.sensitiveApp) || hitRuleIds.includes(RULE_IDS.dangerousShortcut)) {
      const ruleId = hitRuleIds.includes(RULE_IDS.sensitiveApp) ? RULE_IDS.sensitiveApp : RULE_IDS.dangerousShortcut
      return this.finish(
        { decision: 'DENY', ruleId, reason: this.denyReason(ruleId), tier: 1, ruleIds: [ruleId] },
        event,
        context,
      )
    }

    if (hitRuleIds.includes(RULE_IDS.highRiskWindow)) askMatches.push(RULE_IDS.highRiskWindow)
    if (hitRuleIds.includes(RULE_IDS.dangerousText)) askMatches.push(RULE_IDS.dangerousText)
    if (hitRuleIds.includes(RULE_IDS.highRiskIntent)) askMatches.push(RULE_IDS.highRiskIntent)

    if (this.mode === 'strict') {
      if (event.method === 'typeText' || event.method === 'paste' || event.method === 'setValue') {
        askMatches.push(RULE_IDS.strictTypeText)
      }
      if (event.method === 'click' && event.useSystemInput === true) askMatches.push(RULE_IDS.strictSystemClick)
    }
    if (this.config.confirmBeforeSend && this.isSendKey(event)) askMatches.push(RULE_IDS.confirmBeforeSend)

    const uniqueAsk = [...new Set(askMatches)]
    if (uniqueAsk.length === 0) {
      return this.finish({ decision: 'ALLOW' }, event, context)
    }

    let remaining = uniqueAsk
    if (event.sessionId) {
      remaining = uniqueAsk.filter(ruleId => !this.isAllowlisted(event.sessionId, ruleId))
    }
    if (remaining.length === 0) {
      return this.finish({
        decision: 'ALLOW',
        ruleId: uniqueAsk[0],
        ruleIds: uniqueAsk,
        reason: `Allowlisted for this session: ${uniqueAsk.join(', ')}`,
        tier: 3,
      }, event, context)
    }

    const base: PolicyDecision = {
      decision: 'ASK',
      ruleId: remaining[0],
      ruleIds: remaining,
      reason: this.askReason(remaining[0]!),
      tier: 2,
    }

    const headless = context.headless ?? this.config.headless ?? (context.interactive === false)
    if (headless) {
      if (this.config.headlessAskFallback === 'deny') {
        return this.finish({
          ...base,
          decision: 'DENY',
          reason: `${base.reason} (headless mode: fail-closed)`,
        }, event, context)
      }
      return this.finish({
        ...base,
        decision: 'ALLOW',
        reason: `${base.reason} (headless mode: configured allow)`,
      }, event, context)
    }
    return this.finish(base, event, context)
  }

  evaluateAll(events: readonly CuaActionEvent[], context: PolicyContext = {}): PolicyDecision {
    if (events.length === 0) {
      this.totalEvaluations += 1
      return { decision: 'ALLOW' }
    }
    const decisions = events.map(event => this.evaluate(event, context))
    const deny = decisions.find(item => item.decision === 'DENY')
    if (deny) return this.mergeDecisions(decisions, 'DENY', deny)
    const ask = decisions.find(item => item.decision === 'ASK')
    if (ask) return this.mergeDecisions(decisions, 'ASK', ask)
    return this.mergeDecisions(decisions, 'ALLOW', decisions[0]!)
  }

  private mergeDecisions(
    decisions: PolicyDecision[],
    decision: PolicyDecision['decision'],
    lead: PolicyDecision,
  ): PolicyDecision {
    const ruleIds = [...new Set(decisions.flatMap(item => item.ruleIds ?? (item.ruleId ? [item.ruleId] : [])))]
    const reasons = [...new Set(decisions.map(item => item.reason).filter((item): item is string => Boolean(item)))]
    return {
      decision,
      ...(lead.ruleId ? { ruleId: lead.ruleId } : {}),
      ...(ruleIds.length ? { ruleIds } : {}),
      ...(reasons.length ? { reason: reasons.join('; ') } : {}),
      ...(lead.tier ? { tier: lead.tier } : {}),
      ...(lead.wouldBe ? { wouldBe: lead.wouldBe } : {}),
    }
  }

  private finish(decision: PolicyDecision, _event: CuaActionEvent, _context: PolicyContext): PolicyDecision {
    this.totalEvaluations += 1
    if (this.mode !== 'audit') return decision
    if (decision.decision === 'ALLOW') return decision
    if (this.config.auditModeKeepsHardDeny && decision.tier === 1 && decision.decision === 'DENY') {
      return decision
    }
    return {
      ...decision,
      decision: 'ALLOW',
      wouldBe: decision.decision,
      reason: `[audit mode] ${decision.reason ?? 'would have required intervention'}`,
    }
  }

  private isSendKey(event: CuaActionEvent): boolean {
    if (event.method !== 'pressKey') return false
    const key = typeof event.params.key === 'string' ? normalizeKey(event.params.key) : ''
    if (key !== 'enter') return false
    const app = (event.targetApp ?? '').toLowerCase()
    if (!app) return false
    return MESSAGING_APPS.some(name => app.includes(name.toLowerCase()))
  }

  private denyReason(ruleId: string): string {
    if (ruleId === RULE_IDS.sensitiveApp) return 'Blocked: sensitive application or security process is on the hard deny list'
    if (ruleId === RULE_IDS.dangerousShortcut) return 'Blocked: high-risk physical keyboard shortcut'
    return 'Blocked by dsh-cua-guard'
  }

  private askReason(ruleId: string): string {
    switch (ruleId) {
      case RULE_IDS.highRiskWindow:
        return 'Approval required: high-risk window title (payment, transfer, deletion, or production)'
      case RULE_IDS.dangerousText:
        return 'Approval required: dangerous command or input text'
      case RULE_IDS.highRiskIntent:
        return 'Approval required: high-risk action semantics (transfer, payment, deletion, or account cancellation)'
      case RULE_IDS.strictTypeText:
        return 'Approval required in strict mode: text input'
      case RULE_IDS.strictSystemClick:
        return 'Approval required in strict mode: system-input click'
      case RULE_IDS.confirmBeforeSend:
        return 'Approval required before sending a message'
      default:
        return 'Approval required by dsh-cua-guard'
    }
  }
}
