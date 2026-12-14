# `dsh-cua-guard` 顺序执行指导手册（v2 修正版）

> **前置依赖**：严格遵循 `dsh-cua-guard-design.md`（v2 修正版）
> **适用对象**：开发者或 AI Coding Agent（如 DSH 桌面端 + DeepSeek 模型）
> **执行铁律**：
> 1. 严禁在 `tools/pre-execute` 中改写 `exec.arguments` 或注入代码。
> 2. 严禁包裹破坏 `cua_run_code` 的持久化 REPL 顶层作用域。
> 3. 严禁在 `tools/pre-execute` 中持有互斥锁（锁必须严格放在 `tools/execute`）。
> 4. 所有全局钩子第一行必须过滤非目标工具，并用 `try/catch` 做好异常隔离。

---

## 阶段一：工程初始化与环境准备

本阶段目标是搭建符合 DeepSeek Harness (`v0.3.0-rc.2`) Cordis 插件规范的工程骨架与测试环境。

* [ ] **Step 1.1：初始化代码仓库与目录结构**
  创建标准项目目录：
  ```
  dsh-cua-guard/
  ├── package.json
  ├── tsconfig.json
  ├── SKILL.md
  ├── README.md
  ├── src/
  │   ├── index.ts          # Cordis 插件入口、三阶段钩子挂载与管理工具注册
  │   ├── types.ts          # 统一事件模型 CuaActionEvent、策略与锁类型定义
  │   ├── adapter.ts        # 分支 A（原子调用）/ 分支 B（TS AST）事件适配器
  │   ├── policy.ts         # 三层安全策略引擎（含无头模式 fail-closed）
  │   ├── mutex.ts          # 三级桌面互斥仲裁器（只读/窗口级/全局级）
  │   ├── watchdog.ts       # 闲置卡键追踪与复位看门狗
  │   ├── audit.ts          # 敏感信息脱敏管道与 JSONL 账本写入
  │   └── report.ts         # 零依赖自包含 HTML 审计时间线生成器
  └── tests/                # 核心模块独立单元测试
  ```
* [ ] **Step 1.2：配置 `package.json` 与版本兼容声明**
  * 初始化 npm 项目，配置 `name: "dsh-cua-guard"`、`version: "0.1.0"`、`main`/`exports` 以及脚本（`build`、`dev`、`test`）。
  * 声明 `peerDependencies`：`@deepseek-ai/cordis`、`@deepseek-ai/dsh-tools`。
  * **关键配置**：在 `engines` 中明确声明 `"dsh": ">=0.3.0-rc.1"`。
  * 配置 `keywords`：`["dsh-plugin", "deepseek-harness", "computer-use", "ai-safety"]`。
* [ ] **Step 1.3：配置 TypeScript 与单元测试环境**
  * 配置 `tsconfig.json`（目标 ES2022 / NodeNext，开启严格类型检查，输出目录指向 `dist/`）。
  * 引入轻量测试框架（如 Node 原生 `node:test` 或 `vitest`），运行一次空构建与空测试，确认链路通畅。

---

## 阶段二：DSH 0.3.0 底层可见性探针验证（架构分支决策）

在编写业务逻辑前，必须先确认当前 DSH 运行时的钩子可见性，以决定 `adapter.ts` 采用分支 A 还是分支 B。

* [ ] **Step 2.1：编写最小探针插件**
  * 在 `src/index.ts` 中临时注册极简监听器，监听 `tools/pre-execute` 与 `tools/execute`，仅打印 `exec.name`、`exec.id` 与 `exec.arguments` 摘要，不阻断任何调用。
* [ ] **Step 2.2：在 DSH 0.3.0-rc.2 中实测并定型分支**
  * 构建并挂载探针插件，让模型执行一次最简单的 `cua_run_code`（如调用 `await cua.listApps()`）。
  * 观察控制台输出并确定后续实现路径：
    * **分支 A（首选）**：若日志中捕获到了嵌套派发的底层原子 `cua` 调用（含 `{ method, params }`）→ 后续适配器直接解析结构化原子参数。
    * **分支 B（降级兜底）**：若仅捕获到外层 `cua_run_code({ code })` → 引入轻量 TypeScript AST 解析器（`typescript` Compiler API 或 `acorn`）提取调用节点，并在 `post-execute` 结合 Session 日志中的 `tool/ptc-dispatch` 事件补全审计。
* [ ] **Step 2.3：清理临时探针日志**，保留最终确定的分支标识。

---

## 阶段三：统一事件模型与输入适配器

本阶段目标是将底层工具入参标准化，使后续所有核心模块与具体分支解耦。

* [ ] **Step 3.1：定义核心类型 (`src/types.ts`)**
  * 定义统一内部结构 `CuaActionEvent`：包含 `sessionId`、`agentId`、`toolName`、`method`（如 `getApp`、`click`、`typeText`、`pressKey`、`sendKeyEvent`、`toggleMouse`、`getScreenshot` 等）、`targetApp`、`windowId`、`windowTitle`、`useSystemInput`、`params`、`rawCode`。
  * 定义策略配置类型 `GuardConfig`、决策结果类型 `PolicyDecision`（`ALLOW` / `ASK` / `DENY`）、锁级别枚举 `LockLevel`（`NONE` / `WINDOW` / `GLOBAL`）及审计记录类型 `AuditRecord`。
* [ ] **Step 3.2：实现输入适配器 (`src/adapter.ts`)**
  * 实现 `isTargetCuaTool(toolName, args)`：快速判断当前工具是否为 CUA 相关调用（非目标工具立即返回 `false`）。
  * 根据阶段二的探针结果实现 `extractCuaEvents(toolName, args, context)`：
    * **分支 A 实现**：直接将 `{ method, params }` 映射为单条 `CuaActionEvent`。
    * **分支 B 实现**：通过 AST 遍历 `code` 中的 `CallExpression`（如 `getApp`、`pressKey`、`typeText`、`click`、`sendKeyEvent`、`toggleMouse`），提取静态字面量参数并转换为 `CuaActionEvent[]`；遇到无法静态解析的动态变量时标记为 `isDynamic: true`。

---

## 阶段四：核心解耦模块开发与单元测试

本阶段所有模块均不直接依赖 Cordis 运行时，开发完即刻通过单元测试验证。

* [ ] **Step 4.1：实现三层安全策略引擎 (`src/policy.ts`)**
  * 实现配置文件加载器：读取 `~/.dsh/cua-guard/config.json`，不存在时使用内置默认配置（`mode: 'balanced'`、`headlessAskFallback: 'deny'`、`redactTypeText: true`）。
  * 实现三层判定逻辑 `evaluate(event, context)`：
    * **Tier 1（`DENY`）**：匹配敏感进程/应用黑名单（1Password、Bitwarden、KeePass、Keychain Access、系统安全设置、网银客户端）及高危快捷键（`Cmd+Q`、`Alt+F4`、`Cmd+Shift+Delete`、`Win+R`、`Win+X`）。
    * **Tier 2（`ASK`）**：匹配高危窗口标题（支付/收银台/转账/网银/生产环境）、高危输入文本（`rm -rf`、`DROP TABLE`、`git push --force`、`sudo `、`mkfs`）及高危交互语义（确认转账/确认付款/删除仓库/永久删除/注销账号）。
    * **无头降级**：若当前为非交互/无头环境（如 `cua-mcp`）且判定为 `ASK`，按 `headlessAskFallback` 降级为 `DENY`。
    * **Tier 3（会话白名单）**：检查内存态 `sessionAllowlist`，若用户已在当前会话放行对应 `ruleId`，则转为 `ALLOW`。
* [ ] **Step 4.2：实现三级桌面互斥仲裁器 (`src/mutex.ts`)**
  * 实现锁级别推导函数 `resolveLockLevel(events)`：
    * 仅含只读观测（`listApps`、`getWindows`、`getAccessibilityTree`、`getScreenshot`）→ `LockLevel.NONE`。
    * 含后台目标窗口操作且无 `useSystemInput: true` / `activate` → `LockLevel.WINDOW`（按 `windowId` 细粒度加锁）。
    * 含 `useSystemInput: true`、`activate` 或无明确 `windowId` 的物理输入 → `LockLevel.GLOBAL`。
  * 实现 `acquire(level, key, sessionId, timeoutMs)` 与 `release(ticket)`：
    * 同会话并发进入 FIFO 队列排队；跨会话抢占全局锁立即返回 `ERR_DESKTOP_BUSY`。
  * 实现 `forceReleaseAll()` 供紧急复位工具调用。
* [ ] **Step 4.3：实现闲置卡键复位看门狗 (`src/watchdog.ts`)**
  * 维护每个 `sessionId` 的按键/鼠标按下集合 `heldInputs`（追踪 `sendKeyEvent`、`toggleMouse` 的 `down` 与 `up` 配对）。
  * 提供 `onCallStart(sessionId)`：收到新调用时取消该会话已挂起的空闲计时器。
  * 提供 `onCallSuccess(sessionId, events, releaseCallback)`：更新 `heldInputs`；若集合非空，启动空闲计时器（默认 `15000ms`），到期触发 `releaseCallback`（调用 `ctx.cuaPrograms.release`）并清空集合。
  * 提供 `clear(sessionId)`：用于手动释放或会话销毁时清理计时器。
* [ ] **Step 4.4：实现脱敏审计账本 (`src/audit.ts`)**
  * 实现脱敏管道 `sanitize(data, config)`：正则遮蔽 API Key、Bearer Token、密码字段为 `[REDACTED]`；按配置对 `typeText` 参数做掩码截断。
  * 实现原生截图引用提取：从 `tools/post-execute` 结果中提取 Host 端持久化的截图附件路径（**严禁主动发起额外截图**）。
  * 实现异步追加写入 `~/.dsh/cua-guard/audit-YYYY-MM-DD.jsonl`，自动创建缺失目录。
* [ ] **Step 4.5：实现零依赖 HTML 报告生成器 (`src/report.ts`)**
  * 读取指定日期或最近 N 条 JSONL 记录，生成单文件自包含 `audit-report.html`（所有 CSS/JS 内联，零外部 CDN）。
  * 页面包含：顶部统计卡片（总步数/拦截数/审批数/看门狗复位数）、状态与应用筛选栏、时间线列表（红/黄/绿状态徽章、脱敏参数折叠区、原生截图缩略图展示）。
* [ ] **Step 4.6：编写并运行核心模块单元测试 (`tests/`)**
  * 覆盖策略命中/放行/无头降级、三级锁并发与跨会话冲突、卡键配对与超时触发、敏感词脱敏、HTML 报告渲染。确保所有用例 100% 通过。

---

## 阶段五：DSH Cordis 插件集成与生命周期挂载

本阶段将核心模块接入 DSH `0.3.0-rc.2` 生命周期，严格遵守异常隔离与钩子分工。

* [ ] **Step 5.1：挂载三阶段生命周期钩子 (`src/index.ts`)**
  * 导出插件 `name: 'dsh-cua-guard'` 与 `apply(ctx)`，在 `ctx.on('dispose')` 时清理所有看门狗计时器与锁资源。
  * **挂载 `tools/pre-execute`（纯策略门禁）**：
    * 第一行调用 `isTargetCuaTool`，非 CUA 工具直接 `return`。
    * 包裹 `try/catch`，异常时记录警告并放行，绝不阻塞主链路。
    * 调用 `adapter` 提取事件并经 `policy.evaluate` 判定：命中 `DENY` 返回 `{ kind: 'deny', reason }`；命中 `ASK` 返回 `{ kind: 'ask', reason }`；否则放行。**绝不在此处加锁或改写参数**。
  * **挂载 `tools/execute`（分级互斥仲裁）**：
    * 非 CUA 工具直接透传 `return next()`。
    * 计算锁级别，获取对应锁票据 `ticket`；在 `try { return await next() } finally { mutex.release(ticket) }` 中确保锁必定释放。
    * 调用 `watchdog.onCallStart(sessionId)`。
  * **挂载 `tools/post-execute`（看门狗与审计）**：
    * 非 CUA 工具直接 `return`，全流程包裹 `try/catch` 防止影响工具返回值。
    * 若调用成功返回，更新 `watchdog.onCallSuccess`（绑定 `ctx.cuaPrograms?.release` 回调）。
    * 提取原生截图引用，异步调用 `audit.append` 写入脱敏 JSONL 日志。
* [ ] **Step 5.2：注册 3 个极简管理工具**
  通过 `@deepseek-ai/dsh-tools` 注册：
  1. `cua_guard_policy`：查看当前模式与规则统计，支持动态切换 `strict` / `balanced` / `audit` 或在当前会话内临时放行指定 `ruleId`。
  2. `cua_guard_release`：紧急释放所有桌面互斥锁，并主动调用 `ctx.cuaPrograms?.release` 复位所有卡住的键鼠状态。
  3. `cua_guard_report`：生成 `audit-report.html` 并返回本地绝对路径（支持可选参数自动打开）。
* [ ] **Step 5.3：编写内置 `SKILL.md`**
  * 告知模型协作规范：遇到 `ERR_DESKTOP_BUSY` 时勿死循环重试；涉及转账、删除、发送敏感消息前主动向用户说明；长程桌面任务完成后可提示用户调用 `cua_guard_report` 查看审计回放。

---

## 阶段六：真实环境联调与 6 项核心验收测试

本阶段在真实 `dsh v0.3.0-rc.2` 环境中验证全链路稳定性与安全能力。

* [ ] **Step 6.1：本地构建与挂载**
  * 执行 `npm run build`，将插件挂载至 `dsh v0.3.0-rc.2` 启动，确认无加载报错。
* [ ] **Step 6.2：执行 6 项核心验收用例**
  1. **常规放行与 REPL 持久性验证**：让模型分两轮执行 `cua_run_code`（第一轮定义 `const apps = await cua.listApps()`，第二轮直接读取 `apps.length`）。验收标准：**第二轮变量完好无 `ReferenceError`，审计日志正常记录**。
  2. **高危拦截与审批验证**：测试打开黑名单应用或发送 `Cmd+Q` / `Alt+F4`（验收：**直接 `DENY` 阻断**）；测试在终端输入 `rm -rf` 或在含“支付/删除”标题页面操作（验收：**弹出 DSH 审批确认卡片，拒绝即中止，同意则继续**）。
  3. **分级互斥锁验证**：同会话并行发出只读观测（验收：**并发无阻塞**）；跨会话同时发起 `useSystemInput: true` 前台操作（验收：**后者立即收到 `ERR_DESKTOP_BUSY`，不抢前台鼠标**）。
  4. **闲置卡键复位验证**：执行一段仅触发 `sendKeyEvent('shift', 'down')` 后正常返回的脚本，保持空闲等待计时器到期。验收标准：**看门狗自动触发 `release` 复位按键，并写入 `WATCHDOG_RELEASED` 日志**。
  5. **审计报告与脱敏验证**：输入模拟 Token 后调用 `cua_guard_report`。验收标准：**生成的单页 HTML 离线渲染正常，筛选与缩略图完好，Token 已被替换为 `[REDACTED]`**。
  6. **非 CUA 工具异常隔离验证**：正常使用 `read`、`bash`、`web_search` 等基础工具。验收标准：**零延迟、零报错、完全不受护栏插件影响**。

---

## 阶段七：文档包装、演示录制与社区发布

* [ ] **Step 7.1：录制核心演示 GIF**
  * 前半段：展示模型尝试在已授权应用中执行高危操作（如高危命令/敏感页点击），被 `dsh-cua-guard` 即时拦截或拉起确认卡片。
  * 后半段：展示打开零依赖 `audit-report.html` 审计时间线，清晰呈现红/黄/绿状态徽章、脱敏代码与关联截图。
* [ ] **Step 7.2：编写 `README.md`**
  * 包含：一句话价值主张、演示 GIF、与官方 `0.3.0` 内置审批的互补对比表、安装与配置说明、3 个管理工具说明、隐私脱敏声明。
* [ ] **Step 7.3：推送 GitHub 与社区首发**
  * 推送代码并打上 `v0.1.0` Release Tag。
  * 为仓库添加 GitHub Topics：`dsh-plugin`、`deepseek-harness`、`computer-use`、`ai-safety`。
  * 前往 `deepseek-ai/deepseek-harness` 仓库 Discussions → **`Show Your Plugins!`** 发帖展示，附上演示 GIF 与仓库链接。