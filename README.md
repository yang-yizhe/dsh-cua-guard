# dsh-cua-guard

为 DeepSeek Harness 的 Computer Use 提供**细粒度高危熔断、分级桌面互斥、悬空键鼠看门狗与脱敏审计回放**的零原生依赖 Cordis 安全中间件。

![CUA guard 演示：拦截高危操作并查看审计时间线](assets/demo.gif)

> 适配基准：DeepSeek Harness `0.3.0-rc.2`（Cordis 运行时 + 原生 `@deepseek-ai/dsh-cua`）。  
> 插件版本：`0.1.0`
>
> GitHub：[yang-yizhe/dsh-cua-guard](https://github.com/yang-yizhe/dsh-cua-guard) · Release：[v0.1.0](https://github.com/yang-yizhe/dsh-cua-guard/releases/tag/v0.1.0)

> 演示 GIF 由本会话的真实 DSH 验收记录与插件实际生成的 HTML 报告渲染合成，不是屏幕录像；原始脱敏记录、报告和逐项验收结论见 [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md)。

> 6 项核心验收均已在真实 DSH 桌面环境中执行，包括人工审批卡片同意/拒绝、双会话全局锁竞争，以及真实 `sendKeyEvent` 悬空按键的空闲看门狗复位。

## 为什么需要它

官方 `0.3.0` 已提供应用级授权与原生审批卡片，但并行子代理抢占桌面焦点、回合间残留按键/鼠标按下状态，以及事后追查“模型到底想做什么、输入了什么”仍然缺少统一护栏。`dsh-cua-guard` 不替换官方授权，而是在工具管线的三个生命周期阶段补充：

1. **应用内细粒度策略**：敏感应用与高危物理快捷键直接拒绝；高危窗口标题、危险命令文本、转账/付款/删除语义进入 DSH 原生审批；无头环境默认 fail-closed。
2. **三级桌面互斥**：只读观测不锁；后台窗口操作按 window/app 加锁；系统输入与焦点切换使用全局锁。同会话 FIFO 排队，跨会话立即返回 `ERR_DESKTOP_BUSY`。
3. **悬空键鼠看门狗**：脚本正常返回但仍有 `sendKeyEvent`/`toggleMouse` 未配对按下时，空闲超时自动复位并写入 `WATCHDOG_RELEASE`。
4. **脱敏审计与离线报告**：`typeText`/`paste` 默认整体掩码并保留长度，凭证字段/Token 正则脱敏；复用原生截图附件生成单文件 HTML 时间线。

## 与官方 0.3.0 内置能力的互补关系

| 能力 | DSH 0.3.0 内置 | dsh-cua-guard |
| :--- | :--- | :--- |
| 应用访问授权 | 按应用/会话保存同意结果 | 在授权之上再叠加敏感应用/快捷键硬黑名单 |
| 审批 | 原生 `tools/pre-execute` 审批卡片 | 对高危窗口、危险文本、语义动作发出 `ask`，无头环境可降级 `deny` |
| 桌面并发 | 单个工具调用有超时/取消清理 | 跨调用、跨会话的三级互斥，只读不阻塞 |
| 悬空输入 | 单次失败/取消时清理 | 覆盖“脚本成功返回后模型空闲”的间隙 |
| 审计 | Session 日志与操作视图 | 独立脱敏 JSONL 账本 + 可离线打开的 HTML 时间线 |

## 架构与硬约束

```
tools/pre-execute  纯策略门禁（不改参数、不加锁、异常放行）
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
- Branch B 兜底使用 TypeScript Compiler API 静态提取 `cua_run_code` 代码中的调用；无法静态解析的变量标记为 `isDynamic: true`，不会臆造字面量。

## 安装

### 从本地目录安装

先在项目目录构建：

```bash
npm install
npm run build
npm test
```

然后在 DSH 的 **Plugins → Add plugin** 选择本项目目录；或者在 DSH 会话中让 `plugin_manager` 以绝对路径执行 `install_bundle`。安装后确认 `dsh-cua-guard` 行已启用，并在新会话中验证 3 个管理工具出现。

### 从包安装（发布后）

将本包发布到 npm 或私有 registry 后，通过 DSH 的插件管理界面安装包名 `dsh-cua-guard`。`package.json` 已声明：

```json
{
  "engines": { "dsh": ">=0.3.0-rc.1" },
  "dsh": { "bundle": { "patch": "./cordis.patch.yml" } }
}
```

## 配置

默认读取 `~/.dsh/cua-guard/config.json`，文件不存在时使用内置默认值。数组字段与内置规则**叠加合并**，因此用户配置可以追加规则，但不会静默删除内置安全基线。

```json
{
  "mode": "balanced",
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
| `mode` | `balanced` | `balanced`、`strict`、`audit`。`strict` 额外要求所有文本输入与系统输入点击审批；`audit` 不阻断但记录潜在命中。 |
| `headlessAskFallback` | `deny` | 无交互审批时 `ASK` 的降级结果；默认 fail-closed。 |
| `redactAllTypedText` / `redactTypeText` | `true` | 将 `typeText`/`paste` 文本整体替换为 `[REDACTED: N chars]`。 |
| `sensitiveApps` | 内置列表 | 敏感应用/进程名称片段，匹配 `getApp` selector、缓存应用名与 Branch B 代码。 |
| `dangerousShortcuts` | 内置列表 | 规范化为 `Cmd+Q` 风格的物理快捷键。 |
| `sensitiveWindowPatterns` | 内置正则 | 高危窗口标题模式。标题来自同会话先前 `listWindows`/`getState` 的原生结果缓存，不额外截图。 |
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

### `cua_guard_release`

紧急释放所有桌面互斥锁、取消看门狗计时器，并对当前 Agent 调用 `ctx.cuaPrograms.release(agent)` 复位卡住的键鼠状态。无参数。注意：`release` 会结束该 Agent 的 `cua_run_code` 保留环境，下一次调用需要重新创建变量；普通空闲看门狗优先使用 `releaseInputs(agent)`，因此不会丢掉 REPL 变量。

### `cua_guard_report`

生成脱敏、自包含的 HTML 审计时间线，返回绝对路径。

```json
{ "date": "2026-12-14", "limit": 500, "open": true }
```

所有 CSS/JS 内联，无外部 CDN；页面包含总步数、拦截数、审批数、看门狗复位数、状态与应用筛选、时间倒序时间线、脱敏参数折叠区和原生截图缩略图。`open` 为 `true` 时调用系统默认程序打开。

## 隐私与零额外截图

- 写入 `~/.dsh/cua-guard/audit-YYYY-MM-DD.jsonl` 前统一脱敏：API Key、Bearer Token、GitHub/Google/AWS/Slack 令牌、URL 凭据与 password/token 字段替换为 `[REDACTED]`；`typeText`/`paste` 默认整段掩码为 `[REDACTED: N chars]`。
- 插件**不会主动截图**。`screenshotRef` 仅从原生 `tools/post-execute` 返回结果中提取已有的图片附件；若 Host 的 `attachments.imageHostPath` 可用则记录本地路径，报告生成时在大小限制内内嵌为 data URI，否则保留 `attachment:<id>` 引用。
- 所有数据仅写入本机 `~/.dsh/cua-guard/`；插件不发起任何网络请求。
- 历史 JSONL 仅保存脱敏后的载荷；生成报告时会再次对载荷进行脱敏和 HTML 转义。
- 关闭/卸载插件后，监听器与工具注册随 Cordis fiber 释放；看门狗计时器与互斥锁在 dispose 中清理。

## 内置 Skill

项目根目录的 `SKILL.md` 通过 DSH 的 `skills.register` 以运行时技能 `cua-guard` 注册（当 profile 挂载了 `skills` 服务时），同时随包分发。它告知模型：

- 遇到 `ERR_DESKTOP_BUSY` / `ERR_DESKTOP_TIMEOUT` 不死循环重试；
- 转账、删除、发送敏感消息前主动说明并等待审批；
- 不绕过硬拒绝、不擅自修改会话白名单；
- 长程桌面任务完成后提示用户可用 `cua_guard_report` 查看审计回放。

## 开发与测试

```bash
npm run typecheck   # TypeScript strict 类型检查
npm run build       # 输出 dist/
npm test            # 构建并运行 Node 原生测试
```

覆盖：策略命中/放行/无头降级/白名单/模式、三级互斥并发与跨会话冲突、卡键按键/鼠标配对与超时复位、脱敏管道、JSONL 读取、自包含 HTML 渲染与截图内嵌、三阶段钩子异常隔离、REPL 变量不被改写、3 个管理工具。

## 已知限制

- 默认分支 A 依赖 DSH `0.3.0-rc.2` 的嵌套 `cua` 调用会经过全局工具管线；若未来版本隔离该路径，可将 `adapter` 设为 `B` 使用 AST 静态兜底。
- Branch B 无法静态解析运行时变量，会标记 `isDynamic`；动态构造的危险文本仍可能绕过文本规则，应优先使用 Branch A 或应用层权限。
- `cua_guard_policy` 的规则命中统计是进程内内存数据，插件重载/DSH 重启后清零；审计账本持久化在 JSONL。
- `cua_guard_release` 为应急复位，会结束对应 Agent 的持久化 `cua_run_code` 环境；普通看门狗复位不会。
- 审计报告中的截图仅在 Host 能提供本地路径且文件不超过 `maxEmbeddedScreenshotBytes` 时内嵌；无法读取的引用会以说明文字呈现。
- 本版本不包含 GUI 页面；历史查看通过 `cua_guard_report` 生成的本地 HTML 文件完成。

## License

MIT © 2026 dsh-cua-guard contributors
