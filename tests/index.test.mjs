import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  defaultGuardConfig,
  installGuard,
} from '../dist/index.js'
import { RULE_IDS } from '../dist/policy.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function createHarness({ config: configOverrides = {}, services: serviceOverrides = {} } = {}) {
  const listeners = new Map()
  const tools = new Map()
  const warnings = []
  const effects = []
  let registeredSkill
  const services = {
    approval: {},
    cuaPrograms: {
      async release() {},
      async releaseInputs() {},
    },
    attachments: {
      imageHostPath: ref => `/tmp/${ref.attachmentId}.png`,
    },
    agents: { list: () => [] },
    skills: {
      register(skill) {
        registeredSkill = skill
        return () => {}
      },
    },
    ...serviceOverrides,
  }
  const config = {
    ...defaultGuardConfig(),
    headless: false,
    ...configOverrides,
  }
  const ctx = {
    logger: {
      warn(message) { warnings.push(message) },
    },
    on(event, listener) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {
        const current = listeners.get(event) ?? []
        const index = current.indexOf(listener)
        if (index >= 0) current.splice(index, 1)
      }
    },
    effect(callback) {
      const disposer = callback()
      effects.push(disposer)
      return () => {}
    },
    get(name) {
      return services[name]
    },
    tools: {
      register(tool) {
        tools.set(tool.name, tool)
        return () => { tools.delete(tool.name) }
      },
    },
  }
  const guard = installGuard(ctx, { config })
  const invoke = async (event, args, final) => {
    const list = [...(listeners.get(event) ?? [])]
    let index = 0
    const next = async () => {
      if (index < list.length) {
        const listener = list[index++]
        return listener(...args, next)
      }
      return final()
    }
    return next()
  }
  return {
    ctx,
    config,
    guard,
    services,
    listeners,
    tools,
    warnings,
    get registeredSkill() { return registeredSkill },
    invoke,
  }
}

function cuaExec(callId, name, args, sessionId = 's1') {
  return {
    callId,
    rootCallId: callId,
    name,
    arguments: args,
    agent: { id: sessionId },
    signal: new AbortController().signal,
  }
}

function successResult(value = {}) {
  return { isError: false, value, content: [] }
}

async function runCua(harness, callId, name, args, value = {}) {
  const exec = cuaExec(callId, name, args)
  const pre = await harness.invoke('tools/pre-execute', [exec], async () => ({ kind: 'allow' }))
  if (pre.kind !== 'allow') return { exec, pre }
  const result = await harness.invoke('tools/execute', [exec], async () => successResult(value))
  await harness.invoke('tools/post-execute', [exec, result], async () => ({ kind: 'accept' }))
  return { exec, pre, result }
}

function auditDir() {
  return mkdtempSync(join(tmpdir(), 'cua-guard-index-'))
}

test('registers the 3 management tools and embedded skill', async () => {
  const dir = auditDir()
  try {
    const harness = createHarness({ config: { auditDir: dir } })
    assert.deepEqual([...harness.tools.keys()].sort(), [
      'cua_guard_policy',
      'cua_guard_release',
      'cua_guard_report',
    ])
    assert.equal(harness.registeredSkill.name, 'cua-guard')
    assert.equal(harness.registeredSkill.source, 'bundled')
    assert.match(harness.registeredSkill.content, /ERR_DESKTOP_BUSY/)
    await harness.guard.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('non-CUA tools pass through all three hooks without side effects', async () => {
  const dir = auditDir()
  try {
    const harness = createHarness({ config: { auditDir: dir } })
    const exec = cuaExec('n1', 'read', { file_path: '/tmp/x' })
    let preNext = 0
    const pre = await harness.invoke('tools/pre-execute', [exec], async () => {
      preNext += 1
      return { kind: 'allow', marker: 'pre-next' }
    })
    assert.deepEqual(pre, { kind: 'allow', marker: 'pre-next' })
    assert.equal(preNext, 1)

    let executeNext = 0
    const result = await harness.invoke('tools/execute', [exec], async () => {
      executeNext += 1
      return successResult({ lines: [] })
    })
    assert.equal(executeNext, 1)
    assert.equal(result.isError, false)

    let postNext = 0
    const post = await harness.invoke('tools/post-execute', [exec, result], async () => {
      postNext += 1
      return { kind: 'accept', marker: 'post-next' }
    })
    assert.deepEqual(post, { kind: 'accept', marker: 'post-next' })
    assert.equal(postNext, 1)
    await harness.guard.audit.flush()
    assert.deepEqual(await harness.guard.audit.readRecords(), [])
    assert.equal(harness.guard.mutex.getStatus().locks.length, 0)
    await harness.guard.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('pre-execute denies sensitive apps without locking or changing arguments', async () => {
  const dir = auditDir()
  try {
    const harness = createHarness({ config: { auditDir: dir } })
    const args = { method: 'getApp', params: { selector: '1Password' } }
    const snapshot = JSON.stringify(args)
    const exec = cuaExec('d1', 'cua', args)
    const decision = await harness.invoke('tools/pre-execute', [exec], async () => ({ kind: 'allow' }))
    assert.equal(decision.kind, 'deny')
    assert.match(decision.reason, /sensitive application/i)
    assert.equal(JSON.stringify(args), snapshot)
    assert.equal(harness.guard.mutex.getStatus().locks.length, 0)
    assert.equal(harness.guard.mutex.getStatus().waiting.length, 0)

    const result = {
      isError: true,
      content: [{ type: 'text', text: 'Error: blocked' }],
      error: { message: decision.reason, info: { name: 'CuaGuardPolicy', code: decision.info.code } },
    }
    const accepted = await harness.invoke(
      'tools/post-execute',
      [exec, result],
      async () => ({ kind: 'accept' }),
    )
    assert.equal(accepted.kind, 'accept')
    await harness.guard.audit.flush()
    const records = await harness.guard.audit.readRecords()
    assert.equal(records.length, 1)
    assert.equal(records[0].decision, 'BLOCKED')
    assert.equal(records[0].ruleId, RULE_IDS.sensitiveApp)
    assert.equal(records[0].toolName, 'cua')
    await harness.guard.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ASK is returned from pre-execute and lock is acquired only in execute', async () => {
  const dir = auditDir()
  try {
    const harness = createHarness({ config: { auditDir: dir } })
    const args = {
      method: 'typeText',
      params: { text: 'rm -rf /tmp/guarded', windowId: 'w1', appHandle: 'h1' },
    }
    const exec = cuaExec('a1', 'cua', args)
    const decision = await harness.invoke('tools/pre-execute', [exec], async () => ({ kind: 'allow' }))
    assert.equal(decision.kind, 'ask')
    assert.match(decision.displayReason.zh, /需要审批/)
    assert.equal(harness.guard.mutex.getStatus().locks.length, 0)
    assert.deepEqual(harness.guard.watchdog.getActiveTimers(), [])

    let lockedDuringBody = false
    const result = await harness.invoke('tools/execute', [exec], async () => {
      lockedDuringBody = harness.guard.mutex.getStatus().locks.length === 1
      assert.deepEqual(harness.guard.watchdog.getActiveTimers(), [])
      return successResult({ dispatched: true })
    })
    assert.equal(lockedDuringBody, true)
    assert.equal(result.isError, false)
    assert.equal(harness.guard.mutex.getStatus().locks.length, 0)

    await harness.invoke('tools/post-execute', [exec, result], async () => ({ kind: 'accept' }))
    await harness.guard.audit.flush()
    const records = await harness.guard.audit.readRecords()
    const last = records.at(-1)
    assert.equal(last.decision, 'ASK_REQUIRED')
    assert.equal(last.ruleId, RULE_IDS.dangerousText)
    assert.equal(last.lockLevel, 'WINDOW')
    assert.equal(JSON.parse(last.sanitizedPayload).params.text, '[REDACTED: 19 chars]')
    await harness.guard.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('branch A leaves cua_run_code untouched to preserve REPL top-level scope', async () => {
  const dir = auditDir()
  try {
    const harness = createHarness({ config: { auditDir: dir, adapter: 'A' } })
    const args = { code: 'const apps = await cua.listApps()\nawait inspect(apps.length)', description: 'list apps' }
    const snapshot = JSON.stringify(args)
    const exec = cuaExec('r1', 'cua_run_code', args)
    let preNext = 0
    const decision = await harness.invoke('tools/pre-execute', [exec], async () => {
      preNext += 1
      return { kind: 'allow' }
    })
    assert.equal(decision.kind, 'allow')
    assert.equal(preNext, 1)
    assert.equal(JSON.stringify(exec.arguments), snapshot)
    assert.equal(exec.arguments.code, args.code)
    let execNext = 0
    const result = await harness.invoke('tools/execute', [exec], async () => {
      execNext += 1
      return successResult({ logs: [] })
    })
    assert.equal(execNext, 1)
    assert.equal(result.isError, false)
    await harness.guard.audit.flush()
    assert.deepEqual(await harness.guard.audit.readRecords(), [])
    await harness.guard.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('cross-session system input fails immediately with ERR_DESKTOP_BUSY', async () => {
  const dir = auditDir()
  try {
    const harness = createHarness({ config: { auditDir: dir } })
    const argsA = {
      method: 'click',
      params: { windowId: 'w1', x: 10, y: 20, useSystemInput: true },
      useSystemInput: true,
    }
    const argsB = {
      method: 'click',
      params: { windowId: 'w1', x: 30, y: 40, useSystemInput: true },
      useSystemInput: true,
    }
    const execA = cuaExec('lock-a', 'cua', argsA, 'session-a')
    const execB = cuaExec('lock-b', 'cua', argsB, 'session-b')
    assert.equal((await harness.invoke('tools/pre-execute', [execA], async () => ({ kind: 'allow' }))).kind, 'allow')
    assert.equal((await harness.invoke('tools/pre-execute', [execB], async () => ({ kind: 'allow' }))).kind, 'allow')

    let releaseBody
    const bodyGate = new Promise(resolve => { releaseBody = resolve })
    let bodyAStarted
    const aStarted = new Promise(resolve => { bodyAStarted = resolve })
    const pA = harness.invoke('tools/execute', [execA], async () => {
      bodyAStarted()
      await bodyGate
      return successResult({ dispatched: true })
    })
    await aStarted
    assert.equal(harness.guard.mutex.getStatus().locks.length, 1)

    let bodyB = 0
    const resultB = await harness.invoke('tools/execute', [execB], async () => {
      bodyB += 1
      return successResult({ dispatched: true })
    })
    assert.equal(bodyB, 0)
    assert.equal(resultB.isError, true)
    assert.equal(resultB.error.info.code, 'ERR_DESKTOP_BUSY')
    assert.match(resultB.error.message, /session-a/)

    await harness.invoke('tools/post-execute', [execB, resultB], async () => ({ kind: 'accept' }))
    await harness.guard.audit.flush()
    const busyRecord = (await harness.guard.audit.readRecords()).at(-1)
    assert.equal(busyRecord.decision, 'BLOCKED')
    assert.equal(busyRecord.ruleId, 'desktop-busy')

    releaseBody()
    await pA
    assert.equal(harness.guard.mutex.getStatus().locks.length, 0)
    await harness.guard.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('heartbeat: watchdog releases held keys through releaseInputs and records the event', async () => {
  const dir = auditDir()
  try {
    let releaseInputsCalls = 0
    let releaseCalls = 0
    const harness = createHarness({
      config: { auditDir: dir, watchdogIdleMs: 25 },
      services: {
        cuaPrograms: {
          async release() { releaseCalls += 1 },
          async releaseInputs() { releaseInputsCalls += 1 },
        },
      },
    })
    const args = {
      method: 'sendKeyEvent',
      params: { key: 'shift', direction: 'down', appHandle: 'h1' },
    }
    const exec = cuaExec('k1', 'cua', args)
    assert.equal((await harness.invoke('tools/pre-execute', [exec], async () => ({ kind: 'allow' }))).kind, 'allow')
    const result = await harness.invoke('tools/execute', [exec], async () => successResult({ dispatched: true }))
    await harness.invoke('tools/post-execute', [exec, result], async () => ({ kind: 'accept' }))
    assert.deepEqual(harness.guard.watchdog.getHeldInputs('s1'), ['key:shift'])
    assert.deepEqual(harness.guard.watchdog.getActiveTimers(), ['s1'])
    await sleep(60)
    assert.equal(releaseInputsCalls, 1)
    assert.equal(releaseCalls, 0)
    assert.deepEqual(harness.guard.watchdog.getHeldInputs('s1'), [])
    await harness.guard.audit.flush()
    const records = await harness.guard.audit.readRecords()
    assert.equal(records.at(-1).decision, 'WATCHDOG_RELEASE')
    assert.equal(records.at(-1).ruleId, 'watchdog.idle')
    assert.match(records.at(-1).reason, /key:shift/)
    await harness.guard.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('watchdog falls back to cuaPrograms.release when releaseInputs is absent', async () => {
  const dir = auditDir()
  try {
    let releaseCalls = 0
    const harness = createHarness({
      config: { auditDir: dir, watchdogIdleMs: 20 },
      services: {
        cuaPrograms: {
          async release() { releaseCalls += 1 },
        },
      },
    })
    const exec = cuaExec('k2', 'cua', {
      method: 'sendKeyEvent',
      params: { key: 'control', direction: 'down', appHandle: 'h1' },
    })
    await harness.invoke('tools/pre-execute', [exec], async () => ({ kind: 'allow' }))
    const result = await harness.invoke('tools/execute', [exec], async () => successResult({}))
    await harness.invoke('tools/post-execute', [exec, result], async () => ({ kind: 'accept' }))
    await sleep(55)
    assert.equal(releaseCalls, 1)
    await harness.guard.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('post-execute exceptions are isolated and do not alter tool results', async () => {
  const dir = auditDir()
  try {
    const harness = createHarness({ config: { auditDir: dir } })
    const exec = cuaExec('p1', 'cua', {
      method: 'listApps',
      params: {},
    })
    const brokenResult = {}
    Object.defineProperty(brokenResult, 'isError', {
      get() { throw new Error('broken result getter') },
    })
    let nextCalls = 0
    const post = await harness.invoke('tools/post-execute', [exec, brokenResult], async () => {
      nextCalls += 1
      return { kind: 'accept', preserved: true }
    })
    assert.equal(nextCalls, 1)
    assert.deepEqual(post, { kind: 'accept', preserved: true })
    assert.ok(harness.warnings.some(message => /post-execute error/.test(message)))
    await harness.guard.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('management tools inspect policy, allow rules, release, and generate a report', async () => {
  const dir = auditDir()
  try {
    let releaseCalls = 0
    const harness = createHarness({
      config: { auditDir: dir },
      services: {
        cuaPrograms: {
          async release() { releaseCalls += 1 },
          async releaseInputs() {},
        },
        agents: { list: () => [{ id: 'agent-live' }] },
      },
    })
    const toolExec = { callId: 'tool-1', name: 'cua_guard_policy', arguments: {}, agent: { id: 's1' } }
    const policyTool = harness.tools.get('cua_guard_policy')
    const status = await policyTool.execute({ action: 'status' }, toolExec)
    assert.equal(status.ok, true)
    assert.equal(status.mode, 'balanced')
    assert.ok(status.availableRules.includes(RULE_IDS.highRiskWindow))
    assert.equal(status.auditModeKeepsHardDeny, true)

    const strict = await policyTool.execute({ action: 'set_mode', mode: 'strict' }, toolExec)
    assert.equal(strict.mode, 'strict')
    const allowed = await policyTool.execute({
      action: 'allow_rule',
      ruleId: RULE_IDS.highRiskWindow,
    }, toolExec)
    assert.deepEqual(allowed.stats.sessionAllowlist, [RULE_IDS.highRiskWindow])
    await assert.rejects(
      policyTool.execute({ action: 'allow_rule', ruleId: 'not-a-rule' }, toolExec),
      /allow_rule requires/,
    )
    await assert.rejects(
      policyTool.execute({ action: 'allow_rule', ruleId: RULE_IDS.sensitiveApp }, toolExec),
      /hard-deny rules cannot be allowlisted/,
    )

    const releaseTool = harness.tools.get('cua_guard_release')
    const released = await releaseTool.execute({}, {
      callId: 'tool-2',
      name: 'cua_guard_release',
      arguments: {},
      agent: { id: 's1' },
    })
    assert.equal(released.ok, true)
    assert.equal(released.releasedAgents, 1)
    assert.equal(releaseCalls, 1)

    const reportTool = harness.tools.get('cua_guard_report')
    const report = await reportTool.execute({ limit: 10 }, {
      callId: 'tool-3',
      name: 'cua_guard_report',
      arguments: { limit: 10 },
      agent: { id: 's1' },
    })
    assert.equal(report.ok, true)
    assert.equal(existsSync(report.path), true)
    assert.ok(report.recordCount >= 1)
    assert.ok(report.stats.watchdog >= 1)

    await harness.guard.dispose()
    assert.equal(harness.guard.mutex.getStatus().locks.length, 0)
    assert.deepEqual(harness.guard.watchdog.getActiveTimers(), [])
    assert.equal(harness.tools.size, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('cua_guard_policy writes require approval and status passes through', async () => {
  const dir = auditDir()
  try {
    const harness = createHarness({ config: { auditDir: dir, headless: false } })
    const statusExec = cuaExec('policy-status', 'cua_guard_policy', { action: 'status' })
    let statusNext = 0
    const status = await harness.invoke('tools/pre-execute', [statusExec], async () => {
      statusNext += 1
      return { kind: 'allow' }
    })
    assert.deepEqual(status, { kind: 'allow' })
    assert.equal(statusNext, 1)

    for (const [callId, args, pattern] of [
      ['policy-mode', { action: 'set_mode', mode: 'audit' }, /audit mode/],
      ['policy-allow', { action: 'allow_rule', ruleId: RULE_IDS.highRiskWindow }, /allow_rule/],
    ]) {
      const exec = cuaExec(callId, 'cua_guard_policy', args)
      let nextCalls = 0
      const decision = await harness.invoke('tools/pre-execute', [exec], async () => {
        nextCalls += 1
        return { kind: 'allow' }
      })
      assert.equal(decision.kind, 'ask')
      assert.match(decision.reason, pattern)
      assert.match(decision.displayReason.zh, /需要审批/)
      assert.equal(nextCalls, 0)
    }
    await harness.guard.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('cua_guard_policy writes fail closed in headless mode', async () => {
  const dir = auditDir()
  try {
    const harness = createHarness({
      config: { auditDir: dir, headless: true, headlessAskFallback: 'deny' },
    })
    const exec = cuaExec('policy-headless', 'cua_guard_policy', { action: 'allow_rule', ruleId: RULE_IDS.highRiskWindow })
    let nextCalls = 0
    const decision = await harness.invoke('tools/pre-execute', [exec], async () => {
      nextCalls += 1
      return { kind: 'allow' }
    })
    assert.equal(decision.kind, 'deny')
    assert.equal(decision.info.code, 'CUA_GUARD_POLICY_CHANGE')
    assert.equal(nextCalls, 0)
    await harness.guard.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('cua_guard_policy write changes are audited', async () => {
  const dir = auditDir()
  try {
    const harness = createHarness({ config: { auditDir: dir } })
    const toolExec = { callId: 'policy-audit', name: 'cua_guard_policy', arguments: {}, agent: { id: 's1' } }
    await harness.tools.get('cua_guard_policy').execute({ action: 'set_mode', mode: 'strict' }, toolExec)
    await harness.tools.get('cua_guard_policy').execute({
      action: 'allow_rule',
      ruleId: RULE_IDS.highRiskWindow,
    }, toolExec)
    await harness.guard.audit.flush()
    const records = await harness.guard.audit.readRecords()
    assert.equal(records.length, 2)
    assert.equal(records[0].toolName, 'cua_guard_policy')
    assert.equal(records[0].method, 'set_mode')
    assert.equal(records[0].ruleId, 'policy.change')
    assert.equal(records[1].method, 'allow_rule')
    assert.equal(records[1].ruleId, 'policy.change')
    await harness.guard.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('listApps PID cache blocks getApp(pid) before native consent', async () => {
  const dir = auditDir()
  try {
    const harness = createHarness({ config: { auditDir: dir } })
    const listed = await runCua(
      harness,
      'pid-list',
      'cua',
      { method: 'listApps', params: {} },
      [{ pid: 9999, id: 'com.1password.1password', displayName: '1Password', identity: '/Applications/1Password.app' }],
    )
    assert.equal(listed.pre.kind, 'allow')
    const exec = cuaExec('pid-get', 'cua', { method: 'getApp', params: { selector: '9999' } })
    const decision = await harness.invoke('tools/pre-execute', [exec], async () => ({ kind: 'allow' }))
    assert.equal(decision.kind, 'deny')
    assert.match(decision.reason, /sensitive application/i)
    await harness.guard.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('app-level calls inherit cached window title and refresh after listWindows', async () => {
  const dir = auditDir()
  try {
    const harness = createHarness({ config: { auditDir: dir } })
    await runCua(harness, 'title-app', 'cua', {
      method: 'getApp',
      params: { selector: 'com.apple.TextEdit' },
    }, { appHandle: 'h1', name: '文本编辑' })
    await runCua(harness, 'title-list', 'cua', {
      method: 'listWindows',
      params: { appHandle: 'h1' },
    }, [{ windowId: 'w1', title: '订单支付 - 收银台', appName: '文本编辑', isOnScreen: true }])

    const risky = cuaExec('title-type-risk', 'cua', {
      method: 'typeText',
      params: { appHandle: 'h1', text: '123456' },
    })
    const riskyDecision = await harness.invoke('tools/pre-execute', [risky], async () => ({ kind: 'allow' }))
    assert.equal(riskyDecision.kind, 'ask')
    assert.match(riskyDecision.reason, /high-risk window title/i)

    await runCua(harness, 'title-list-normal', 'cua', {
      method: 'listWindows',
      params: { appHandle: 'h1' },
    }, [{ windowId: 'w1', title: '首页', appName: '文本编辑', isOnScreen: true }])
    const normal = cuaExec('title-type-normal', 'cua', {
      method: 'typeText',
      params: { appHandle: 'h1', text: '123456' },
    })
    let nextCalls = 0
    const normalDecision = await harness.invoke('tools/pre-execute', [normal], async () => {
      nextCalls += 1
      return { kind: 'allow' }
    })
    assert.deepEqual(normalDecision, { kind: 'allow' })
    assert.equal(nextCalls, 1)
    await harness.guard.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('held modifiers from the watchdog turn split key events into a dangerous shortcut', async () => {
  const dir = auditDir()
  try {
    const harness = createHarness({ config: { auditDir: dir } })
    const down = await runCua(harness, 'mod-down', 'cua', {
      method: 'sendKeyEvent',
      params: { key: 'command', direction: 'down', appHandle: 'h1' },
    }, { dispatched: true })
    assert.equal(down.pre.kind, 'allow')
    assert.deepEqual(harness.guard.watchdog.getHeldModifiers('s1'), ['command'])

    const press = cuaExec('mod-q', 'cua', {
      method: 'pressKey',
      params: { key: 'q', modifiers: [], appHandle: 'h1' },
    })
    const denied = await harness.invoke('tools/pre-execute', [press], async () => ({ kind: 'allow' }))
    assert.equal(denied.kind, 'deny')
    assert.match(denied.reason, /dangerous-shortcut/)

    const up = await runCua(harness, 'mod-up', 'cua', {
      method: 'sendKeyEvent',
      params: { key: 'command', direction: 'up', appHandle: 'h1' },
    }, { dispatched: true })
    assert.equal(up.pre.kind, 'allow')
    assert.deepEqual(harness.guard.watchdog.getHeldModifiers('s1'), [])
    await harness.guard.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
