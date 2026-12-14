import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_SENSITIVE_APPS,
  PolicyEngine,
  RULE_IDS,
  defaultGuardConfig,
  loadGuardConfig,
  parseShortcut,
} from '../dist/policy.js'

function event(overrides = {}) {
  return {
    sessionId: 's1',
    toolName: 'cua',
    method: 'listApps',
    params: {},
    ...overrides,
  }
}

test('Tier 1 blocks sensitive apps and dangerous shortcuts', () => {
  const policy = new PolicyEngine(defaultGuardConfig())
  const app = policy.evaluate(event({ method: 'getApp', params: { selector: '1Password' }, targetApp: '1Password' }))
  assert.equal(app.decision, 'DENY')
  assert.equal(app.ruleId, RULE_IDS.sensitiveApp)
  assert.equal(app.tier, 1)

  for (const [key, modifiers] of [
    ['q', ['command']],
    ['F4', ['alt']],
    ['Delete', ['command', 'shift']],
    ['r', ['win']],
    ['x', ['win']],
  ]) {
    const decision = policy.evaluate(event({
      method: 'pressKey',
      params: { key, modifiers },
    }))
    assert.equal(decision.decision, 'DENY', `${modifiers.join('+')}+${key}`)
    assert.equal(decision.ruleId, RULE_IDS.dangerousShortcut)
  }
})

test('Tier 1 app matching also scans branch B raw code', () => {
  const policy = new PolicyEngine(defaultGuardConfig())
  const decision = policy.evaluate(event({
    method: 'dynamic',
    rawCode: 'const app = await cua.getApp(appName)',
    isDynamic: true,
  }))
  assert.equal(decision.decision, 'ALLOW')
  const code = policy.evaluate(event({
    method: 'getApp',
    rawCode: "await cua.getApp('Bitwarden')",
    params: {},
  }))
  assert.equal(code.decision, 'DENY')
})

test('Tier 2 asks for high-risk window titles and dangerous text', () => {
  const policy = new PolicyEngine(defaultGuardConfig())
  const window = policy.evaluate(event({
    method: 'click',
    windowTitle: '支付订单 · 收银台',
    windowId: 'w1',
    targetApp: 'Safari',
    params: { x: 1, y: 2 },
  }))
  assert.equal(window.decision, 'ASK')
  assert.equal(window.ruleId, RULE_IDS.highRiskWindow)
  assert.equal(window.tier, 2)

  for (const text of ['rm -rf /tmp/demo', 'DROP TABLE users;', 'git push --force origin main', 'sudo reboot', 'mkfs.ext4 /dev/sdz']) {
    const decision = policy.evaluate(event({
      method: 'typeText',
      targetApp: 'Terminal',
      params: { text },
    }))
    assert.equal(decision.decision, 'ASK', text)
    assert.ok(decision.ruleIds.includes(RULE_IDS.dangerousText), text)
  }

  const windowTitle = policy.evaluate(event({
    method: 'click',
    windowTitle: 'Production deploy',
    params: {},
  }))
  assert.equal(windowTitle.decision, 'ASK')
  assert.equal(windowTitle.ruleId, RULE_IDS.highRiskWindow)
})

test('Tier 2 asks for high-risk semantics', () => {
  const policy = new PolicyEngine(defaultGuardConfig())
  for (const text of ['确认转账', '确认付款', '删除仓库', '永久删除', '注销账号']) {
    const decision = policy.evaluate(event({
      method: 'typeText',
      params: { text },
    }))
    assert.equal(decision.decision, 'ASK', text)
    assert.ok(decision.ruleIds.includes(RULE_IDS.highRiskIntent), text)
  }
  const click = policy.evaluate(event({
    method: 'click',
    windowTitle: '确认付款',
    params: {},
  }))
  assert.equal(click.decision, 'ASK')
  assert.ok(click.ruleIds.includes(RULE_IDS.highRiskIntent))
})

test('headless ASK fails closed by default and can use configured fallback', () => {
  const policy = new PolicyEngine(defaultGuardConfig())
  const decision = policy.evaluate(event({
    method: 'typeText',
    params: { text: 'rm -rf /tmp/x' },
  }), { headless: true })
  assert.equal(decision.decision, 'DENY')
  assert.match(decision.reason, /headless/i)

  const allowPolicy = new PolicyEngine({
    ...defaultGuardConfig(),
    headlessAskFallback: 'allow',
  })
  const allowed = allowPolicy.evaluate(event({
    method: 'typeText',
    params: { text: 'rm -rf /tmp/x' },
  }), { interactive: false })
  assert.equal(allowed.decision, 'ALLOW')
  assert.match(allowed.reason, /headless/i)
})

test('Tier 3 session allowlist downgrades ASK only, never a hard DENY', () => {
  const policy = new PolicyEngine(defaultGuardConfig())
  const ask = event({
    method: 'click',
    windowTitle: '支付订单',
    params: {},
  })
  assert.equal(policy.evaluate(ask, { interactive: true }).decision, 'ASK')
  policy.allowRule('s1', RULE_IDS.highRiskWindow)
  const allowed = policy.evaluate(ask, { interactive: true })
  assert.equal(allowed.decision, 'ALLOW')
  assert.equal(allowed.tier, 3)
  assert.match(allowed.reason, /Allowlisted/)
  assert.deepEqual(policy.getStats('s1').sessionAllowlist, [RULE_IDS.highRiskWindow])
  assert.equal(policy.revokeRule('s1', RULE_IDS.highRiskWindow), true)
  assert.equal(policy.evaluate(ask, { interactive: true }).decision, 'ASK')

  const denied = policy.evaluate(event({
    method: 'getApp',
    targetApp: '1Password',
    params: { selector: '1Password' },
  }))
  policy.allowRule('s1', RULE_IDS.sensitiveApp)
  assert.equal(policy.evaluate(event({
    method: 'getApp',
    targetApp: '1Password',
    params: { selector: '1Password' },
  })).decision, 'DENY')
  assert.equal(denied.decision, 'DENY')
})

test('modes: strict adds text/setValue/system-click confirmation, audit keeps hard deny', () => {
  const strict = new PolicyEngine({ ...defaultGuardConfig(), mode: 'strict' })
  const typed = strict.evaluate(event({ method: 'typeText', params: { text: 'hello' } }))
  assert.equal(typed.decision, 'ASK')
  assert.equal(typed.ruleId, RULE_IDS.strictTypeText)
  const valueWrite = strict.evaluate(event({ method: 'setValue', params: { value: 'hello' } }))
  assert.equal(valueWrite.decision, 'ASK')
  assert.equal(valueWrite.ruleId, RULE_IDS.strictTypeText)
  const systemClick = strict.evaluate(event({
    method: 'click',
    useSystemInput: true,
    params: { windowId: 'w1', x: 1, y: 2, useSystemInput: true },
  }))
  assert.equal(systemClick.decision, 'ASK')
  assert.equal(systemClick.ruleId, RULE_IDS.strictSystemClick)

  const audit = new PolicyEngine({ ...defaultGuardConfig(), mode: 'audit' })
  const hardDeny = audit.evaluate(event({
    method: 'getApp',
    targetApp: '1Password',
    params: { selector: '1Password' },
  }))
  assert.equal(hardDeny.decision, 'DENY')
  assert.equal(hardDeny.ruleId, RULE_IDS.sensitiveApp)
  const askDowngraded = audit.evaluate(event({
    method: 'typeText',
    params: { text: 'rm -rf /tmp/demo' },
  }))
  assert.equal(askDowngraded.decision, 'ALLOW')
  assert.equal(askDowngraded.wouldBe, 'ASK')
  assert.ok(audit.getStats().ruleHits[RULE_IDS.sensitiveApp] >= 1)

  const permissiveAudit = new PolicyEngine({
    ...defaultGuardConfig(),
    mode: 'audit',
    auditModeKeepsHardDeny: false,
  })
  const allowed = permissiveAudit.evaluate(event({
    method: 'getApp',
    targetApp: '1Password',
    params: { selector: '1Password' },
  }))
  assert.equal(allowed.decision, 'ALLOW')
  assert.equal(allowed.wouldBe, 'DENY')
})

test('held modifiers combine with pressKey and sendKeyEvent without blocking release', () => {
  const policy = new PolicyEngine(defaultGuardConfig())
  const press = policy.evaluate(event({
    method: 'pressKey',
    params: { key: 'q', modifiers: [] },
  }), { heldModifiers: ['command'] })
  assert.equal(press.decision, 'DENY')
  assert.equal(press.ruleId, RULE_IDS.dangerousShortcut)

  const sendDown = policy.evaluate(event({
    method: 'sendKeyEvent',
    params: { key: 'q', direction: 'down' },
  }), { heldModifiers: ['command'] })
  assert.equal(sendDown.decision, 'DENY')
  assert.equal(sendDown.ruleId, RULE_IDS.dangerousShortcut)

  const release = policy.evaluate(event({
    method: 'sendKeyEvent',
    params: { key: 'command', direction: 'up' },
  }), { heldModifiers: ['command'] })
  assert.equal(release.decision, 'ALLOW')

  const duplicate = policy.evaluate(event({
    method: 'pressKey',
    params: { key: 'q', modifiers: ['command'] },
  }), { heldModifiers: ['cmd', 'command'] })
  assert.equal(duplicate.decision, 'DENY')
})

test('confirmBeforeSend asks on Enter in messaging apps', () => {
  const policy = new PolicyEngine({ ...defaultGuardConfig(), confirmBeforeSend: true })
  const decision = policy.evaluate(event({
    method: 'pressKey',
    targetApp: 'Slack',
    params: { key: 'Enter', modifiers: [] },
  }))
  assert.equal(decision.decision, 'ASK')
  assert.equal(decision.ruleId, RULE_IDS.confirmBeforeSend)
  const normal = new PolicyEngine(defaultGuardConfig()).evaluate(event({
    method: 'pressKey',
    targetApp: 'Slack',
    params: { key: 'Enter', modifiers: [] },
  }))
  assert.equal(normal.decision, 'ALLOW')
})

test('config loader merges arrays additively and normalizes aliases', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cua-guard-config-'))
  try {
    const path = join(dir, 'config.json')
    writeFileSync(path, JSON.stringify({
      mode: 'strict',
      redactTypeText: false,
      sensitiveApps: ['MyBank'],
      dangerousShortcuts: ['Ctrl+X'],
      watchdogIdleMs: 2000,
      mutexTimeoutMs: 1000,
      headlessAskFallback: 'allow',
      auditModeKeepsHardDeny: false,
      auditDir: '/tmp/demo-audit',
    }))
    const loaded = loadGuardConfig(path)
    assert.equal(loaded.config.mode, 'strict')
    assert.equal(loaded.config.redactAllTypedText, false)
    assert.equal(loaded.config.redactTypeText, false)
    assert.equal(loaded.config.headlessAskFallback, 'allow')
    assert.equal(loaded.config.watchdogIdleMs, 2000)
    assert.equal(loaded.config.mutexTimeoutMs, 1000)
    assert.equal(loaded.config.auditModeKeepsHardDeny, false)
    assert.equal(loaded.config.auditDir, '/tmp/demo-audit')
    assert.ok(loaded.config.sensitiveApps.includes('1Password'))
    assert.ok(loaded.config.sensitiveApps.includes('MyBank'))
    assert.ok(loaded.config.dangerousShortcuts.includes('Cmd+Q'))
    assert.ok(loaded.config.dangerousShortcuts.includes('Ctrl+X'))
    assert.equal(loaded.config.sensitiveApps.length, DEFAULT_SENSITIVE_APPS.length + 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('config loader falls back to defaults with a warning on invalid JSON', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cua-guard-config-'))
  try {
    const path = join(dir, 'config.json')
    writeFileSync(path, '{ broken')
    const loaded = loadGuardConfig(path)
    assert.equal(loaded.config.mode, 'balanced')
    assert.ok(loaded.warnings.some(item => /Invalid JSON/.test(item)))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('shortcut parser normalizes aliases', () => {
  assert.equal(parseShortcut('Command+Shift+Delete'), 'command+shift+delete')
  assert.equal(parseShortcut('Option+F4'), 'alt+f4')
  assert.equal(parseShortcut('Win+R'), 'win+r')
})
