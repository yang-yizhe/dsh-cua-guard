# 真实环境验收记录

- 环境：DeepSeek Harness `0.3.0-rc.2`（Desktop profile，macOS）
- 插件：`dsh-cua-guard@0.1.0`，通过 `plugin_manager install_bundle` 安装为本地 bundle，`application: applied`
- 运行版本确认：`cordis_inspect` Runtime `getVersion` 返回 `0.3.0-rc.2`
- 插件状态：`include:dsh-cua-guard` enabled、fiberPhase active；3 个管理工具与 `cua-guard` 技能在真实会话中可见
- 真实验收原始记录（sessionId 已匿名化）：[live-audit-2026-12-14.jsonl](acceptance/live-audit-2026-12-14.jsonl)
- 由上述记录生成的离线报告：[live-audit-report.html](acceptance/live-audit-report.html)
- 演示 GIF（由真实记录和实际报告渲染合成，不是屏幕录像）：[assets/demo.gif](../assets/demo.gif)

## 阶段二探针：分支 A 实测

临时启用 Computer Use（`blockSystemInput: true`，验收后已移除临时 bundle 并恢复关闭状态）后执行：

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
| 2 | 高危拦截与审批 | **部分实测** | 真实 `cua.getApp('1Password')` 返回 `ToolCallError: Blocked: sensitive application... [sensitive-app]`，未触发应用授权/原生操作；真实 `cua.getApp('rm -rf')` 返回 `ToolCallError: the user rejected tool "cua"`，审计记录 `decision=ASK_REQUIRED, ruleId=dangerous-input-text`。当前验收会话将审批策略设为不询问，因此 DSH 自动拒绝 ASK；**审批卡片点击“同意继续”的真实路径未在本会话验证**。高危快捷键/窗口标题/语义确认由 20+ 单元测试覆盖，未在真实桌面触发按键。 |
| 3 | 分级互斥锁 | **自动化集成通过；真实桌面并发未执行** | `tests/mutex.test.mjs` 与 `tests/index.test.mjs` 验证只读无锁、同会话 FIFO、跨会话 `ERR_DESKTOP_BUSY`、不同窗口并存、超时与强制释放。真实验收时 CUA 系统输入被关闭且无已授权应用，因此没有在真实桌面发起并发系统输入。 |
| 4 | 闲置卡键复位 | **自动化集成通过；真实原生键鼠未执行** | `tests/watchdog.test.mjs` 与 `tests/index.test.mjs` 验证 down/up 配对、新调用取消计时、成功返回后空闲触发 `releaseInputs`（缺省回退 `release`）、`WATCHDOG_RELEASE` 日志。真实场景需要已授权应用执行 `sendKeyEvent('shift','down')`，本次未授予应用访问，故未在原生桌面实测。 |
| 5 | 审计报告与脱敏 | **部分实测** | 真实伪造 key `sk-abcdefghijklmnop` 写入 `getApp` selector 后：审计 JSONL 中原文出现 0 次，报告显示 `1Password`/`rm -rf [REDACTED]`；`cua_guard_report` 真实生成 `~/.dsh/cua-guard/audit-report.html`（7 条记录：1 BLOCKED、2 ASK_REQUIRED、4 ALLOWED）。`typeText` 整体掩码、JSON 脱敏、截图引用提取与内嵌、离线 HTML 渲染由测试覆盖；真实 `typeText`/原生截图因无应用授权未在桌面执行。 |
| 6 | 非 CUA 工具异常隔离 | **通过（真实 + 单测）** | 本次开发会话持续使用 `read`、`bash`、`web_search`、`timeline_*`、`plugin_manager` 等工具，未出现由插件导致的延迟或报错；`tests/index.test.mjs` 验证三钩子对非 CUA 直接透传且无副作用。 |

## 资源与显示元数据

- `locale/en.json`、`locale/zh.json`、`icon.svg`、`docs/DETAIL*.md`、`docs/preview.svg` 均已随包安装。
- 通过 Node resolver 验证 profile 可以解析 `dsh-cua-guard/locale/en.json`、`dsh-cua-guard/icon` 与 `package.json`。
- 由于本会话没有浏览器控制/截图通道，**Plugin Manager 页面中图标与本地化详情的实际渲染未做视觉确认**；仅验证了资源文件、XML/JSON 合法性与解析路径。

## 尚未验证/需用户决定的事项

1. 在真实已授权应用上人工点击 ASK 审批卡片的“拒绝/同意”两条路径。
2. 真实双会话 `useSystemInput: true` 并发争抢全局锁。
3. 真实 `sendKeyEvent`/`toggleMouse` 按下后成功返回、等待空闲看门狗调用原生 `releaseInputs` 复位。

以上三项均受“验收会话审批被禁用”和“不接受新的桌面应用授权”限制；相应代码路径已有自动化测试。没有绕过 DSH 应用授权，也没有创建虚假的权限授予记录。

## 外部发布

- 仓库：[github.com/yang-yizhe/dsh-cua-guard](https://github.com/yang-yizhe/dsh-cua-guard)
- Release：`v0.1.0`，https://github.com/yang-yizhe/dsh-cua-guard/releases/tag/v0.1.0
- Topics：`dsh-plugin`、`deepseek-harness`、`computer-use`、`ai-safety`
- 社区发帖：`deepseek-ai/deepseek-harness` Discussions → Show Your Plugins!，#15638，https://github.com/deepseek-ai/deepseek-harness/discussions/15638
- 本地 Git 仓库、`main` 分支与 `v0.1.0` tag 均已创建并推送。
