/**
 * Runtime path record for the DSH release this project was built against.
 *
 * Live probe result (DSH 0.3.0-rc.2): `cua_run_code` dispatches its private
 * atomic `cua` tool through the shared invocation pipeline, so global
 * `tools/pre-execute`, `tools/execute`, and `tools/post-execute` listeners see
 * structured `{ method, params }` calls. A two-turn REPL probe kept its
 * top-level variable while an installed guard recorded the nested `listApps`
 * and blocked `getApp('1Password')`. Branch A is therefore the default.
 * Branch B remains available as an explicit compatibility fallback.
 */
import type { AdapterBranch, GuardConfig } from './types.js'

export const PROBE_RESULT = {
  dshVersion: '0.3.0-rc.2',
  branch: 'A' as AdapterBranch,
  atomicToolName: 'cua',
  evidence: [
    'cua_run_code is a private PtcToolRegistry whose only binding is the atomic cua tool.',
    'Nested PTC calls traverse the shared tools/pre-execute, tools/execute, and tools/post-execute pipeline.',
    'The atomic cua tool schema is { method, params }, matching branch A.',
    'Live probe: nested listApps produced an ALLOWED audit record and getCapabilities/getApp traversed the same guard.',
    'Live probe: top-level const stayed readable in a second cua_run_code program, so the guard did not wrap or break REPL scope.',
    'Live probe: getApp("1Password") was denied with the sensitive-app rule before native consent.',
  ],
  fallback: 'B' as AdapterBranch,
} as const

export const DETECTED_BRANCH: AdapterBranch = PROBE_RESULT.branch

export function resolveAdapterBranch(configured?: GuardConfig['adapter']): AdapterBranch {
  return configured === 'A' || configured === 'B' ? configured : DETECTED_BRANCH
}
