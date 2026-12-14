import { appendFile, mkdir, readFile, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { AuditRecord, CuaActionEvent, GuardConfig } from './types.js'

type RedactionConfig = Pick<GuardConfig, 'redactAllTypedText' | 'redactTypeText'>

const SECRET_PATTERNS: Array<{ pattern: RegExp; replacement: string }> = [
  { pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, replacement: 'Bearer [REDACTED]' },
  { pattern: /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{12,}\b/g, replacement: '[REDACTED]' },
  { pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, replacement: '[REDACTED]' },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, replacement: '[REDACTED]' },
  { pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/g, replacement: '[REDACTED]' },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, replacement: '[REDACTED]' },
  { pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, replacement: '[REDACTED]' },
  {
    pattern: /((?:["']?(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|token)["']?\s*[:=]\s*["']))([^"']*)(["'])/gi,
    replacement: '$1[REDACTED]$3',
  },
  {
    pattern: /(\b(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|token)\b\s*[:=]\s*)([^\s"'`,;}{]+)/gi,
    replacement: '$1[REDACTED]',
  },
  { pattern: /(https?:\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi, replacement: '$1[REDACTED]$3' },
]

export function redactSecrets(input: string): string {
  let output = input
  for (const { pattern, replacement } of SECRET_PATTERNS) {
    pattern.lastIndex = 0
    output = output.replace(pattern, replacement)
  }
  return output
}

function shouldRedactTypedText(config: RedactionConfig): boolean {
  if (typeof config.redactAllTypedText === 'boolean') return config.redactAllTypedText
  return config.redactTypeText
}

function typedTextMask(value: string, config: RedactionConfig): string {
  if (shouldRedactTypedText(config)) return `[REDACTED: ${value.length} chars]`
  return redactSecrets(value)
}

/**
 * Redact credentials and (by default) every literal typeText/paste payload.
 * The function returns a deep-cloned structure and never mutates its input.
 */
export function sanitize<T>(data: T, config: RedactionConfig): T {
  const visit = (value: unknown, method: string | undefined): unknown => {
    if (typeof value === 'string') return redactSecrets(value)
    if (Array.isArray(value)) return value.map(item => visit(item, method))
    if (value === null || typeof value !== 'object') return value
    const input = value as Record<string, unknown>
    const nextMethod = typeof input.method === 'string' ? input.method : method
    const output: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(input)) {
      if (
        typeof item === 'string'
        && /^(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|token)$/i.test(key)
      ) {
        output[key] = '[REDACTED]'
        continue
      }
      if (
        key === 'text'
        && typeof item === 'string'
        && (nextMethod === 'typeText' || nextMethod === 'paste' || nextMethod === 'selectText')
      ) {
        output[key] = /^\[REDACTED(?:: \d+ chars)?\]$/.test(item)
          ? item
          : typedTextMask(item, config)
        continue
      }
      if (
        key === 'value'
        && typeof item === 'string'
        && nextMethod === 'setValue'
      ) {
        output[key] = /^\[REDACTED(?:: \d+ chars)?\]$/.test(item)
          ? item
          : typedTextMask(item, config)
        continue
      }
      output[key] = visit(item, nextMethod)
    }
    return output
  }
  return visit(data, undefined) as T
}

export function sanitizeEvent(
  event: CuaActionEvent,
  config: RedactionConfig,
): CuaActionEvent {
  return sanitize(event, config)
}

export function sanitizeEventPayload(
  event: CuaActionEvent,
  config: RedactionConfig,
): string {
  const eventForAudit = {
    toolName: event.toolName,
    method: event.method,
    targetApp: event.targetApp,
    windowId: event.windowId,
    windowTitle: event.windowTitle,
    useSystemInput: event.useSystemInput,
    params: event.params,
    ...(event.rawCode !== undefined ? { rawCode: event.rawCode } : {}),
    ...(event.isDynamic ? { isDynamic: true } : {}),
  }
  return JSON.stringify(sanitize(eventForAudit, config))
}

function sanitizePayloadString(payload: string, config: RedactionConfig): string {
  try {
    const parsed: unknown = JSON.parse(payload)
    if (parsed !== null && typeof parsed === 'object') {
      return JSON.stringify(sanitize(parsed, config))
    }
  } catch {
    // Non-JSON payloads still receive credential redaction.
  }
  return redactSecrets(payload)
}

interface AttachmentServiceLike {
  imageHostPath?(ref: unknown): string | undefined
}

/**
 * Extract screenshot references that DSH already persisted. This function
 * never captures a new screenshot; it only reuses image content blocks or
 * attachment fields returned by the native CUA call.
 */
export function extractScreenshotRefs(
  result: unknown,
  attachments?: AttachmentServiceLike,
): string[] {
  const refs: string[] = []
  const seen = new Set<string>()
  const add = (value: string | undefined): void => {
    if (!value || seen.has(value)) return
    seen.add(value)
    refs.push(value)
  }
  const addAttachment = (attachment: unknown): void => {
    if (attachment === null || typeof attachment !== 'object') return
    const ref = attachment as Record<string, unknown>
    try {
      const hostPath = attachments?.imageHostPath?.(ref)
      if (hostPath) add(redactUserHomePath(hostPath))
    } catch {
      // Fall back to the durable attachment id below.
    }
    if (typeof ref.attachmentId === 'string') add(`attachment:${ref.attachmentId}`)
    else if (typeof ref.name === 'string') add(ref.name)
  }
  const visit = (value: unknown, depth = 0): void => {
    if (depth > 8 || value === null || typeof value !== 'object') return
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1)
      return
    }
    const object = value as Record<string, unknown>
    if (object.type === 'image' && object.attachment) addAttachment(object.attachment)
    if (object.attachment && object.attachmentId !== object) addAttachment(object.attachment)
    for (const [key, child] of Object.entries(object)) {
      if (key === 'data') continue
      if (key === 'attachment') continue
      visit(child, depth + 1)
    }
  }
  visit(result)
  return refs
}

export function expandUserPath(input: string): string {
  if (input === '~') return homedir()
  if (input.startsWith('~/') || input.startsWith('~\\')) return join(homedir(), input.slice(2))
  return resolve(input)
}

/** Replace the current user's home directory prefix with `~` for durable output. */
export function redactUserHomePath(value: string): string {
  const home = homedir().replace(/[\\/]+$/, '')
  if (!home) return value
  const escaped = home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return value.replace(new RegExp(`${escaped}(?=[\\\\/]|$)`, 'g'), '~')
}

export function resolveAuditDir(config: Pick<GuardConfig, 'auditDir'>): string {
  return config.auditDir ? expandUserPath(config.auditDir) : join(homedir(), '.dsh', 'cua-guard')
}

function dateKey(date: Date): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export interface AuditReadOptions {
  /** Select one local calendar day (`YYYY-MM-DD`). */
  date?: string
  /** Keep only the most recent N records. */
  limit?: number
}

export class AuditLogger {
  readonly dir: string
  private readonly config: RedactionConfig
  private readonly onError?: (error: unknown) => void
  private chain: Promise<void> = Promise.resolve()
  private readonly errors: unknown[] = []

  constructor(
    config: RedactionConfig & Partial<Pick<GuardConfig, 'auditDir'>>,
    options: { dir?: string; onError?: (error: unknown) => void } = {},
  ) {
    this.dir = options.dir ?? resolveAuditDir({ auditDir: config.auditDir ?? null })
    this.config = config
    this.onError = options.onError
  }

  fileForDate(date: string): string {
    return join(this.dir, `audit-${date}.jsonl`)
  }

  append(record: AuditRecord): Promise<void> {
    const sanitized: AuditRecord = {
      ...record,
      ...(record.targetApp ? { targetApp: redactSecrets(record.targetApp) } : {}),
      ...(record.windowTitle ? { windowTitle: redactSecrets(record.windowTitle) } : {}),
      ...(record.reason ? { reason: redactSecrets(record.reason) } : {}),
      ...(record.screenshotRef ? { screenshotRef: redactUserHomePath(record.screenshotRef) } : {}),
      sanitizedPayload: sanitizePayloadString(record.sanitizedPayload, this.config),
    }
    const timestamp = Number.isNaN(Date.parse(record.timestamp)) ? new Date() : new Date(record.timestamp)
    const file = this.fileForDate(dateKey(timestamp))
    const line = `${JSON.stringify(sanitized)}\n`
    const run = this.chain.then(async () => {
      await mkdir(this.dir, { recursive: true })
      await appendFile(file, line, { encoding: 'utf8' })
    })
    this.chain = run.catch(error => {
      this.errors.push(error)
      this.onError?.(error)
    })
    return this.chain
  }

  async flush(): Promise<void> {
    await this.chain
  }

  getErrors(): unknown[] {
    return [...this.errors]
  }

  async readRecords(options: AuditReadOptions = {}): Promise<AuditRecord[]> {
    await this.flush()
    let files: string[]
    if (options.date) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(options.date)) {
        throw new Error('Invalid date; expected YYYY-MM-DD')
      }
      files = [`audit-${options.date}.jsonl`]
    } else {
      try {
        files = (await readdir(this.dir))
          .filter(name => /^audit-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
          .sort()
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
        throw error
      }
    }
    const records: AuditRecord[] = []
    for (const name of files) {
      let content: string
      try {
        content = await readFile(join(this.dir, name), 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
      for (const line of content.split('\n')) {
        if (!line.trim()) continue
        try {
          const parsed = JSON.parse(line) as AuditRecord
          if (parsed && typeof parsed === 'object' && typeof parsed.timestamp === 'string') {
            records.push(parsed)
          }
        } catch {
          // A truncated line must not make the whole report unusable.
        }
      }
    }
    records.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp))
    if (options.limit !== undefined && Number.isFinite(options.limit) && options.limit >= 0) {
      return records.slice(-Math.floor(options.limit))
    }
    return records
  }
}
