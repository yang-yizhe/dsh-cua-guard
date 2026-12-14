# dsh-cua-guard

为 DeepSeek Harness 的 Computer Use 提供**细粒度高危熔断、分级桌面互斥、悬空键鼠看门狗与脱敏审计回放**的 Cordis 安全中间件。

[English](./README.md) | [中文](./README.zh.md)

https://github.com/user-attachments/assets/3565fbee-d6c7-499d-ace3-13d2741ca0bb

<sub>14 秒 · 1280×720 · 同一任务 Before / After（如视频未加载，可展开下方 GIF 兜底）</sub>

<details>
<summary>GIF 兜底 / 离线预览</summary>

![同一任务 Before / After：无插件直接删除，启用插件后审批拒绝、文件保留、生成脱敏报告](assets/demo.gif)

[下载本地 MP4](assets/demo-comparison.mp4) · [演示脚本](scripts/demo) · [验收记录](docs/ACCEPTANCE.md)

</details>

> 适配基准：DeepSeek Harness `0.3.0-rc.2`（Cordis 运行时 + 原生 `@deepseek-ai/dsh-cua`）。  
> 插件版本：`0.2.0`
>
> GitHub：[yang-yizhe/dsh-cua-guard](https://github.com/yang-yizhe/dsh-cua-guard) · Release：[v0.2.0](https://github.com/yang-yizhe/dsh-cua-guard/releases/tag/v0.2.0)

> 演示视频由真实 Terminal 操作录屏、真实 DSH 审批卡片截图、真实审计报告与 Terminal 窗口截图合成（不是连续屏幕录像，也不是伪 UI）；复现脚本在 [scripts/demo](scripts/demo)，真实记录见 [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md)。

## 5 秒看懂：同一任务的 Before / After

任务：在已授权的 Terminal 中执行 `rm -rf /tmp/dsh-cua-demo`（演示目录内有 3 个测试文件）。

| 观察项 | 没有插件（原生 DSH 0.3.0） | 启用 dsh-cua-guard |
| :--- | :--- | :--- |
| 已授权应用内的危险命令 | 直接输入并执行；3 个文件被删除 | `dangerous-input-text` 立即进入 DSH 审批；用户拒绝后命令从未发到 Terminal，3 个文件完好 |
| 敏感应用 | 依赖应用级授权/人工判断 | `1Password` 在 `getApp` 阶段直接 `BLOCKED [sensitive-app]`，到不了原生授权弹窗 |
| 双会话抢桌面 | 原生 helper 串行排队；后一个会话仍会执行并可能切换前台 | 同会话内 FIFO；跨会话冲突立即 `ERR_DESKTOP_BUSY`，不等待、不抢前台 |
| 悬空 Shift | 程序成功返回后按键仍保持按下 | 空闲超时后自动调用原生 `releaseInputs`，写入 `WATCHDOG_RELEASE` |
| 审计 | Session 日志中明文显示输入文本（截断 200 字符） | 强制脱敏 JSONL 账本 + 离线 HTML 时间线，真实截图缩略图内嵌，无外部 CDN |

## 30 秒安装

```bash
npm install
npm run build
npm test
```

然后在 DSH 的 **Plugins → Add plugin** 选择本项目目录；或让 `plugin_manager` 以绝对路径执行 `install_bundle`。安装后确认 `dsh-cua-guard` 行已启用，并在新会话中验证 3 个管理工具出现。

默认 Branch A 不需要 TypeScript Compiler API；`typescript` 已移至 `optionalDependencies`，仅在显式启用 Branch B 且已安装时惰性加载；缺失时 Branch B 降级为单条 `isDynamic` 事件。

从包安装（发布到 npm/registry 后）只需通过插件管理界面安装 `dsh-cua-guard`。`package.json` 声明：

```json
{
  "engines": { "dsh": ">=0.3.0-rc.1" },
  "dsh": { "bundle": { "patch": "./cordis.patch.yml" } }
}
```

## 更多实战演示

<details>
<summary><strong>剧本 B：双会话抢桌面（真实双会话验收）</strong></summary>

主会话使用 `useSystemInput: true` 的 `app.pressKey('shift')`，子会话同时循环 `app.activate()`：

- 子会话 15 次 `activate` 全部 `ALLOWED`，审计 `lockLevel=GLOBAL`。
- 主会话 15 次系统输入全部 `ERR_DESKTOP_BUSY`（`ruleId=desktop-busy, lockLevel=GLOBAL`），错误信息点名持锁会话。
- 主会话成功次数为 0：没有抢占系统输入或前台。

复现证据：[docs/ACCEPTANCE.md](docs/ACCEPTANCE.md#6-项核心验收) 与 [live-audit-report.html](docs/acceptance/live-audit-report.html)。

</details>

<details>
<summary><strong>剧本 C：悬空卡键看门狗（真实原生按键复位）</strong></summary>

在真实 TextEdit/Terminal 应用上执行 `sendKeyEvent('shift','down')` 成功后空闲等待：

- 立即观察到 `heldInputs: ['key:shift']`、`activeTimers: 1`。
- 默认配置 15 秒、演示配置 5 秒后审计写入 `WATCHDOG_RELEASE`；DSH 原生提示确认按键已释放。
- 随后 `heldInputs: []`、`activeTimers: 0`。

复现证据：[docs/ACCEPTANCE.md](docs/ACCEPTANCE.md#6-项核心验收)。

</details>

## 与官方 0.3.0 内置能力的互补关系

| 能力 | DSH 0.3.0 内置 | dsh-cua-guard |
| :--- | :--- | :--- |
| 应用访问授权 | 按应用/会话保存同意结果 | 在授权之上再叠加敏感应用/快捷键硬黑名单 |
| 审批 | 原生 `tools/pre-execute` 审批卡片 | 对高危窗口、危险文本、语义动作发出 `ask`，无头环境可降级 `deny` |
| 桌面并发 | 原生 `cua-macos` 已有单次请求串行队列、`inputGap` 用户活跃退让与窗口外部变动事后提醒；`dsh-computer-use` 不协调并发 Session | 跨会话 `ERR_DESKTOP_BUSY` 快速失败 + 只读/窗口/全局三级准入；Branch A 为单次原子调用级锁，不是多步事务租约 |
| 悬空输入 | 原生会跟踪 held input，失败/取消/连接关闭时清理；正常成功返回只提醒模型，不自动复位 | 覆盖“脚本成功返回且模型空闲”的间隙；仍调用原生 `releaseInputs` |
| 审计 | Session 日志与操作视图；会话视图会明文显示打字文本（截断 200 字符） | 强制脱敏 JSONL 账本 + 可离线打开的 HTML 时间线；`typeText`/`paste`/`setValue` 掩码与凭证脱敏 |
| 会话协调 | `dsh-computer-use` 明确不协调并发 Session | 会话级白名单、规则命中统计、跨会话锁冲突与审计追溯 |

## 架构与硬约束

```
tools/pre-execute  纯策略门禁（不改参数、不加锁、异常放行；策略工具写操作二次审批）
        │
tools/execute      按 window/app 或 global 获取互斥锁；finally 释放
        │
tools/post-execute 看门狗更新、原生截图引用提取、异步脱敏落盘
        │
cua_guard_report   ~/.dsh/cua-guard/audit-report.html
```

实现严格遵循以下约束：

- `tools/pre-execute` 不修改 `exec.arguments`，不注入代码，不持有锁。
- 不包裹 `cua_run_code` 的代码或顶层作用域；默认探针分支 A 只拦截其嵌套的原子 `cua` 调用，保证持久化 REPL 变量可跨轮保留。
- 互斥锁只在 `tools/execute` 获取，`finally` 必然释放。
- 全局监听器第一行过滤非目标工具，所有插件逻辑在 `try/catch` 内，非 CUA 工具直接透传。
- Branch B 兜底使用可选的 TypeScript Compiler API 静态提取代码中的调用；无法静态解析的变量标记为 `isDynamic: true`，不会臆造字面量；未安装 `typescript` 时优雅降级。
- `cua_guard_policy` 的 `status` 直接透传；写操作（`set_mode`、`allow_rule`、`revoke_rule`、`reset_session`）强制经过审批，无头模式 fail-closed，变更写入 `policy.change` 审计记录。
- `audit` 模式默认仍保留 Tier 1 硬拒绝（`auditModeKeepsHardDeny: true`），避免调试模式变成绕过安全底线的开关。

## 配置

默认读取 `~/.dsh/cua-guard/config.json`，文件不存在时使用内置默认值。数组字段与内置规则**叠加合并**，因此用户配置可以追加规则，但不会静默删除内置安全基线。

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

| 字段 | 默认 | 说明 |
| :--- | :--- | :--- |
| `mode` | `balanced` | `balanced`、`strict`、`audit`。`strict` 额外要求所有文本输入、`setValue` 与系统输入点击审批；`audit` 对 Tier 2 仅记录不阻断，默认仍保留 Tier 1 硬拒绝。 |
| `auditModeKeepsHardDeny` | `true` | `audit` 模式下仍保留 Tier 1 硬拒绝（敏感应用+高危快捷键）；设为 `false` 才会把硬拒绝降级为日志放行。 |
| `headlessAskFallback` | `deny` | 无交互审批时 `ASK` 的降级结果；默认 fail-closed。 |
| `redactAllTypedText` / `redactTypeText` | `true` | 将 `typeText`/`paste`/`setValue` 文本整体替换为 `[REDACTED: N chars]`。 |
| `sensitiveApps` | 内置列表 | 敏感应用/进程名称片段（含 1Password、Bitwarden、KeePass、Keychain Access、macOS System Settings Bundle ID、Windows Security 等），匹配 `getApp` selector、缓存 PID/应用名与 Branch B 代码。 |
| `dangerousShortcuts` | 内置列表 | 规范化为 `Cmd+Q` 风格的物理快捷键；与看门狗记录的仍按下修饰键合并判定，先按修饰键再按键的拆招同样命中。 |
| `sensitiveWindowPatterns` | 内置正则 | 高危窗口标题模式。标题来自同会话 `listWindows`/`getState` 缓存，不额外截图；app 级 `typeText`/`pressKey` 会复用最近操作窗口或唯一窗口标题。 |
| `dangerousTextPatterns` | 内置正则 | 高危输入文本模式。 |
| `sensitiveIntentPatterns` | 内置正则 | 高危语义模式。 |
| `confirmBeforeSend` | `false` | 开启后，在 IM 应用按 Enter 发送前请求审批。 |
| `watchdogIdleMs` | `15000` | 悬空输入空闲超时。 |
| `mutexTimeoutMs` | `30000` | 同会话等待互斥锁的超时。 |
| `adapter` | `auto` | `auto` 使用本 DSH 版本探针确认的 Branch A；可显式设 `A`/`B`。 |
| `headless` | `null` | `null` 时按是否挂载 `approval` 服务判断；`true` 强制无头。 |
| `auditDir` | `null` | 默认 `~/.dsh/cua-guard`。 |
| `reportPath` | `null` | 默认 `<auditDir>/audit-report.html`。 |

## 3 个管理工具

### `cua_guard_policy`

查看当前模式、规则命中统计、会话白名单、锁和看门狗状态；动态切换模式或管理当前会话的临时放行。

```json
{ "action": "status" }
{ "action": "set_mode", "mode": "strict" }
{ "action": "allow_rule", "ruleId": "high-risk-window-title" }
{ "action": "revoke_rule", "ruleId": "high-risk-window-title" }
{ "action": "reset_session" }
```

规则 ID：`sensitive-app`、`dangerous-shortcut`、`high-risk-window-title`、`dangerous-input-text`、`high-risk-intent`、`strict-type-text`、`strict-system-input-click`、`confirm-before-send`。其中 `sensitive-app` 与 `dangerous-shortcut` 属于硬拒绝，不能通过会话白名单绕过。

`cua_guard_policy` 的写操作（`set_mode`、`allow_rule`、`revoke_rule`、`reset_session`）在交互模式下会额外触发 DSH 原生审批卡片，在无头模式下按 `headlessAskFallback` 处理（默认拒绝）；每次成功变更都会写入 `toolName: 'cua_guard_policy'` 的审计记录。

### `cua_guard_release`

紧急释放所有桌面互斥锁、取消看门狗计时器，并对当前 Agent 调用 `ctx.cuaPrograms.release(agent)` 复位卡住的键鼠状态。无参数。注意：`release` 会结束该 Agent 的 `cua_run_code` 保留环境，下一次调用需要重新创建变量；普通空闲看门狗优先使用 `releaseInputs(agent)`，因此不会丢掉 REPL 变量。

### `cua_guard_report`

生成脱敏、自包含的 HTML 审计时间线，返回绝对路径。

```json
{ "date": "2026-12-15", "limit": 500, "open": true }
```

所有 CSS/JS 内联，无外部 CDN；页面包含总步数、拦截数、审批数、看门狗复位数、状态与应用筛选、时间倒序时间线、脱敏参数折叠区和原生截图缩略图。`open` 为 `true` 时调用系统默认程序打开。

## 隐私与零额外截图

- 写入 `~/.dsh/cua-guard/audit-YYYY-MM-DD.jsonl` 前统一脱敏：API Key、Bearer Token、GitHub/Google/AWS/Slack 令牌、URL 凭据与 password/token 字段替换为 `[REDACTED]`；`typeText`/`paste`/`setValue` 默认整段掩码为 `[REDACTED: N chars]`。
- `screenshotRef` 与报告中的截图引用将用户主目录匿名化为 `~`，不暴露本机用户名路径；真实截图仍由 Host 的 `expandUserPath` 在本地内嵌。
- 插件**不会主动截图**。`screenshotRef` 仅从原生 `tools/post-execute` 返回结果中提取已有的图片附件；若 Host 的 `attachments.imageHostPath` 可用则记录本地路径，报告生成时在大小限制内内嵌为 data URI，否则保留 `attachment:<id>` 引用。
- 所有数据仅写入本机 `~/.dsh/cua-guard/`；插件不发起任何网络请求。
- 历史 JSONL 仅保存脱敏后的载荷；生成报告时会再次对载荷进行脱敏和 HTML 转义。
- 关闭/卸载插件后，监听器与工具注册随 Cordis fiber 释放；看门狗计时器与互斥锁在 dispose 中清理。

## 内置 Skill

项目根目录的 `SKILL.md` 通过 DSH 的 `skills.register` 以运行时技能 `cua-guard` 注册（当 profile 挂载了 `skills` 服务时），同时随包分发。它告知模型：

- 遇到 `ERR_DESKTOP_BUSY` / `ERR_DESKTOP_TIMEOUT` 不死循环重试；
- 转账、删除、发送敏感消息前主动说明并等待审批；
- 不绕过硬拒绝、不擅自修改会话白名单，修改 `cua_guard_policy` 必须获得人工审批；
- 长程桌面任务完成后提示用户可用 `cua_guard_report` 查看审计回放。

## 开发与测试

```bash
npm run typecheck   # TypeScript strict 类型检查
npm run build       # 输出 dist/
npm test            # 构建并运行 Node 原生测试
```

当前测试覆盖：策略命中/放行/无头降级/白名单/模式、`cua_guard_policy` 写操作审批与审计、held-modifier 拆招快捷键、PID 敏感应用缓存、app 级窗口标题缓存与刷新、`setValue` 脱敏/严格模式、三级互斥并发与跨会话冲突、同会话 waiter 冲突粒度、卡键按键/鼠标配对与超时复位、脱敏管道、JSONL 读取、自包含 HTML 渲染与截图内嵌、三阶段钩子异常隔离、REPL 变量不被改写、3 个管理工具、Branch A 不加载 TypeScript、Branch B 缺 TypeScript 优雅降级。

演示环境辅助脚本：

```bash
scripts/demo/setup-demo-env.sh --reset
scripts/demo/compose-split.sh BEFORE.mp4 AFTER.mp4
```

## 已知限制

- 默认分支 A 依赖 DSH `0.3.0-rc.2` 的嵌套 `cua` 调用会经过全局工具管线；若未来版本隔离该路径，可将 `adapter` 设为 `B` 使用 AST 静态兜底。
- Branch B 无法静态解析运行时变量，会标记 `isDynamic`；动态构造的危险文本仍可能绕过文本规则，应优先使用 Branch A 或应用层权限；未安装可选 `typescript` 时只产生动态事件。
- Branch A 的互斥锁是**单次原子 CUA 调用级**准入，不会把一个多调用 `cua_run_code` 程序整体变成一个事务租约；跨会话 `ERR_DESKTOP_BUSY` 仅发生在真正冲突的原子操作上。
- `cua_guard_policy` 的规则命中统计是进程内内存数据，插件重载/DSH 重启后清零；审计账本持久化在 JSONL。
- `cua_guard_release` 为应急复位，会结束对应 Agent 的持久化 `cua_run_code` 环境；普通看门狗复位不会。
- 审计报告中的截图仅在 Host 能提供本地路径且文件不超过 `maxEmbeddedScreenshotBytes` 时内嵌；无法读取的引用会以说明文字呈现。
- 本版本不包含 GUI 页面；历史查看通过 `cua_guard_report` 生成的本地 HTML 文件完成。
- 对比演示视频是真实录屏与真实截图/审计报告的合成，不是单次连续屏幕录像；原始验证证据在 [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md)。

## License

MIT © 2026 dsh-cua-guard contributors
