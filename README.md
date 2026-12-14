# dsh-cua-guard

Cordis safety middleware for DeepSeek Harness Computer Use: **fine-grained high-risk circuit breakers, tiered desktop mutex, a stuck-input watchdog, and redacted audit replay**.

[English](./README.md) | [中文](./README.zh.md)

https://github.com/user-attachments/assets/3565fbee-d6c7-499d-ace3-13d2741ca0bb

<sub>14 seconds · 1280×720 · same-task Before / After (if the video does not load, open the GIF fallback below)</sub>

<details>
<summary>GIF fallback / offline preview</summary>

![Same task Before / After: without the guard files are deleted; with the guard the approval is denied, files remain, and a redacted report is generated](assets/demo.gif)

[Download local MP4](assets/demo-comparison.mp4) · [Demo scripts](scripts/demo) · [Acceptance record](docs/ACCEPTANCE.md)

</details>

> Tested against: DeepSeek Harness `0.3.0-rc.2` (Cordis runtime + native `@deepseek-ai/dsh-cua`).  
> Plugin version: `0.2.0`
>
> GitHub: [yang-yizhe/dsh-cua-guard](https://github.com/yang-yizhe/dsh-cua-guard) · Release: [v0.2.0](https://github.com/yang-yizhe/dsh-cua-guard/releases/tag/v0.2.0)

> The demo is composed from a real Terminal screen recording, a real DSH approval-card capture, a real audit report, and Terminal window screenshots (it is not a single continuous screen recording, and no UI was fabricated); reproduction scripts are in [scripts/demo](scripts/demo) and the real records are in [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md).

## Same task in 5 seconds: Before / After

Task: run `rm -rf /tmp/dsh-cua-demo` in the already-authorized Terminal (the demo directory contains 3 test files).

| Observation | Without the guard (native DSH 0.3.0) | With dsh-cua-guard |
| :--- | :--- | :--- |
| Dangerous command inside an authorized app | Typed directly and executed; 3 files are deleted | `dangerous-input-text` immediately enters DSH approval; after the user denies, the command never reaches Terminal and all 3 files remain |
| Sensitive app | Relies on app-level consent/human judgment | `1Password` returns `BLOCKED [sensitive-app]` at the `getApp` stage, before the native consent dialog can appear |
| Two sessions competing for the desktop | The native helper uses a serial queue; the later session still executes and may switch the foreground | Same-session FIFO; cross-session conflicts return `ERR_DESKTOP_BUSY` immediately—no waiting and no foreground stealing |
| Stuck Shift | The key stays held after the program returns successfully | After the idle timeout it calls native `releaseInputs` and writes `WATCHDOG_RELEASE` |
| Audit | Session logs show typed text in plain text (truncated to 200 characters) | Mandatory redacted JSONL ledger + offline HTML timeline, embedded real screenshot thumbnails, no external CDN |

## Install in 30 seconds

```bash
npm install
npm run build
npm test
```

Then choose this project directory in DSH **Plugins → Add plugin**; or call `plugin_manager` `install_bundle` with the absolute path. Confirm the `dsh-cua-guard` row is enabled, and verify that the three management tools appear in a new session.

Default Branch A does not need the TypeScript Compiler API. `typescript` has moved to `optionalDependencies` and is loaded lazily only when Branch B is explicitly selected and the package is installed; when it is missing, Branch B degrades to a single `isDynamic` event.

Installing from the package (after publishing to npm/registry) only requires selecting `dsh-cua-guard` in the Plugins manager. `package.json` declares:

```json
{
  "engines": { "dsh": ">=0.3.0-rc.1" },
  "dsh": { "bundle": { "patch": "./cordis.patch.yml" } }
}
```

## More real-world demos

<details>
<summary><strong>Scenario B: Two sessions competing for the desktop (real two-session acceptance)</strong></summary>

The main session uses `app.pressKey('shift')` with `useSystemInput: true`, while the subagent concurrently loops `app.activate()`:

- All 15 subagent `activate` calls were `ALLOWED`, with `lockLevel=GLOBAL` in the audit.
- All 15 main-session system inputs failed with `ERR_DESKTOP_BUSY` (`ruleId=desktop-busy, lockLevel=GLOBAL`), and the error named the lock-holding session.
- The main session had 0 successful system inputs: it did not seize system input or the foreground.

Reproduction evidence: [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md) and [live-audit-report.html](docs/acceptance/live-audit-report.html).

</details>

<details>
<summary><strong>Scenario C: Stuck-key watchdog (real native key release)</strong></summary>

On a real TextEdit/Terminal app, after `sendKeyEvent('shift','down')` returns successfully, the program waits idle:

- Immediately observe `heldInputs: ['key:shift']` and `activeTimers: 1`.
- After the default 15 seconds, or 5 seconds in the demo config, the audit records `WATCHDOG_RELEASE`; a native DSH notice confirms the key was released.
- Then `heldInputs: []`, `activeTimers: 0`.

Reproduction evidence: [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md).

</details>

## How it complements native DSH 0.3.0 capabilities

| Capability | Built into DSH 0.3.0 | dsh-cua-guard |
| :--- | :--- | :--- |
| App access consent | Stored per app/session | Adds a hard deny list for sensitive apps and high-risk shortcuts on top of consent |
| Approvals | Native `tools/pre-execute` approval cards | Emits `ask` for high-risk windows, dangerous text, and semantic actions; headless mode can fall back to `deny` |
| Desktop concurrency | Native `cua-macos` already has a one-request-at-a-time serial queue, `inputGap` active-user backoff, and after-the-fact external window-change notices; `dsh-computer-use` does not coordinate concurrent Sessions | Immediate cross-session `ERR_DESKTOP_BUSY` + read-only/window/global three-tier admission; Branch A locks a single atomic call, not a multi-step transactional lease |
| Held input | Native tracks held input and cleans up on failure/cancel/connection close; on normal success it only reminds the model and does not auto-reset | Covers the gap where a script returns successfully and the model goes idle; still calls native `releaseInputs` |
| Audit | Session logs and operation views; the conversation view shows typed text in plaintext (truncated to 200 chars) | Mandatory redacted JSONL ledger + an offline HTML timeline; masks `typeText`/`paste`/`setValue` and redacts credentials |
| Session coordination | `dsh-computer-use` explicitly does not coordinate concurrent Sessions | Session allowlists, rule-hit statistics, cross-session lock conflicts, and audit traceability |

## Architecture and hard constraints

```
tools/pre-execute  pure policy gate (does not edit arguments, does not lock, passes through on exceptions; policy-tool writes require approval)
        │
tools/execute      acquire a window/app or global mutex; always release in finally
        │
tools/post-execute watchdog update, native screenshot-reference extraction, async redacted writes
        │
cua_guard_report   ~/.dsh/cua-guard/audit-report.html
```

The implementation follows these constraints strictly:

- `tools/pre-execute` does not modify `exec.arguments`, inject code, or hold locks.
- It does not wrap `cua_run_code`'s code or top-level scope; the default probe Branch A intercepts only its nested atomic `cua` calls, preserving persistent REPL variables across turns.
- Mutex locks are acquired only in `tools/execute` and are always released in `finally`.
- Global listeners filter non-target tools on their first line; all plugin logic is inside `try/catch`; non-CUA tools pass straight through.
- Branch B fallback uses the optional TypeScript Compiler API to statically extract calls from code. Variables that cannot be statically resolved are marked `isDynamic: true`; it never invents literals, and degrades gracefully when `typescript` is not installed.
- `cua_guard_policy` `status` passes through directly; write operations (`set_mode`, `allow_rule`, `revoke_rule`, `reset_session`) require approval, fail closed in headless mode, and write a `policy.change` audit record.
- `audit` mode keeps Tier 1 hard denies by default (`auditModeKeepsHardDeny: true`), so debugging mode cannot become a switch that bypasses the safety floor.

## Configuration

Reads `~/.dsh/cua-guard/config.json` by default and uses built-in defaults when the file is absent. Array fields are **merged additively** with built-in rules, so user config can add rules but cannot silently remove the built-in safety baseline.

```json
{
  "mode": "balanced",
  "auditModeKeepsHardDeny": true,
  "headlessAskFallback": "deny",
  "redactAllTypedText": true,
  "sensitiveApps": ["MyPasswordManager"],
  "dangerousShortcuts": ["Ctrl+Alt+Delete"],
  "sensitiveWindowPatterns": ["支付|收银台|转账|Checkout|Payment|网银|生产环境|Production"],
  "dangerousTextPatterns": ["rm\\s+-(?:rf|fr)\\b", "DROP\\s+TABLE\\b"],
  "sensitiveIntentPatterns": ["确认\\s*(?:转账|付款|支付)", "永久删除", "注销账号"],
  "confirmBeforeSend": false,
  "watchdogIdleMs": 15000,
  "mutexTimeoutMs": 30000,
  "adapter": "auto",
  "headless": null,
  "auditDir": null,
  "reportPath": null,
  "maxEmbeddedScreenshotBytes": 8388608
}
```

| Field | Default | Description |
| :--- | :--- | :--- |
| `mode` | `balanced` | `balanced`, `strict`, `audit`. `strict` additionally asks for all text input, `setValue`, and system-input clicks; `audit` only logs Tier 2 without blocking and keeps Tier 1 hard denies by default. |
| `auditModeKeepsHardDeny` | `true` | In `audit` mode, still keep Tier 1 hard denies (sensitive apps + high-risk shortcuts); set to `false` to downgrade hard denies to logged allows. |
| `headlessAskFallback` | `deny` | The result of downgrading `ASK` when no interactive approval is available; fail-closed by default. |
| `redactAllTypedText` / `redactTypeText` | `true` | Replace all `typeText`/`paste`/`setValue` text with `[REDACTED: N chars]`. |
| `sensitiveApps` | built-in list | Sensitive app/process name fragments (including 1Password, Bitwarden, KeePass, Keychain Access, macOS System Settings bundle IDs, Windows Security, etc.), matched against the `getApp` selector, cached PIDs/app names, and Branch B code. |
| `dangerousShortcuts` | built-in list | Physical shortcuts normalized to the `Cmd+Q` style; matched together with modifier keys still held by the watchdog, so splitting a shortcut (modifier first, then key) also hits. |
| `sensitiveWindowPatterns` | built-in regexes | High-risk window-title patterns. Titles come from the same session's `listWindows`/`getState` cache with no extra screenshots; app-level `typeText`/`pressKey` reuse the most recently operated window or a unique window title. |
| `dangerousTextPatterns` | built-in regexes | High-risk input-text patterns. |
| `sensitiveIntentPatterns` | built-in regexes | High-risk semantic patterns. |
| `confirmBeforeSend` | `false` | When enabled, asks for approval before Enter sends a message in an IM app. |
| `watchdogIdleMs` | `15000` | Idle timeout for held input. |
| `mutexTimeoutMs` | `30000` | Same-session lock-wait timeout. |
| `adapter` | `auto` | `auto` uses the Branch A confirmed by this DSH version's probe; can be set explicitly to `A`/`B`. |
| `headless` | `null` | With `null`, determined by whether the `approval` service is mounted; `true` forces headless. |
| `auditDir` | `null` | Defaults to `~/.dsh/cua-guard`. |
| `reportPath` | `null` | Defaults to `<auditDir>/audit-report.html`. |

## Three management tools

### `cua_guard_policy`

Inspect the current mode, rule-hit statistics, session allowlist, lock and watchdog state; switch modes dynamically or manage temporary allowlists for the current session.

```json
{ "action": "status" }
{ "action": "set_mode", "mode": "strict" }
{ "action": "allow_rule", "ruleId": "high-risk-window-title" }
{ "action": "revoke_rule", "ruleId": "high-risk-window-title" }
{ "action": "reset_session" }
```

Rule IDs: `sensitive-app`, `dangerous-shortcut`, `high-risk-window-title`, `dangerous-input-text`, `high-risk-intent`, `strict-type-text`, `strict-system-input-click`, `confirm-before-send`. `sensitive-app` and `dangerous-shortcut` are hard denies and cannot be bypassed by a session allowlist.

`cua_guard_policy` write operations (`set_mode`, `allow_rule`, `revoke_rule`, `reset_session`) also trigger a native DSH approval card in interactive mode and follow `headlessAskFallback` in headless mode (deny by default); every successful change is written to an audit record with `toolName: 'cua_guard_policy'`.

### `cua_guard_release`

Emergency release of all desktop mutex locks, cancellation of watchdog timers, and a call to `ctx.cuaPrograms.release(agent)` for the current Agent to reset stuck keyboard/mouse state. No arguments. Note: `release` ends that Agent's persistent `cua_run_code` environment, so variables must be recreated on the next call; the ordinary idle watchdog prefers `releaseInputs(agent)`, so REPL variables are not lost.

### `cua_guard_report`

Generate a redacted, self-contained HTML audit timeline and return its absolute path.

```json
{ "date": "2026-12-15", "limit": 500, "open": true }
```

All CSS/JS is inline with no external CDN; the page contains total steps, blocked count, approval count, watchdog release count, status/app filters, a reverse-chronological timeline, collapsible sanitized payloads, and native screenshot thumbnails. When `open` is `true`, it opens the file with the system default application.

## Privacy and zero extra screenshots

- Before writing to `~/.dsh/cua-guard/audit-YYYY-MM-DD.jsonl`, all data is redacted: API keys, bearer tokens, GitHub/Google/AWS/Slack tokens, URL credentials, and password/token fields are replaced with `[REDACTED]`; by default, `typeText`/`paste`/`setValue` text is masked in full as `[REDACTED: N chars]`.
- `screenshotRef` and screenshot references in reports anonymize the user home directory to `~`, not exposing the local username path; actual screenshots are still embedded locally by the Host's `expandUserPath`.
- The plugin **never takes screenshots on its own**. `screenshotRef` is extracted only from existing image attachments returned in the native `tools/post-execute` result; if the Host's `attachments.imageHostPath` is available, the local path is recorded and embedded as a data URI within the size limit when generating the report; otherwise the `attachment:<id>` reference is kept.
- All data is written only to local `~/.dsh/cua-guard/`; the plugin makes no network requests.
- Historical JSONL stores only redacted payloads; reports are redacted again and HTML-escaped at generation time.
- When the plugin is disabled/uninstalled, listeners and tool registrations are released with the Cordis fiber; watchdog timers and mutex locks are cleared in dispose.

## Built-in Skill

The root `SKILL.md` is registered at runtime as the `cua-guard` skill through DSH's `skills.register` (when the profile mounts the `skills` service) and is also distributed with the package. It tells the model to:

- never loop-retry on `ERR_DESKTOP_BUSY` / `ERR_DESKTOP_TIMEOUT`;
- explain the consequences and wait for approval before transfers, deletions, or sending sensitive messages;
- not bypass hard denies or silently edit session allowlists; changing `cua_guard_policy` requires human approval;
- suggest `cua_guard_report` for audit replay after long desktop tasks.

## Development and testing

```bash
npm run typecheck   # TypeScript strict type check
npm run build       # emit dist/
npm test            # build and run Node's native tests
```

Current test coverage: policy matches/allows, headless fallback, allowlists and modes; `cua_guard_policy` write approval and audit; held-modifier shortcut splitting; PID sensitive-app cache; app-level window-title cache and refresh; `setValue` redaction and strict mode; three-tier mutex concurrency and cross-session conflicts; same-session waiter conflict granularity; key/mouse pairing and timeout reset; redaction pipeline; JSONL reads; self-contained HTML rendering and screenshot embedding; exception isolation across the three hooks; REPL variables not rewritten; three management tools; Branch A not loading TypeScript; and Branch B graceful degradation without TypeScript.

Demo helper scripts:

```bash
scripts/demo/setup-demo-env.sh --reset
scripts/demo/compose-split.sh BEFORE.mp4 AFTER.mp4
```

## Known limitations

- Default Branch A relies on nested `cua` calls going through the global tool pipeline in DSH `0.3.0-rc.2`; if a future version isolates that path, set `adapter` to `B` for the AST static fallback.
- Branch B cannot statically resolve runtime variables and marks them `isDynamic`; dynamically constructed dangerous text may still bypass text rules—prefer Branch A or app-layer permissions; without optional `typescript` installed it only emits a dynamic event.
- Branch A's mutex is a **per-atomic-CUA-call** admission lock, not a transactional lease around a multi-call `cua_run_code` program; cross-session `ERR_DESKTOP_BUSY` occurs only on actually conflicting atomic operations.
- `cua_guard_policy` rule-hit statistics are in-process memory and reset on plugin reload/DSH restart; the audit ledger persists in JSONL.
- `cua_guard_release` is an emergency reset and ends the corresponding Agent's persistent `cua_run_code` environment; ordinary watchdog resets do not.
- Screenshots in audit reports are embedded only when the Host can provide a local path and the file is within `maxEmbeddedScreenshotBytes`; unreadable references appear as explanatory text.
- This version has no GUI page; history is viewed through a local HTML file generated by `cua_guard_report`.
- The comparison video is a composition of a real screen recording and real screenshots/audit report, not a single continuous screen recording; original verification evidence is in [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md).

## License

MIT © 2026 dsh-cua-guard contributors
