# `dsh-cua-guard` 架构设计方案（v2 源码对齐修正版）

> **适配基准**：`DeepSeek-V4.1-Flash-1214` + `deepseek-harness (DSH) v0.3.0-rc.2`（Cordis 运行时 + 原生 `@deepseek-ai/dsh-cua-bundle`）
> **文档用途**：作为 AI 研发代理（DSH 桌面端）与人类开发者的**权威架构规格书**，直接指导工程实现。

---

## 一、 项目定位与核心价值

`dsh-cua-guard` 是一个零原生依赖、跨 macOS / Windows 的 **DSH Cordis 安全中间件插件**，专为补齐 `DSH 0.3.0` 原生 Computer Use (`cua_run_code` / `cua-mcp`) 的四项真实缺口而设计：

1. **应用内细粒度高危熔断**：弥补官方“应用级一刀切授权”的不足，拦截敏感进程、高危物理快捷键、高危窗口标题（支付/转账/删除）及危险文本输入。
2. **分级桌面互斥仲裁**：解决 `DeepSeek-V4.1-Flash` 并行工具调用与多子代理并发操作桌面时的焦点抢夺问题，同时保留只读观测与后台投递的并发性能。
3. **回合间“卡键/卡鼠标”空闲看门狗**：弥补官方已知局限——当脚本执行 `down` 指令后**正常返回**但模型陷入长思考/卡顿时，自动释放悬空按住的键鼠状态。
4. **零额外开销的可视化审计回放**：基于原生执行流水线与截图附件引用，脱敏落盘 JSONL 账本，一键生成自包含的单页 HTML 审计时间线。

---

## 二、 必须严守的 DSH 0.3.0 底层约束与反模式（AI 开发红线）

> **致开发者 / AI 编码助手：以下 4 条为 DSH `0.3.0-rc.2` 源码级硬约束，实现时绝对禁止违反！**

1. **严禁在 `tools/pre-execute` 中改写参数（`exec.arguments`）**
   * DSH `tools/pre-execute` 设计上**禁止修改工具入参**，仅允许返回决策对象：`{ kind: 'allow' | 'deny' | 'cancel' | 'ask', reason?: string }`。
   * **禁止**尝试通过代码注入、字符串替换或 Proxy 包装去篡改 `cua_run_code` 的 `code` 参数。
2. **严禁给 `cua_run_code` 套 `try/finally` 块级作用域**
   * `cua_run_code` 运行在跨轮次保留状态的持久化 Node REPL 中，包裹 `try { ... }` 会破坏顶层 `const`/`let` 变量持久化并导致后续轮次报 `ReferenceError`。
3. **严禁在 `tools/pre-execute` 阶段持有互斥锁**
   * `pre-execute` 返回 `ask` 后会挂起等待人工审批；若此时已持有锁，将导致全局死锁。
   * **所有互斥锁必须在 `tools/execute`（审批通过后、真正派发前）获取，并在 `finally` 中释放**。
4. **严禁未隔离异常污染非 CUA 工具**
   * 全局注册的 `tools/pre-execute`、`tools/execute`、`tools/post-execute` 监听器会影响 DSH 内所有工具（`read`、`bash` 等）。
   * **铁律**：监听器第一行必须判断工具名，非 CUA 工具立即无条件透传；插件内部所有逻辑必须包裹在 `try/catch` 中，确保插件异常绝不阻塞其他工具运行。

---

## 三、 双分支自适应拦截架构（兼容探针结论）

由于 `cua_run_code` 内部通过 `PtcToolRegistry` 派发底层原子 `cua` 调用，在正式编写业务规则前，架构设计上**原生兼容两种运行态分支**（由初始化探针确认主路径）：

```
┌──────────────────────────────────────────────────────────────────────────────┐
│  DeepSeek Harness (v0.3.0-rc.2 / Cordis ToolExecutionPipeline)               │
│                                                                              │
│  [1. tools/pre-execute] ──► 非 CUA 工具 ──► 立即透传 (零开销)                 │
│           │                                                                  │
│           ▼ (命中 CUA 工具)                                                   │
│  ┌────────────────────────────────────────────────────────────────────────┐  │
│  │  Policy Engine (三层策略门禁)                                           │  │
│  │  • 分支 A (首选)：直接解析嵌套原子调用 `{ method, params }`              │  │
│  │  • 分支 B (兜底)：若私有作用域隔离，则用 TypeScript AST 静态解析 `code`   │  │
│  │  ──► 返回 `allow` / `deny` / `ask` (无头模式 fail-closed 降级为 `deny`)  │  │
│  └──────────────────────────────────┬─────────────────────────────────────┘  │
│                                     ▼ (审批通过)                              │
│  [2. tools/execute] ──► 分级桌面互斥锁 (Tiered Desktop Mutex)                 │
│                         • 只读观测 (listApps/getWindows/getScreenshot): 不锁  │
│                         • 后台消息模式: 按 `windowId` 细粒度加锁              │
│                         • `useSystemInput: true` / `activate`: 全局独占锁     │
│                                     │                                        │
│                                     ▼ (try { await next() } finally { unlock })
│                      Native CUA Provider (macos / windows)                   │
│                                     │                                        │
│                                     ▼                                        │
│  [3. tools/post-execute]                                                     │
│  • Input Watchdog：追踪未配对 `down` 状态，成功返回后空闲超时调 `release`      │
│  • Audit Logger：复用原生截图附件引用 + `typeText` 强制脱敏 ──► JSONL 账本     │
└──────────────────────────────────────────────────────────────────────────────┘
                                      │
                                      ▼
                     `cua_guard_report` ──► 自包含单页 HTML 时间线
```

### 分支判定说明
* **分支 A（原子拦截模式，首选）**：全局 `tools/pre-execute` 能捕获 `cua_run_code` 内部派发的嵌套 `cua` 原子调用（结构化 `{ method, params }`）。规则直接匹配 `method`（如 `pressKey`、`typeText`、`getApp`、`click`）与 `params`，**零正则绕过风险**。
* **分支 B（AST 静态门禁模式，兜底）**：若 `PtcToolRegistry` 隔离了子作用域，全局钩子仅能看到外层 `cua_run_code` / `run_code`。此时自动启用轻量 **TypeScript AST 解析器**（`typescript` Compiler API 或 `acorn`），提取代码中的方法调用节点、字面量参数与组合键，结合 `tools/execute` 会话级互斥锁与事后日志采集完成闭环。

---

## 四、 五大核心模块详细规格

### 模块 1：三层安全策略引擎（`src/policy.ts`）

支持从 `~/.dsh/cua-guard/config.json` 加载用户自定义配置，并与内置默认规则合并。

| 防护层级 | 判定结果 | 默认内置规则示例 | 说明 |
| :--- | :---: | :--- | :--- |
| **Tier 1：硬黑名单** | `deny` | • 进程/应用：`1Password`, `Bitwarden`, `KeePass`, `Keychain Access`, 系统安全设置<br>• 物理快捷键：`Cmd+Q`, `Alt+F4`, `Cmd+Shift+Delete`, `Win+R`, `Win+X` | 绝对拦截，直接返回结构化拒绝原因 |
| **Tier 2：高危语义确认** | `ask` | • 窗口标题正则：`/支付\|收银台\|转账\|Checkout\|Payment\|网银\|生产环境\|Production/i`<br>• 危险输入文本：`rm -rf`, `DROP TABLE`, `git push --force`, `sudo `, `mkfs`<br>• 高危控件/动作：删除仓库、确认付款、注销账号、IM 发送（可选 `confirmBeforeSend`） | 路由至 DSH 原生审批弹窗；**无头/非交互模式（如 `cua-mcp`）下自动 fail-closed 降级为 `deny`** |
| **Tier 3：会话动态放权** | `allow` | 内存态 `Map<sessionId, Set<ruleId>>` | 支持用户通过工具临时信任某条规则，会话结束自动失效 |

* **三种运行模式**：
  * `balanced`（默认）：Tier 1 拦截 + Tier 2 弹窗确认 + 审计落盘。
  * `strict`：所有 `typeText` 与 `useSystemInput: true` 点击均需确认或严格匹配白名单。
  * `audit`：仅记录审计日志与防卡键保护，不阻断任何操作（适合初期调试）。

### 模块 2：分级桌面互斥仲裁器（`src/mutex.ts`）

挂载在 `tools/execute` 中，严格遵循 `try { await next() } finally { release() }`：

1. **Level 0（无锁并行）**：只读观测类方法（`listApps`、`getWindows`、`getAccessibilityTree`、`getScreenshot`）直接放行，完全保留 V4.1-Flash 的并行信息收集速度。
2. **Level 1（窗口级细粒度锁）**：不涉及系统焦点切换的后台投递操作，按 `windowId`（或 `appId`）加锁，允许同时操作不同窗口。
3. **Level 2（全局桌面独占锁）**：涉及 `useSystemInput: true`、`activate` 或无法识别目标窗口的外层 `cua_run_code` 调用，获取全局互斥锁：
   * **同会话并行调用**：进入 FIFO 队列自动串行化（默认排队超时 `30s`）。
   * **跨会话冲突**：立即快速失败，返回 `ERR_DESKTOP_BUSY`（附当前持有者信息），防止后台静默会话抢夺前台焦点。

### 模块 3：回合间“卡键/卡鼠标”空闲看门狗（`src/watchdog.ts`）

* **职责边界**：不重复实现单次超时中断与崩溃释放（DSH 原生已内置）。**专注解决“脚本正常返回后残留 `down` 状态且模型空闲卡顿”的唯一缺口**。
* **实现逻辑**：
  1. 在 `tools/post-execute` 中追踪按键/鼠标的按下与抬起配对（`sendKeyEvent(..., 'down'/'up')`、`toggleMouse(..., 'down'/'up')`），按 `sessionId` 维护 `heldInputs: Set<string>`。
  2. 当一次调用**正常返回**且 `heldInputs.size > 0` 时，启动一个可配置的空闲倒计时（默认 `15000ms`）。
  3. 若在倒计时结束前，同一会话发起了新的 CUA 调用，立即取消倒计时。
  4. 若倒计时触发，自动调用 DSH 原生释放接口（如 `ctx.cuaPrograms.release`）安全重置悬空键鼠状态，清空 `heldInputs`，并向审计账本写入一条 `WATCHDOG_AUTO_RELEASE` 事件。

### 模块 4：脱敏审计账本与单页 HTML 回放（`src/audit.ts` & `src/report.ts`）

* **零额外截图开销**：严禁在插件内主动额外触发系统截图。在 `tools/post-execute` 中，若原生返回结果包含持久化截图附件引用（attachment reference），直接记录其路径。
* **强制隐私脱敏管道（Redaction）**：
  * 写入 `~/.dsh/cua-guard/audit-YYYY-MM-DD.jsonl` 前，自动对 `typeText` 参数及代码中的疑似凭证（API Key、Bearer Token、密码字段）替换为 `[REDACTED]`。
  * 提供配置项 `redactAllTypedText: boolean`（默认 `true`，仅保留输入字符长度如 `[REDACTED: 12 chars]`，防止明文留存聊天或隐私内容）。
* **单条 JSONL 数据结构**：
  ```ts
  export interface AuditRecord {
    timestamp: string;          // ISO 8601
    sessionId: string;
    agentId?: string;
    toolName: string;           // 'cua' | 'cua_run_code' | 'run_code'
    method?: string;            // 原子方法名 (分支 A) 或 AST 提取摘要 (分支 B)
    targetApp?: string;
    windowTitle?: string;
    decision: 'ALLOWED' | 'BLOCKED' | 'ASK_REQUIRED' | 'WATCHDOG_RELEASE';
    ruleId?: string;
    reason?: string;
    sanitizedPayload: string;   // 脱敏后的参数或代码摘要
    screenshotRef?: string;     // 复用的原生截图附件路径（可选）
    durationMs?: number;
  }
  ```
* **自包含 HTML 报告（`src/report.ts`）**：
  * 零外部 CDN 依赖（内联精简 CSS + 原生 JS），读取 JSONL 生成 `~/.dsh/cua-guard/audit-report.html`。
  * 包含：顶部统计卡片（总步数 / 拦截数 / 审批数 / 看门狗触发数）、按状态与应用筛选栏、时间倒序操作时间线（红/黄/绿状态徽章 + 脱敏参数折叠框）。

### 模块 5：管理工具与内置 Skill（`src/index.ts` & `SKILL.md`）

通过 `@deepseek-ai/dsh-tools` 注册 3 个极简工具：

1. `cua_guard_policy`：查看当前防护模式、命中统计，或动态切换 `strict` / `balanced` / `audit` 模式及管理会话级临时放权。
2. `cua_guard_release`：紧急释放所有桌面互斥锁，并主动触发一次悬空键鼠状态复位。
3. `cua_guard_report`：生成最新的自包含 `audit-report.html`，返回本地文件路径并支持可选参数自动打开。

---

## 五、 工程目录与 `package.json` 规范

```
dsh-cua-guard/
├── package.json          # engines.dsh: ">=0.3.0-rc.1", keywords 含 "dsh-plugin"
├── tsconfig.json         # ES2022 / NodeNext / strict: true
├── SKILL.md              # 告知模型安全边界与 ERR_DESKTOP_BUSY 退避规范
├── README.md
└── src/
    ├── index.ts          # Cordis 插件入口、异常隔离包装、钩子挂载与工具注册
    ├── types.ts          # 配置、策略判定、审计记录、锁状态类型定义
    ├── probe.ts          # 轻量运行时路径识别（自动适配分支 A 原子调用 / 分支 B AST）
    ├── policy.ts         # 三层策略引擎 + AST 静态分析兜底
    ├── mutex.ts          # 分级桌面互斥仲裁器 (Level 0 / 1 / 2)
    ├── watchdog.ts       # 回合间未配对 down 状态空闲看门狗
    ├── audit.ts          # 强制脱敏管道 + JSONL 异步追加落盘
    └── report.ts         # 零外部依赖自包含 HTML 审计时间线生成器
```