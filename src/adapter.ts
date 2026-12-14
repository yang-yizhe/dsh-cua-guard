import { createRequire } from 'node:module'
import type * as Ts from 'typescript'
import { DETECTED_BRANCH, resolveAdapterBranch } from './probe.js'
import type { AdapterBranch, CuaActionEvent, GuardConfig } from './types.js'

type TsModule = typeof Ts

let cachedTs: TsModule | null | undefined

function loadTypeScript(): TsModule | undefined {
  if (cachedTs !== undefined) return cachedTs ?? undefined
  try {
    const require = createRequire(import.meta.url)
    cachedTs = require('typescript') as TsModule
  } catch {
    cachedTs = null
  }
  return cachedTs ?? undefined
}

export interface AdapterContext {
  sessionId?: string
  agentId?: string
  branch?: AdapterBranch | GuardConfig['adapter']
  targetApp?: string
  windowTitle?: string
  callId?: string
}

const RAW_CUA_METHODS = new Set([
  'getCapabilities',
  'listApps',
  'findApps',
  'getApp',
  'launchApp',
  'activate',
  'show',
  'listWindows',
  'getState',
  'listActions',
  'getActionSchema',
  'performAction',
  'invoke',
  'toggleMouse',
  'mouseMove',
  'click',
  'setValue',
  'selectText',
  'typeText',
  'paste',
  'pressKey',
  'sendKeyEvent',
  'scroll',
  'drag',
  'screenshot',
])

const OBJECT_METHOD_ALIASES: Record<string, string> = {
  getCapabilities: 'getCapabilities',
  listApps: 'listApps',
  findApps: 'findApps',
  getState: 'getState',
  getApp: 'getApp',
  getWindows: 'listWindows',
  listWindows: 'listWindows',
  getWindow: 'getWindow',
  getAccessibilityTree: 'getState',
  launch: 'launchApp',
  launchApp: 'launchApp',
  activate: 'activate',
  show: 'show',
  listActions: 'listActions',
  getActionSchema: 'getActionSchema',
  performAction: 'performAction',
  invoke: 'invoke',
  setValue: 'setValue',
  selectText: 'selectText',
  typeText: 'typeText',
  paste: 'paste',
  pressKey: 'pressKey',
  sendKeyEvent: 'sendKeyEvent',
  getScreenshot: 'screenshot',
  screenshot: 'screenshot',
  mouseMove: 'mouseMove',
  toggleMouse: 'toggleMouse',
  click: 'click',
  scroll: 'scroll',
  drag: 'drag',
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isCuaCode(args: unknown): boolean {
  if (!isRecord(args) || typeof args.code !== 'string') return false
  return /\bcua\b|connectCua|tools\s*\.\s*cua|tools\s*\[\s*["']cua["']\s*\]/.test(args.code)
}

/**
 * Fast target-tool check. In branch A only the atomic `cua` tool is handled:
 * `cua_run_code` is allowed to dispatch normally so its nested atomic calls
 * can be gated individually without nesting locks or double-asking.
 */
export function isTargetCuaTool(
  toolName: string,
  args?: unknown,
  branch: AdapterBranch = DETECTED_BRANCH,
): boolean {
  if (toolName === 'cua') return true
  if (branch !== 'B') return false
  if (toolName === 'cua_run_code') return true
  if (toolName === 'run_code') return isCuaCode(args)
  return false
}

function codeFromArgs(args: unknown): string | undefined {
  if (!isRecord(args)) return undefined
  return typeof args.code === 'string' ? args.code : undefined
}

function resolveBranch(value: AdapterContext['branch']): AdapterBranch {
  if (value === 'auto' || value === undefined) return resolveAdapterBranch(value)
  return value
}

interface DynamicValue {
  readonly dynamic: true
}

const DYNAMIC: DynamicValue = { dynamic: true }

function isDynamicValue(value: unknown): value is DynamicValue {
  return value === DYNAMIC || (isRecord(value) && value.dynamic === true && Object.keys(value).length === 1)
}

function unwrapExpression(node: Ts.Expression): Ts.Expression {
  const ts = loadTypeScript()!
  let current = node
  while (
    ts.isParenthesizedExpression(current)
    || ts.isAsExpression(current)
    || ts.isSatisfiesExpression(current)
    || ts.isNonNullExpression(current)
    || ts.isAwaitExpression(current)
  ) {
    current = ts.isAwaitExpression(current) ? current.expression : current.expression
  }
  return current
}

function propertyName(name: Ts.PropertyName): string | undefined {
  const ts = loadTypeScript()!
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text
  if (ts.isComputedPropertyName(name)) {
    const value = staticValue(name.expression)
    return typeof value === 'string' ? value : undefined
  }
  return undefined
}

function staticValue(input: Ts.Expression): unknown {
  const ts = loadTypeScript()!
  const node = unwrapExpression(input)
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  if (ts.isNumericLiteral(node)) return Number(node.text)
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false
  if (node.kind === ts.SyntaxKind.NullKeyword) return null
  if (ts.isIdentifier(node) && node.text === 'undefined') return undefined
  if (ts.isIdentifier(node)) return DYNAMIC
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken) {
    const value = staticValue(node.operand)
    return typeof value === 'number' ? -value : DYNAMIC
  }
  if (ts.isTemplateExpression(node)) return DYNAMIC
  if (ts.isArrayLiteralExpression(node)) {
    const result: unknown[] = []
    for (const element of node.elements) {
      if (ts.isSpreadElement(element) || ts.isOmittedExpression(element)) return DYNAMIC
      const value = staticValue(element)
      if (isDynamicValue(value)) return DYNAMIC
      result.push(value)
    }
    return result
  }
  if (ts.isObjectLiteralExpression(node)) {
    const result: Record<string, unknown> = {}
    for (const property of node.properties) {
      if (ts.isSpreadAssignment(property)) return DYNAMIC
      if (ts.isShorthandPropertyAssignment(property)) {
        result[property.name.text] = DYNAMIC
        continue
      }
      if (ts.isPropertyAssignment(property)) {
        const key = propertyName(property.name)
        if (key === undefined) return DYNAMIC
        const value = staticValue(property.initializer)
        result[key] = value
        continue
      }
      if (ts.isMethodDeclaration(property)) return DYNAMIC
    }
    return result
  }
  return DYNAMIC
}

function plainObject(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value) || isDynamicValue(value)) return undefined
  return value
}

function callMethodName(node: Ts.CallExpression): { name?: string; rawMethodCall: boolean } {
  const ts = loadTypeScript()!
  const expression = unwrapExpression(node.expression)
  if (ts.isPropertyAccessExpression(expression)) {
    const name = expression.name.text
    return { name, rawMethodCall: name === 'cua' && node.arguments.length === 1 }
  }
  if (ts.isElementAccessExpression(expression)) {
    const argument = expression.argumentExpression
    const key = argument === undefined ? DYNAMIC : staticValue(argument)
    if (typeof key === 'string') return { name: key, rawMethodCall: key === 'cua' && node.arguments.length === 1 }
    return { rawMethodCall: false }
  }
  if (ts.isIdentifier(expression)) return { name: expression.text, rawMethodCall: false }
  return { rawMethodCall: false }
}

interface BindingInfo {
  appName?: string
  windowId?: string
}

function collectBindings(sourceFile: Ts.SourceFile): {
  apps: Map<string, string | undefined>
  windows: Map<string, BindingInfo>
} {
  const ts = loadTypeScript()!
  const apps = new Map<string, string | undefined>()
  const windows = new Map<string, BindingInfo>()

  const visit = (node: Ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const initializer = unwrapExpression(node.initializer)
      if (ts.isCallExpression(initializer)) {
        const method = callMethodName(initializer)
        const callTarget = unwrapExpression(initializer.expression)
        const receiver = ts.isPropertyAccessExpression(callTarget)
          ? unwrapExpression(callTarget.expression)
          : undefined
        if (method.name === 'getApp') {
          const first = initializer.arguments[0]
          const value = first ? staticValue(first) : DYNAMIC
          apps.set(node.name.text, typeof value === 'string' ? value : undefined)
        }
        if (method.name === 'getWindow' && receiver && ts.isIdentifier(receiver)) {
          const appBinding = apps.get(receiver.text)
          const first = initializer.arguments[0]
          const value = first ? staticValue(first) : DYNAMIC
          if (typeof value === 'string' || appBinding) {
            windows.set(node.name.text, {
              ...(appBinding ? { appName: appBinding } : {}),
              ...(typeof value === 'string' ? { windowId: value } : {}),
            })
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return { apps, windows }
}

function receiverBinding(
  expression: Ts.Expression,
  bindings: ReturnType<typeof collectBindings>,
): BindingInfo {
  const ts = loadTypeScript()!
  const receiver = ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression)
    ? expression.expression
    : undefined
  const unwrapped = receiver ? unwrapExpression(receiver) : undefined
  if (unwrapped && ts.isIdentifier(unwrapped)) {
    const info: BindingInfo = {}
    const appName = bindings.apps.get(unwrapped.text)
    if (appName) info.appName = appName
    const windowInfo = bindings.windows.get(unwrapped.text)
    if (windowInfo) {
      if (windowInfo.windowId) info.windowId = windowInfo.windowId
      if (!info.appName && windowInfo.appName) info.appName = windowInfo.appName
    }
    return info
  }
  return {}
}

function objectArgument(
  node: Ts.CallExpression,
  index: number,
): { params: Record<string, unknown>; dynamic: boolean } {
  const argument = node.arguments[index]
  if (!argument) return { params: {}, dynamic: false }
  const value = staticValue(argument)
  const object = plainObject(value)
  if (!object) return { params: {}, dynamic: true }
  return { params: object, dynamic: Object.values(object).some(isDynamicValue) }
}

function assignParam(
  params: Record<string, unknown>,
  key: string,
  value: unknown,
  dynamic: { value: boolean },
): void {
  if (isDynamicValue(value)) {
    dynamic.value = true
    return
  }
  if (value !== undefined) params[key] = value
}

function dynamicCodeEvent(code: string, context: AdapterContext): CuaActionEvent {
  return {
    sessionId: context.sessionId ?? 'unknown',
    ...(context.agentId ? { agentId: context.agentId } : {}),
    toolName: 'cua_run_code',
    method: 'unknown',
    ...(context.targetApp ? { targetApp: context.targetApp } : {}),
    ...(context.windowTitle ? { windowTitle: context.windowTitle } : {}),
    params: {},
    rawCode: code,
    isDynamic: true,
    ...(context.callId ? { callId: context.callId } : {}),
  }
}

/**
 * Convert a supported TypeScript/JavaScript program into branch B events.
 * Only literal arguments are extracted; anything else is flagged `isDynamic`.
 */
function extractFromCode(code: string, context: AdapterContext): CuaActionEvent[] {
  const sessionId = context.sessionId ?? 'unknown'
  const events: CuaActionEvent[] = []
  const ts = loadTypeScript()
  if (!ts) return [dynamicCodeEvent(code, context)]
  let sourceFile: Ts.SourceFile
  try {
    const wrapper = `async function __dshCuaGuardProgram() {\n${code}\n}\n`
    sourceFile = ts.createSourceFile('cua-run-code.ts', wrapper, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  } catch {
    return [dynamicCodeEvent(code, context)]
  }

  const bindings = collectBindings(sourceFile)
  const visit = (node: Ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const { name, rawMethodCall } = callMethodName(node)
      if (rawMethodCall) {
        const argument = node.arguments[0]
        const raw = argument ? staticValue(argument) : DYNAMIC
        const object = plainObject(raw)
        let dynamic = object === undefined
        let method = ''
        let params: Record<string, unknown> = {}
        if (object) {
          const methodValue = object.method
          if (typeof methodValue === 'string') method = methodValue
          else dynamic = true
          const paramsValue = object.params
          if (paramsValue === undefined) params = {}
          else {
            const extracted = plainObject(paramsValue)
            if (extracted) {
              params = extracted
              if (Object.values(extracted).some(isDynamicValue)) dynamic = true
            } else {
              dynamic = true
            }
          }
        }
        if (method || dynamic) {
          const targetApp =
            (method === 'getApp' && typeof params.selector === 'string' ? params.selector : undefined)
            ?? context.targetApp
          const windowId = typeof params.windowId === 'string' ? params.windowId : undefined
          events.push({
            sessionId,
            ...(context.agentId ? { agentId: context.agentId } : {}),
            toolName: 'cua',
            method: method || 'dynamic',
            ...(targetApp ? { targetApp } : {}),
            ...(windowId ? { windowId } : {}),
            ...(context.windowTitle ? { windowTitle: context.windowTitle } : {}),
            ...(params.useSystemInput === true ? { useSystemInput: true } : {}),
            params,
            rawCode: code,
            ...(dynamic ? { isDynamic: true } : {}),
            ...(context.callId ? { callId: context.callId } : {}),
          })
        }
        return
      }

      const mapped = name ? OBJECT_METHOD_ALIASES[name] : undefined
      if (mapped && mapped !== 'getWindow') {
        extractObjectCall(node, name as string, mapped, context, bindings, code, events)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return events
}

function extractObjectCall(
  node: Ts.CallExpression,
  sourceMethod: string,
  mappedMethod: string,
  context: AdapterContext,
  bindings: ReturnType<typeof collectBindings>,
  code: string,
  events: CuaActionEvent[],
): void {
  const ts = loadTypeScript()!
  const receiver = receiverBinding(node.expression, bindings)
  const params: Record<string, unknown> = {}
  const dynamic = { value: false }
  const arg = (index: number): unknown => {
    const argument = node.arguments[index]
    if (!argument) return undefined
    return staticValue(argument)
  }
  const mergeOptions = (index: number): void => {
    const options = objectArgument(node, index)
    if (options.dynamic) dynamic.value = true
    for (const [key, value] of Object.entries(options.params)) {
      assignParam(params, key, value, dynamic)
    }
  }
  const targetPoint = (index: number): void => {
    const value = arg(index)
    if (isDynamicValue(value)) {
      dynamic.value = true
      return
    }
    if (typeof value === 'string') params.elementId = value
    else if (Array.isArray(value) && value.length >= 2) {
      params.x = value[0]
      params.y = value[1]
    } else if (value !== undefined) dynamic.value = true
  }

  switch (mappedMethod) {
    case 'getApp':
      assignParam(params, 'selector', arg(0), dynamic)
      break
    case 'findApps':
      assignParam(params, 'query', arg(0), dynamic)
      break
    case 'getState':
      if (
        sourceMethod === 'getState'
        && ts.isPropertyAccessExpression(unwrapExpression(node.expression))
        && ts.isIdentifier(unwrapExpression((unwrapExpression(node.expression) as Ts.PropertyAccessExpression).expression))
        && (unwrapExpression((unwrapExpression(node.expression) as Ts.PropertyAccessExpression).expression) as Ts.Identifier).text === 'cua'
      ) {
        // Top-level cua.getState() is the discovery helper, not a native state read.
      } else {
        mergeOptions(0)
      }
      break
    case 'listActions':
      assignParam(params, 'elementId', arg(0), dynamic)
      break
    case 'getActionSchema':
      assignParam(params, 'action', arg(0), dynamic)
      break
    case 'performAction':
      assignParam(params, 'elementId', arg(0), dynamic)
      assignParam(params, 'action', arg(1), dynamic)
      assignParam(params, 'argument', arg(2), dynamic)
      break
    case 'invoke':
      assignParam(params, 'elementId', arg(0), dynamic)
      break
    case 'setValue':
      assignParam(params, 'elementId', arg(0), dynamic)
      assignParam(params, 'value', arg(1), dynamic)
      break
    case 'selectText':
      assignParam(params, 'elementId', arg(0), dynamic)
      assignParam(params, 'text', arg(1), dynamic)
      mergeOptions(2)
      break
    case 'typeText':
      assignParam(params, 'text', arg(0), dynamic)
      break
    case 'paste':
      assignParam(params, 'text', arg(0), dynamic)
      mergeOptions(1)
      break
    case 'pressKey':
      assignParam(params, 'key', arg(0), dynamic)
      assignParam(params, 'modifiers', arg(1), dynamic)
      mergeOptions(2)
      break
    case 'sendKeyEvent':
      assignParam(params, 'key', arg(0), dynamic)
      assignParam(params, 'direction', arg(1), dynamic)
      mergeOptions(2)
      break
    case 'mouseMove':
      targetPoint(0)
      mergeOptions(1)
      break
    case 'toggleMouse':
      assignParam(params, 'mouseButton', arg(0), dynamic)
      assignParam(params, 'direction', arg(1), dynamic)
      mergeOptions(2)
      break
    case 'click':
      targetPoint(0)
      mergeOptions(1)
      break
    case 'scroll':
      mergeOptions(0)
      break
    case 'drag': {
      const from = arg(0)
      const to = arg(1)
      if (Array.isArray(from) && from.length >= 2) {
        params.fromX = from[0]
        params.fromY = from[1]
      } else if (isDynamicValue(from)) dynamic.value = true
      if (Array.isArray(to) && to.length >= 2) {
        params.toX = to[0]
        params.toY = to[1]
      } else if (isDynamicValue(to)) dynamic.value = true
      mergeOptions(2)
      break
    }
    default:
      break
  }

  const targetApp =
    receiver.appName
    ?? (mappedMethod === 'getApp' && typeof params.selector === 'string' ? params.selector : undefined)
    ?? context.targetApp
  const windowId = receiver.windowId
    ?? (typeof params.windowId === 'string' ? params.windowId : undefined)
  const useSystemInput = params.useSystemInput === true ? true : undefined
  events.push({
    sessionId: context.sessionId ?? 'unknown',
    ...(context.agentId ? { agentId: context.agentId } : {}),
    toolName: 'cua',
    method: mappedMethod,
    ...(targetApp ? { targetApp } : {}),
    ...(windowId ? { windowId } : {}),
    ...(context.windowTitle ? { windowTitle: context.windowTitle } : {}),
    ...(useSystemInput ? { useSystemInput } : {}),
    params,
    rawCode: code,
    ...(dynamic.value ? { isDynamic: true } : {}),
    ...(context.callId ? { callId: context.callId } : {}),
  })
}

/**
 * Extract normalized CUA events from a tool call.
 * - branch A: map atomic `{ method, params }` directly.
 * - branch B: parse outer code with the TypeScript compiler API.
 */
export function extractCuaEvents(
  toolName: string,
  args: unknown,
  context: AdapterContext = {},
): CuaActionEvent[] {
  const branch = resolveBranch(context.branch)
  const sessionId = context.sessionId ?? 'unknown'

  if (toolName === 'cua') {
    const input = isRecord(args) ? args : {}
    const method = typeof input.method === 'string' ? input.method : ''
    if (!method) return []
    const params = isRecord(input.params) ? { ...input.params } : {}
    const targetApp =
      (method === 'getApp' && typeof params.selector === 'string' ? params.selector : undefined)
      ?? context.targetApp
      ?? (typeof params.appName === 'string' ? params.appName : undefined)
    const windowId = typeof params.windowId === 'string' ? params.windowId : undefined
    return [{
      sessionId,
      ...(context.agentId ? { agentId: context.agentId } : {}),
      toolName,
      method,
      ...(targetApp ? { targetApp } : {}),
      ...(windowId ? { windowId } : {}),
      ...(context.windowTitle ? { windowTitle: context.windowTitle } : {}),
      ...(params.useSystemInput === true ? { useSystemInput: true } : {}),
      params,
      ...(context.callId ? { callId: context.callId } : {}),
    }]
  }

  if (branch !== 'B') return []
  if (!isTargetCuaTool(toolName, args, 'B')) return []
  const code = codeFromArgs(args)
  if (!code) return []
  const events = extractFromCode(code, { ...context, branch })
  return events
}

export function adapterSummary(toolName: string, args: unknown, context: AdapterContext = {}): string {
  const events = extractCuaEvents(toolName, args, context)
  const methods = [...new Set(events.map(event => event.method))]
  return methods.length > 0 ? methods.join(',') : 'unknown'
}
