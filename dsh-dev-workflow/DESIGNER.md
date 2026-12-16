# DESIGNER.md — dsh-dev-workflow 设计说明

## 功能

DSH 开发任务固定流程插件，为“修改代码/项目配置”的开发任务提供硬约束与证据链：

1. **规划与任务栏**：`dev_plan` 把任务拆成模块（`writeScopes` + `dependsOn`），插件自动开启 Team、创建团队任务、同步 DSH 内置任务栏。
2. **分发前评估**：`dev_plan` 调用独立评估子agent（`spawn`，label `任务评估`，结构化输出），按项目复杂度自适应给出阈值，把大模块二次拆分成更小工作包、把无冲突小模块合并成一个工作包，并给出每个最终包的预计工时/复杂度。评估结果经 `lib/evaluate.js` 强校验，失败 fail-closed（不建 Team 任务、不写入流程状态、不写任务栏）。
3. **团队协作**：Team 开启且流程活动时，lead 不得直接改代码或运行测试/构建/安装命令，必须 `subagent`/`subagent_fork` 委派子agent；子agent认领并完成团队任务后，lead 用 `dev_update` 更新任务栏（`completed` + 测试记录 + UI 截图）。**不做运行期自动派单**。
4. **任务合理率与空转指标（预估 + 实测）**：用于后续算法迭代。**任务合理率 = 100% - 空转比例**（代码字段 `reasonableRatio = 1 - idleRatio`，缺失时按 `1 - idleRatio` 推导，旧流程兼容），与空转比例一起作为双口径指标。预估指标在规划时按最终包与依赖 DAG 计算；实测指标通过 `subagent/start`/`subagent/end` 事件按子agent树根归属到流程，在最后一个模块完成时冻结；评估与审核子agent不计入，缺失数据不伪造比例。`dev_plan` / `dev_update` / `dev_status` 文案与 `dev_status` 的「任务合理率与空转比例」章节同时显示任务合理率与空转比例；会话面板另见第 9 项。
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
9. **会话面板「任务合理率」区块**：`client.js` 通过公开 slot `conversation.session.panel.section` 注册区块（`id = 'dsh-dev-workflow-metrics'`，`label = '任务合理率'`，`order = 150`），与「环境」「子智能体」「共享任务」同处 DSH GUI 右上角会话面板；并以相同 id 注册 `conversation.session.panel.section.actions` 显示紧凑值（如 `预估 25.0%`）。区块每 1.5s 轮询 RPC 端点 `workflow/summary`（payload `{ sessionId }`，channel `/dsh-dev-workflow`），`hasFlow = false` 时不渲染。面板显示两行：`预估任务合理率 <预测值>`（副文案 `空转比例 <空转> · N 个工作包`）与 `实测任务合理率 <实测值>`（未冻结时 `实测任务合理率 待计算` / `待全部模块完成后计算`；冻结但无执行数据时 `暂无可用数据（未观察到执行子agent）`）。

完成标准：**测试通过 + UI 有真实截图证据 + 审核无阻断意见**。

### 设计决策

- **评估作为独立子agent**：评估本身需要读项目、做判断，若放在主 agent 上下文会污染主对话并增加主 agent 负担；独立子agent只返回结构化结果，主 agent 只看到最终工作包与摘要。
- **自适应阈值而非固定绝对阈值**：不同项目规模差异大。评估按项目复杂度给出 `splitMinutes`、`mergeMinutes`、`maxPackageMinutes`、`complexitySplitAt`、`complexityMergeAt`（参考默认 120/20/60/4/2，可调），合法性约束 `0 < mergeMinutes <= maxPackageMinutes <= splitMinutes`、`1 <= complexityMergeAt < complexitySplitAt <= 5`。
- **强校验 + fail-closed**：不信任模型输出。覆盖性、作用域重叠/越界、依赖环、阈值一致性在插件侧重新校验；失败时不产生任何副作用，避免留下半成品流程。
- **大拆小、小合并**：大模块拆成互不重叠的写作用域子包；无冲突且总工时/复杂度低于合并阈值的小模块合并成一个工作包（一个团队任务），减少 Team 任务碎片化。
- **不运行期自动派单**：派单涉及对队友能力与上下文的判断，交由主 agent 用 `subagent`/`subagent_fork` 按最终工作包完成；插件只负责校验任务归属与完成证据。
- **双口径空转指标**：预估口径用于规划时对比方案，实测口径用于事后观察偏差，两者都服务于后续迭代。实测只统计执行子agent；评估子agent在流程创建前运行、审核子agent在冻结后运行，自然排除。
- **任务合理率 = 100% - 空转比例**：面向用户更直观的互补口径（合理率越高说明并行窗口被有效利用得越多），复用同一份 `idleRatio`，不引入独立采集；旧流程持久化指标缺 `reasonableRatio` 时由 `1 - idleRatio` 推导（`formatReasonablePercent` 与 `workflow/summary` RPC 均做回退），避免升级后展示成「—」。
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
5. 随时可用 `dev_status` 查看评估、「任务合理率与空转比例」双口径指标、任务与审核状态。

### 隐藏已结束的子智能体

- 会话面板「子智能体」区块：已结束的行（状态非 `running`/`starting`/`pending`/`attention`/`waiting`）行内出现「隐藏」眼睛按钮，点击隐藏该行；运行中的行不显示隐藏按钮（保留打开子会话箭头）。
- 区块标题右侧在隐藏数 > 0 时显示「已隐藏 N」，点击恢复该父会话下全部已隐藏的行。
- 隐藏只是视图过滤：会话日志、`subagentCatalog` 均不改动，删除隐藏集合或点「已隐藏 N」即可恢复。
- 隐藏集合按当前会话（父会话）id 持久化到宿主 `<stateDir>/subagent-hide.json`（默认 `<插件目录>/.state`，**拒绝 C 盘**）；0.3 下通过 `ctx.inject(['connection','webServer'])` 延迟注册 RPC 后正常走宿主持久化，缺少 `webServer`/`connection.rpc` 或 channel 被占用时自动降级到浏览器 `localStorage`（见已知限制）。

### 会话面板：任务合理率

- 位置：DSH Web GUI 右上角会话面板（与「环境」「子智能体」「共享任务」同处），区块标题「任务合理率」，标题右侧显示紧凑值（如 `预估 25.0%`）。会话面板由会话标题栏右侧的 「子智能体 N」 胶囊按钮弹出（0.3.0-rc.2 实测）。
- 指标定义：**任务合理率 = 100% - 空转比例**（`reasonableRatio = 1 - idleRatio`，固定一位小数，如 `0.25` → `25.0%`；非法/缺失显示 `—`）。预估与实测均同时展示合理率与空转比例。
- 两行文案口径：
  - 预估：主文案 `预估任务合理率 25.0%`，副文案 `空转比例 75.0% · 4 个工作包`。`predicted` 缺失时显示 `预估任务合理率 —` / `暂无可用预估数据`，紧凑值为 `预估 —`。
  - 实测：未冻结（`actual = null`）显示 `实测任务合理率 待计算` / `待全部模块完成后计算`；已冻结但无执行数据（`available: false`）显示 `实测任务合理率 —` / `暂无可用数据（未观察到执行子agent）`；可用时显示 `实测任务合理率 <值>` / `空转比例 <空转> · <N> 个执行 agent`，紧凑值为 `实测 <值>`。
- 数据来源：RPC `workflow/summary`，payload `{ sessionId }`，返回 `{ ok: true, value: summary }`；`hasFlow = false`（无流程/未知会话）时客户端不渲染区块。客户端每 1500ms 轮询一次，失败保留上次成功结果。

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
- `lib/workflow.js`：`DevWorkflowManager` 状态机与工具实现（含 `getSubagentHideStore()` / `subagentHideConfig`）；`dev_plan` / `dev_update` / `dev_status` 文案同时输出「预估/实测任务合理率」与空转比例。
- `lib/evaluate.js`：评估 schema/提示词/强校验/转换。
- `lib/metrics.js`：预估/实测空转公式、完整性判定、格式化；指标同时带 `reasonableRatio = 1 - idleRatio`，导出 `formatReasonablePercent(value)`（数字即合理率 0..1，或指标对象读 `reasonableRatio`；旧流程对象缺 `reasonableRatio` 时按 `1 - idleRatio` 回退；一位小数，非法 `—`）。
- `lib/workflow-rpc.js`：`workflow/summary` RPC 端点（`createWorkflowSummary`、`handleWorkflowRpc`）：返回 `hasFlow / sessionId / rootId / goal / status / revision / itemStats{total,completed,inProgress,pending} / predicted|null / actual|null / updatedAt`；`predicted` 字段 `reasonableRatio, idleRatio, reasonablePercent, idlePercent, agentCount, packageCount, makespanMinutes, busyMinutes, totalWindowMinutes`；`actual` 字段 `frozen, available, reasonableRatio, idleRatio, reasonablePercent, idlePercent, agentCount, complete, reason`，`actual=null` 表示实测未冻结。
- `lib/review.js`：审核 schema/提示词/归一化。
- `lib/guards.js`、`lib/shell.js`：工具守卫、shell 命令分类、C 盘检测。
- `lib/subagent-hide.js`：隐藏视图过滤纯函数（`filterHiddenSubagents`、`countHiddenSubagents`、`splitHiddenSubagents`、`isSubagentRunning`、`isSubagentItemHideable`、`itemIdOf`、`toHiddenSet`、`hiddenStorageKey`、`isValidSubagentId`、`normalizeHideRequest`）。
- `lib/subagent-hide-store.js`：宿主侧隐藏集合持久化存储（`createSubagentHideStore`、`resolveSubagentHideConfig`、`assertNonCDrivePath`、`normalizeSessionId`），支持坏 JSON 恢复与 C 盘路径拒绝。
- `lib/subagent-hide-rpc.js`：宿主 RPC 适配（`registerSubagentHideRpc`、`handleSubagentHideRpc`、`SUBAGENT_HIDE_ENDPOINTS`）。
- `client.js`：web 客户端插件入口（`window.__ModuleLoader__.load`，`dsh.client.platform = "web"`）；通过 slot 注册行内隐藏按钮、区块标题「已隐藏 N」与常驻驱动组件（`data-dsh-dw-hidden` 标记 + 注入 CSS），并注册 `conversation.session.panel.section`（`id = 'dsh-dev-workflow-metrics'`，`label = '任务合理率'`，`order = 150`）与会话面板紧凑值 actions（同 id），轮询 `workflow/summary`；导出 `__logic` 供测试。
- `lib/state.js`：按根会话 id 原子写 JSON 状态；`lib/util.js`：校验工具函数；`lib/tools.js`：工具注册。

更细的实现说明见 `docs/DETAIL.md`。

## 开发工具

- 运行环境：DSH（DeepSeek Harness）插件运行时（ESM，`type: "module"`），无第三方依赖；当前适配并实测运行版本为 **DSH 0.3.0-rc.2**（Web GUI `http://127.0.0.1:61366`）。DSH 0.3 适配点见下文「DSH 0.3 兼容」与 `docs/DETAIL.md`。
- 源码与开发目录：`F:\DeepseekHarness\dsh-dev-workflow`（严禁在 C 盘开发/写入）。
- 插件安装/升级：只能通过 `plugin_manager` 管理接口。
- 测试：Node.js v24 下用内置 test runner 执行（`node --test test/*.test.mjs`，或 `npm test`），不再逐个 `node test/<file>.mjs`；`package.json` 已提供 `scripts.test`。
- 测试临时目录：`test/helpers.mjs` 的 `testTmpBase()` 默认使用 `<插件目录>/test-artifacts/.tmp/tests`（可用 `DSH_DEV_WORKFLOW_TEST_TMP` 覆盖；`test-artifacts/` 已在 `.gitignore` 中），**不设环境变量也能直接通过**。用例结束自动清理子目录，空的 `.tmp/tests` 目录会被移除。
- 验证文档改动：PowerShell `Select-String` 等只读命令检查关键章节/字段。

## 测试方法

在插件目录运行（Node v24.22.3 实测可用）：

```powershell
cd F:\DeepseekHarness\dsh-dev-workflow
node --test test/*.test.mjs
```

也可以从仓库根运行 `node --test "dsh-dev-workflow/test/*.test.mjs"`，或 `npm test --prefix "F:\DeepseekHarness\dsh-dev-workflow"`（等价于 `package.json` 的 `scripts.test`）。单独跑部分文件：`node --test test/token-guard.test.mjs test/plugin.test.mjs`。

### 通过标准

1. 12 个 `test/*.test.mjs` 测试文件全部通过，无失败用例；当前实测合计 189 个用例（`node --test test/*.test.mjs` 输出 `tests 189 / pass 189 / fail 0`），其中 `test/gui-metrics-verify.test.mjs` 10 个任务合理率契约检查随 `*.test.mjs` 通配自动纳入：
   - `test/shell.test.mjs` 4 个：shell 命令分类（只读/验证/写入/空）；
   - `test/guards.test.mjs` 9 个：apply_patch 路径提取、写工具分类、C 盘写入检测、无流程/Team lead/流程结束拦截、C 盘 root 与 subagent 拦截；
   - `test/evaluate.test.mjs` 38 个：评估 schema 子集、基线/拆分/合并/保持、自适应阈值、JSON 字符串、覆盖/重叠/越界/阈值/依赖环/非法 ID 与 scope 等拒绝用例、提示词、转换、归一化；
   - `test/metrics.test.mjs` 18 个：预估公式（并行/链式/单任务/多路径/空/非法/依赖错误）、实测公式（多 agent/同 agent 多 run/单 agent/缺失/非法/零 makespan）、空输入、百分比与摘要；新增任务合理率用例（`idleRatio=0.1234` → `reasonableRatio=0.8766`、`87.7%`/`12.3%`；`formatReasonablePercent` 数字/对象/非法值）；
   - `test/workflow.test.mjs` 19 个：Team 任务/任务栏、非法计划、C 盘拒绝、更新与证据、截图与一次提醒、审核通过/失败/3 轮/不改进终止/审核子agent失败、评估工作包接入、`dev_status` 双指标、评估失败 fail-closed、事件归属与冻结、缺失不伪造、旧流程兼容、预估按需重算；新增 `dev_update` 冻结文案与 `dev_status` 显示合理率 87.7%（空转 12.3%）、旧流程持久化指标缺 `reasonableRatio` 时按 `1 - idleRatio` 回退推导；
   - `test/workflow-rpc.test.mjs` 11 个：`workflow/summary` 的 predicted 比例/百分比、`itemStats`、`updatedAt`；旧流程缺 `reasonableRatio` 推导；无 metrics/无 predicted；实测未冻结 `actual=null`（即使残留旧 actual 也不外泄）；冻结无执行数据 `available:false`；冻结但不完整带 reason；未知会话/无流程 `hasFlow:false` 不抛错；子会话经 `parentById` 回退树根；`handleWorkflowRpc` 包装与非本端点返回 null；与 `subagent-hide/*` 共用同一 channel handler；
   - `test/client-metrics-ui.test.mjs` 13 个：`formatMetricsRows`（预估 + 未冻结待计算、冻结可用 75.0% + 空转 + 执行 agent 数、`available=false` 暂无可用数据、`hasFlow=false`/空摘要/非法输入返回 null、`predicted=null` 显示 `—`）、`formatMetricsCompact` 紧凑值、`apply` 注册 `conversation.session.panel.section`（id/order/label）与同 id 紧凑 actions、metrics store 惰性 connection/定时刷新/失败保留上次数据/取消订阅清理 interval、无 connection/同步抛错/无 rpc 静默返回空、`MetricsSection` 渲染与 `hasFlow=false`/缺 sessionId 不渲染、`MetricsSectionActions` 复用同一 store 不重复轮询；
   - `test/plugin.test.mjs` 3 个：注册工具/守卫/系统提示/监听器，递归校验工具 schema 合法；`apply` 在有 `connection.rpc` 时注册 `/dsh-dev-workflow` channel、无 connection 时静默跳过且不新增监听器、状态目录拒绝 C 盘（0.3 的 `ctx.inject(['connection','webServer'])` 延迟注册细节由 `test/compat-0.3.test.mjs` 覆盖）；
   - `test/token-guard.test.mjs` 26 个：trackRoot 默认不跟踪、<2M 不动作、2M 触发 `compactIfNeeded(agent, trigger, signal)` 的真实参数形状、压缩后按 `shadowedTokenCount` 回写不重复压缩、2.5M interrupt 与真实祖先 authority / 无祖先回退 `{kind:'user'}`、单次超 2.5M 直接中断、跨事件累计、`subagent/end` 清理、`enabled=false`、嵌套/扁平配置覆盖、非 usage 事件不累计、`compactMinIntervalEvents` 去抖重试与 `maxCompressRetries` 上限、`compactNow` 回退、tokenMeter 读数参与累计；新增 5 个 0.3 回归（`agentPresets.serviceFor(agent,'compaction')` 优先 / 无结果回退 `agent.ctx` / 抛错静默回退 / 服务缺席达 2.5M 仅告警不 kill 且服务就绪后恢复 / `agent.ctx` 无法解析时告警一次）。
   - `test/subagent-hide.test.mjs` 18 个：过滤纯函数（隐藏已结束、running 即使 id 在隐藏集合中也不隐藏、未知 id 忽略、顺序保持、不改入参、非法输入容错）、status 判定、`toHiddenSet` 归一化、`countHiddenSubagents`/`splitHiddenSubagents`、`hiddenStorageKey`/`isValidSubagentId`；宿主存储（配置解析、临时目录读写与重启恢复、按父会话隔离、坏 JSON/结构不对恢复为空、非法/空 id 拒绝、C 盘路径拒绝、写入保留其它 parent 键）；RPC 端点与错误映射、无 connection 静默跳过；坏样本（隐藏集合混入 running 不隐藏 running 行）；vm 加载 `client.js` 验证 `__logic` 过滤与 localStorage 降级/RPC 优先（2 个：纯逻辑等价 + 降级/RPC），以及客户端工厂 `inject` 必须声明 `slots`（回归断言，防止 Cordis 抛 `cannot get property "slots" without inject`）。
   - `test/compat-0.3.test.mjs` 20 个（DSH 0.3 兼容回归）：宿主 `apply` 不声明 `compaction`/`connection` 注入；RPC 通过 `ctx.inject(['connection','webServer'])` 延迟注册且 webServer 未就绪前不注册 channel；缺 webServer 注册抛错时只告警不中断 `apply`；token-guard 优先 `agentPresets.serviceFor(agent,'compaction')`、无结果/抛错回退 `agent.ctx`、无任何 compaction 时 2.5M 只告警不 kill；客户端工厂只 `inject: ['slots']` 并注册三处 slot 扩展；`apply` 与渲染阶段读取 `connection` getter 抛错时降级 localStorage 不影响注册；`subagentModeFromSessions` 跨会话解析 `subagentCatalog` 的 mode 并过滤 external/非法值；RowActions 通过标准 props `useSessions` 取 mode 并 `uiWorkspace.openSession(address)`；运行态新增 `attention`/`waiting` 不隐藏、已结束 `done/failed/canceled/inactive` 可隐藏/撤销、「已隐藏 N」入口恢复全部；DOM 选择器用 `[data-activity-item]`/`[data-activity-row]` 属性前缀并用 `statusOfNode` 从后代 row 读 `data-activity-status`（li 无 status、row 挂载后变化、MutationObserver 只监听属性变化、dispose 清理）；另含 3 个进程内负向样本（旧版 row selector 隐藏失效、旧版同步 RPC 注册被拦下、无 agentPresets 且无 host compaction 告警不 kill）。
   - `test/gui-metrics-verify.test.mjs` 10 个（任务合理率契约自动核对）：客户端区块注册（`conversation.session.panel.section` 的 id/label/order、同 id 紧凑值 actions、既有 subagents/header.utilities 槽位仍在）、两行文案口径（4 个串行工作包 → `预估任务合理率 25.0%` / `空转比例 75.0% · 4 个工作包` / `实测任务合理率 待计算`）、`formatReasonablePercent` 数字/对象/旧流程回退/非法值、`workflow/summary` 预估/旧流程回退/实测三态/无流程与树根回退、locale 中英文描述、三份文档关键章节与关键词、以及 8 个故意违规样本（见下）。
2. 每个关键检查都配有**故意违规的坏样本**（负向用例），确认校验会失败：
   - 评估：漏覆盖原模块、包作用域重叠/越界、合并 package 作用域冲突、依赖环/自依赖、阈值倒置、超 `maxPackageMinutes`/`complexitySplitAt`、非法 ID/`writeScopes`（含 C 盘路径）；
   - 指标：未知依赖/自依赖/环、缺失事件或 `complete:false` 不给数值、非法时间、零 makespan；
   - 守卫：无流程写入、Team 下 lead 直接写入/验证、C 盘写入（含 subagent 与无流程）；
   - 工作流：非法计划、C 盘工作区、评估失败无副作用、未改 revision 停止空转、旧流程兼容；
   - token 守护：`enabled=false` 不动作、压缩失败不置已压缩且按去抖重试、拿不到安全祖先回退 `{kind:'user'}`；
   - 隐藏子智能体：隐藏集合里混入 running id 时 running 行仍被保留；空 id / 非法字符 id 被 `hide`/`setHidden` 拒绝；坏 JSON 恢复为空表；C 盘 stateDir/file 被拒绝；缺少 `parentId`/未知端点返回 `ok:false` 错误。
   - 任务合理率：`gui-metrics-verify.test.mjs` 内置 8 个故意违规样本——predicted `reasonableRatio=0.9` 与 `idleRatio=0.75` 不互补（0.9+0.75≠1）、predicted 缺 `packageCount`、摘要缺顶层 `actual`、`reasonablePercent` 写成 `25%`（应为一位小数 `25.0%`）、`itemStats.total` 与分项之和不一致、client.js 区块 label 改成「任务空转率」、docs/DETAIL.md 缺少 `workflow/summary` 端点、locale/zh.json 描述缺「任务合理率」；每个样本断言检查返回非空问题且包含预期差因片段，随后用原始数据/源码复检恢复通过，失败输出存于 `test-artifacts/gui-metrics-badsamples.txt`。
   - DSH 0.3 兼容：compat-0.3 测试内置 2 个坏样本（旧版 selector、旧版同步 RPC 注册）；另做过一次真实变异验证（在插件副本中把 `ctx.inject(['connection','webServer'])` 改为 `ctx.inject(['connection'])`、把 `statusOfNode` 的 `[data-activity-item]` 分支与 `serviceFor` 分支禁用），20 个用例中 6 个按预期失败、退出码 1，恢复副本后 20/20 通过（输出存于 `test-artifacts/badsample-failures.txt`）。
3. 插件注册测试通过：工具参数是合法 JSON Schema（递归校验），注册 1 个守卫、1 个系统提示段落、3 个原有监听器 + token 守护的 `subagent/start`/`subagent/end`/`session/event` 监听（共 6 个监听器）；subagent-hide RPC 在 `connection` 与 `webServer` 都就绪（或测试桩提供 `connection.rpc`）时注册 channel，不改变监听器数量。
4. 安装冒烟：通过 `plugin_manager` 安装/重载后，新会话中 `dev_plan`/`dev_update`/`dev_status` 已注册且 schema 合法（无 `Invalid schema ...` 报错），`dev_status` 可正常返回状态；Web 端 `client.js` 正常加载（slot 注入见 DETAIL.md）。
5. 真实 GUI 验证（0.3.0-rc.2，`http://127.0.0.1:61366`）：在运行中宿主上通过 `plugin_manager` 重载插件后，F5 刷新页面，确认①任务栏（`todo/write` 数据源）显示「任务 5 已完成 · 2 待处理」并可展开 7 个任务模块及其状态圆点；②子智能体面板行尾显示隐藏按钮，点击后该行消失且面板标题出现「已隐藏 1」，点击「已隐藏 1」后全部恢复；③运行日志显示重载后 `token-guard` 不再报 compaction 服务不可用、`subagent-hide` RPC 不再报 `RPC channels require a WebServer`；④会话面板（会话标题栏右侧「子智能体 N」胶囊按钮弹出）出现「任务合理率」区块，截图实测显示 `任务合理率` 标题与紧凑值 `预估 25.0%`、`预估任务合理率 25.0%` / `空转比例 75.0% · 4 个工作包` / `实测任务合理率 待计算` / `待全部模块完成后计算`（active 流程 4 个工作包，实测未冻结）。真实截图与证据见 `test-artifacts/gui-01-session.png` 至 `gui-06-subagent-restored-list.png`、`gui-07-task-reasonableness.png`、`gui-07-task-reasonableness-panel.png`、`gui-reload-evidence.txt`、`gui-reload-evidence-2.txt`。
6. 失败时必须给出具体差异（哪个文件/用例/字段），不能只给 0/1 或“通过”。

### 当前验证状态

- 单元测试：12 个 `test/*.test.mjs` 文件、189 个用例，Node v24.22.3 下 `node --test test/*.test.mjs`（及 `npm test`）实测 `tests 189 / pass 189 / fail 0`（不设 `DSH_DEV_WORKFLOW_TEST_TMP`；完整输出存档 `test-artifacts/test-run-full.txt`），其中 `test/gui-metrics-verify.test.mjs` 10 个任务合理率契约检查含 8 个故意违规样本自检与 `test-artifacts/gui-metrics-badsamples.txt` 归档（单独运行 `node --test test/gui-metrics-verify.test.mjs` 实测 `tests 10 / pass 10 / fail 0`）。2026-12-17 新增/扩充：`test/client-metrics-ui.test.mjs` 13 个、`test/workflow-rpc.test.mjs` 11 个、`test/metrics.test.mjs` 16→18、`test/workflow.test.mjs` 17→19、`test/gui-metrics-verify.test.mjs` 10 个。
- **任务合理率功能已通过 plugin_manager 重载在运行宿主上生效（2026-12-17）**：对 `include:dsh-dev-workflow` 两次执行 `enabled=false → enabled=true`（应用 `application:"applied"`），日志 `Plugin enable include:dsh-dev-workflow: applied`、`plugins.summary ... failed: 0 / notLoaded: 0 / pending: 0`；重载后到日志末尾无 dsh-dev-workflow 的 error/注册失败（仅既有 token-guard 的 compaction 服务不可用 warn，与本次改动无关）。证据 `test-artifacts/gui-reload-evidence-2.txt`（注：verify-agent 没有 plugin_manager 工具，重载由 lead 通过管理接口执行）。
- **真实 GUI 已验证任务合理率区块（Web GUI `http://127.0.0.1:61366`，0.3.0-rc.2）**：重载后切换到会话「任务合理率显示未实现」（active 流程，4 个工作包），打开右上角会话面板，实际可见 `任务合理率` `预估 25.0%`、`预估任务合理率 25.0%`、`空转比例 75.0% · 4 个工作包`、`实测任务合理率 待计算`、`待全部模块完成后计算`；真实截图 `test-artifacts/gui-07-task-reasonableness.png`（1296×848，含面板完整内容）与同图取像素的 2 倍放大裁剪 `test-artifacts/gui-07-task-reasonableness-panel.png`。
- **DSH 0.3 适配已通过 plugin_manager 重载在运行宿主上生效**：2026-12-16 22:24 对 `include:dsh-dev-workflow` 执行 `enabled=false → enabled=true`，日志两条 `Plugin enable include:dsh-dev-workflow: applied`、`plugins.summary ... failed: 0`；重载前旧代码持续报 `token-guard ... 未找到 compaction 服务` 与 `subagent-hide RPC 注册失败 ... RPC channels require a WebServer`，重载后 14:24–14:29 日志中这两类告警均为 0 条（证据 `test-artifacts/gui-reload-evidence.txt`）。
- **真实 GUI 已验证（Web GUI `http://127.0.0.1:61366`，0.3.0-rc.2）**：F5 刷新后①任务栏显示「任务 5 已完成 · 2 待处理」并可展开 7 项（knowledge-host/client/verify、workflow-host/client/verify、cost-tips）；②子智能体面板（`子智能体 8`）已结束行有隐藏按钮，点击 `knowledge-host` 行后该行消失、标题出现「已隐藏 1」，点击「已隐藏 1」后列表恢复 8 行；③RPC/token-guard 日志告警消失。截图：`test-artifacts/gui-01-session.png`、`gui-02-taskbar.png`、`gui-03-subagent-panel.png`、`gui-04-subagent-hidden.png`、`gui-05-subagent-restored.png`、`gui-06-subagent-restored-list.png`。**说明**：宿主 `index.js` 并未提供 "lede/进度" 独立元素（插件无独立 UI 面板，流程进度以任务栏/任务面板呈现），此项以任务栏与子智能体面板为准。
- **流程编排/评估/审核链路尚未完成真实 DSH 会话端到端验证**：评估子agent真实调用、Team 任务流、`subagent/start`/`subagent/end` 归属与审核联动、token 守护在真实 `compaction`/`subagents.interrupt` 服务上的压缩与终止链路仍需在真实会话中实测；在完成前不得宣称端到端已通过。当前会话的实测任务合理率仍为「待计算」（实测未冻结）。
- 历史诊断记录见 `docs/diagnose-findings.md`（其中第 8 节「运行态 DOM/点击验证未完成」、RPC 注册失败等结论已由本轮 0.3 适配与 GUI 实测更新，以本文与 `test-artifacts/` 证据为准）。

## 已知限制

- 流程编排/评估/审核链路尚未完成真实 DSH 会话端到端验证（见上）。
- 隐藏子智能体 UI 已在真实 0.3 GUI 验证隐藏/恢复与「已隐藏 N」入口；但 `client.js` 仍内联与宿主等价的纯逻辑，DOM 选择器与 slot 契约（`[data-activity-item]`/`[data-activity-row]`、`useSessions` props、`subagentCatalog`）绑定 0.3.0-rc.2，后续 DSH 升级若改契约需重新核对。
- 隐藏集合在本机 0.3 宿主已走 RPC 成功注册；若部署环境缺少 `webServer`/`connection.rpc` 或 channel 已被占用，仍会降级为仅浏览器 `localStorage`（键 `dsh-dev-workflow:subagent-hide:<parentId>`），此时刷新/换设备或清本地数据会丢失，`handleSubagentHideRpc` 仍按 `{ok:false,error}` 契约工作。
- 隐藏只影响视图，不删除会话日志、不改 `subagentCatalog`；`localStorage` 降级模式在浏览器/本地数据清理后会丢失隐藏集合（宿主文件仍为准）。
- `client.js` 内联了与 `lib/subagent-hide.js` 等价的纯逻辑（浏览器脚本不能直接 import ESM），两边需要同步维护（测试校验两边过滤结果一致）。
- token 守护按事件 `usage` 累加估算窗口，依赖 `subagent/start` 注册与 `session/event` 携带 usage；0.3 中 compaction 优先经 `agentPresets.serviceFor(agent,'compaction')` 解析，回退 `agent.ctx`，均缺失时降级（告警一次，压缩或终止不生效）。真实 0.3 宿主上已确认不再报「compaction 服务不可用」，但真实触发 `compactIfNeeded`/`interrupt` 的压缩与终止结果仍待专门会话验证。
- 开发任务识别基于工具调用模式匹配；纯文档写操作放行；未知自定义工具/写命令按保守规则处理。
- `apply_patch` 无法提取路径时按代码写处理。
- 需要 `agentTeams`、`subagents` 服务与支持 `outputSchema` 的 `spawn` provider；缺失时评估/审核路径会报错或拒绝。
- 自动审核只在主会话本轮结束时触发；证据不足首次提醒、再次停轮终止。
- 独立评估/审核子agent只读，不自动修改代码；插件无独立 UI 面板（使用内置任务栏与 Team 任务面板）。
- 任务合理率面板通过 DSH 客户端公开 slot `conversation.session.panel.section` / `conversation.session.panel.section.actions` 注入，slot id/label/order 契约与 sessionId 来源（`conversation.session`）按 0.3.0-rc.2 验证；后续 DSH 升级若改 slot 契约或面板容器需重新核对。RPC `workflow/summary` 与 `subagent-hide/*` 共用 channel `/dsh-dev-workflow` 的单个 handler，若 channel 被占用则面板取不到摘要而保持空（不渲染）。
- 旧流程持久化指标可能没有 `reasonableRatio` 字段：`formatReasonablePercent`、`dev_plan`/`dev_update`/`dev_status` 文案与 `workflow/summary` 均按 `1 - idleRatio` 回退推导；若 `idleRatio` 也非法则显示 `—` / `待计算`，不伪造数值。
- 实测空转依赖插件进程内观察到的子agent事件；插件重载/漏事件/非正常结束时标记不完整，不伪造比例。
- 旧流程（无 `evaluation`/`metrics` 字段）可继续 `dev_update` 与 `dev_status`，但不补算评估，指标显示暂无/旧流程。
- 插件状态默认写在 `<插件目录>/.state`（F 盘），不写 C 盘；`subagentHide.stateDir` 解析后位于 C 盘会直接抛错拒绝。
