# 真实环境验收记录

- 环境：DeepSeek Harness `0.3.0-rc.2`（Desktop profile，macOS）
- 首轮：`dsh-cua-guard@0.1.0`，通过 `plugin_manager install_bundle` 安装为本地 bundle，`application: applied`；`v0.2.0` 整改复测见下文专节
- 运行版本确认：`cordis_inspect` Runtime `getVersion` 返回 `0.3.0-rc.2`
- 插件状态：`include:dsh-cua-guard` enabled、fiberPhase active；3 个管理工具与 `cua-guard` 技能在真实会话中可见
- 真实验收原始记录（sessionId 已匿名化）：[live-audit-2026-12-14.jsonl](acceptance/live-audit-2026-12-14.jsonl)
- 由上述记录生成的离线报告：[live-audit-report.html](acceptance/live-audit-report.html)
- 首轮演示 GIF（由真实记录和实际报告渲染合成，不是屏幕录像）：[assets/demo.gif](../assets/demo.gif)
- `v0.2.0` Before/After 视频与 GIF（真实录屏 + 真实截图/审计报告合成）：[assets/demo-comparison.mp4](../assets/demo-comparison.mp4)、[assets/demo.gif](../assets/demo.gif)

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
| 3 | 分级互斥锁 | **通过（真实双会话）** | 主会话使用 `useSystemInput: true` 的 `app.pressKey('shift')`，子会话同时循环 `app.activate()`；两个会话分别持有不同的 sessionId，均使用 GLOBAL 级别锁。结果：子会话 15 次 `activate` 全部 `ALLOWED`（审计 `lockLevel=GLOBAL`）；主会话 15 次系统输入全部被拒，返回 `ERR_DESKTOP_BUSY`（审计 `ruleId=desktop-busy, lockLevel=GLOBAL`，reason 明确点名持有者子会话）。主会话成功次数为 0，没有抢占系统输入或前台。说明：DSH 明确禁止子代理请求系统输入，因此另一会话使用 `activate()`（同样为 GLOBAL 锁级）并发竞争；`useSystemInput: true` 的实际调用位于主会话。 |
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

## v0.2.0 整改复测（2026-12-15）

- 代码状态：完成整改计划 Phase 1–4 的源码、隐私清理、文档与演示素材；`package.json` 版本 `0.2.0`。
- 自动化验证：`npm run typecheck` 通过；`npm test` 构建并运行 **61 项全部通过**；`npm pack --dry-run` 确认打包清单不含 `docs/internal/`；对 `docs/`、`assets/`、`src/`、`tests/` 的隐私检索未再发现真实用户主目录、真实 session UUID 或密钥。
- 依赖轻量化：`typescript` 移至 `optionalDependencies`；Branch A 不加载 TypeScript；Branch B 缺少 optional 依赖时返回单条 `isDynamic` 降级事件，并由 `tests/adapter-optional-ts.test.mjs` 覆盖。
- 打包体积：`files` 仅包含运行所需 `dist/`、`SKILL.md`、`README.md`、许可与用户文档，不把内部整改计划/设计/手册发到 npm。
- 演示环境：临时 bundle 打开 Computer Use（`blockSystemInput: true`），临时覆盖 `dsh-cua-guard` 的 `configPath` 为 `~/.dsh/cua-guard/demo-config.json`（`mode=balanced`、`watchdogIdleMs=5000`、`auditDir=/tmp/dsh-cua-demo-audit`）；`scripts/demo/setup-demo-env.sh --reset` 创建 `/tmp/dsh-cua-demo` 的 3 个测试文件并清空演示审计目录。
- **剧本 A（真实桌面）**：关闭 guard 时，Terminal 中 `ls /tmp/dsh-cua-demo` 显示 3 个文件，`rm -rf /tmp/dsh-cua-demo` 执行成功，再次 `ls` 返回 `No such file or directory`（真实录屏保留为 Before 段）。重置并启用 guard 后，`cua.typeText('rm -rf /tmp/dsh-cua-demo')` 触发真实 DSH 原生审批卡片；用户等待截图后点击拒绝，`cua_run_code` 返回 `ToolCallError: the user rejected tool "cua"`，命令从未到达 Terminal；随后 Terminal 窗口截图仍显示 3 个文件。审计记录为 `ASK_REQUIRED, ruleId=dangerous-input-text, success=false`，`text` 为 `[REDACTED: 24 chars]`。同一轮真实执行 `cua.getApp('1Password')` 返回 `Blocked: sensitive application or security process is on the hard deny list [sensitive-app]`。
- **剧本 C（真实桌面）**：在 Terminal 上执行 `sendKeyEvent('shift','down')` 成功后等待；演示配置 5 秒后审计出现 `WATCHDOG_RELEASE, ruleId=watchdog.idle, reason="Released held inputs after 5000ms idle: key:shift"`，DSH 提示确认输入已释放。默认 15 秒的真实复位仍保留在首轮验收中。
- **审计报告**：从上述真实演示审计记录中按验收展示需要选取 8 条（`blocked=1, approvals=1, watchdog=1`），把 `sessionId`/`agentId` 匿名为 `session-demo`、窗口标题中的本机用户名移除、截图改指向脱敏后的 Terminal 裁剪图；报告保存在 [demo-report-2026-12-15.html](acceptance/demo-report-2026-12-15.html)，选取的脱敏记录在 [demo-records-2026-12-15.jsonl](acceptance/demo-records-2026-12-15.jsonl)，预览图在 [demo-report-preview.png](acceptance/demo-report-preview.png)。报告为单文件自包含，无外部请求。
- **演示素材**：`assets/demo-comparison.mp4`（14 秒、1280×720）与 `assets/demo.gif`（14 秒、960×540、12fps、405KB，已裁掉开头 1 秒桌面过渡帧）由真实 Terminal 操作录屏、真实 DSH 审批卡片截图、真实 Terminal 窗口截图与真实审计报告截图合成；**不是单次连续屏幕录像，也未伪造审批界面**。视频只保留脱敏/裁剪后的窗口局部，未包含 DSH 会话正文或桌面隐私文件。
- 本轮主视频聚焦剧本 A，并在同一素材/报告中带入 `1Password` 硬拒绝与 5 秒看门狗复位；没有为剧本 B、C 另行制作独立分屏视频。B 的双会话锁竞争证据沿用首轮 `v0.1` 的真实验收与既有审计记录，`v0.2` 的互斥边界改动由新增自动化测试覆盖；C 的 5 秒看门狗为 `v0.2` 真实复测。
- 以下 v0.2.0 新增安全项由单元/集成测试覆盖，本轮未逐项在真实桌面触发：策略工具写操作的二次审批与审计、held-modifiers 与 `sendKeyEvent` 组合拆招、敏感应用 PID/Bundle ID 缓存、app 级窗口标题继承/刷新、`setValue` 脱敏与 strict 模式、`auditModeKeepsHardDeny`。相关测试全部通过。
- 验收后清理：临时 CUA/演示配置 bundle 已移除，CUA 回到关闭；测试 Terminal/Finder 窗口与临时文件已关闭/删除，其中包含个人桌面内容的临时截屏和录屏已删除，未写入仓库。

## 外部发布

- 仓库：[github.com/yang-yizhe/dsh-cua-guard](https://github.com/yang-yizhe/dsh-cua-guard)
- Release：`v0.1.0`，https://github.com/yang-yizhe/dsh-cua-guard/releases/tag/v0.1.0
- Release：`v0.2.0`（整改版，含 Before/After 视频与 GIF）
- Topics：`dsh-plugin`、`deepseek-harness`、`computer-use`、`ai-safety`
- 社区发帖：`deepseek-ai/deepseek-harness` Discussions → Show Your Plugins!，#15638，https://github.com/deepseek-ai/deepseek-harness/discussions/15638
- 本地 Git 仓库、`main` 分支与 `v0.1.0` / `v0.2.0` tag 均已创建并推送。
