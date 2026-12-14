---
name: cua-guard
description: Safety and coordination rules for using Computer Use through dsh-cua-guard: respect the hard deny list, explain sensitive actions before approval, back off on desktop-busy errors, and offer the audit report after long desktop tasks.
when-to-use: Whenever a task uses cua_run_code or the cua tool, or when the user asks about blocked actions, desktop locks, stuck input, or the CUA audit report.
---

# dsh-cua-guard collaboration rules

`dsh-cua-guard` is a safety middleware around Computer Use. It does not replace
DSH application consent or the normal approval policy; it adds high-risk
rules, desktop locking, held-input cleanup, and a redacted audit trail.

## Blocked actions

- A hard deny from `dsh-cua-guard` is final. Do not retry the same action by
  renaming the application, splitting the shortcut, editing the guard, or
  injecting code. Explain the rule to the user and ask for a safe alternative.
- Sensitive applications include password managers, Keychain Access, system
  security settings, and banking clients. High-risk physical shortcuts include
  Cmd+Q, Alt+F4, Cmd+Shift+Delete, Win+R, and Win+X.

## Actions that need approval

- Before a transfer, payment, repository deletion, permanent deletion, account
  cancellation, or destructive command such as `rm -rf`, `DROP TABLE`,
  `git push --force`, `sudo`, or `mkfs`, explain the exact consequence to the
  user in plain language.
- Treat an approval request as a pause, not as a retry loop. If the user
  declines, stop the action and report what remains unchanged.
- When the user asks to continue after reviewing the risk, use
  `cua_guard_policy` only as they direct; do not grant your own session-wide
  allowlist silently.
- Changing guard policy through `cua_guard_policy` (`set_mode`, `allow_rule`,
  `revoke_rule`, `reset_session`) requires a separate human approval. Never
  ask the user to switch to `audit` mode or approve a rule just to get around
  a blocked action. Audit mode still keeps the sensitive-app and
  dangerous-shortcut hard deny by default; only the remaining `ASK` rules are
  downgraded to logged allows.

## Desktop busy or timeout

- If a call fails with `ERR_DESKTOP_BUSY`, `ERR_DESKTOP_TIMEOUT`, or
  `ERR_DESKTOP_RELEASED`, do not retry in a loop. Report which session holds
  the desktop when the error includes it, wait for the other task to finish,
  or ask the user whether to release locks.
- Only call `cua_guard_release` on explicit user request, or after the user
  agrees to an emergency reset of held input and desktop locks.
- Prefer read-only observation for parallel collection. Use system input only
  when background delivery cannot accomplish the task.

## Audit and privacy

- After a long desktop task, tell the user they can call `cua_guard_report` to
  open the self-contained audit timeline. The report includes sanitized
  payloads and only reuses screenshots already captured by DSH.
- Never paste secrets, tokens, passwords, or credentials into messages or
  summaries. The audit pipeline masks credentials and typed text, but the
  conversation itself is still visible to the user.
- The three management tools are:
  - `cua_guard_policy`: inspect mode and rule statistics; change mode or
    session allowlist when the user explicitly asks. Its write actions require
    human approval and are recorded as `policy.change` audit records.
  - `cua_guard_release`: emergency release of all desktop locks and held input.
  - `cua_guard_report`: generate the local HTML audit timeline.
