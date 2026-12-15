# 实现细节

## 文件结构

- `index.js`：插件入口，导出 `name`、`inject`、`apply`；注册工具、守卫、系统提示段落，并监听 `agent/turn-stopping`、`subagent/start`、`subagent/end`。
- `lib/workflow.js`：`DevWorkflowManager`，流程状态机、计划创建/更新、评估接入、实测指标归属与冻结、审核调度、`dev_status` 格式化。
- `lib/evaluate.js`：分发前任务评估模块（纯函数 + schema/提示词）：`EVALUATION_SCHEMA`、`RECOMMENDATIONS`、`THRESHOLD_KEYS`、`buildEvaluationPrompt`、`normalizeSourceItems`、`normalizeEvaluation`、`evaluationToFlowItems`、`normalizeEvaluationResult`。
- `lib/metrics.js`：空转指标纯函数：`MetricsError`、`createPredictedMetrics`、`createActualMetrics`、`formatIdlePercent`、`describeMetrics`。
- `lib/guards.js`：`tools.guard` 拦截器与工具调用分类。
- `lib/shell.js`：shell 命令分类（`read`/`verify`/`write`/`none`）。
- `lib/review.js`：审核子agent提示词、`REVIEW_SCHEMA`、结果归一化与运行。
- `lib/state.js`：`WorkflowStore`，按根会话 id 写 JSON 文件（临时文件 + rename 原子写）。
- `lib/util.js`：校验（id、writeScopes、截图文件头、C 盘路径、前端范围识别）、`todo`/消息结构等工具函数。
- `lib/tools.js`：三个工具的注册与参数校验包装。

## 工具参数 schema（禁止手写畸形 schema）

`ctx.tools.register` 的 `parameters` 必须是完整的 JSON Schema 对象：`{ type: "object", properties: {...}, required: ["..."], additionalProperties: false }`，不能把属性表平铺传进去，也不能在单个属性上写 `required: true`（必填只能是对象级字符串数组）。`test/plugin.test.mjs` 的 `assertValidSchema` 会递归检查这一点；历史上畸形 schema 曾导致所有加载插件的会话请求报 `Invalid schema for function 'dev_plan'`。

`dev_plan` 参数：`goal`（必填）、`background`、`ui`、`items`（必填；项为 `id`、`title`、`writeScopes` 必填，`module`、`description`、`dependsOn`、`estimatedMinutes` 可选）。`dev_update` 参数：`items`、`newItems`、`screenshots`、`summary`。`dev_status` 参数：`{ type: "object", properties: {}, additionalProperties: false }`。三个工具均为 `isConcurrencySafe: () => false`。

## 任务评估（独立评估子agent）

### 触发与调用

`createPlan` 在规范化原始 items 之后、`ensureTeam` / `createTeamTasks` / 保存 flow 之前运行评估：

1. 检查 `subagents.getProvider("spawn")` 存在且 `capabilities.outputSchema === true`；
2. 用 `buildEvaluationPrompt` 构造提示词（要求只读评估、不修改文件、不创建子agent、不调用团队工具、不做运行期派单、最后必须调用一次 `structured_output`）；
3. `startActivation({ provider: "spawn", label: "任务评估", parent: root, prompt, outputSchema: EVALUATION_SCHEMA, delivery: "caller", signal: AbortSignal.any([signal, AbortSignal.timeout(evalTimeoutMs)]) })`；
4. 用 `normalizeEvaluationResult` 解析结果，再用 `normalizeEvaluation(raw, sourceItems, maxItems)` 强校验；
5. `finally` 中释放 dispose 与 activation，避免泄漏。

评估子agent在 flow 创建之前运行，因此不进入实测空转统计。

### EVALUATION_SCHEMA

顶层 `required: ["projectComplexity", "thresholdReason", "thresholds", "modules", "packages"]`、`additionalProperties: false`：

- `projectComplexity`：整数 1–5；
- `thresholdReason`：阈值选择理由文本；
- `thresholds`：`{ splitMinutes, mergeMinutes, maxPackageMinutes, complexitySplitAt, complexityMergeAt }`；
- `modules[]`：对**每个原模块**的评估，`{ id, complexity, estimatedMinutes, recommendation: "keep"|"split"|"merge", reason }`；
- `packages[]`：**最终工作包**，`{ id, title, module, description, writeScopes, dependsOn, originalIds, estimatedMinutes, complexity, recommendation, reason }`。

Schema 只使用 DSH `ObjectJsonSchema` 支持的子集（不写数值/数组上下界等），范围与语义约束由 `normalizeEvaluation` 校验。

### 自适应阈值

评估按项目复杂度自适应给出阈值，**不是硬编码的绝对阈值**。测试基线参考默认值：`splitMinutes: 120`、`mergeMinutes: 20`、`maxPackageMinutes: 60`、`complexitySplitAt: 4`、`complexityMergeAt: 2`，不同项目可使用不同数值。

阈值合法性（不满足即拒绝）：

- 五个值均为有限正数/整数，复杂度阈值为整数；
- `0 < mergeMinutes <= maxPackageMinutes <= splitMinutes`；
- `1 <= complexityMergeAt < complexitySplitAt <= 5`。

阈值语义：

- `splitMinutes`：原模块预计工时 **大于** 该值时必须拆分；
- `complexitySplitAt`：原模块复杂度 **>=** 该值时必须拆分；最终包复杂度必须 **<** 该值；
- `maxPackageMinutes`：每个最终包预计工时上限；
- `mergeMinutes`：合并成员的预计工时之和、以及合并包自身预计工时上限；
- `complexityMergeAt`：可参与合并的原模块复杂度上限（<=）。

### 拆分 / 合并强校验

`normalizeEvaluation` 在 `raw`（对象或 JSON 字符串）和 `sourceItems` 上校验，失败抛 `WorkflowError`（中文错误信息）：

- **原始模块覆盖**：每个原模块在 `modules` 中恰好评估一次，无重复、无未知 id；`complexity` 为 1–5 整数；`estimatedMinutes > 0`。
- **recommendation 语义**：
  - 原模块复杂度 >= `complexitySplitAt` 或预计工时 > `splitMinutes` → 必须 `split`；
  - 原模块 `merge` 仅当复杂度 <= `complexityMergeAt` 且预计工时 <= `mergeMinutes`；
  - 包的 `recommendation` 为 `merge`（`originalIds.length > 1`）时，必须每个成员都满足合并条件、成员总工时 <= `mergeMinutes`、包预计工时 <= `mergeMinutes`、成员 `writeScopes` 两两不重叠（glob 感知、大小写不敏感）；
  - 单原模块包不得标 `merge`；包 recommendation 必须与原模块 recommendation 一致（`keep`→恰好 1 个只含该原模块的包；`merge`→恰好 1 个含多个原模块的包；`split`→至少 2 个派生包）。
- **覆盖与范围**：
  - 每个原模块都必须出现在至少一个最终包的 `originalIds` 中；`originalIds` 不能为空、不能重复、只能引用已知原模块；
  - 最终包 `writeScopes` 不得超出其 `originalIds` 对应原模块的范围（子集校验，glob 感知）；
  - 拆分时原模块的每条 `writeScopes` 都必须被某个派生包覆盖；同一文件分给两个包会被判定为重叠；
  - 最终包 `writeScopes` 两两不重叠（glob 感知，含 `**`）。
- **包约束**：`packages` 非空且数量 <= `maxItems`；包 id 合法且唯一；`title` 非空；每个包 `complexity < complexitySplitAt` 且 `estimatedMinutes <= maxPackageMinutes`。
- **作用域合法性**：`writeScopes` 非空、相对路径、禁止绝对路径/盘符/C 盘/`~`/`..`/空段/`.` 段（`lib/util.js` 规范化反斜杠与首尾空白）。
- **依赖图**：`dependsOn` 去重、最多 20 个、只能引用已存在的最终包 id、禁止自依赖、禁止成环（`validateGraph`）。
- **ID**：`^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$`。

### 评估结果转换

`evaluationToFlowItems(evaluation)` 把最终包转换为 `flow.items`（独立副本），保留 `estimatedMinutes`、`complexity`、`originalIds`、`recommendation`、`reason`、`writeScopes`、`dependsOn` 等字段；同时校验重复包 id、非法 scope 与空 `packages`。

### fail-closed

评估调用或校验的任何失败（provider 不存在/不支持 `outputSchema`、超时/中止、子agent 非正常结束、无结构化结果、schema 校验失败、覆盖/重叠/依赖/阈值违例）都会抛 `WorkflowError`，并且发生在任何副作用之前：**不创建 Team 任务、不写入 `WorkflowStore`、不写 `todo/write`**。`createPlan` 不会保存半成品流程。

## 空转指标

### 预估空转（`createPredictedMetrics`）

输入最终包数组（每项有 `estimatedMinutes > 0` 与 `dependsOn`），纯函数，无空数组返回 `null`，非法字段/未知依赖/自依赖/环抛 `MetricsError`：

- 按依赖 DAG 计算关键路径工时 `makespan`（`finish(id) = estimatedMinutes(id) + max(finish(dep))`），多路径取最长路径；
- `n = 包数`，`busy = sum(estimatedMinutes)`，窗口总量 `totalWindow = n * makespan`；
- `idleRatio = (n * makespan - sum(est)) / (n * makespan) = 1 - sum(est) / (n * makespan)`，钳制在 `[0, 1]`；
- 字段：`{ kind: "predicted", idleRatio, agentCount, packageCount, makespanMinutes, busyMinutes, totalWindowMinutes, complete: true }`。

`dev_plan` 成功时计算并存入 `flow.metrics.predicted`；`dev_update` 追加 `newItems` 且所有项都有合法 `estimatedMinutes` 时重算，重算失败保留旧值。

### 实测空转（`createActualMetrics`）

输入执行子agent runs：`[{ agentId, startedAt, endedAt, complete?, runId? }]`。纯函数，无数据返回 `null`，非数组抛 `MetricsError`：

- `n = distinct agentId 数`；
- `makespanMs = max(endedAt) - min(startedAt)`（按所有 run 的时间窗）；
- `busyMs = sum(endedAt - startedAt)`：同一 agent 多次 run 时长相加，中间空档计为空转；
- `idleRatio = 1 - busyMs / (n * makespanMs)`，钳制在 `[0, 1]`；
- 字段：`{ kind: "actual", idleRatio, agentCount, runCount, makespanMs, busyMs, totalWindowMs, complete, missingCount, invalidCount, reason }`。

完整性规则（**缺失数据不伪造比例**）：

- run 缺 `agentId`/`startedAt`/`endedAt`、`complete === false`、时间为非有限数/负数、`endedAt < startedAt` → `complete: false`，所有比例与耗时字段为 `null`，只保留计数与说明；
- `makespanMs === 0`（所有 run 零时长）→ `complete: true` 但 `idleRatio: null` 并附说明；
- 没有观察到执行子agent → 不产生 `actual`（展示为「暂无可用数据」）。

### 实测事件归属与冻结（`lib/workflow.js`）

- `index.js` 注册 `ctx.on("subagent/start", ...)` 与 `ctx.on("subagent/end", ...)`；事件 info 含 `id`（子会话 id）、`parentSessionId`、`runId`、`provider`、`local`，end 另有 `stopReason`。
- **归属**：维护 `parentById`（子会话→父会话）观察到的父子链，`resolveTreeRoot(sessionId)` 向上回溯到能匹配到活动流程的根会话；`subagent/start` 在事件是 root-scoped 时可看到整棵树。
- **排除评估子agent**：评估子agent在 flow 保存之前运行，此时没有对应流程状态，自然不会记录。
- **排除审核子agent**：审核子agent在全部模块完成之后启动；实测在**最后一个模块完成时冻结**（`metrics.actualFrozen = true`），冻结后不再接受新的 start/end 记录，因此审核子agent不计入。
- **只记录执行子agent**：flow 必须处于 `active` 且未冻结；`subagentRuns` 按 `runId` 去重，start 记录 `{ runId, agentId: 子会话id, parentSessionId, startedAt: Date.now(), endedAt: null, complete: false, stopReason: null }`，end 回填 `endedAt`、`complete = stopReason === "completed"`、`stopReason`；缺 start 的 end 被忽略。
- **冻结**：`freezeActualMetrics` 把 `flow.subagentRuns` 交给 `createActualMetrics`，写入 `flow.metrics.actual` 并置 `actualFrozen = true`。若因插件重载/漏事件导致数据不完整，结果为 `complete: false`，不报告比例；若没有任何 run，`actual = null`（展示「暂无可用数据」）。旧流程（无 `metrics` 字段）在首次更新/完成时按需创建，不会崩。
- 事件处理中的异常只记日志（`ctx.logger("dsh-dev-workflow").warn`），不影响主流程与工具调用。

### `dev_status` 展示

同时展示评估与双口径指标：

- 任务评估：原模块数→工作包数、`projectComplexity`、阈值与阈值理由、拆分/合并说明、每包预计工时/复杂度/动作/originalIds/理由/依赖；旧流程显示「旧流程暂无评估数据」。
- 空转比例：预估比例（或「暂无可用数据」）；实测未冻结显示「待全部模块完成后计算」、冻结但无 run 显示「暂无可用数据（未观察到执行子agent）」、有数据时显示比例、`agentCount`/`makespan`/`busy`/是否完整，并注明「仅统计观察到的执行子agent；评估与审核子agent不计入」；旧流程显示「暂无空转指标（旧流程）」。
- `dev_update` 的最后一项完成返回摘要中也会带「空转指标已冻结」及预估/实测结果。

## 状态机

状态持久化结构 `{ rootId, flow }`，`flow` 字段：

- `status`：`active` → `reviewing` → `passed` / `exhausted` / 回到 `active`
- `revision`：每次 `dev_update` 成功递增
- `round`：已进行的独立审核轮数
- `items[]`：`{ id, title, module, description, writeScopes, dependsOn, status, tests, notes, teamTaskId, estimatedMinutes?, complexity?, originalIds?, recommendation?, reason? }`（最终工作包字段由评估转换而来）
- `evaluation`：评估摘要 `{ projectComplexity, thresholdReason, thresholds, modules }`（旧流程可能没有）
- `metrics`：`{ predicted, actual, actualFrozen, updatedAt }`（旧流程可能没有）
- `subagentRuns[]`：实测原始 run 记录（旧流程可能没有）
- `screenshots[]`、`summary`、`requiresScreenshots`、`ui`
- `review`：最近审核结果 `{ verdict, summary, tests, screenshots, blockingIssues, round, revision, at }`
- `reviewForRevision`：该审核针对的 revision，用于检测「审核失败后未改动」
- `nudgedRevision`、`evidenceNudged`：证据不足提醒去重与是否已提醒过一次

流程创建后 `revision=1`。`updatePlan` 先在 `structuredClone` 草稿上校验，全部通过后才落盘并同步任务栏，失败不会污染状态。评估失败发生在流程创建前，更不会留下状态。

## Team 同步

- `createPlan` 评估通过后调用 `agentTeams.setEnabled(root, true)`，再按拓扑序 `createTask`，`subject` 为 `[id] title`（截断 200 字符），携带 `writeScopes`，`blockedBy` 用已创建任务 id；创建失败回滚已创建任务。
- 任务的完成校验在 `assertTeamDone`：必须在 `completed` 状态且 `ownerId` 非根会话（非 lead）；`collectEvidenceIssue` 在停轮时再检查一次。
- 模块状态映射为团队任务状态由子agent通过团队任务工具完成；本插件不自动 claim/complete 团队任务，**也不在运行期自动派单**，主 agent 需自行按最终工作包用 `subagent`/`subagent_fork` 委派。

## 任务栏同步

每次 `dev_plan` / `dev_update` 向根会话追加 `todo/write` 事件：`{ todos: items.map(item => ({ content: "id · title", status: item.status })) }`。这是内置任务栏唯一数据源，复用其完成态 UI；不使用独立面板。不要用 `todo_write` 绕过。

## 守卫

`ctx.tools.guard((execution) => string | undefined)` 在工具执行前同步运行：

- **C 盘开发红线（最先判断）**：`detectCDriveWrites` 检查写入类工具的路径参数、`apply_patch` 提取路径、shell 的写/验证类命令是否指向 `C:`，以及 `executionCwd` 是否在 C 盘；命中即拒绝，对 root 和 subagent 都生效。只读 shell 命令放行。`createPlan` 也会拒绝 C 盘工作区。
- 分类为 `code-write`：
  - 流程非 `active`：拒绝并提示先 `dev_plan`；
  - `active` + Team 开启 + 调用者是根会话：拒绝 lead 直接改代码，要求委派子agent。
- 分类为 `verify`（测试/构建/lint/安装等）：
  - 仅当流程 `active` + Team 开启 + 调用者是根会话时拒绝，要求子agent执行。
- 子agent的代码写入与验证命令放行（受状态校验约束的是 lead 的 `dev_update`）。
- 任何异常都返回拒绝信息（fail-closed），避免守卫失效放行。

`isCodeFile` 判定：代码/配置扩展名（js/ts/py/json/yaml/env/lock/构建配置等）、`.github/`、`CMakeLists.txt`；`.md`/文档放行。`apply_patch` 从 `*** Add/Update/Delete/Move` 行提取路径；无法提取时按 `code-write` 处理。

## 完成证据

- 模块 `completed`：`tests` 非空且全部 `pass`。
- UI 任务（`ui=true` 或最终 `writeScopes` 命中前端扩展名/目录）：`screenshots` 非空，且每个路径存在、扩展名合法、文件头匹配 PNG/JPEG/GIF/WebP/BMP。
- 证据不足时的停轮处理：第一次 `steer` 提醒补齐；同一状态再次停轮则标为 `exhausted` 并记录审核失败（不再空转）。

## 独立审核

- 触发：根会话 `agent/turn-stopping`，且流程 `active`、所有模块 `completed`、证据齐全、无进行中审核。
- 子agent：`subagents.startActivation({ provider: "spawn", label: "独立测试审核", parent: root, delivery: "caller", outputSchema: REVIEW_SCHEMA, ... })`，超时取 `reviewTimeoutMs` 与父 signal 的组合。
- 审核提示词要求：不修改生产代码/测试/配置，不创建子agent；重新运行声明测试；只读 git 检查改动；查看截图的真实内容；最后调用 `structured_output` 返回固定 schema。
- 结果归一化：`structured` 优先，否则从文本/输出中尝试解析 JSON；`verdict` 非 `pass` 或存在阻断问题都按 `fail`；子agent未正常结束（`stopReason !== "completed"`）按失败轮次处理。
- 轮次：`fail` 且 `round < maxReviewRounds` → `active`，`steer` 阻断问题（主 agent 必须 `dev_update` 使 revision 变化）；`round >= max` → `exhausted`；`pass` → `passed`。
- 防空转：停轮时若 `reviewForRevision === revision`（上一轮失败后没有任何任务证据变化），直接终止。
- 并发：`this.reviews` 按根会话 id 防止重复进入审核；审核期间 `updatePlan` 拒绝。

## 失败处理

- 评估失败：抛 `WorkflowError`，不建 Team 任务、不写状态、不写任务栏（fail-closed）。
- 审核启动/执行异常：记为该轮失败（`review.summary` 含错误），未到上限则回到 `active` 并说明；到上限则终止。
- 父 signal 中止：回滚本轮 round 并保持 `active`，不把中止计为失败。
- 日志：`ctx.logger("dsh-dev-workflow")` 记录审核、停轮与子agent事件处理异常，不影响主流程。

## 配置与持久化

`WorkflowStore` 目录优先级：`config.stateDir` → 环境变量 `DSH_DEV_WORKFLOW_STATE_DIR` → `<插件目录>/.state`，按根会话 id 存 `<base64url(rootId)>.json`；写入使用临时文件 + rename 原子替换。`peek()` 只读不创建文件/不产生副作用，供事件归属时读取流程。状态与 DSH session 日志分离，因此会话恢复后仍可读。若加载到 `reviewing` 状态（异常中断），会恢复为 `active`。

## 测试

全部用例直接 `node test/<file>.mjs` 运行，**不能用 `node --test`**（本机沙箱禁止 test runner 启动子进程）。当前合计 85 个：

| 文件 | 用例数 | 覆盖 |
|---|---|---|
| `test/shell.test.mjs` | 4 | shell 命令分类（只读/验证/写入/空） |
| `test/guards.test.mjs` | 9 | apply_patch 路径提取、写工具分类、C 盘写入检测、无流程/Team lead/流程结束拦截、C 盘 root 与 subagent 拦截 |
| `test/evaluate.test.mjs` | 38 | 评估 schema 子集、基线/拆分/合并/保持、自适应阈值、JSON 字符串、覆盖/重叠/越界/阈值/依赖环/非法 ID 与 scope 等拒绝用例、提示词、转换、归一化 |
| `test/metrics.test.mjs` | 16 | 预估公式（并行/链式/单任务/多路径/空/非法/依赖错误）、实测公式（多 agent/同 agent 多 run/单 agent/缺失/非法/零 makespan）、空输入、百分比与摘要 |
| `test/workflow.test.mjs` | 17 | Team 任务/任务栏、非法计划、C 盘拒绝、更新与证据、截图与一次提醒、审核通过/失败/3 轮/不改进终止/审核子agent失败、评估工作包接入、`dev_status` 双指标、评估失败 fail-closed、事件归属与冻结、缺失不伪造、旧流程兼容、预估按需重算 |
| `test/plugin.test.mjs` | 1 | 注册工具/守卫/系统提示/监听器，递归校验工具 schema 合法 |

## 验证与限制

- 单元测试：在 `F:\DeepseekHarness\dsh-dev-workflow` 逐个执行上述 6 个文件，全部通过（退出码 0）。
- 安装冒烟：通过 `plugin_manager({ action: "install_bundle", target: "F:\\DeepseekHarness\\dsh-dev-workflow" })` 安装/重载后，在新会话确认 `dev_plan`、`dev_update`、`dev_status` 注册成功且 schema 合法，并调用 `dev_status` 无报错。
- **尚未在真实 DSH 会话中完成端到端验证**：评估子agent真实调用、Team 任务认领、`subagent/start`/`subagent/end` 事件归属与独立审核的完整运行链路仍待实测，文档不宣称已端到端通过。
