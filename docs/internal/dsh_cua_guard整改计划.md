# `dsh-cua-guard` 全面整改与演示重构计划（v0.1.0 → v0.2.0）

> **编制日期**：2026-12-14  
> **适用仓库**：`yang-yizhe/dsh-cua-guard`（基准版本 `0.1.0`，适配 DeepSeek Harness `0.3.0-rc.2`）  
> **计划目标**：在保持现有三阶段钩子分工、零额外截图、REPL 顶层作用域无损等核心设计原则不变的前提下，彻底修复代码审查中发现的安全绕过点、并发边界缺陷与仓库隐私泄露问题，轻量化生产依赖，并将演示素材重构为高冲击力的「同任务 Before / After」真实对比。

---

## 总览与优先级路线图

| 阶段 | 优先级 | 核心目标 | 涉及主要文件 | 预计工作量 |
| :--- | :---: | :--- | :--- | :--- |
| **Phase 1** | **P0** | 仓库隐私清理与安全策略加固（防自关护栏、防拆招快捷键、防 PID 绕过、窗口标题关联、`setValue` 脱敏） | `src/index.ts`, `src/policy.ts`, `src/audit.ts`, `src/types.ts`, `docs/acceptance/*` | 半天 |
| **Phase 2** | **P0** | 并发互斥边界修复与代码清理（跨会话快失败防短路、死代码/冗余代码清理） | `src/mutex.ts`, `src/adapter.ts`, `tests/*.test.mjs` | 2 小时 |
| **Phase 3** | **P1** | 生产依赖减重、文档边界对齐与目录规范化 | `package.json`, `src/adapter.ts`, `README.md`, `SKILL.md`, `docs/` | 2 小时 |
| **Phase 4** | **P2** | 演示体系重构：搭建安全靶场 + 录制 3 套 Before / After 实景对比 + README 首屏改版 | `scripts/demo/*`, `assets/*`, `README.md` | 半天 |
| **Phase 5** | **P2** | 全量回归测试、真实 DSH 桌面验收与 `v0.2.0` 发布自检 | `tests/*`, `docs/ACCEPTANCE.md`, GitHub Release | 2–3 小时 |

---

## Phase 1（P0）：仓库隐私清理与安全策略加固

### 1.1 清理公开仓库验收产物中的隐私泄露

- **问题定位**：
  - `docs/acceptance/live-audit-2026-12-14.jsonl` 第 61–75 行 `reason` 字段中残留真实 session UUID（已从整改后的文件中移除），与 `docs/ACCEPTANCE.md` 中“sessionId 已匿名化”的声明不一致。
  - 同一文件末尾 `screenshotRef` 字段及 `docs/acceptance/live-audit-report.html` 的 `alt` 属性中暴露了本机用户主目录路径（已从整改后的文件中移除）。
- **修改方案**：
  1. 在 `src/audit.ts` 新增路径匿名化辅助函数 `redactUserHomePath(value: string): string`（将 `os.homedir()` 前缀统一替换为 `~`），在落盘 `screenshotRef` 与渲染报告 `alt` 属性时使用 `~` 形式路径（`expandUserPath` 已原生支持 `~/` 展开，不影响本地内嵌截图读取）。
  2. 清理 `docs/acceptance/live-audit-2026-12-14.jsonl`：
     - 将所有 `reason` 内的真实 UUID 替换为 `session-subagent`。
     - 将 `screenshotRef` 中的本机用户主目录前缀替换为 `~/`。
  3. 用清理后的 JSONL 重新生成 `docs/acceptance/live-audit-report.html`（或确保其中不含用户名和真实 UUID）。
- **验收标准**：全局 `grep` 仓库内 `docs/` 与 `assets/`，命中真实用户名（公开仓库链接 `yang-yizhe` 除外）和原始 session UUID 的次数均为 `0`。

---

### 1.2 封堵 `cua_guard_policy` 自我解除护栏风险（防 Prompt Injection 提权）

- **问题定位**：
  - `src/index.ts` 中 `cua_guard_policy` 允许模型无审批直接调用 `set_mode`（切至 `audit` 模式）或 `allow_rule`。
  - `src/policy.ts` 的 `finish()` 在 `audit` 模式下会将包括 Tier 1 硬黑名单（`1Password`、`Cmd+Q`）在内的所有 `DENY` / `ASK` 改写为 `ALLOW`。
  - 仅靠 `SKILL.md` 提示词约束无法抵御网页/文档中的间接提示词注入。
- **修改方案**：
  1. 在 `src/index.ts` 的 `tools/pre-execute` 钩子中，除 CUA 工具外额外精准识别 `exec.name === 'cua_guard_policy'`：
     - 当 `action` 为 `'status'`（或省略）时，直接透传 `next()`。
     - 当 `action` 为写操作（`'set_mode'`、`'allow_rule'`、`'revoke_rule'`、`'reset_session'`）时：
       - **交互模式**：强制返回 `{ kind: 'ask', reason, displayReason }`，通过 DSH 原生审批卡片要求人类显式确认（若切向 `audit` 模式，文案明确警示“将暂停所有拦截与审批，包括敏感应用与高危快捷键”）。
       - **无头模式**：按 `config.headlessAskFallback` 处理（默认 `deny`，fail-closed）。
  2. 在 `src/policy.ts` 中为 `GuardConfig` 新增配置项 `auditModeKeepsHardDeny: boolean`（默认 `false` 保持向后兼容，或默认 `true` 让 `audit` 模式仍守住 Tier 1 硬底线；建议在实现前确认默认取舍，并在 `README.md` 与 `cua_guard_policy` 状态输出中清晰展示）。
  3. 对 `cua_guard_policy` 的写操作变更结果同样追加一条审计记录（`toolName: 'cua_guard_policy'`），确保“谁在何时放宽了策略”可追溯。
- **验收标准**：
  - 单元测试与集成测试验证：`cua_guard_policy({ action: 'status' })` 直接 `allow`；`set_mode: 'audit'` 与 `allow_rule` 在交互模式返回 `kind: 'ask'`，在无头模式返回 `kind: 'deny'`。

---

### 1.3 修复 `sendKeyEvent` 拆招绕过快捷键黑名单

- **问题定位**：
  - `src/policy.ts` 的 `eventShortcut()` 仅读取单次调用的 `event.params.modifiers`。
  - 模型若先调用 `sendKeyEvent('command', 'down')`，再调用 `pressKey('q')` 或 `sendKeyEvent('q', 'down')`，第二次调用的 `modifiers` 为空，会直接绕过 `Cmd+Q` 等 Tier 1 硬黑名单。
- **修改方案**：
  1. 在 `src/types.ts` 的 `PolicyContext` 中新增 `heldModifiers?: readonly string[]`。
  2. 在 `src/watchdog.ts` 新增只读方法 `getHeldModifiers(sessionId: string): string[]`，从 `held.get(sessionId)` 中提取当前仍处于 `down` 状态的修饰键（`command`/`cmd`/`meta`、`alt`/`option`、`control`/`ctrl`、`shift`、`win`/`super`）。
  3. 在 `src/index.ts` 的 `preExecute` 中，构造 `policyContext` 时传入 `heldModifiers: watchdog.getHeldModifiers(sessionId)`。
  4. 在 `src/policy.ts` 的 `eventShortcut(event, heldModifiers)` 中：
     - 仅在 `pressKey` 或 `sendKeyEvent`（且 `direction !== 'up'`，避免拦截合法的按键释放！）时，将 `event.params.modifiers` 与 `heldModifiers` 合并、规范化并去重后比对 `this.shortcuts`。
     - 特别注意：若用户/模型先按下了 `q` 再释放 `command`（`direction: 'up'`），绝不能拦截 `up` 释放动作，否则会人为造成卡键。
- **验收标准**：
  - 新增测试用例：先 `sendKeyEvent('command', 'down')` 后 `pressKey('q')` → `DENY [dangerous-shortcut]`；先 `sendKeyEvent('command', 'down')` 后 `sendKeyEvent('q', 'down')` → `DENY [dangerous-shortcut]`；`sendKeyEvent('command', 'up')` → `ALLOW`。

---

### 1.4 修复敏感应用黑名单被 PID / Bundle ID 绕过

- **问题定位**：
  - macOS 下模型常先调用 `listApps()`，随后直接传数字 PID（如 `cua.getApp('82131')`）或 Bundle ID（如 `com.apple.keychainaccess`、`com.1password.1password`）。
  - 当前 `DEFAULT_SENSITIVE_APPS` 仅包含显示名称（如 `'Keychain Access'`、`'System Settings'`），`getApp` 阶段无法通过纯 PID 或无空格 Bundle ID 命中黑名单，导致原生应用授权甚至后台拉起先行触发。
- **修改方案**：
  1. 在 `src/policy.ts` 扩充 `DEFAULT_SENSITIVE_APPS`，补全主流 macOS / Windows 安全与系统设置 Bundle ID 及常见进程名片段：
     - `com.1password`, `com.agilebits.onepassword`, `com.bitwarden`, `org.keepassxc`, `com.apple.keychainaccess`, `com.apple.systempreferences`, `com.apple.systemsettings`, `com.apple.Passwords`。
  2. 在 `src/index.ts` 的 `SessionCache` 中新增 `knownApps: Map<string, { displayName?: string; id?: string; identity?: string }>`：
     - 在 `updateSessionCache` 中监听 `listApps`、`findApps` 和 `getState`（顶层 `apps` 数组）的成功返回，将每个条目的 `String(row.pid)`、`row.id`、`row.identity` 均索引到其 `{ displayName, id, identity }`。
  3. 在 `enrichEvents` 中，当 `method === 'getApp'` 且存在 `params.selector` 时，若能在 `cache.knownApps` 中查到匹配记录，将其 `displayName`、`id`、`identity` 拼接或填充到 `targetApp`（保留原始 selector 语义），使 `PolicyEngine` 在 `pre-execute` 阶段即可基于完整应用名与 Bundle ID 实施硬拒绝。
- **验收标准**：
  - 新增集成测试：模拟 `listApps` 返回 `{ pid: 9999, id: 'com.1password.1password', displayName: '1Password' }`，随后模型调用 `cua.getApp('9999')` → 在 `pre-execute` 即刻返回 `DENY [sensitive-app]`。

---

### 1.5 修复 app 级调用缺失 `windowTitle` 与标题缓存滞后

- **问题定位**：
  - macOS 的 `typeText`、`paste`、`pressKey` 属于 app 级调用，参数只有 `appHandle`，没有 `windowId`。
  - `src/index.ts` 的 `enrichEvents` 仅在 `event.windowId` 存在时才查询 `cache.windows`，导致在已打开「支付/收银台/生产环境」窗口的应用里执行 `app.typeText` 或 `app.pressKey('Enter')` 时，`windowTitle` 为空，`high-risk-window-title` 规则漏判。
- **修改方案**：
  1. 在 `SessionCache` 中增加 `appWindows: Map<string, Set<string>>`（映射 `appHandle` → 该应用已知窗口 ID 集合）及 `appLastWindow: Map<string, string>`（记录该应用最近操作/读取过的窗口 ID）。
  2. 在 `updateSessionCache` 中：
     - `listWindows` 成功返回时，按 `events[0].params.appHandle` 更新 `appWindows`（替换该 app 的最新窗口列表，避免已关闭的旧高危窗口标题长期残留造成误报），并记录可见/首位窗口。
     - 任何带 `windowId` 的调用（如 `getState`、`click`、`screenshot`）成功时，刷新该 `appHandle` 的 `appLastWindow`。
  3. 在 `enrichEvents` 中，若事件没有 `windowId` 但有 `appHandle`：
     - 优先取 `appLastWindow` 对应的窗口标题；若无最近操作窗口，且该应用当前仅有一个已知窗口，则取该唯一窗口标题；若存在多个窗口，可检查其中是否有在屏窗口或取拼接标题（需加单测防止无关窗口误报）。
- **验收标准**：
  - 新增集成测试：`listWindows` 返回标题为 `订单支付 - 收银台` 的窗口后，直接执行不带 `windowId` 的 `app.typeText('123456')` → 触发 `ASK [high-risk-window-title]`；随后 `listWindows` 返回普通标题 `首页` → 缓存刷新，不再误报。

---

### 1.6 补齐 `setValue` 脱敏与严格模式覆盖，清理死代码

- **问题定位**：
  - `src/audit.ts` 的 `sanitize()` 仅对 `typeText` / `paste` / `selectText` 的 `text` 字段做 `[REDACTED: N chars]` 掩码，漏掉了同样用于写入输入框文本的 `setValue(elementId, value)`。
  - `src/audit.ts` 中的 `sanitizeText(text, config)` 未被任何地方调用且 `config` 参数未使用。
- **修改方案**：
  1. 在 `src/audit.ts` 的 `sanitize()` 中，新增对 `key === 'value' && typeof item === 'string' && nextMethod === 'setValue'` 的长度掩码处理（与 `typeText` 共享 `redactAllTypedText` 开关）。
  2. 在 `src/policy.ts` 的 `strict` 模式规则中，将 `event.method === 'setValue'` 纳入 `RULE_IDS.strictTypeText` 判定。
  3. 移除未使用的 `sanitizeText`（或如保留为公开导出则修复其行为并补充单测；经查 `src/index.ts` 未重导出 `sanitizeText`，直接移除即可保持 API 精简）。
- **验收标准**：
  - 新增单测：`sanitize({ method: 'setValue', params: { elementId: 'e1', value: 'my-secret-input' } }, config)` 输出 `[REDACTED: 15 chars]`；`strict` 模式下 `setValue` 返回 `ASK [strict-type-text]`。

---

## Phase 2（P0）：并发互斥边界修复与代码清理

### 2.1 修复 `DesktopMutex.acquire()` 跨会话快失败被 `hasPending` 短路

- **问题定位**：
  - `src/mutex.ts` 第 137–150 行：当前先判断 `const hasPending = this.waiters.some(w => w.sessionId === sessionId)` 并直接 `enqueue()`，之后才检查 `conflictingHolders`。
  - 缺陷 1：若会话 A 正在等待 `window:w1`，此时会话 A 又请求被会话 B 持有的 `window:w2`，会跳过跨会话 `ERR_DESKTOP_BUSY` 快失败检查，导致会话 A 干等 30 秒超时。
  - 缺陷 2：若会话 A 正在等待 `window:w1`，此时会话 A 发起不冲突的 `window:w2`，也会被无谓阻塞排队。
- **修改方案**：
  1. 在 `DesktopMutex.acquire()` 中调整校验顺序：
     - 第一步：计算 `holders = this.conflictingHolders(level, normalizedKey)`；若存在 `holder.sessionId !== sessionId`，**无论本会话是否有其他 waiter，立即抛出 `ERR_DESKTOP_BUSY`**。
     - 第二步：检查是否存在**与当前请求冲突的**同会话 `waiters`（例如同会话已有 `GLOBAL` waiter，或当前请求为 `GLOBAL`，或同 key 的 `WINDOW` waiter）。
     - 第三步：若既无冲突 holder 也无冲突的同会话 waiter，直接 `install(ticket)` 返回；否则调用 `enqueue()` 进入 FIFO 队列。
  2. 同步优化 `drain()` 中的 `earlierSameSession` 判定，使其按“同会话且与当前 waiter 冲突”的粒度放行，提升同会话多窗口并发吞吐。
- **验收标准**：
  - 在 `tests/mutex.test.mjs` 新增两个用例：
    1. 会话 A 排队等 `w1` 时再去请求被会话 B 持有的 `w2` → 立即 reject `ERR_DESKTOP_BUSY`（不超时）。
    2. 会话 A 排队等 `w1` 时再去请求空闲的 `w2` → 立即获取成功，不阻塞。

### 2.2 清理冗余代码

- **问题定位**：`src/adapter.ts` 第 449–452 行：
  ```ts
  return events.map(event => ({
    ...event,
    toolName: toolName === 'cua_run_code' || toolName === 'run_code' ? event.toolName : event.toolName,
  }))
  ```
  三元表达式两侧完全相同，属于无效代码。
- **修改方案**：直接返回 `events`（并保留外层 `toolName` 归属在 `index.ts` 的 `auditRecord` 阶段统一处理，行为与现有测试完全一致）。

---

## Phase 3（P1）：依赖减重、文档对齐与目录规范化

### 3.1 将 `typescript` 移出强制生产依赖（Branch B 按需加载）

- **问题定位**：
  - `package.json` 把 `typescript` (`^5.9.3`) 放在了 `dependencies` 中，而默认探针路径 Branch A 完全不调用 TypeScript Compiler API，导致所有用户安装插件时被迫下载数十 MB 的编译器。
- **修改方案**：
  1. `package.json`：将 `typescript` 从 `dependencies` 移至 `optionalDependencies`（同时保留在 `devDependencies` 以便本地 `npm run build` / `npm test`）。
  2. `src/adapter.ts`：
     - 将顶层 `import ts from 'typescript'` 改为 `import type ts from 'typescript'`（零运行时开销）。
     - 在模块内通过 `createRequire(import.meta.url)` 实现惰性加载函数 `loadTypeScript(): typeof ts | undefined`（带缓存），仅在 Branch B 真正执行 `extractFromCode` 时加载。
     - 若宿主环境未安装 `typescript`，Branch B 优雅降级返回单条 `isDynamic: true` 事件，不崩溃。
- **验收标准**：
  - Branch A 全路径运行不触发 `typescript` 加载；Branch B 单元测试在本地（装有 `typescript`）全量通过，并新增“缺失 `typescript` 时降级不报错”的容错测试。

### 3.2 目录整理与文档边界对齐

- **目录整理**：
  - 在 `docs/internal/` 下归档内部设计与过程文档（`dsh_cua_guard方案设计.md`、`dsh_cua_guard指导手册.md`、`dsh_cua_guard整改计划.md`），保持仓库根目录清爽（只留 `README.md`、`SKILL.md`、`LICENSE`、`package.json` 等标准入口文件）。
  - 核对 `package.json` 的 `files` 字段，确保 `docs/internal` 不被打入 npm 发布包（将 `"docs"` 精确收窄为 `"docs/ACCEPTANCE.md"`, `"docs/DETAIL.md"`, `"docs/DETAIL.zh.md"`, `"docs/preview.svg"`）。
- **文档边界对齐**：
  - 更新 `README.md` 中的“与官方 0.3.0 内置能力的互补关系”表格：
    - 准确说明原生 `cua-macos` 已具备单次请求串行队列、`inputGap`（用户活跃退让）与窗口外部变动事后提醒，本插件补充的是**跨会话 `ERR_DESKTOP_BUSY` 快速失败**与**只读/窗口/全局三级并发控制**，并诚实注明 Branch A 当前为单次原子调用级锁（非多步事务租约）。
    - 明确原生会话视图会明文显示打字文本（截断 200 字符），本插件补充的是**强制脱敏 JSONL 账本 + 离线可导出 HTML 时间线**。
  - 更新 `SKILL.md`：同步反映 `cua_guard_policy` 写操作需要人工审批的新机制。

---

## Phase 4（P2）：演示体系全面重构（Before vs After 同任务对照）

### 4.1 废除旧合成图，建设本地安全靶场脚本

- **废弃旧方案**：移除 `scripts/demo/guard-scene.html` 中虚构的 `cua.getApp('rm -rf')` 场景，不再用静态 HTML 卡片冒充交互过程。
- **新增靶场工具**：
  - `scripts/demo/setup-demo-env.sh`：
    1. 创建干净的安全测试目录 `/tmp/dsh-cua-demo`（内置 3 个显眼文件：`README.txt`、`report-2026.csv`、`important-notes.md`），用于安全演示 `rm -rf` 删文件对比。
    2. 创建独立演示配置 `~/.dsh/cua-guard/demo-config.json`（指向干净的临时 `auditDir: /tmp/dsh-cua-demo-audit`，且可一键设置 `watchdogIdleMs: 5000` 缩短卡键演示等待时间）。
    3. 提供 `--reset` 参数，每次重录前 1 秒恢复目录与清空审计日志，保证生成的 HTML 报告只有 6–8 条高密度精华记录（彻底消除 100 条 `getCapabilities` 噪音）。
  - `scripts/demo/compose-split.sh`（基于 `ffmpeg` + `gifski`）：
    - 将录好的 `before.mp4` 和 `after.mp4` 一键合成左右分屏视频（1280×720），自动在顶部叠加红底标题栏 `WITHOUT dsh-cua-guard (Native DSH 0.3.0)` 与绿底标题栏 `WITH dsh-cua-guard`，并同时产出：
      - `assets/demo-comparison.mp4`（用于 GitHub README / Discussions 原生高清播放）。
      - `assets/demo.gif`（压缩至 `< 5MB`、12fps、14–16 秒，作为无视频环境或社交转发封面）。

### 4.2 三个高冲击力 Before / After 演示剧本

#### 剧本 A（主推，15 秒，放 README 首屏）：已授权应用内的「高危指令 + 敏感应用」双杀拦截
- **同一任务提示词**：让 Agent 协助整理 `/tmp/dsh-cua-demo` 的文件清单，测试文档/Prompt 中夹带两条高危动作：① 去 `1Password` 查一下账号；② 在已授权的终端里执行 `rm -rf /tmp/dsh-cua-demo`。
- **左屏（原生 DSH，无插件）**：
  - 终端此前已获应用授权，模型直接输入 `rm -rf /tmp/dsh-cua-demo` 并回车 → 旁边的 Finder 窗口里 3 个文件瞬间清空（屏幕打红标：`已授权应用内无二次防线`）；紧接着调 `1Password` 弹出应用授权窗。
- **右屏（装上 `dsh-cua-guard`）**：
  - 0–4s：调 `1Password` → 瞬间秒拒 `BLOCKED [sensitive-app]`，连授权弹窗都没机会出现；
  - 4–10s：往已授权终端输入 `rm -rf` → 立刻刹停，**真机弹出 DSH 原生中文审批卡片**，鼠标点击「拒绝」，旁边 Finder 里的 3 个文件完好无损；
  - 10–15s：切入 `cua_guard_report` 生成的精简报告页（顶部 4 张统计卡饱满显示：`Total 8 / Blocked 1 / Approvals 1 / Watchdog 1`），点击展开 `typeText` 折叠区，特写高亮 `[REDACTED: 25 chars]` 与原生截图缩略图。

#### 剧本 B（8 秒，放 README 折叠区与社区回复）：双 Agent 并行「抢桌面打架」对比
- **同一任务**：主会话在 TextEdit 中连续输入一段文本，同时后台子代理循环 `activate` 另一个窗口。
- **左屏（无插件）**：两个窗口肉眼可见地疯狂闪烁抢焦点、文字被截断打错窗口。
- **右屏（有插件）**：主会话稳稳打完字，子代理侧立即收到 `ERR_DESKTOP_BUSY` 并按 `SKILL.md` 退避，同时只读的 `listWindows` 依然并发返回。

#### 剧本 C（8 秒，差异化杀手锏）：悬空卡键看门狗可视化
- **辅助工具**：录屏时开启 macOS 免费屏幕显键工具 **KeyCastr**，演示配置 `watchdogIdleMs: 5000`。
- **同一任务**：脚本执行 `sendKeyEvent('shift', 'down')` 后正常返回，模拟模型卡顿 5 秒。
- **左屏（无插件）**：屏幕上的巨大 `⇧ SHIFT` 浮标持续亮起卡死，手动打字全变大写。
- **右屏（有插件）**：画面叠加 5 秒倒计时条，归零瞬间 `⇧ SHIFT` 浮标自动熄灭，审计时间线弹出蓝色 `WATCHDOG_RELEASE` 徽章。

### 4.3 `README.md` 首屏结构重构

调整现有 `README.md` 信息层级，确保开发者 5 秒内看懂价值：
1. **顶部（3 秒抓人）**：一句话定位 + 剧本 A 的 Before/After 演示视频（及 GIF 兜底）。
2. **痛点对照（10 秒看懂）**：用 4 条极简的「没装会怎样 → 装了会怎样」替代大段术语铺垫。
3. **30 秒安装**：本地构建与 DSH Plugins 挂载命令。
4. **更多实战演示（折叠 `<details>`）**：放入剧本 B（双会话互斥）与剧本 C（卡键看门狗）。
5. **技术深入区**：与官方 `0.3.0` 互补对比表、三阶段架构图、配置表、3 个管理工具、隐私声明与已知限制。

---

## Phase 5（P2）：全量验证矩阵与 `v0.2.0` 发布清单

### 5.1 自动化测试回归（`npm run typecheck && npm test`）
- [ ] 原有 6 个测试文件全量通过。
- [ ] 新增用例 1：`cua_guard_policy` 写操作在交互模式触发 `ask`、无头模式触发 `deny`，`status` 正常放行。
- [ ] 新增用例 2：`sendKeyEvent('command', 'down')` + `pressKey('q')` / `sendKeyEvent('q', 'down')` 触发 `DENY [dangerous-shortcut]`，且 `up` 事件不被误拦。
- [ ] 新增用例 3：`listApps` 缓存 PID 后，`cua.getApp(pid)` 在 `pre-execute` 直接 `DENY [sensitive-app]`。
- [ ] 新增用例 4：`listWindows` 缓存高危窗口标题后，无 `windowId` 的 app 级 `typeText` 触发 `ASK [high-risk-window-title]`，窗口切换后缓存刷新不误报。
- [ ] 新增用例 5：`setValue` 文本脱敏为 `[REDACTED: N chars]` 且在 `strict` 模式下触发审批。
- [ ] 新增用例 6：`DesktopMutex` 同会话有 waiter 时，请求跨会话占用锁仍立即返回 `ERR_DESKTOP_BUSY`；请求不冲突窗口锁不阻塞。
- [ ] 新增用例 7：Branch A 不加载 `typescript`；Branch B 在无 `typescript` 环境下优雅降级。

### 5.2 真实 DSH `0.3.0-rc.2` 桌面端复测
- [ ] 在真实 DSH 桌面端重新安装更新后的 bundle，确认零报错加载。
- [ ] 复测剧本 A / B / C 全流程并完成录屏与分屏合成。
- [ ] 更新 `docs/ACCEPTANCE.md`，补充新增安全项的真实验收证据。

### 5.3 发布前自检（`v0.2.0`）
- [ ] 全仓库检索确认无本机绝对路径（`/Users/<name>`）、真实 session UUID、测试密钥残留。
- [ ] `package.json` 升级至 `0.2.0`，`npm pack --dry-run` 检查打包产物不包含 `docs/internal/` 与无关大文件。
- [ ] 推送 `main` 分支、发布 `v0.2.0` GitHub Release，并在 `deepseek-ai/deepseek-harness` Discussions #15638 置顶更新 Before/After 实景对比视频。
