import { existsSync, readFileSync, statSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, extname, join } from 'node:path'
import {
  AuditLogger,
  expandUserPath,
  redactUserHomePath,
  redactSecrets,
  resolveAuditDir,
  sanitize,
} from './audit.js'
import { defaultGuardConfig } from './policy.js'
import type { AuditDecision, AuditRecord, GuardConfig } from './types.js'

export interface ReportOptions {
  config?: GuardConfig
  audit?: AuditLogger
  date?: string
  limit?: number
  outputPath?: string
  records?: AuditRecord[]
}

export interface ReportStats {
  total: number
  blocked: number
  approvals: number
  watchdog: number
}

export interface ReportResult {
  path: string
  html: string
  recordCount: number
  stats: ReportStats
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function safeJsonText(value: string): string {
  return escapeHtml(value)
}

function sanitizePayloadForReport(payload: string, config: GuardConfig): string {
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

function sanitizeRecordForReport(record: AuditRecord, config: GuardConfig): AuditRecord {
  return {
    ...record,
    ...(record.targetApp ? { targetApp: redactSecrets(record.targetApp) } : {}),
    ...(record.windowTitle ? { windowTitle: redactSecrets(record.windowTitle) } : {}),
    ...(record.reason ? { reason: redactSecrets(record.reason) } : {}),
    ...(record.screenshotRef ? { screenshotRef: redactUserHomePath(record.screenshotRef) } : {}),
    sanitizedPayload: sanitizePayloadForReport(record.sanitizedPayload, config),
  }
}

function computeStats(records: readonly AuditRecord[]): ReportStats {
  return {
    total: records.length,
    blocked: records.filter(record => record.decision === 'BLOCKED').length,
    approvals: records.filter(record => record.decision === 'ASK_REQUIRED').length,
    watchdog: records.filter(record => record.decision === 'WATCHDOG_RELEASE').length,
  }
}

function badge(decision: AuditDecision): { label: string; className: string } {
  switch (decision) {
    case 'BLOCKED':
      return { label: 'Blocked', className: 'badge blocked' }
    case 'ASK_REQUIRED':
      return { label: 'Approval', className: 'badge ask' }
    case 'WATCHDOG_RELEASE':
      return { label: 'Watchdog release', className: 'badge watchdog' }
    default:
      return { label: 'Allowed', className: 'badge allowed' }
  }
}

function screenshotHtml(
  ref: string | undefined,
  config: GuardConfig,
  auditDir: string,
): string {
  if (!ref) return ''
  if (ref.startsWith('attachment:')) {
    return `<div class="shot-missing">Native screenshot reference: ${escapeHtml(ref)}</div>`
  }
  const path = expandUserPath(ref)
  try {
    if (!existsSync(path)) {
      return `<div class="shot-missing">Screenshot unavailable: ${escapeHtml(ref)}</div>`
    }
    const stat = statSync(path)
    if (!stat.isFile() || stat.size > config.maxEmbeddedScreenshotBytes) {
      return `<div class="shot-missing">Screenshot omitted (size limit or non-file): ${escapeHtml(ref)}</div>`
    }
    const ext = extname(path).toLowerCase()
    const mime = ext === '.jpg' || ext === '.jpeg'
      ? 'image/jpeg'
      : ext === '.webp'
        ? 'image/webp'
        : ext === '.gif'
          ? 'image/gif'
          : 'image/png'
    const data = readFileSync(path).toString('base64')
    return `<img class="shot" loading="lazy" alt="Native screenshot from ${escapeHtml(ref)}" src="data:${mime};base64,${data}">`
  } catch {
    return `<div class="shot-missing">Screenshot unavailable: ${escapeHtml(ref)}</div>`
  }
}

function renderRecord(record: AuditRecord, config: GuardConfig, auditDir: string): string {
  const b = badge(record.decision)
  const app = record.targetApp || 'Unknown application'
  const title = record.windowTitle ? `<div class="window-title">${escapeHtml(record.windowTitle)}</div>` : ''
  const method = record.method ?? 'unknown'
  const rule = record.ruleId ? `<span class="rule">${escapeHtml(record.ruleId)}</span>` : ''
  const reason = record.reason ? `<div class="reason">${escapeHtml(record.reason)}</div>` : ''
  const duration = record.durationMs !== undefined
    ? `<span class="duration">${Math.max(0, Math.round(record.durationMs))} ms</span>`
    : ''
  const outcome = record.success === false
    ? '<span class="outcome failed">Tool error</span>'
    : record.success === true
      ? '<span class="outcome ok">Completed</span>'
      : ''
  const shot = screenshotHtml(record.screenshotRef, config, auditDir)
  return `
    <article class="record" data-status="${escapeHtml(record.decision)}" data-app="${escapeHtml(app)}">
      <div class="record-head">
        <div class="record-title">
          <span class="${b.className}">${b.label}</span>
          <span class="method">${escapeHtml(method)}</span>
          <span class="app">${escapeHtml(app)}</span>
        </div>
        <time datetime="${escapeHtml(record.timestamp)}">${escapeHtml(record.timestamp)}</time>
      </div>
      <div class="meta">
        <span>${escapeHtml(record.toolName)}</span>
        ${rule}
        ${duration}
        ${outcome}
        <span class="session">session ${escapeHtml(record.sessionId)}</span>
      </div>
      ${title}
      ${reason}
      <details class="payload">
        <summary>Sanitized payload</summary>
        <pre>${safeJsonText(record.sanitizedPayload)}</pre>
      </details>
      ${shot}
    </article>`
}

export function generateHtml(
  records: readonly AuditRecord[],
  options: { config?: GuardConfig; auditDir?: string; now?: Date } = {},
): { html: string; stats: ReportStats; records: AuditRecord[] } {
  const config = options.config ?? defaultGuardConfig()
  const auditDir = options.auditDir ?? resolveAuditDir(config)
  const cleaned = records.map(record => sanitizeRecordForReport(record, config))
  const sorted = [...cleaned].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
  const stats = computeStats(sorted)
  const apps = [...new Set(sorted.map(record => record.targetApp || 'Unknown application'))].sort()
  const generatedAt = (options.now ?? new Date()).toISOString()
  const cards = sorted.map(record => renderRecord(record, config, auditDir)).join('\n')
  const appOptions = apps
    .map(app => `<option value="${escapeHtml(app)}">${escapeHtml(app)}</option>`)
    .join('')
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>dsh-cua-guard audit timeline</title>
<style>
:root {
  color-scheme: light dark;
  --bg: #f5f7fb;
  --panel: #ffffff;
  --text: #172033;
  --muted: #5b6478;
  --border: #dde3ee;
  --green-bg: #e6f6ed;
  --green-fg: #17683c;
  --red-bg: #fdeaea;
  --red-fg: #9b2424;
  --yellow-bg: #fff3d6;
  --yellow-fg: #875a00;
  --blue-bg: #e9f0ff;
  --blue-fg: #254b9c;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #101521;
    --panel: #171f2e;
    --text: #e7edf9;
    --muted: #a4b0c7;
    --border: #2a3549;
    --green-bg: #123126;
    --green-fg: #9be7bd;
    --red-bg: #3a1b1e;
    --red-fg: #ffb0b0;
    --yellow-bg: #3a2d12;
    --yellow-fg: #ffd98a;
    --blue-bg: #1c2b4d;
    --blue-fg: #b8ccff;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
main { max-width: 1060px; margin: 0 auto; padding: 28px 20px 48px; }
header h1 { margin: 0 0 4px; font-size: 24px; letter-spacing: -0.01em; }
header p { margin: 0; color: var(--muted); }
.stats { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; margin: 22px 0; }
.stat { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px; }
.stat .label { color: var(--muted); font-size: 12px; text-transform: uppercase; letter-spacing: .04em; }
.stat .value { font-size: 28px; font-weight: 700; margin-top: 4px; }
.filters { display: flex; flex-wrap: wrap; gap: 10px; align-items: end; background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 12px 14px; margin-bottom: 16px; }
.filters label { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: var(--muted); }
.filters select { min-width: 160px; padding: 7px 9px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg); color: var(--text); font: inherit; }
.filters .visible { margin-left: auto; color: var(--muted); font-size: 12px; }
.timeline { display: grid; gap: 12px; }
.record { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px; }
.record[hidden] { display: none; }
.record-head { display: flex; justify-content: space-between; gap: 12px; align-items: baseline; flex-wrap: wrap; }
.record-title { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.record time { color: var(--muted); font-size: 12px; white-space: nowrap; }
.badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; }
.badge.allowed { background: var(--green-bg); color: var(--green-fg); }
.badge.blocked { background: var(--red-bg); color: var(--red-fg); }
.badge.ask { background: var(--yellow-bg); color: var(--yellow-fg); }
.badge.watchdog { background: var(--blue-bg); color: var(--blue-fg); }
.method { font-weight: 650; }
.app { color: var(--muted); }
.meta { display: flex; flex-wrap: wrap; gap: 8px 12px; align-items: center; color: var(--muted); font-size: 12px; margin-top: 8px; }
.rule { border: 1px solid var(--border); border-radius: 999px; padding: 0 7px; }
.outcome.ok { color: var(--green-fg); }
.outcome.failed { color: var(--red-fg); }
.window-title, .reason { margin-top: 8px; color: var(--muted); }
.reason { color: var(--text); }
details.payload { margin-top: 10px; border-top: 1px dashed var(--border); padding-top: 8px; }
details.payload summary { cursor: pointer; color: var(--muted); user-select: none; }
details.payload pre { margin: 8px 0 0; padding: 10px; border-radius: 8px; background: var(--bg); overflow: auto; white-space: pre-wrap; word-break: break-word; font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; max-height: 280px; }
.shot-link { display: inline-block; margin-top: 10px; }
.shot { display: block; max-width: 200px; max-height: 130px; border-radius: 8px; border: 1px solid var(--border); object-fit: contain; background: var(--bg); }
.shot-missing { margin-top: 8px; color: var(--muted); font-size: 12px; }
.empty { display: none; padding: 28px; text-align: center; color: var(--muted); background: var(--panel); border: 1px solid var(--border); border-radius: 12px; }
@media (max-width: 680px) { .stats { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
</style>
</head>
<body>
<main>
  <header>
    <h1>dsh-cua-guard audit timeline</h1>
    <p>Generated ${escapeHtml(generatedAt)} · local, self-contained report</p>
  </header>
  <section class="stats" aria-label="Summary">
    <div class="stat"><div class="label">Total steps</div><div class="value">${stats.total}</div></div>
    <div class="stat"><div class="label">Blocked</div><div class="value">${stats.blocked}</div></div>
    <div class="stat"><div class="label">Approvals</div><div class="value">${stats.approvals}</div></div>
    <div class="stat"><div class="label">Watchdog releases</div><div class="value">${stats.watchdog}</div></div>
  </section>
  <section class="filters" aria-label="Filters">
    <label>Status
      <select id="status-filter">
        <option value="all">All statuses</option>
        <option value="ALLOWED">Allowed</option>
        <option value="ASK_REQUIRED">Approval</option>
        <option value="BLOCKED">Blocked</option>
        <option value="WATCHDOG_RELEASE">Watchdog release</option>
      </select>
    </label>
    <label>Application
      <select id="app-filter">
        <option value="all">All applications</option>
        ${appOptions}
      </select>
    </label>
    <span class="visible" id="visible-count">${stats.total} records</span>
  </section>
  <section class="timeline" id="timeline">
    ${cards}
  </section>
  <div class="empty" id="empty">No records match the selected filters.</div>
</main>
<script>
(function () {
  var statusFilter = document.getElementById('status-filter');
  var appFilter = document.getElementById('app-filter');
  var records = Array.prototype.slice.call(document.querySelectorAll('.record'));
  var visibleCount = document.getElementById('visible-count');
  var empty = document.getElementById('empty');
  function apply() {
    var status = statusFilter.value;
    var app = appFilter.value;
    var count = 0;
    records.forEach(function (record) {
      var show = (status === 'all' || record.dataset.status === status)
        && (app === 'all' || record.dataset.app === app);
      record.hidden = !show;
      if (show) count += 1;
    });
    visibleCount.textContent = count + ' records';
    empty.style.display = count === 0 ? 'block' : 'none';
  }
  statusFilter.addEventListener('change', apply);
  appFilter.addEventListener('change', apply);
  apply();
})();
</script>
</body>
</html>`
  return { html, stats, records: cleaned }
}

export async function generateReport(options: ReportOptions = {}): Promise<ReportResult> {
  const config = options.config ?? defaultGuardConfig()
  const auditDir = resolveAuditDir(config)
  const audit = options.audit ?? new AuditLogger(config, { dir: auditDir })
  const records = options.records ?? await audit.readRecords({
    ...(options.date ? { date: options.date } : {}),
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
  })
  const outputPath = options.outputPath ?? config.reportPath ?? join(auditDir, 'audit-report.html')
  const resolvedOutput = expandUserPath(outputPath)
  const { html, stats, records: cleaned } = generateHtml(records, {
    config,
    auditDir,
  })
  await mkdir(dirname(resolvedOutput), { recursive: true })
  await writeFile(resolvedOutput, html, 'utf8')
  return { path: resolvedOutput, html, recordCount: cleaned.length, stats }
}
