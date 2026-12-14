import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AuditLogger,
  extractScreenshotRefs,
  redactUserHomePath,
  sanitize,
  sanitizeEventPayload,
} from '../dist/audit.js'
import { defaultGuardConfig } from '../dist/policy.js'
import { generateHtml, generateReport } from '../dist/report.js'

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

function tempConfig() {
  const dir = mkdtempSync(join(tmpdir(), 'cua-guard-audit-'))
  return {
    dir,
    config: { ...defaultGuardConfig(), auditDir: dir, maxEmbeddedScreenshotBytes: 1024 * 1024 },
  }
}

function record(overrides = {}) {
  return {
    timestamp: '2026-01-02T10:00:00.000Z',
    sessionId: 's1',
    toolName: 'cua',
    method: 'typeText',
    decision: 'ALLOWED',
    sanitizedPayload: '{}',
    ...overrides,
  }
}

test('sanitize masks typeText payloads with length and redacts credentials', () => {
  const config = { redactAllTypedText: true, redactTypeText: true }
  const masked = sanitize({
    method: 'typeText',
    params: { text: 'hello world' },
  }, config)
  assert.equal(masked.params.text, '[REDACTED: 11 chars]')

  const hidden = sanitize({
    method: 'paste',
    params: { text: 'secret', nested: { token: 'Bearer abcdef123456' } },
  }, config)
  assert.equal(hidden.params.text, '[REDACTED: 6 chars]')
  assert.match(hidden.params.nested.token, /REDACTED/)
  const setValue = sanitize({
    method: 'setValue',
    params: { elementId: 'e1', value: 'my-secret-input' },
  }, config)
  assert.equal(setValue.params.value, '[REDACTED: 15 chars]')
  const setValuePreserved = sanitize({
    method: 'setValue',
    params: { elementId: 'e1', value: 'hello' },
  }, { redactAllTypedText: false, redactTypeText: false })
  assert.equal(setValuePreserved.params.value, 'hello')

  const text = sanitize(
    'Authorization: Bearer abcdef123456; key=sk-abcdefghijklmnop; password=hunter2; sudo rm -rf /',
    config,
  )
  assert.equal(text.includes('abcdef123456'), false)
  assert.equal(text.includes('sk-abcdefghijklmnop'), false)
  assert.equal(text.includes('hunter2'), false)
  assert.match(text, /\[REDACTED\]/)
  assert.match(text, /rm -rf/)
})

test('sanitize can preserve ordinary typed text while still redacting secrets', () => {
  const config = { redactAllTypedText: false, redactTypeText: false }
  const result = sanitize({
    method: 'typeText',
    params: { text: 'hello token=abc123' },
  }, config)
  assert.match(result.params.text, /^hello token=\[REDACTED\]/)
})

test('event payload sanitization includes branch B code and masks nested typeText', () => {
  const config = { redactAllTypedText: true, redactTypeText: true }
  const payload = sanitizeEventPayload({
    sessionId: 's1',
    toolName: 'cua_run_code',
    method: 'typeText',
    params: { text: 'hello' },
    rawCode: "await app.typeText('hello'); const key = 'sk-abcdefghijklmnop'",
  }, config)
  const parsed = JSON.parse(payload)
  assert.equal(parsed.params.text, '[REDACTED: 5 chars]')
  assert.equal(payload.includes('sk-abcdefghijklmnop'), false)
})

test('extractScreenshotRefs reuses native attachment references only', () => {
  const refs = extractScreenshotRefs({
    isError: false,
    value: {
      data: 'base64data-that-must-not-be-recorded',
      attachment: {
        attachmentId: 'att-1',
        mediaType: 'image/png',
        width: 10,
        height: 10,
        bytes: 100,
      },
    },
    content: [{
      type: 'image',
      attachment: { attachmentId: 'att-1', mediaType: 'image/png', width: 10, height: 10, bytes: 100 },
    }],
  }, {
    imageHostPath: ref => `/tmp/host/${ref.attachmentId}.png`,
  })
  assert.equal(refs[0], '/tmp/host/att-1.png')
  assert.ok(refs.includes('attachment:att-1'))
  assert.equal(refs.some(item => item.includes('base64data')), false)
})

test('home paths are redacted to ~ for durable screenshot references', () => {
  const path = join(homedir(), '.dsh', 'attachments', 'x.png')
  assert.equal(redactUserHomePath(path), '~/.dsh/attachments/x.png')
  const refs = extractScreenshotRefs({
    isError: false,
    content: [{
      type: 'image',
      attachment: { attachmentId: 'att-home', mediaType: 'image/png', width: 1, height: 1, bytes: 1 },
    }],
  }, {
    imageHostPath: () => path,
  })
  assert.equal(refs[0], '~/.dsh/attachments/x.png')
})

test('audit logger redacts screenshotRef home path', async () => {
  const { dir, config } = tempConfig()
  try {
    const logger = new AuditLogger(config)
    await logger.append(record({
      screenshotRef: join(homedir(), '.dsh', 'attachments', 'x.png'),
    }))
    await logger.flush()
    const raw = readFileSync(join(dir, 'audit-2026-01-02.jsonl'), 'utf8')
    assert.equal(raw.includes(homedir()), false)
    assert.match(raw, /"screenshotRef":"~\/\.dsh\/attachments\/x\.png"/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('JSONL logger appends, redacts, and reads limited or dated records', async () => {
  const { dir, config } = tempConfig()
  try {
    const logger = new AuditLogger(config)
    const first = record({
      timestamp: '2026-01-02T10:00:00.000Z',
      method: 'typeText',
      decision: 'BLOCKED',
      ruleId: 'dangerous-input-text',
      sanitizedPayload: JSON.stringify({
        method: 'typeText',
        params: { text: 'rm -rf /tmp/secret' },
        password: 'hunter2',
      }),
    })
    const second = record({
      timestamp: '2026-01-02T11:00:00.000Z',
      decision: 'ASK_REQUIRED',
      method: 'click',
      windowTitle: '支付订单',
      ruleId: 'high-risk-window-title',
      sanitizedPayload: JSON.stringify({ method: 'click', params: { windowId: 'w1' } }),
    })
    await logger.append(first)
    await logger.append(second)
    await logger.flush()

    const files = join(dir, 'audit-2026-01-02.jsonl')
    assert.equal(existsSync(files), true)
    const raw = readFileSync(files, 'utf8')
    assert.equal(raw.includes('hunter2'), false)
    assert.equal(raw.includes('/tmp/secret'), false)
    assert.match(raw, /\[REDACTED: 18 chars\]/)
    const persisted = JSON.parse(raw.trim().split('\n')[0])
    assert.equal(JSON.parse(persisted.sanitizedPayload).password, '[REDACTED]')

    const all = await logger.readRecords()
    assert.equal(all.length, 2)
    assert.equal(all[0].decision, 'BLOCKED')
    assert.equal(all[1].decision, 'ASK_REQUIRED')
    const latest = await logger.readRecords({ limit: 1 })
    assert.equal(latest.length, 1)
    assert.equal(latest[0].decision, 'ASK_REQUIRED')
    const dated = await logger.readRecords({ date: '2026-01-02' })
    assert.equal(dated.length, 2)
    assert.deepEqual(await logger.readRecords({ date: '2026-01-03' }), [])
    assert.equal(logger.getErrors().length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('HTML report is self-contained, filtered, sorted, and embeds native screenshots', async () => {
  const { dir, config } = tempConfig()
  try {
    const screenshot = join(dir, 'shot.png')
    writeFileSync(screenshot, PNG_1X1)
    const records = [
      record({
        timestamp: '2026-01-02T10:00:00.000Z',
        decision: 'ALLOWED',
        targetApp: 'TextEdit',
        method: 'screenshot',
        screenshotRef: screenshot,
        sanitizedPayload: JSON.stringify({ method: 'screenshot', params: { windowId: 'w1' } }),
      }),
      record({
        timestamp: '2026-01-02T11:00:00.000Z',
        decision: 'BLOCKED',
        targetApp: '1Password',
        method: 'getApp',
        ruleId: 'sensitive-app',
        reason: 'Blocked: sensitive application',
        sanitizedPayload: '{"method":"getApp","params":{"selector":"1Password"}}',
      }),
      record({
        timestamp: '2026-01-02T12:00:00.000Z',
        decision: 'ASK_REQUIRED',
        targetApp: 'Terminal',
        method: 'typeText',
        ruleId: 'dangerous-input-text',
        reason: 'Approval required',
        sanitizedPayload: JSON.stringify({
          method: 'typeText',
          params: { text: 'rm -rf /tmp/very-secret' },
        }),
      }),
      record({
        timestamp: '2026-01-02T13:00:00.000Z',
        decision: 'WATCHDOG_RELEASE',
        method: 'release',
        reason: 'Released held input',
        sanitizedPayload: '{"heldInputs":["key:shift"]}',
      }),
    ]
    const result = await generateReport({
      config,
      records,
      now: new Date('2026-01-02T14:00:00.000Z'),
    })
    assert.equal(result.path, join(dir, 'audit-report.html'))
    assert.equal(existsSync(result.path), true)
    assert.equal(result.recordCount, 4)
    assert.deepEqual(result.stats, { total: 4, blocked: 1, approvals: 1, watchdog: 1 })

    const html = readFileSync(result.path, 'utf8')
    assert.match(html, /^<!doctype html>/)
    assert.match(html, /dsh-cua-guard audit timeline/)
    assert.match(html, /id="status-filter"/)
    assert.match(html, /id="app-filter"/)
    assert.match(html, /data-status="BLOCKED"/)
    assert.match(html, /data-app="1Password"/)
    assert.match(html, /badge blocked/)
    assert.match(html, /badge ask/)
    assert.match(html, /badge allowed/)
    assert.match(html, /badge watchdog/)
    assert.match(html, /data:image\/png;base64,/)
    assert.match(html, /\[REDACTED: 23 chars\]/)
    assert.equal(html.includes('very-secret'), false)
    assert.equal(html.includes('https://'), false)
    assert.equal(html.includes('http://'), false)
    const timeOrder = [...html.matchAll(/datetime="([^"]+)"/g)].map(match => match[1])
    assert.deepEqual(timeOrder, [
      '2026-01-02T13:00:00.000Z',
      '2026-01-02T12:00:00.000Z',
      '2026-01-02T11:00:00.000Z',
      '2026-01-02T10:00:00.000Z',
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('HTML report handles missing screenshots and non-JSON payloads safely', () => {
  const config = defaultGuardConfig()
  const { html, stats } = generateHtml([
    record({
      decision: 'ALLOWED',
      screenshotRef: '/definitely/missing/screenshot.png',
      targetApp: '<script>alert(1)</script>',
      sanitizedPayload: 'not json token=sk-abcdefghijklmnop',
    }),
  ], { config, auditDir: '/tmp', now: new Date('2026-01-02T00:00:00Z') })
  assert.equal(stats.total, 1)
  assert.match(html, /Screenshot unavailable/)
  assert.equal(html.includes('<script>alert(1)</script>'), false)
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
  assert.equal(html.includes('sk-abcdefghijklmnop'), false)
  assert.match(html, /\[REDACTED\]/)
})
