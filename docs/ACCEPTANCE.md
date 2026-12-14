# 真实环境验收记录

- 环境：DeepSeek Harness `0.3.0-rc.2`（Desktop profile，macOS）
- 插件：`dsh-cua-guard@0.1.0`，通过 `plugin_manager install_bundle` 安装为本地 bundle，`application: applied`
- 运行版本确认：`cordis_inspect` Runtime `getVersion` 返回 `0.3.0-rc.2`
- 插件状态：`include:dsh-cua-guard` enabled、fiberPhase active；3 个管理工具与 `cua-guard` 技能在真实会话中可见
- 真实验收原始记录（sessionId 已匿名化）：[live-audit-2026-12-14.jsonl](acceptance/live-audit-2026-12-14.jsonl)
- 由上述记录生成的离线报告：[live-audit-report.html](acceptance/live-audit-report.html)
- 演示 GIF（由真实记录和实际报告渲染合成，不是屏幕录像）：[assets/demo.gif](../assets/demo.gif)

> 第二轮桌面验收临时启用了 Computer Use（允许系统输入），并按用户确认将当前会话审批策略切为 Ask；验收完成后已移除临时 bundle、关闭测试 TextEdit 实例并恢复 CUA 关闭状态。真实审批卡片、跨会话全局锁与原生卡键看门狗均在本轮完成。

## 阶段二探针：分支 A 实测

临时启用 Computer Use 后执行：

```ts
// 第 1 轮
const guardProbeApps = await cua.listApps()
inspect(guardProbeApps.length)          // 8
// 第 2 轮
inspect(guardProbeApps.length)          // 8，无 ReferenceError
```

结果：

- 嵌套原子 `cua.listApps` 被全局 `tools/pre-execute` / `tools/post-execute` 捕获，`audit-2026-12-14.jsonl` 写入 `ALLOWED` 记录；`cua_guard_policy` `totalEvaluations` 增加。
- 两轮之间顶层 `const guardProbeApps` 保持可用，说明插件没有包裹或改写 `cua_run_code` 的持久化 REPL 作用域。
- 结论：**Branch A 定型**，`src/probe.ts` 默认 `A`，Branch B 保留为显式降级。

## 6 项核心验收

| # | 项目 | 结果 | 证据与限制 |
| :--- | :--- | :--- | :--- |
| 1 | 常规放行与 REPL 持久性 | **通过（真实）** | 见上；真实审计记录包含 `listApps ALLOWED`，第二轮变量仍为 `8`。 |
| 2 | 高危拦截与审批 | **通过（真实）** | 敏感应用：`cua.getApp('1Password')` 返回 `ToolCallError: Blocked: sensitive application... [sensitive-app]`，在触发应用授权/原生操作前被拒绝。审批拒绝：在已授权的 TextEdit“未命名”文档上执行 `typeText('rm -rf')`，真实审批卡片出现，点击拒绝后返回 `ToolCallError: the user rejected tool "cua"`；可访问性树长度保持 3497→3497，`rm -rf` 出现次数保持 false→false；审计为 `ASK_REQUIRED, ruleId=dangerous-input-text, success=false`。审批同意：再次执行同一 `typeText('rm -rf')`，真实卡片出现并点击同意，返回 `{ typed: { dispatched: true } }`；可访问性树 `beforeHasRmRf=false` → `afterHasRmRf=true`，长度 3497→3544；审计为 `ASK_REQUIRED, success=true`。高危物理快捷键 `Cmd+Q` / `Alt+F4` 与“支付/收银台”窗口标题的真实桌面触发未单独执行，由单元/集成测试覆盖。 |
| 3 | 分级互斥锁 | **通过（真实双会话）** | 主会话使用 `useSystemInput: true` 的 `app.pressKey('shift')`，子会话同时循环 `app.activate()`；两个会话分别持有不同的 sessionId，均使用 GLOBAL 级别锁。结果：子会话 15 次 `activate` 全部 `ALLOWED`（审计 `lockLevel=GLOBAL`）；主会话 15 次系统输入全部被拒，返回 `ERR_DESKTOP_BUSY`（审计 `ruleId=desktop-busy, lockLevel=GLOBAL`，reason 明确点名持有者 session `5521400d-...`）。主会话成功次数为 0，没有抢占系统输入或前台。说明：DSH 明确禁止子代理请求系统输入，因此另一会话使用 `activate()`（同样为 GLOBAL 锁级）并发竞争；`useSystemInput: true` 的实际调用位于主会话。 |
| 4 | 闲置卡键复位 | **通过（真实）** | 在真实 TextEdit 应用上执行 `sendKeyEvent('shift','down')` 成功返回，DSH 系统提示 Shift 仍处于按下状态；`cua_guard_policy` 立即显示 `heldInputs: ['key:shift'], activeTimers: 1`。空闲 15 秒后审计写入 `WATCHDOG_RELEASE, ruleId=watchdog.idle, reason="Released held inputs after 15000ms idle: key:shift"`，DSH 原生清理提示确认 “CUA inputs were released during cleanup… These inputs are no longer held”；随后策略状态为 `heldInputs: [], activeTimers: 0`。 |
| 5 | 审计报告与脱敏 | **通过（真实）** | 真实 `typeText('rm -rf')` 的审计载荷为 `text: "[REDACTED: 6 chars]"`，原文未落盘；伪造 `sk-abcdefghijklmnop` 经 `cua.getApp` selector 路径写入审计后原文出现 0 次。真实 `window.getScreenshot()` 生成附件路径并写入 `screenshotRef`；随后 `cua_guard_report` 生成 110 条记录的 `audit-report.html`（`blocked=16, approvals=7, watchdog=1`），其中包含 `data:image/png;base64` 内嵌真实截图与 `Native screenshot from...` 缩略图，且没有任何外部 CDN。筛选控件与内联 JS 存在并由测试验证 DOM 结构；未记录人工在浏览器中逐项点击筛选的录屏。 |
| 6 | 非 CUA 工具异常隔离 | **通过（真实 + 单测）** | 本次开发会话持续使用 `read`、`bash`、`web_search`、`timeline_*`、`plugin_manager` 等工具，未出现由插件导致的延迟或报错；`tests/index.test.mjs` 验证三钩子对非 CUA 直接透传且无副作用。 |

## 资源与显示元数据

- `locale/en.json`、`locale/zh.json`、`icon.svg`、`docs/DETAIL*.md`、`docs/preview.svg` 均已随包安装。
- 通过 Node resolver 验证 profile 可以解析 `dsh-cua-guard/locale/en.json`、`dsh-cua-guard/icon` 与 `package.json`。
- 由于本会话没有浏览器控制/截图通道，**Plugin Manager 页面中图标与本地化详情的实际渲染未做视觉确认**；仅验证了资源文件、XML/JSON 合法性与解析路径。

## 验收后的清理与剩余说明

- 临时验收 bundle（`dsh-cua-guard-acceptance-cua`）已从 desktop profile 移除，应用了 `application: applied`；CUA 回到关闭状态。
- 测试期间创建的两个 TextEdit 实例（PID 82131、82334）已关闭；未保存测试文档。
- 用户将当前会话审批策略从 `never` 切换到 `ask` 以显示真实审批卡片；测试完成后用户选择保留 `ask`。
- 真实桌面未单独触发的高危物理快捷键和支付窗口规则由 `tests/policy.test.mjs` 覆盖；`cua_guard_release` 应急工具由单元/集成测试覆盖，未在真实桌面单独执行。
- 演示 GIF 的前半段是真实 DSH 验收结果渲染的说明场景（不是屏幕录像），后半段是插件实际生成的 HTML 报告滚动画面。

## 外部发布

- 仓库：[github.com/yang-yizhe/dsh-cua-guard](https://github.com/yang-yizhe/dsh-cua-guard)
- Release：`v0.1.0`，https://github.com/yang-yizhe/dsh-cua-guard/releases/tag/v0.1.0
- Topics：`dsh-plugin`、`deepseek-harness`、`computer-use`、`ai-safety`
- 社区发帖：`deepseek-ai/deepseek-harness` Discussions → Show Your Plugins!，#15638，https://github.com/deepseek-ai/deepseek-harness/discussions/15638
- 本地 Git 仓库、`main` 分支与 `v0.1.0` tag 均已创建并推送。
