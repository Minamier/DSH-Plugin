# 实现细节

## 文件结构

- `index.js`：插件入口，导出 `name`、`inject`、`apply`；注册工具、守卫、系统提示段落，并监听 `agent/turn-stopping`、`subagent/start`、`subagent/end`；在 `connection`+`webServer` 就绪时注册 `/dsh-dev-workflow` channel（同时承载 `subagent-hide/*` 与 `workflow/summary`）。
- `lib/workflow.js`：`DevWorkflowManager`，流程状态机、计划创建/更新、评估接入、实测指标归属与冻结、审核调度、`dev_status` 格式化。
- `lib/evaluate.js`：分发前任务评估模块（纯函数 + schema/提示词）：`EVALUATION_SCHEMA`、`RECOMMENDATIONS`、`THRESHOLD_KEYS`、`buildEvaluationPrompt`、`normalizeSourceItems`、`normalizeEvaluation`、`evaluationToFlowItems`、`normalizeEvaluationResult`。
- `lib/metrics.js`：任务合理率与空转指标纯函数：`MetricsError`、`createPredictedMetrics`、`createActualMetrics`、`formatIdlePercent`、`formatReasonablePercent`、`describeMetrics`；预估/实测指标同时带 `reasonableRatio = 1 - idleRatio`（`idleRatio` 为 null 时 `reasonableRatio` 为 null）。
- `lib/workflow-rpc.js`：`workflow/summary` 只读摘要 RPC（`WORKFLOW_SUMMARY_ENDPOINT`、`createWorkflowSummary`、`handleWorkflowRpc`、`sessionIdFromPayload`）：按 `manager.store.peek(sessionId)` → `resolveTreeRoot` 树根回退读取 `{ rootId, flow }` 状态，输出 `hasFlow/sessionId/rootId/goal/status/revision/itemStats/predicted/actual/updatedAt`；永不抛错（未知会话/无流程返回 `hasFlow:false` 空摘要）。
- `lib/guards.js`：`tools.guard` 拦截器与工具调用分类。
- `lib/shell.js`：shell 命令分类（`read`/`verify`/`write`/`none`）。
- `lib/review.js`：审核子agent提示词、`REVIEW_SCHEMA`、结果归一化与运行。
- `lib/state.js`：`WorkflowStore`，按根会话 id 写 JSON 文件（临时文件 + rename 原子写）。
- `lib/util.js`：校验（id、writeScopes、截图文件头、C 盘路径、前端范围识别）、`todo`/消息结构等工具函数。
- `lib/tools.js`：三个工具的注册与参数校验包装。
- `lib/subagent-hide.js`：隐藏视图过滤纯函数（无副作用、无 DSH 依赖，可单测）。
- `lib/subagent-hide-store.js`：宿主侧隐藏集合持久化存储（按父会话存 `<stateDir>/subagent-hide.json`）。
- `lib/subagent-hide-rpc.js`：宿主 RPC 适配（channel `/dsh-dev-workflow`）。
- `client.js`：web 客户端插件入口（`package.json` 的 `dsh.client` 声明 `platform: "web"`；DSH 0.3 下仅声明 `inject: ['slots']`，通过 `slots.inject/register` 注册行内隐藏动作、面板 `subagents` 动作、header 隐藏驱动、`conversation.session.panel.section` 上的 `dsh-dev-workflow-metrics` 区块（`label: '任务合理率'`、`order: 150`）及其 `conversation.session.panel.section.actions` 紧凑值；`connection` 惰性获取并在缺失/抛错时降级 `localStorage`；metrics store 每 1500ms 轮询 `workflow/summary`，`__logic` 导出 `formatMetricsRows`/`formatMetricsCompact`）。
- `test/*.test.mjs`：内置 test runner 用例（见「测试」节，共 12 个文件，含 `test/gui-metrics-verify.test.mjs` 任务合理率契约核对并随通配自动运行）；`test/helpers.mjs` 提供宿主/客户端测试桩与临时目录解析（默认 `<插件目录>/test-artifacts/.tmp/tests`，可用 `DSH_DEV_WORKFLOW_TEST_TMP` 覆盖）。

## 隐藏已结束的子智能体（subagent-hide）

### 语义与约束

- **纯前端视图过滤**：只决定「展示哪些行」，不删除会话日志、不改 `subagentCatalog`、不改 DSH 自身源码。
- **可隐藏状态**：`running`/`starting`/`pending` 为运行中（不可隐藏，即使 id 被误写进隐藏集合也**不会**被过滤掉）；其余状态（`done`/`failed`/`canceled`/`cancelled`/`inactive`/`completed`/`error` 及未知值）视为已结束、可隐藏。
- **按父会话存储**：隐藏集合以当前会话 `sessionId`（父会话）为键，`Map<parentId, Set<childId>>`；子智能体行 id 为子会话 id。
- **未知 id 忽略**：隐藏集合里不存在于当前 items 的 id 不报错、不产生幽灵行。
- **行 id 兼容**：`itemIdOf` 依次取 `id` / `itemId` / `key`（非空字符串）。

### 纯函数（`lib/subagent-hide.js`）

| 导出 | 作用 |
|---|---|
| `SUBAGENT_RUNNING_STATUSES` / `SUBAGENT_ENDED_STATUSES` | 运行中与已结束状态集合（常量） |
| `isSubagentRunning(item)` / `isSubagentItemHideable(item)` | 行/状态是否运行中、是否可隐藏 |
| `itemIdOf(item)` | 取行 id |
| `filterHiddenSubagents(items, hiddenIds)` | 返回新数组：已隐藏且已结束的行移除，running 保留，顺序保持，不改入参 |
| `countHiddenSubagents(items, hiddenIds)` | 当前 items 中已隐藏且可隐藏的行数（「已隐藏 N」用） |
| `splitHiddenSubagents(items, hiddenIds)` | `{ items, hidden }`：拆出已隐藏的已结束行及其 id 列表 |
| `toHiddenSet(hiddenIds)` | 归一化 Set/数组/可迭代对象/普通对象 → `Set<string>` |
| `normalizeHideRequest(parentId, childId)` | 规范化 `{ parentId, childId }`（trim，非法给空串） |
| `hiddenStorageKey(parentId)` | `dsh-dev-workflow:subagent-hide:<parentId>`（空 parent 为 `unknown`） |
| `isValidSubagentId(id)` | 严格 id 校验：`^[A-Za-z0-9][A-Za-z0-9_.:-]*$`，长度 <= 128 |

### 宿主持久化（`lib/subagent-hide-store.js`）

- 文件：`<stateDir>/<file>`，默认 `<插件目录>/.state/subagent-hide.json`（`stateDir` 优先级：`config.subagentHide.stateDir` → `config.subagentHideDir` → `config.stateDir` → 环境变量 `DSH_DEV_WORKFLOW_STATE_DIR` → `<插件目录>/.state`；`file` 默认 `subagent-hide.json`，可给相对 `stateDir` 的名字或绝对路径）。
- 文件格式（version 1）：
  ```json
  { "version": 1, "updatedAt": "...", "hidden": { "<parentId>": ["<childId>"] } }
  ```
- **C 盘拒绝**：`assertNonCDrivePath` 对原始字符串与 `path.resolve` 结果都做 `isCDrivePath` 检查，落在 C 盘直接抛 `WorkflowError`（不静默回退）。
- **坏数据恢复**：缺文件、坏 JSON、`version` 不匹配、`hidden` 不是对象、父键含控制字符/`/`/`\`、子项不是字符串或含非法字符 → 该部分被清洗/整体恢复为空表；不会抛错，load 阶段也不写盘。
- **写入**：每次写先重读磁盘，保留本模块不认识/内存里没有的其它 `parentId` 键；写临时文件 `${filePath}.${pid}.${Date.now()}.tmp` 再 `rename` 原子替换；空集合不写空键。
- **API**：`createSubagentHideStore({ stateDir, file })` 返回 `{ stateDir, file, load, reload, listHidden, hide, unhide, isHidden, setHidden, snapshot }`；`hide`/`setHidden` 对 parentId/childId 做 `normalizeSessionId` 校验（非空、<=128、安全字符、以字母数字开头），非法即抛 `WorkflowError`；`unhide` 对不存在的 parent 返回 `[]`。
- `resolveSubagentHideConfig(config)` 接受插件根配置（含 `subagentHide` 段）或该段本身，返回 `{ enabled, stateDir, file }`；`enabled` 默认 `true`。

### 宿主 RPC（`lib/subagent-hide-rpc.js`）

- channel：`/dsh-dev-workflow`；注册调用 `ctx.connection.rpc.handle(channel, handler)`（`connection` 通过 `ctx.get('connection')` 或 `ctx.connection` 获取）。
- **DSH 0.3 延迟注册（`index.js`）**：0.3 要求 RPC channel owner 必须已注入 `webServer`（否则报 `connection: RPC channels require a WebServer`）。`index.js` 在 `apply` 中改为 `ctx.inject(['connection', 'webServer'], (readyCtx) => { ... registerSubagentHideRpc(readyCtx, store, ...) ... })`，webServer 未就绪前不注册；`ctx.inject` 不可用时才退回直接尝试注册。注册抛错只 `logger.warn`，不影响插件 `apply` 与其它监听器。
- 端点（`SUBAGENT_HIDE_ENDPOINTS`）：`list`、`hide`、`unhide`、`set`；也接受带前缀的 `subagent-hide/list|hide|unhide|set`。
- 请求 payload：`{ parentId, childId }`（`parentSessionId` / `sessionId` / `id` 也可作为 parentId 兼容字段）或 `{ parentId, childIds: [] }`；`set` 缺 `childIds` 视为清空。
- 响应：成功 `{ ok: true, value: { parentId, hidden: string[] } }`；失败 `{ ok: false, error: { code, message, details: {} } }`，`code` 为 `invalid-request`（缺 parentId、非法 id、存储抛错）或 `not-found`（未知端点）。
- 注册行为：`registerSubagentHideRpc(ctx, store, { enabled })` 在 `enabled === false` 或无 `connection.rpc.handle` 时返回 `null`（静默跳过，不破坏 listeners）；`rpc.handle` 抛错只记 `logger.warn` 并返回 `null`，不抛到插件 `apply`。`index.js` 在 `ctx.inject(['connection','webServer'])` 回调中经 `manager.getSubagentHideStore()` 拿 store 后注册，异常只记日志。
- `handleSubagentHideRpc(store, endpoint, payload)` 可直接单测。

### 客户端（`client.js`）

- 格式：`window.__ModuleLoader__.load({ id: 'dsh-dev-workflow', factory(require) { return { name, inject: ['slots'], apply(ctx), __logic } } })`；浏览器脚本不能直接 import ESM，因此内联了一份与宿主纯函数语义一致的过滤逻辑，导出在 `__logic` 供 vm 测试。`inject` 只声明 `slots`，`apply` 中用 `ctx.slots.inject` / `ctx.slots.register` 注册三处扩展；0.3 的 slot 注册不再依赖其它服务注入。
- **slot 挂载点**：
  1. 行内操作 `conversation.session.panel.activity.item.actions`（key `subagents`，`priority: -10` 遮蔽内置 ui-subagent 的侧栏箭头）：已结束行渲染眼睛按钮（`data-dsh-dw-subagent-hide="hide|undo"`），点击 `hideStore.hide/unhide(sessionId, itemId)`；运行中行渲染 `data-dsh-dw-subagent-open` 箭头。RowActions 组件改用标准 props `useSessions` 读取会话状态，由 `subagentModeFromSessions` 从 `state.projectionsBySession[*].values.subagentCatalog` 解析 mode，再由 `subagentChildAddress(parent, child, mode)` 生成子会话地址并调用 `uiWorkspace.openSession(address)`（0.3 起不再假设旧版 `openSession({ parentSessionId, childSessionId, mode })` 入参）。
  2. 区块标题右侧 `conversation.session.panel.section.actions`（key `subagents`）：隐藏数 > 0 时渲染「已隐藏 N」按钮（`data-dsh-dw-subagent-show-all`，`title` 为恢复提示），点击 `hideStore.clear(sessionId)` 恢复全部；为 0 时渲染隐藏占位 `span[data-dsh-dw-subagent-hidden-count="0"]` 保持挂载。
  3. 常驻驱动 `conversation.session.header.utilities`（id `dsh-dev-workflow-hide-driver`，`order: 100`）：随 `sessionId` 调 `hideStore.refresh(sessionId)`，并把隐藏集合同步给 `domHider.update(sessionId, set)`。
  4. 卸载清理 effect：`domHider.dispose()` 断开观察器、移除注入样式。
- **DOM 视觉隐藏（DSH 0.3 适配）**：注入 `<style id="dsh-dev-workflow-subagent-hide-style">`，规则用属性前缀 `[data-activity-item][data-dsh-dw-hidden]` / `[data-activity-row][data-dsh-dw-hidden]` → `display:none!important`（不再绑定 `li`/`div` 标签名，0.3 的行容器标签可能变化）。`statusOfNode(node)` 先读节点自身的 `data-activity-status`，缺失时从后代 `[data-activity-row]` 的 `data-activity-status` 读取（并兼容旧属性回退）；`MutationObserver`（`doc.body`，`attributes + childList + subtree`）监听列表与属性变化后重扫，按 `[data-activity-item]`/`[data-activity-row]` 取 id、按 `statusOfNode` 取状态；仅对「id 在隐藏集合里 **且** 状态非运行中」的节点与行本体打 `data-dsh-dw-hidden="1"`，其余移除该属性；`dispose()` 断开观察器、清理隐藏属性和注入样式。
- **运行态判定**：`RUNNING_STATUSES` 含 `attention`/`waiting`/`running`/`starting`/`pending`（0.3 新增 `attention`/`waiting` 需要等待，不可隐藏）；其余（`done`/`failed`/`canceled`/`cancelled`/`inactive`/`completed`/`error` 等）视为已结束，可隐藏。
- **响应式**：`createHideStore(connection, fallback)` 暴露 `version/subscribe/snapshot/refresh/hide/unhide/clear`；组件用 `useSyncExternalStore`（不存在时退回 `useState + useEffect`）。
- **持久化与降级**：`connection` 通过惰性 getter 获取，`apply` 阶段与组件渲染阶段都不假设它已就绪（`apply` 阶段读取 `connection` 抛错也不影响 slot 注册与页面渲染）；无 connection 或 RPC 返回非 `ok` / 抛错时降级为只写 `localStorage`（键 `dsh-dev-workflow:subagent-hide:<parentId>`，JSON 字符串数组）；`refresh()` 以宿主 `list` 返回值覆盖本地缓存并回写 localStorage；写时两边都写，本地立即生效。
- 行内按钮处于「已隐藏」状态时行本身已被 `display:none`，恢复统一通过区块标题右侧「已隐藏 N」入口完成。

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

## 任务合理率与空转指标

**任务合理率 = 100% - 空转比例**：`reasonableRatio = 1 - idleRatio`，预估与实测指标对象均带该字段（缺省 `idleRatio` 为 null 时 `reasonableRatio` 也为 null）；`formatReasonablePercent(value)` 接受数字（合理率 0..1）或指标对象（读 `reasonableRatio`，旧流程缺该字段时按 `1 - idleRatio` 回退），保留一位小数（如 `0.25` → `25.0%`），非法值返回 `—`。`dev_plan`、`dev_update`（最后一项完成冻结摘要）与 `dev_status`（「任务合理率与空转比例」章节）同时输出预估/实测的任务合理率与空转比例。

### 预估空转（`createPredictedMetrics`）

输入最终包数组（每项有 `estimatedMinutes > 0` 与 `dependsOn`），纯函数，无空数组返回 `null`，非法字段/未知依赖/自依赖/环抛 `MetricsError`：

- 按依赖 DAG 计算关键路径工时 `makespan`（`finish(id) = estimatedMinutes(id) + max(finish(dep))`），多路径取最长路径；
- `n = 包数`，`busy = sum(estimatedMinutes)`，窗口总量 `totalWindow = n * makespan`；
- `idleRatio = (n * makespan - sum(est)) / (n * makespan) = 1 - sum(est) / (n * makespan)`，钳制在 `[0, 1]`；
- 字段：`{ kind: "predicted", idleRatio, reasonableRatio, agentCount, packageCount, makespanMinutes, busyMinutes, totalWindowMinutes, complete: true }`。

`dev_plan` 成功时计算并存入 `flow.metrics.predicted`；`dev_update` 追加 `newItems` 且所有项都有合法 `estimatedMinutes` 时重算，重算失败保留旧值。

### 实测空转（`createActualMetrics`）

输入执行子agent runs：`[{ agentId, startedAt, endedAt, complete?, runId? }]`。纯函数，无数据返回 `null`，非数组抛 `MetricsError`：

- `n = distinct agentId 数`；
- `makespanMs = max(endedAt) - min(startedAt)`（按所有 run 的时间窗）；
- `busyMs = sum(endedAt - startedAt)`：同一 agent 多次 run 时长相加，中间空档计为空转；
- `idleRatio = 1 - busyMs / (n * makespanMs)`，钳制在 `[0, 1]`；
- 字段：`{ kind: "actual", idleRatio, reasonableRatio, agentCount, runCount, makespanMs, busyMs, totalWindowMs, complete, missingCount, invalidCount, reason }`。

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

### 任务合理率与会话面板 / `workflow/summary` RPC

- **RPC**：channel `/dsh-dev-workflow`（与 subagent-hide 共用单个 `rpc.handle`，由 `registerSubagentHideRpc` 的 handler 先尝试 `handleWorkflowRpc`，返回 null 再交给 subagent-hide 处理器），endpoint `workflow/summary`，payload `{ sessionId }`（兼容 `{ id }`）。返回外层 `{ ok: true, value: summary }`：
  - 顶层字段：`hasFlow, sessionId, rootId, goal, status, revision, itemStats{ total, completed, inProgress, pending }, predicted, actual, updatedAt`。
  - `predicted`：`null` 或 `{ reasonableRatio, idleRatio, reasonablePercent, idlePercent, agentCount, packageCount, makespanMinutes, busyMinutes, totalWindowMinutes }`。旧流程缺 `reasonableRatio` 时用 `clamp01(1 - idleRatio)` 推导；百分比来自 `formatReasonablePercent`/`formatIdlePercent`（非法 ratio 输出 `—`）。
  - `actual`：`null` 表示实测未冻结（界面显示「实测任务合理率 待计算」）；已冻结但未观察到执行子agent → `{ frozen: true, available: false, reasonableRatio: null, idleRatio: null, reasonablePercent: '—', idlePercent: '—', agentCount: 0, complete: false, reason: '未观察到执行子agent' }`；有 actual 时 `available = complete === true && idleRatio 为数字`，`reason` 透传 actual.reason。
  - 无流程/未知会话：`hasFlow: false` 空摘要（`sessionId` 回显、其余为 null 或 0），不抛错。
- **客户端面板**：`client.js` 注册 `conversation.session.panel.section`（`id: 'dsh-dev-workflow-metrics'`, `order: 150`, `label: '任务合理率'`）与同 id 的 `conversation.session.panel.section.actions` 紧凑值；`MetricsSection`/`MetricsSectionActions` 共享同一 metrics store，按当前会话 id 每 1500ms 轮询 `workflow/summary`，失败保留上次成功数据；`hasFlow !== true` 或无 sessionId 时返回 null（slot 不渲染空区块）。
- **文案口径**（`formatMetricsRows` / `formatMetricsCompact`）：
  - 预估：`预估任务合理率 25.0%` / `空转比例 75.0% · 4 个工作包`（工作包数优先 `itemStats.total`，回退 `predicted.packageCount`）；`predicted=null`：`预估任务合理率 —` / `暂无可用预估数据`。
  - 实测未冻结：`实测任务合理率 待计算` / `待全部模块完成后计算`；冻结不可用：`实测任务合理率 —` / `暂无可用数据（<reason>）`；可用：`实测任务合理率 <值>` / `空转比例 <空转> · <N> 个执行 agent`。
  - 紧凑值：有预估 `预估 25.0%`；无预估但有可用实测 `实测 <值>`；否则 `预估 —`；无流程返回 null。
- **真实 GUI 验证**（2026-12-17，0.3.0-rc.2，`http://127.0.0.1:61366`）：`plugin_manager` 重载后切换到含 active 流程的会话「任务合理率显示未实现」（4 个工作包），打开会话面板可见 `任务合理率` `预估 25.0%`、`预估任务合理率 25.0%`、`空转比例 75.0% · 4 个工作包`、`实测任务合理率 待计算`、`待全部模块完成后计算`。截图 `test-artifacts/gui-07-task-reasonableness.png`（1296×848）及 2 倍放大面板裁剪 `gui-07-task-reasonableness-panel.png`；重载日志 `test-artifacts/gui-reload-evidence-2.txt`；故意违规样本输出 `test-artifacts/gui-metrics-badsamples.txt`。
- **故意违规样本**（`test/gui-metrics-verify.test.mjs`，8 个）：`reasonableRatio` 与 `idleRatio` 不互补、predicted 缺字段、缺顶层 `actual`、百分比格式错误（`25%`）、`itemStats` 不自洽、区块 label 改成「任务空转率」、文档缺 `workflow/summary`、locale 描述缺「任务合理率」；每个样本断言检查会返回含预期片段的失败原因，随后原始数据复检通过。

### `dev_status` 展示

同时展示评估与双口径指标：

- 任务评估：原模块数→工作包数、`projectComplexity`、阈值与阈值理由、拆分/合并说明、每包预计工时/复杂度/动作/originalIds/理由/依赖；旧流程显示「旧流程暂无评估数据」。
- 任务合理率与空转比例：预估值同时显示 `任务合理率`（`100% - 空转比例`，旧流程缺 `reasonableRatio` 时按 `1 - idleRatio` 推导）与空转比例（无数据时「暂无可用数据」）；实测未冻结显示合理率「待计算」与「待全部模块完成后计算」、冻结但无 run 显示「暂无可用数据（未观察到执行子agent）」、有数据时显示合理率与空转比例、`agentCount`/`makespan`/`busy`/是否完整，并注明「仅统计观察到的执行子agent；评估与审核子agent不计入」；旧流程显示「暂无空转指标（旧流程）」。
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

在插件目录用 `node --test test/*.test.mjs` 运行（Node v24.22.3，`package.json` 的 `scripts.test` 等价），`test/gui-metrics-verify.test.mjs` 的任务合理率契约检查随通配自动纳入。测试临时目录默认 `<插件目录>/test-artifacts/.tmp/tests`（`test/helpers.mjs` 的 `testTmpBase()`，不设环境变量也能运行；可用 `DSH_DEV_WORKFLOW_TEST_TMP` 覆盖）。`test/*.test.mjs` 当前合计 189 个：

| 文件 | 用例数 | 覆盖 |
|---|---|---|
| `test/shell.test.mjs` | 4 | shell 命令分类（只读/验证/写入/空） |
| `test/guards.test.mjs` | 9 | apply_patch 路径提取、写工具分类、C 盘写入检测、无流程/Team lead/流程结束拦截、C 盘 root 与 subagent 拦截 |
| `test/evaluate.test.mjs` | 38 | 评估 schema 子集、基线/拆分/合并/保持、自适应阈值、JSON 字符串、覆盖/重叠/越界/阈值/依赖环/非法 ID 与 scope 等拒绝用例、提示词、转换、归一化 |
| `test/metrics.test.mjs` | 18 | 预估公式（并行/链式/单任务/多路径/空/非法/依赖错误）、实测公式（多 agent/同 agent 多 run/单 agent/缺失/非法/零 makespan）、空输入、百分比与摘要；任务合理率（`idleRatio=0.1234` → `reasonableRatio=0.8766` / `87.7%`、`formatReasonablePercent` 数字/对象/非法值） |
| `test/workflow.test.mjs` | 19 | Team 任务/任务栏、非法计划、C 盘拒绝、更新与证据、截图与一次提醒、审核通过/失败/3 轮/不改进终止/审核子agent失败、评估工作包接入、`dev_status` 双指标、评估失败 fail-closed、事件归属与冻结、缺失不伪造、旧流程兼容、预估按需重算；`dev_update` 冻结文案与 `dev_status` 合理率 87.7%（空转 12.3%）、旧流程缺 `reasonableRatio` 时回退推导 |
| `test/workflow-rpc.test.mjs` | 11 | `workflow/summary`：predicted 比例/百分比/`itemStats`/`updatedAt`、旧流程缺 `reasonableRatio` 推导、无 metrics/predicted、实测未冻结 `actual=null`、冻结无执行数据 `available:false`、冻结不完整带 reason、未知会话/无流程 `hasFlow:false`、子会话树根回退、`handleWorkflowRpc` 包装/非本端点 null、与 `subagent-hide/*` 共用 channel handler |
| `test/client-metrics-ui.test.mjs` | 13 | 客户端任务合理率面板：`formatMetricsRows` 各态文案、`formatMetricsCompact`、`apply` 注册 `conversation.session.panel.section`（id/order/label）与同 id 紧凑 actions、metrics store 惰性 connection/1500ms 轮询/失败保留数据/清理 interval、无 connection 或 rpc 静默返回空、`MetricsSection` 渲染与 hasFlow=false/缺 sessionId 不渲染、`MetricsSectionActions` 共用 store 不重复轮询 |
| `test/plugin.test.mjs` | 3 | 注册工具/守卫/系统提示/监听器，递归校验工具 schema 合法；subagent-hide RPC 有 connection 时注册、无 connection 静默跳过、监听器数量不变（0.3 延迟注册由 compat 覆盖） |
| `test/token-guard.test.mjs` | 26 | token 守护各场景（详见 DESIGNER.md 通过标准）；含 `agentPresets.serviceFor(agent,'compaction')` 优先/回退/抛错与 compaction 缺席仅告警不 kill 的 0.3 回归 |
| `test/subagent-hide.test.mjs` | 18 | 过滤纯函数、status 判定、`toHiddenSet`、`countHiddenSubagents`/`splitHiddenSubagents`、宿主存储读写/重启恢复/坏 JSON 恢复/非法 id/C 盘拒绝、RPC 端点与错误映射、坏样本（隐藏集合混入 running）、vm 加载 `client.js` 的 `__logic` 与 localStorage 降级/RPC 优先、客户端工厂 inject 声明 slots 回归 |
| `test/compat-0.3.test.mjs` | 20 | DSH 0.3 兼容回归：`ctx.inject(['connection','webServer'])` 延迟注册与缺 webServer 告警降级、token-guard preset compaction 解析/回退、客户端 `slots` 注入、惰性 connection 与 localStorage 降级、`[data-activity-item]`/`[data-activity-row]` + `statusOfNode` + MutationObserver 属性监听、`useSessions` props、`subagentCatalog` mode 解析、`attention`/`waiting` 运行态、内置 3 个坏样本 |
| `test/gui-metrics-verify.test.mjs` | 10 | 任务合理率契约自动核对：客户端注册 id/label/order/紧凑值、两行文案口径、`formatReasonablePercent`、`workflow/summary` 各态字段与格式规则、locale 中英文描述、三份文档关键章节与关键词、8 个故意违规样本自检（失败输出归档 `test-artifacts/gui-metrics-badsamples.txt`） |

## 验证与限制

- 单元测试：在 `F:\DeepseekHarness\dsh-dev-workflow` 执行 `node --test test/*.test.mjs`（不设 `DSH_DEV_WORKFLOW_TEST_TMP`），实测 `tests 189 / pass 189 / fail 0`（exit 0，完整输出存档 `test-artifacts/test-run-full.txt`）；其中 `test/gui-metrics-verify.test.mjs` 单独运行 `node --test test/gui-metrics-verify.test.mjs` 实测 `tests 10 / pass 10 / fail 0`（含 8 个故意违规样本，失败输出存档 `test-artifacts/gui-metrics-badsamples.txt`）。
- 变异/坏样本验证：compat 测试内置 2 个坏样本；另在插件副本中禁用 `ctx.inject(['connection','webServer'])` 的 webServer、`[data-activity-item]` 分支与 `agentPresets.serviceFor` 分支后，compat 20 个用例中 6 个按预期失败（退出码 1），失败输出存于 `test-artifacts/badsample-failures.txt`。
- 安装冒烟/运行宿主重载：2026-12-16 22:24 通过 `plugin_manager({ action: "set_plugin", target: "include:dsh-dev-workflow", enabled: false / true })` 重载运行中宿主，日志出现两条 `Plugin enable include:dsh-dev-workflow: applied` 且 `plugins.summary ... failed: 0`；重载后 14:24–14:29 不再出现 `token-guard ... 未找到 compaction 服务` 与 `subagent-hide RPC 注册失败 ... RPC channels require a WebServer`（证据 `test-artifacts/gui-reload-evidence.txt`）。`dev_plan`/`dev_update`/`dev_status` 在真实会话中正常注册与调用。2026-12-17 lead 再次通过 `plugin_manager` 两次 `enabled=false → enabled=true` 重载（`application:"applied"`，`plugins.summary ... failed: 0 / notLoaded: 0 / pending: 0`，重载后到日志末尾无 dsh-dev-workflow error；证据 `test-artifacts/gui-reload-evidence-2.txt`）。
- 真实 GUI 验证（0.3.0-rc.2，`http://127.0.0.1:61366`，F5 刷新后）：任务栏显示「任务 5 已完成 · 2 待处理」并可展开 7 项任务；子智能体面板（`子智能体 8`）点击已结束行隐藏按钮后该行消失、标题出现「已隐藏 1」，点击「已隐藏 1」后恢复；截图 `test-artifacts/gui-01-session.png`、`gui-02-taskbar.png`、`gui-03-subagent-panel.png`、`gui-04-subagent-hidden.png`、`gui-05-subagent-restored.png`、`gui-06-subagent-restored-list.png`。2026-12-17 会话面板「任务合理率」区块实测可见（会话「任务合理率显示未实现」，active 流程 4 个工作包）：`任务合理率` `预估 25.0%`、`预估任务合理率 25.0%`、`空转比例 75.0% · 4 个工作包`、`实测任务合理率 待计算`、`待全部模块完成后计算`；截图 `test-artifacts/gui-07-task-reasonableness.png`（1296×848）与 2 倍放大裁剪 `gui-07-task-reasonableness-panel.png`。
- **流程编排/评估/审核链路尚未在真实 DSH 会话中完成端到端验证**：评估子agent真实调用、Team 任务认领、`subagent/start`/`subagent/end` 事件归属与独立审核的完整运行链路仍待实测，文档不宣称已端到端通过。
- **隐藏子智能体功能**：0.3 适配后已在真实 GUI 完成运行态 DOM/点击验证（隐藏、恢复、「已隐藏 N」入口、任务栏展开）；历史 `docs/diagnose-findings.md` 第 8 节中的未验证结论以本节与 `test-artifacts/` 证据为准。
- **隐藏集合持久化限制**：0.3 宿主上 RPC 已成功注册；若运行环境缺少 `webServer`/`connection.rpc` 或 channel 被占用，仍会降级为仅浏览器 `localStorage`（键 `dsh-dev-workflow:subagent-hide:<parentId>`），刷新/换设备或清本地数据后会丢失。
