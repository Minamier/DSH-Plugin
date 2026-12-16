# DESIGNER.md — dsh-dev-workflow 设计说明

## 功能

DSH 开发任务固定流程插件，为“修改代码/项目配置”的开发任务提供硬约束与证据链：

1. **规划与任务栏**：`dev_plan` 把任务拆成模块（`writeScopes` + `dependsOn`），插件自动开启 Team、创建团队任务、同步 DSH 内置任务栏。
2. **分发前评估**：`dev_plan` 调用独立评估子agent（`spawn`，label `任务评估`，结构化输出），按项目复杂度自适应给出阈值，把大模块二次拆分成更小工作包、把无冲突小模块合并成一个工作包，并给出每个最终包的预计工时/复杂度。评估结果经 `lib/evaluate.js` 强校验，失败 fail-closed（不建 Team 任务、不写入流程状态、不写任务栏）。
3. **团队协作**：Team 开启且流程活动时，lead 不得直接改代码或运行测试/构建/安装命令，必须 `subagent`/`subagent_fork` 委派子agent；子agent认领并完成团队任务后，lead 用 `dev_update` 更新任务栏（`completed` + 测试记录 + UI 截图）。**不做运行期自动派单**。
4. **空转指标（预估 + 实测）**：用于后续算法迭代。预估空转在规划时按最终包与依赖 DAG 计算；实测空转通过 `subagent/start`/`subagent/end` 事件按子agent树根归属到流程，在最后一个模块完成时冻结；评估与审核子agent不计入，缺失数据不伪造比例。`dev_status` 同时展示双口径。
5. **独立测试与审核**：全部模块完成后，本轮结束触发独立审核子agent（`spawn` 结构化输出），重新运行测试、检查改动与截图，返回 `pass`/`fail` 与阻断问题；失败通过 `steer` 打回修复，最多 3 轮，仍不通过则终止并如实汇报。
6. **硬拦截守卫**：`tools.guard` 在工具执行前拦截未走流程的代码写入、Team 开启时 lead 的直接写入/验证命令，以及一切 C 盘写入（root 与 subagent 均生效）。
7. **子agent token 守护**：`lib/token-guard.js` 订阅 `subagent/start`、`subagent/end`、`session/event`，按会话累计 token，防止子agent上下文无上限增长：
   - 跟踪对象是 `subagent/start` 注册的子agent会话（`trackRoot=true` 时跟踪所有会话含 lead 根会话）；`subagent/end` 清理该会话计数。
   - 当前累计窗口（`entry.tokens`）达到 `compressAt`（默认 2000000）触发一次上下文压缩：`agentCtx` 由 live agent 展开为 `{session, options, runMaintenance}` 并补 `runMaintenance` 兜底（拿不到 live agent 时构造最小兼容对象）；调用 `compaction.compactIfNeeded(agentCtx, trigger, signal)`（没有 `compactIfNeeded` 时回退 `compactNow(agentCtx, signal)`）。成功后按 `CompactionResult.shadowedTokenCount` 回写窗口 `tokens = max(0, tokens - shadowedTokenCount)`，兼容 `tokens`/`totalTokens`/`afterTokens` 旧字段；置 `compressed=true`、重试计数归零；窗口回涨到 `compressAt` 会再次压缩。
   - 压缩失败不置 `compressed`，后续事件按 `maxCompressRetries`（默认 1，0 表示不重试；失败即 `compressRetries++`，超过上限后不再自动重试）与 `compactMinIntervalEvents`（默认 1，最小 1）去抖后重试。
   - 当前累计窗口达到 `killAt`（默认 2500000）立即 `subagents.interrupt(sessionId, authority)` 终止该子agent，标记 `killed` 不重复 interrupt。
   - `authority` 优先 `{kind:'ancestor', agent}`（`agent` 必须是目标会话的 exact live ancestor，即真实祖先 agent）：依次从 `subagent/start` 的 `parentAgent`/`rootAgent`/`ancestors[0]` → 缓存父级 → session 的 `parentAgent`/`rootAgent` → `agents.get(parentSessionId)` → `subagents.rootOf(selfAgent)` 解析，绝不传子agent自身；拿不到安全祖先时回退 `{kind:'user'}`。事件推进中如果窗口先达到 `killAt`，也会立即终止（已 `killed` 的会话不再重复 interrupt）。
   - 计数口径是**当前累计窗口**，不是未压缩累计：例：2M 压缩 `shadowedTokenCount=600000` → 窗口 1.4M，再消耗 0.5M 到 1.9M 不会被 2.5M 终止，再消耗 0.6M 到 2.5M 才终止；`entry.uncompressedTokens` 仅作只增审计字段。
   - 依赖服务（`compaction`/`subagents`/`agents`/`tokenMeter`）通过 `ctx.get` 可选获取，缺失时相应缺失项告警一次（`warnOnce`）并降级运行，不影响主流程；`tokenMeter` 可用时其上下文 token 读数大于窗口时取更大值参与累计。
8. **隐藏已结束子智能体**：会话面板「子智能体」活动列表里，用户可隐藏**已结束**的子智能体行（纯前端视图过滤，不删日志、不改 `subagentCatalog`）。状态 `running`/`starting`/`pending` 的行永远不可隐藏、也不会被过滤。客户端 `client.js` 通过 DSH 客户端 slot 注入行内「隐藏」按钮、区块标题右侧「已隐藏 N」恢复入口与常驻驱动组件；隐藏集合按**父会话**持久化到宿主 `<stateDir>/subagent-hide.json`（经 RPC channel `/dsh-dev-workflow`，端点 `subagent-hide/list|hide|unhide|set`），无 connection 服务时降级到 `localStorage` 键 `dsh-dev-workflow:subagent-hide:<parentId>`。

完成标准：**测试通过 + UI 有真实截图证据 + 审核无阻断意见**。

### 设计决策

- **评估作为独立子agent**：评估本身需要读项目、做判断，若放在主 agent 上下文会污染主对话并增加主 agent 负担；独立子agent只返回结构化结果，主 agent 只看到最终工作包与摘要。
- **自适应阈值而非固定绝对阈值**：不同项目规模差异大。评估按项目复杂度给出 `splitMinutes`、`mergeMinutes`、`maxPackageMinutes`、`complexitySplitAt`、`complexityMergeAt`（参考默认 120/20/60/4/2，可调），合法性约束 `0 < mergeMinutes <= maxPackageMinutes <= splitMinutes`、`1 <= complexityMergeAt < complexitySplitAt <= 5`。
- **强校验 + fail-closed**：不信任模型输出。覆盖性、作用域重叠/越界、依赖环、阈值一致性在插件侧重新校验；失败时不产生任何副作用，避免留下半成品流程。
- **大拆小、小合并**：大模块拆成互不重叠的写作用域子包；无冲突且总工时/复杂度低于合并阈值的小模块合并成一个工作包（一个团队任务），减少 Team 任务碎片化。
- **不运行期自动派单**：派单涉及对队友能力与上下文的判断，交由主 agent 用 `subagent`/`subagent_fork` 按最终工作包完成；插件只负责校验任务归属与完成证据。
- **双口径空转指标**：预估口径用于规划时对比方案，实测口径用于事后观察偏差，两者都服务于后续迭代。实测只统计执行子agent；评估子agent在流程创建前运行、审核子agent在冻结后运行，自然排除。
- **C 盘红线**：任何开发、修改代码、创建文件或修改 DSH 配置/状态都禁止在 C 盘进行（尤其禁止手改 `C:\Users\...\.dsh` 配置目录）；插件源码与状态目录默认在 F 盘插件目录；DSH 配置变更只能走 `plugin_manager` 等管理接口。

## 使用方法

### 安装

本插件为 bundle（宿主插件 + web 客户端插件），无第三方依赖，源码固定位于 `F:\DeepseekHarness\dsh-dev-workflow`。通过插件管理器安装本地目录：

```js
plugin_manager({ action: "install_bundle", target: "F:\\DeepseekHarness\\dsh-dev-workflow" })
```

安装前需用户批准；`application: "applied"` 表示立即生效，否则按 `nextStep` 处理。不要手改运行中 profile 的 `package.json` / `cordis.patch.yml`。

### 开发任务流程

1. 主 agent 调用 `dev_plan`（原始模块清单，至少一个模块）；等待评估返回最终工作包。
2. 主 agent 按最终工作包用 `subagent`/`subagent_fork` 委派队友；队友认领团队任务、实现、运行测试。
3. 每个模块完成，主 agent 立即 `dev_update`：`status: "completed"` + 全部通过的 `tests`；UI 模块附真实截图路径。
4. 全部完成后结束本轮，自动进入独立审核；`fail` 时按阻断意见修复并再次 `dev_update`（必须改变 revision），最多 3 轮。
5. 随时可用 `dev_status` 查看评估、双口径空转指标、任务与审核状态。

### 隐藏已结束的子智能体

- 会话面板「子智能体」区块：已结束的行（非 `running`/`starting`/`pending`）行内出现「隐藏」眼睛按钮，点击隐藏该行；运行中的行不显示隐藏按钮（保留打开子会话箭头）。
- 区块标题右侧在隐藏数 > 0 时显示「已隐藏 N」，点击恢复该父会话下全部已隐藏的行。
- 隐藏只是视图过滤：会话日志、`subagentCatalog` 均不改动，删除隐藏集合或点「已隐藏 N」即可恢复。
- 隐藏集合按当前会话（父会话）id 持久化到宿主 `<stateDir>/subagent-hide.json`（默认 `<插件目录>/.state`，**拒绝 C 盘**）；没有 Web connection 时自动降级到浏览器 `localStorage`（当前桌面构建因宿主 RPC `connection: RPC channels require a WebServer` 注册失败即走此降级，见已知限制）。

### 配置

| 键 | 默认 | 说明 |
|---|---|---|
| `team` | `true` | 自动开启 Team 并强制团队任务/禁止 lead 直接写代码与跑验证 |
| `maxItems` | `50` | 最终工作包上限（1–100） |
| `maxReviewRounds` | `3` | 独立审核上限（1–10） |
| `reviewTimeoutMs` | `600000` | 单次审核超时（>=30000） |
| `evalTimeoutMs` | `600000` | 单次评估子agent超时（>0） |
| `stateDir` | 环境变量 `DSH_DEV_WORKFLOW_STATE_DIR` 或 `<插件目录>/.state` | 流程状态持久化目录 |
| `tokenGuard.enabled` | `true` | 是否启用子agent token 守护 |
| `tokenGuard.compressAt` | `2000000` | 当前累计窗口达到该值触发一次上下文压缩（`cordis.patch.yml` 已写入默认值） |
| `tokenGuard.killAt` | `2500000` | 当前累计窗口达到该值立即 interrupt 终止子agent（必须大于 `compressAt`，否则被抬到 `max(compressAt+1, 2500000)`） |
| `tokenGuard.trackRoot` | `false` | 为 `true` 时同时跟踪所有会话（含 lead 根会话），默认只跟踪 subagent 会话 |
| `tokenGuard.compactionTrigger` | `"pressure"` | 传给 `compactIfNeeded` 的 trigger；仅 `"context-overflow"` 生效，其余值回退 `"pressure"` |
| `tokenGuard.maxCompressRetries` | `1` | 压缩失败后最多自动重试次数，`0` 表示不重试 |
| `tokenGuard.compactMinIntervalEvents` | `1` | 压缩失败后至少间隔多少个 `session/event` 再重试（最小 1，防抖） |
| `subagentHide.enabled` | `true` | 是否启用隐藏子智能体（宿主 RPC 注册与客户端隐藏功能） |
| `subagentHide.stateDir` | 环境变量 `DSH_DEV_WORKFLOW_STATE_DIR` 或 `<插件目录>/.state` | 隐藏集合持久化目录；解析后位于 C 盘会抛错拒绝，不静默回退 |
| `subagentHide.file` | `"subagent-hide.json"` | 隐藏集合文件名（相对 `stateDir` 或绝对路径，同样拒绝 C 盘） |

`tokenGuard` 下的键也兼容根上的扁平键：`tokenGuardEnabled` / `tokenCompressAt` / `tokenKillAt` / `tokenGuardTrackRoot` / `tokenGuardMaxCompressRetries` / `tokenGuardCompactMinIntervalEvents`（嵌套 `config.tokenGuard.*` 优先）；`compactionTrigger` 仅支持嵌套写法。`subagentHide` 下的键兼容根上的扁平键 `subagentHideDir` / `subagentHideFile`（嵌套优先）。

### 代码结构

- `index.js`：注册工具/守卫/系统提示段落，`apply` 中调用 `registerTokenGuard` 挂载 token 守护，并在存在 `connection` 服务时用 `registerSubagentHideRpc` 注册 subagent-hide RPC channel；监听 `agent/turn-stopping`、`subagent/start`、`subagent/end`（turn-stopping/start/end 在前，token 守护追加 start/end/session/event，共 6 个，`test/plugin.test.mjs` 校验顺序）。
- `lib/token-guard.js`：子agent token 守护（`createTokenGuard`、`normalizeTokenGuardConfig`、`registerTokenGuard`、`tokenDeltaOfEvent`）。
- `lib/workflow.js`：`DevWorkflowManager` 状态机与工具实现（含 `getSubagentHideStore()` / `subagentHideConfig`）。
- `lib/evaluate.js`：评估 schema/提示词/强校验/转换。
- `lib/metrics.js`：预估/实测空转公式、完整性判定、格式化。
- `lib/review.js`：审核 schema/提示词/归一化。
- `lib/guards.js`、`lib/shell.js`：工具守卫、shell 命令分类、C 盘检测。
- `lib/subagent-hide.js`：隐藏视图过滤纯函数（`filterHiddenSubagents`、`countHiddenSubagents`、`splitHiddenSubagents`、`isSubagentRunning`、`isSubagentItemHideable`、`itemIdOf`、`toHiddenSet`、`hiddenStorageKey`、`isValidSubagentId`、`normalizeHideRequest`）。
- `lib/subagent-hide-store.js`：宿主侧隐藏集合持久化存储（`createSubagentHideStore`、`resolveSubagentHideConfig`、`assertNonCDrivePath`、`normalizeSessionId`），支持坏 JSON 恢复与 C 盘路径拒绝。
- `lib/subagent-hide-rpc.js`：宿主 RPC 适配（`registerSubagentHideRpc`、`handleSubagentHideRpc`、`SUBAGENT_HIDE_ENDPOINTS`）。
- `client.js`：web 客户端插件入口（`window.__ModuleLoader__.load`，`dsh.client.platform = "web"`）；通过 slot 注册行内隐藏按钮、区块标题「已隐藏 N」与常驻驱动组件（`data-dsh-dw-hidden` 标记 + 注入 CSS），并导出 `__logic` 供测试。
- `lib/state.js`：按根会话 id 原子写 JSON 状态；`lib/util.js`：校验工具函数；`lib/tools.js`：工具注册。

更细的实现说明见 `docs/DETAIL.md`。

## 开发工具

- 运行环境：DSH（DeepSeek Harness）插件运行时（ESM，`type: "module"`），无第三方依赖。
- 源码与开发目录：`F:\DeepseekHarness\dsh-dev-workflow`（严禁在 C 盘开发/写入）。
- 插件安装/升级：只能通过 `plugin_manager` 管理接口。
- 测试：Node.js v24 下用内置 test runner 执行（`node --test test/*.test.mjs`，或 `npm test`），不再逐个 `node test/<file>.mjs`；`package.json` 已提供 `scripts.test`。
- 验证文档改动：PowerShell `Select-String` 等只读命令检查关键章节/字段。

## 测试方法

在插件目录运行（Node v24.22.3 实测可用）：

```powershell
cd F:\DeepseekHarness\dsh-dev-workflow
node --test test/*.test.mjs
```

也可以从仓库根运行 `node --test "dsh-dev-workflow/test/*.test.mjs"`，或 `npm test --prefix "F:\DeepseekHarness\dsh-dev-workflow"`（等价于 `package.json` 的 `scripts.test`）。单独跑部分文件：`node --test test/token-guard.test.mjs test/plugin.test.mjs`。

### 通过标准

1. 8 个测试文件全部通过，无失败用例；当前实测合计 126 个用例（`node --test test/*.test.mjs` 输出 `tests 126 / pass 126 / fail 0`）：
   - `test/shell.test.mjs` 4 个：shell 命令分类（只读/验证/写入/空）；
   - `test/guards.test.mjs` 9 个：apply_patch 路径提取、写工具分类、C 盘写入检测、无流程/Team lead/流程结束拦截、C 盘 root 与 subagent 拦截；
   - `test/evaluate.test.mjs` 38 个：评估 schema 子集、基线/拆分/合并/保持、自适应阈值、JSON 字符串、覆盖/重叠/越界/阈值/依赖环/非法 ID 与 scope 等拒绝用例、提示词、转换、归一化；
   - `test/metrics.test.mjs` 16 个：预估公式（并行/链式/单任务/多路径/空/非法/依赖错误）、实测公式（多 agent/同 agent 多 run/单 agent/缺失/非法/零 makespan）、空输入、百分比与摘要；
   - `test/workflow.test.mjs` 17 个：Team 任务/任务栏、非法计划、C 盘拒绝、更新与证据、截图与一次提醒、审核通过/失败/3 轮/不改进终止/审核子agent失败、评估工作包接入、`dev_status` 双指标、评估失败 fail-closed、事件归属与冻结、缺失不伪造、旧流程兼容、预估按需重算；
   - `test/plugin.test.mjs` 3 个：注册工具/守卫/系统提示/监听器，递归校验工具 schema 合法；`apply` 在有 `connection.rpc` 时注册 `/dsh-dev-workflow` channel、无 connection 时静默跳过且不新增监听器、状态目录拒绝 C 盘；
   - `test/token-guard.test.mjs` 21 个：trackRoot 默认不跟踪、<2M 不动作、2M 触发 `compactIfNeeded(agent, trigger, signal)` 的真实参数形状、压缩后按 `shadowedTokenCount` 回写不重复压缩、2.5M interrupt 与真实祖先 authority / 无祖先回退 `{kind:'user'}`、单次超 2.5M 直接中断、跨事件累计、`subagent/end` 清理、`enabled=false`、嵌套/扁平配置覆盖、非 usage 事件不累计、`compactMinIntervalEvents` 去抖重试与 `maxCompressRetries` 上限、`compactNow` 回退、tokenMeter 读数参与累计。
   - `test/subagent-hide.test.mjs` 18 个：过滤纯函数（隐藏已结束、running 即使 id 在隐藏集合中也不隐藏、未知 id 忽略、顺序保持、不改入参、非法输入容错）、status 判定、`toHiddenSet` 归一化、`countHiddenSubagents`/`splitHiddenSubagents`、`hiddenStorageKey`/`isValidSubagentId`；宿主存储（配置解析、临时目录读写与重启恢复、按父会话隔离、坏 JSON/结构不对恢复为空、非法/空 id 拒绝、C 盘路径拒绝、写入保留其它 parent 键）；RPC 端点与错误映射、无 connection 静默跳过；坏样本（隐藏集合混入 running 不隐藏 running 行）；vm 加载 `client.js` 验证 `__logic` 过滤与 localStorage 降级/RPC 优先（2 个：纯逻辑等价 + 降级/RPC），以及客户端工厂 `inject` 必须声明 `slots`（回归断言，防止 Cordis 抛 `cannot get property "slots" without inject`）。
2. 每个关键检查都配有**故意违规的坏样本**（负向用例），确认校验会失败：
   - 评估：漏覆盖原模块、包作用域重叠/越界、合并 package 作用域冲突、依赖环/自依赖、阈值倒置、超 `maxPackageMinutes`/`complexitySplitAt`、非法 ID/`writeScopes`（含 C 盘路径）；
   - 指标：未知依赖/自依赖/环、缺失事件或 `complete:false` 不给数值、非法时间、零 makespan；
   - 守卫：无流程写入、Team 下 lead 直接写入/验证、C 盘写入（含 subagent 与无流程）；
   - 工作流：非法计划、C 盘工作区、评估失败无副作用、未改 revision 停止空转、旧流程兼容；
   - token 守护：`enabled=false` 不动作、压缩失败不置已压缩且按去抖重试、拿不到安全祖先回退 `{kind:'user'}`；
   - 隐藏子智能体：隐藏集合里混入 running id 时 running 行仍被保留；空 id / 非法字符 id 被 `hide`/`setHidden` 拒绝；坏 JSON 恢复为空表；C 盘 stateDir/file 被拒绝；缺少 `parentId`/未知端点返回 `ok:false` 错误。
3. 插件注册测试通过：工具参数是合法 JSON Schema（递归校验），注册 1 个守卫、1 个系统提示段落、3 个原有监听器 + token 守护的 `subagent/start`/`subagent/end`/`session/event` 监听（共 6 个监听器）；subagent-hide RPC 仅在存在 `connection.rpc` 时注册 channel，不改变监听器数量。
4. 安装冒烟：通过 `plugin_manager` 安装/重载后，新会话中 `dev_plan`/`dev_update`/`dev_status` 已注册且 schema 合法（无 `Invalid schema ...` 报错），`dev_status` 可正常返回状态；Web 端 `client.js` 正常加载（slot 注入见 DETAIL.md）。
5. 失败时必须给出具体差异（哪个文件/用例/字段），不能只给 0/1 或“通过”。

### 当前验证状态

- 单元测试：8 个文件、126 个用例，Node v24.22.3 下 `node --test test/*.test.mjs`（及 `npm test`）实测 `tests 126 / pass 126 / fail 0`（`test/subagent-hide.test.mjs` 18 个，含新增 1 个 `client.js` 工厂 inject 声明 slots 的 vm 回归用例；plugin 含 2 个 subagent-hide 注册/RPC 断言）。
- **流程编排/评估/审核链路尚未完成真实 DSH 会话端到端验证**：评估子agent真实调用、Team 任务流、`subagent/start`/`subagent/end` 归属与审核联动、token 守护在真实 `compaction`/`subagents.interrupt` 服务上的压缩与终止链路仍需在真实会话中实测；在完成前不得宣称端到端已通过。
- **隐藏子智能体功能**：客户端修复（`inject` 声明含 `slots`）已落入代码；修复后重启日志证据见 `docs/diagnose-findings.md` 第 8 节（修复后 4 次重启 `dsh-dev-workflow: failed` 0 条、`web boot` 告警 0 条），但**运行态 DOM/点击验证未完成**（无 CDP 端口、`GET /` 401，见第 8.3 节），现有截图不含目标 UI（第 8.4 节）——**尚未验证 / 待工程确认**，操作步骤见第 9 节。

## 已知限制

- 流程编排/评估/审核链路尚未完成真实 DSH 会话端到端验证（见上）。
- **隐藏子智能体的客户端 UI 运行态 DOM/点击验证未完成（尚未验证 / 待工程确认）**：`client.js` 依赖的客户端 slot（`conversation.session.panel.activity.item.actions`、`conversation.session.panel.section.actions`、`conversation.session.header.utilities`）与 DOM 观察器/注入样式只在 vm 里验证过 `__logic`；本机无可用 CDP 端口（GUI `GET /` 401、两次带 `--remote-debugging-port=9333` 启动尝试未生效），无法确认「隐藏」眼睛按钮、`[data-dsh-dw-hidden]`、「已隐藏 N」在真实页面出现，也没有含目标 UI 的真实截图（见 `docs/diagnose-findings.md` 第 8.3/8.4 节）。下次按该文件第 9 节步骤执行。slot 名称/owner props 以 DSH 客户端包文档为准，若 DSH 升级改动 slot 契约需要重新核对。
- **隐藏集合持久化已知限制**：本机宿主 `subagent-hide` RPC 因 `connection: RPC channels require a WebServer` 注册失败（修复后重启日志中仍出现，见 `docs/diagnose-findings.md` 第 8.5 节），隐藏集合目前只落浏览器 `localStorage`（键 `dsh-dev-workflow:subagent-hide:<parentId>`）；刷新/换设备或清本地数据后会丢失。宿主 `<stateDir>/subagent-hide.json` 持久化在有 WebServer 的宿主上才会生效。
- 隐藏只影响视图，不删除会话日志、不改 `subagentCatalog`；`localStorage` 降级模式在浏览器/本地数据清理后会丢失隐藏集合（宿主文件仍为准）。
- `client.js` 内联了与 `lib/subagent-hide.js` 等价的纯逻辑（浏览器脚本不能直接 import ESM），两边需要同步维护（测试校验两边过滤结果一致）。
- token 守护按事件 `usage` 累加估算窗口，依赖 `subagent/start` 注册与 `session/event` 携带 usage；`compaction`/`subagents.interrupt` 服务缺失时降级（告警一次，压缩或终止不生效），真实服务的调用签名已按 `compactIfNeeded(agent, trigger, signal)` / `compactNow(agent, signal, sourceCommandId?)` / `interrupt(sessionId, authority)` 对齐但尚待真实会话验证。
- 开发任务识别基于工具调用模式匹配；纯文档写操作放行；未知自定义工具/写命令按保守规则处理。
- `apply_patch` 无法提取路径时按代码写处理。
- 需要 `agentTeams`、`subagents` 服务与支持 `outputSchema` 的 `spawn` provider；缺失时评估/审核路径会报错或拒绝。
- 自动审核只在主会话本轮结束时触发；证据不足首次提醒、再次停轮终止。
- 独立评估/审核子agent只读，不自动修改代码；插件无独立 UI 面板（使用内置任务栏与 Team 任务面板）。
- 实测空转依赖插件进程内观察到的子agent事件；插件重载/漏事件/非正常结束时标记不完整，不伪造比例。
- 旧流程（无 `evaluation`/`metrics` 字段）可继续 `dev_update` 与 `dev_status`，但不补算评估，指标显示暂无/旧流程。
- 插件状态默认写在 `<插件目录>/.state`（F 盘），不写 C 盘；`subagentHide.stateDir` 解析后位于 C 盘会直接抛错拒绝。
