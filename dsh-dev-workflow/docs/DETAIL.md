# 实现细节

## 文件结构

- `index.js`：插件入口，导出 `name`、`inject`、`apply`；注册工具、守卫、系统提示段落，并监听 `agent/turn-stopping`、`subagent/start`、`subagent/end`；在 `connection`+`webServer` 就绪时注册 `/dsh-dev-workflow` channel（同时承载 `subagent-hide/*` 与 `workflow/summary`）；`apply` 中执行 `const tokenGuard = registerTokenGuard(ctx, config || {}); manager.setTokenGuard(tokenGuard)` 把子agent token 守护实例注入 manager（注释写明 2M 触发上下文压缩、3M 立即 interrupt 终止）。
- `lib/workflow.js`：`DevWorkflowManager`，流程状态机、计划创建/更新、评估接入、实测指标归属与冻结、审核调度、`dev_status` 格式化；`resolvePlanBalance`/`formatPlanBalance` 解析并渲染「评估观测」（优先 `flow.evaluation.planBalance`，旧状态缺失或带 error 时回退 `flow.metrics.predicted` 并标注「（旧评估无 planBalance，由预估指标回退）」，`reasonableRatio < 0.5` 追加「；提示：预估合理率低于 50%，评估 reason 应说明关键路径与重排方案」），`createPlan` 把 `evaluation.planBalance` 保存进 `flow.evaluation`，`dev_plan` 回执与 `dev_status` 任务评估段均输出 `评估观测：预估合理率 X% · 并行度 N · 关键路径 a→b（M 分钟）`；导出输入瘦身常量 `TEST_SUMMARY_MAX=200`、`NOTES_MAX=200`、`FLOW_SUMMARY_MAX=500`（`truncateText` 超出取前 N 字符并追加 `…`，不抛错）；配置归一化新增 `reviewAgentPreset` 与 `evaluateAgentPreset`（均非空字符串 trim 后生效，否则 `undefined`）；`setTokenGuard(guard)` 保存 token 守护实例（接受带 `totals()` 的 guard 或 `registerTokenGuard` 返回值 `{ guard, events, totals, dispose }`，无 `totals()` 时置空并返回 `false`），`readTokenTotals()` 容错读取累计用量（无 guard 或 `totals()` 抛错返回 `null`）；审核完成/失败/异常时用 `buildReviewUsage` 生成 `{ durationMs, tokens }` 记入 `flow.review.usage`。
- `lib/evaluate.js`：分发前任务评估模块（纯函数 + schema/提示词）：`EVALUATION_SCHEMA`、`RECOMMENDATIONS`、`THRESHOLD_KEYS`、`buildEvaluationPrompt`、`normalizeSourceItems`、`normalizeEvaluation`、`computePlanBalance`、`evaluationToFlowItems`、`normalizeEvaluationResult`；`buildEvaluationPrompt` 含「只读与预算约束（必须遵守）」条款（只读最少信息、不通读整个源码、不重复读、优先目录列举/grep、先结论后读码、不创建子agent）与第 14 条「合理率与并行性（硬性要求）」（禁止单包刷分、合理率 < 0.5 重排、关键路径等）；`computePlanBalance(packages)` 为不依赖 ctx/文件的纯函数，返回 `{ packageCount, makespanMinutes, busyMinutes, totalWindowMinutes, idleRatio, reasonableRatio, criticalPath, criticalPathMinutes, parallelWidth }`，输入非法/环/未知依赖/重复 id/自依赖时统一返回 `{ error }` 不抛错。
- `lib/metrics.js`：任务合理率与空转指标纯函数：`MetricsError`、`createPredictedMetrics`、`createActualMetrics`、`formatIdlePercent`、`formatReasonablePercent`、`describeMetrics`；预估/实测指标同时带 `reasonableRatio = 1 - idleRatio`（`idleRatio` 为 null 时 `reasonableRatio` 为 null）。
- `lib/workflow-rpc.js`：`workflow/summary` 只读摘要 RPC（`WORKFLOW_SUMMARY_ENDPOINT`、`createWorkflowSummary`、`handleWorkflowRpc`、`sessionIdFromPayload`）：按 `manager.store.peek(sessionId)` → `resolveTreeRoot` 树根回退读取 `{ rootId, flow }` 状态，输出 `hasFlow/sessionId/rootId/goal/status/revision/itemStats/predicted/actual/updatedAt`；永不抛错（未知会话/无流程返回 `hasFlow:false` 空摘要）。
- `lib/guards.js`：`tools.guard` 拦截器与工具调用分类。
- `lib/shell.js`：shell 命令分类（`read`/`verify`/`sync`/`write`/`none`）；`VERIFY_PATTERN` 含 `^node\s+--test\b`，`node --test ...` 判为 `verify`（可运行，Team 流程活动时 lead 仍须委派子agent），不再被当作未知写命令拦截。
- `lib/review.js`：审核子agent提示词（`buildReviewPrompt` 含「预算约束」条款、输入瘦身与首轮列全阻断项要求）、`REVIEW_SCHEMA`、结果归一化（`normalizeReviewResult`）与运行（`runReview`，支持可选 `agentPreset` 透传）。
- `lib/token-guard.js`：子agent token 守护（`createTokenGuard`、`normalizeTokenGuardConfig`、`registerTokenGuard`）；默认 `compressAt: 2000000` / `killAt: 3000000`，`totals()` 返回 lifetime 累计统计，`dispose()` 清零。
- `lib/state.js`：`WorkflowStore`，按根会话 id 写 JSON 文件（临时文件 + rename 原子写）。
- `lib/util.js`：校验（id、writeScopes、截图文件头、C 盘路径、前端范围识别）、`todo`/消息结构等工具函数。
- `lib/tools.js`：三个工具的注册与参数校验包装。
- `lib/subagent-hide.js`：隐藏视图过滤纯函数（无副作用、无 DSH 依赖，可单测）。
- `lib/subagent-hide-store.js`：宿主侧隐藏集合持久化存储（按父会话存 `<stateDir>/subagent-hide.json`）。
- `lib/subagent-hide-rpc.js`：宿主 RPC 适配（channel `/dsh-dev-workflow`）。
- `client.js`：web 客户端插件入口（`package.json` 的 `dsh.client` 声明 `platform: "web"`；DSH 0.3 下仅声明 `inject: ['slots']`，通过 `slots.inject/register` 注册行内隐藏动作、面板 `subagents` 动作、header 隐藏驱动、`conversation.session.panel.section` 上的 `dsh-dev-workflow-metrics` 区块（`label: '任务合理率'`、`order: 150`）及其 `conversation.session.panel.section.actions` 紧凑值；`connection` 惰性获取并在缺失/抛错时降级 `localStorage`；metrics store 每 1500ms 轮询 `workflow/summary`，`__logic` 导出 `formatMetricsRows`/`formatMetricsCompact`）。
- `test/*.test.mjs`：内置 test runner 用例（见「测试」节，共 14 个文件，含 `test/gui-metrics-verify.test.mjs` 任务合理率契约核对、`test/review.test.mjs`（10 个）与本次新增的 `test/light-preset.test.mjs`（4 个），均随通配自动运行）；`test/helpers.mjs` 提供宿主/客户端测试桩与临时目录解析（默认 `<插件目录>/test-artifacts/.tmp/tests`，可用 `DSH_DEV_WORKFLOW_TEST_TMP` 覆盖）。
- `light-preset/`：独立本地 bundle（`light-preset/package.json`，`name: @local/dsh-review-lite-preset`、`version: 1.0.0`、`dsh.bundle.patch: ./cordis.patch.yml`；根 `package.json` 的 `files` 含 `light-preset`），在 `light-preset/cordis.patch.yml` 中声明 agent preset `review-lite`：`- insert:` 下 `id: preset-review-lite`、`name: '@deepseek-ai/dsh-agent-preset'`、`config.id: review-lite`、`config.order: 10`；`plugins` 为 `persona`（`complete: true`、`includeRuntimeContext: false`）、`tool-fs`（`read`/`readImage: true`，`write`/`edit`/`applyPatch: false`）、`tool-fs-search`、`tool-bash`（`disabled: !!js process.platform === 'win32'`）、`tool-pwsh`（`disabled: !!js process.platform !== 'win32'`）、`tool-jobs` 与 compaction 插件组（`id: compaction`、`name: cordis:group`、`group: true`、`isolate: { compaction: true, toolResultPruner: true }`，`config` 下为 `compaction-basic`（`@deepseek-ai/dsh-compaction-basic`）、`command-compact`（`@deepseek-ai/dsh-command-compact`）、`tool-result-pruner`（`@deepseek-ai/dsh-compaction-tool-result-pruner`，config `thresholdChars: 8192`/`headChars: 4096`/`tailChars: 1024`））；不含 `skill-filesystem`/`tool-skill`/`agent-instructions`/`time-context`/`tool-web`/`dsh-dev-knowledge` 等固定上下文/无关插件（头部注释仅作说明，测试检查时去除注释行）。安装方式：`plugin_manager({ action: "install_bundle", target: "H:\\DSH\\github\\dsh-dev-workflow\\light-preset" })`（需用户批准）；根 `cordis.patch.yml` 以 `reviewAgentPreset: review-lite` 与 `evaluateAgentPreset: review-lite` 引用。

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

`dev_plan` 参数：`goal`（必填）、`background`、`ui`、`items`（必填；项为 `id`、`title`、`writeScopes` 必填，`module`、`description`、`dependsOn`、`estimatedMinutes` 可选）。`dev_update` 参数：`items`、`newItems`、`screenshots`、`summary`；`items[].tests[].summary` 与 `items[].notes` 超过 200 字符截断为前 200 字符加 `…`，`summary` 超过 500 字符截断为前 500 字符加 `…`，均截断不抛错（参数描述中已注明）。`dev_status` 参数：`{ type: "object", properties: {}, additionalProperties: false }`；返回内容含「上次审核用量」（`flow.review.usage` 的 `{ durationMs, tokens }`，缺失显示「暂无」）与「子agent累计 token 用量」（token 守护 `totals()` 的会话数/活跃/已结束/累计 tokens/最近会话，未启用显示暂无）。三个工具均为 `isConcurrencySafe: () => false`。

## 任务评估（独立评估子agent）

### 触发与调用

`createPlan` 在规范化原始 items 之后、`ensureTeam` / `createTeamTasks` / 保存 flow 之前运行评估：

1. 检查 `subagents.getProvider("spawn")` 存在且 `capabilities.outputSchema === true`；
2. 用 `buildEvaluationPrompt` 构造提示词（要求只读评估、不修改文件、不创建子agent、不调用团队工具、不做运行期派单、最后必须调用一次 `structured_output`）；
   - 其中「只读与预算约束（必须遵守）」：① 只读任务，不得修改/创建任何项目文件（含源码、配置、文档、状态文件），不得切分支、提交或推送；② 不得运行任何构建、测试、安装或包管理命令（如 `npm`/`pnpm install`、`node --test`、构建脚本）；③ 只读取理解项目复杂度所必需的最少信息，不通读整个插件源码、不重复读同一文件/内容；④ 优先目录列举、grep/搜索定位，再按精确行号读少量片段；⑤ 先根据已有输入与轻量探测给出评估结论，只在结论依赖细节时按需读，读完即停止，不为细节读十几个大文件；⑥ 不创建子agent、不委派其他 agent。
3. `startActivation({ provider: "spawn", label: "任务评估", parent: root, prompt, outputSchema: EVALUATION_SCHEMA, delivery: "caller", signal: AbortSignal.any([signal, AbortSignal.timeout(evalTimeoutMs)]) })`；**`agentPreset` 透传**：配置 `evaluateAgentPreset`（非空字符串 trim 后生效）在 `provider.capabilities.agentPreset === true` 且配置非空时写入 activation 参数 `agentPreset`，否则 activation 中不含该键（与审核的 `reviewAgentPreset` 对称）；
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

### 计划并行性与合理率（planBalance / 评估观测）

- **提示词第 14 条「合理率与并行性（硬性要求）」**（`buildEvaluationPrompt`）：禁止为了刷合理率把任务塞成单包（单线程）；包数 n 越大越要求各包能同时开工、工时均衡；`dependsOn` 只表达真实的接口/数据前置，无写冲突且可并行的包之间应删除非必要依赖；收尾专属包应拆入各相关模块，最多保留一个薄的集成验证包；输出前自算预估合理率 `= 1 - busy/(n × makespan)`，合理率 < 0.5 必须重排并在 `thresholdReason` 或对应包 reason 中说明关键路径；`estimatedMinutes` 要贴近真实工时并接近阈值上限。
- **`computePlanBalance(packages)`**（`lib/evaluate.js`，纯函数，口径与 `lib/metrics.js` 的 `createPredictedMetrics` 一致）：`makespanMinutes` 为依赖 DAG 关键路径工时（`finish(id) = estimatedMinutes + max(finish(dep))`），`busyMinutes = sum(estimatedMinutes)`，`totalWindowMinutes = n * makespanMinutes`，`idleRatio = clamp((n*makespan - busy) / (n*makespan), 0, 1)`，`reasonableRatio = 1 - idleRatio`，`criticalPath` 为关键路径上的包 id（按执行顺序，被依赖的包在前），`criticalPathMinutes = makespanMinutes`，`parallelWidth` 按最早开工时间排程后同时执行中的包数峰值（纯串行链为 1，n 个互不依赖的包为 n）。输入非法/空数组/未知依赖/重复 id/自依赖/成环时返回 `{ error }`，不抛错。
- **`normalizeEvaluation` 返回值**增加 `planBalance`（第 9 步计算，仅写入返回值供展示，不做硬拒绝）。
- **保存与展示**：`createPlan` 将 `evaluation.planBalance`（对象时，否则 `null`）保存到 `flow.evaluation.planBalance`；`dev_plan` 创建回执与 `dev_status` 任务评估段输出 `- 评估观测：预估合理率 X% · 并行度 N · 关键路径 a→b（M 分钟）`；旧状态无 `planBalance` 或带 `error` 时由 `flow.metrics.predicted` 回退（`并行度` 不显示、`关键路径 M 分钟` 仅给时长）并附加 `（旧评估无 planBalance，由预估指标回退）`；预估合理率 < 50% 追加 `；提示：预估合理率低于 50%，评估 reason 应说明关键路径与重排方案`；既无 `planBalance` 又无 `metrics.predicted` 时不输出该行。
- **测试覆盖**：`test/evaluate.test.mjs` 含 `computePlanBalance` 单测（单包、并行 n 包、串行链、4 包 DAG、环/未知依赖/重复 id/自依赖/非法输入坏样本）与提示词第 14 条断言；`test/workflow.test.mjs` 含 `评估观测` 回执、`flow.evaluation.planBalance` 保存字段、`dev_status` 输出、低合理率（< 0.5）提示文案、旧状态回退（无 planBalance / 带 error / 无 metrics）。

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
- **真实 GUI 验证**（2026-12-17，0.3.0-rc.2，`http://127.0.0.1:61366`）：`plugin_manager` 重载后切换到含 active 流程的会话「任务合理率显示未实现」（4 个工作包），打开会话面板可见 `任务合理率` `预估 25.0%`、`预估任务合理率 25.0%`、`空转比例 75.0% · 4 个工作包`、`实测任务合理率 待计算`、`待全部模块完成后计算`。历史截图 `test-artifacts/gui-07-task-reasonableness.png`（1296×848）及 2 倍放大面板裁剪 `gui-07-task-reasonableness-panel.png`、历史重载日志 `test-artifacts/gui-reload-evidence-2.txt` 当前工作区未保留（仅历史记录，见下）；故意违规样本输出当前保留于 `test-artifacts/gui-metrics-badsamples.txt`。
- **故意违规样本**（`test/gui-metrics-verify.test.mjs`，8 个）：`reasonableRatio` 与 `idleRatio` 不互补、predicted 缺字段、缺顶层 `actual`、百分比格式错误（`25%`）、`itemStats` 不自洽、区块 label 改成「任务空转率」、文档缺 `workflow/summary`、locale 描述缺「任务合理率」；每个样本断言检查会返回含预期片段的失败原因，随后原始数据复检通过。

### `dev_status` 展示

同时展示评估与双口径指标：

- 任务评估：原模块数→工作包数、`projectComplexity`、阈值与阈值理由、拆分/合并说明、每包预计工时/复杂度/动作/originalIds/理由/依赖、`评估观测`（合理率/并行度/关键路径，旧状态回退标注）；旧流程显示「旧流程暂无评估数据」。
- 任务合理率与空转比例：预估值同时显示 `任务合理率`（`100% - 空转比例`，旧流程缺 `reasonableRatio` 时按 `1 - idleRatio` 推导）与空转比例（无数据时「暂无可用数据」）；实测未冻结显示合理率「待计算」与「待全部模块完成后计算」、冻结但无 run 显示「暂无可用数据（未观察到执行子agent）」、有数据时显示合理率与空转比例、`agentCount`/`makespan`/`busy`/是否完整，并注明「仅统计观察到的执行子agent；评估与审核子agent不计入」；旧流程显示「暂无空转指标（旧流程）」。
- `dev_update` 的最后一项完成返回摘要中也会带「空转指标已冻结」及预估/实测结果。

## 状态机

状态持久化结构 `{ rootId, flow }`，`flow` 字段：

- `status`：`active` → `reviewing` → `passed` / `exhausted` / 回到 `active`
- `revision`：每次 `dev_update` 成功递增
- `round`：已进行的独立审核轮数
- `items[]`：`{ id, title, module, description, writeScopes, dependsOn, status, tests, notes, teamTaskId, estimatedMinutes?, complexity?, originalIds?, recommendation?, reason? }`（最终工作包字段由评估转换而来；`tests[]` 可带 `evidence` 工作区相对路径，须存在、非空、可读，坏样本拒绝）
- `evaluation`：评估摘要 `{ projectComplexity, thresholdReason, thresholds, modules, planBalance }`（旧流程可能没有；`planBalance` 缺失或带 `error` 时 `resolvePlanBalance` 回退 `metrics.predicted`）
- `metrics`：`{ predicted, actual, actualFrozen, updatedAt }`（旧流程可能没有）
- `subagentRuns[]`：实测原始 run 记录（旧流程可能没有）
- `screenshots[]`、`summary`、`requiresScreenshots`、`ui`
- `review`：最近审核结果 `{ verdict, summary, tests, screenshots, blockingIssues, knownIssues, round, revision, at, usage, retried?, attempts?, artifactPath?, artifactWarning?, failureKind? }`，其中 `usage = { durationMs, tokens }` 为上次审核的耗时与 token 守护累计差值（`tokens` 在 token 守护不可用/读取失败时为 `undefined`，显示「暂无」）；审核失败/异常路径同样记录 `usage`。本轮新增 `retried`/`attempts`/`artifactPath`/`artifactWarning`（结构化结果落盘 `test-artifacts/review-<round>.json`，写入失败只记 `artifactWarning` 不阻塞）；`blockingIssues` 项可带 `failureKind`（`code`/`document`/`environment`）；quick 通道合成的 review 带 `quick: true`
- `knownIssues`：跨轮已知问题清单（`updateReviewMemory` 在 review 落盘时维护，按 `id`/`title` 去重，已知问题复用 id 标 `unresolved`）
- `reviewMemory`：审核轮次记忆（`{ rounds, lastRound, unresolvedIds, resolvedIds, ... }`，随 `state.js` 归一化与持久化，旧流程缺字段时按空结构兼容）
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
- **C 盘只读/verify 放行与写拦截**：`read` 类命令与 `verify`（如 `node --test`）即使含 `C:\` 也放行；写/未知命令含 `C:\` 仍拦截；`git -C <dir> <只读子命令>` 识别为只读；拦截提示给出替代写法（仓库实际盘符路径或 `npm test --prefix "<盘符>:\..."`）。quick 通道下 lead 在 `writeScopes` 内的写入放行。
- 分类为 `code-write`：
  - 流程非 `active`：拒绝并提示先 `dev_plan`；
  - `active` + Team 开启 + 调用者是根会话：拒绝 lead 直接改代码，要求委派子agent（quick 通道未开启 Team，lead 可在 `writeScopes` 内直接改）。
- 分类为 `verify`（测试/构建/lint/安装等）：
  - 仅当流程 `active` + Team 开启 + 调用者是根会话时拒绝，要求子agent执行。
- 分类为 `sync`（`git fetch` / `git pull` / `git ls-remote` / `git remote update`，由 `lib/shell.js` 的 `SYNC_PATTERN` 判定）与 `none`：不触发 `dev_plan` 拦截；未开启流程时放行，Team 模式下 lead 也可执行。`git push` 与混合命令（如 `git fetch && npm install`）仍按 `write` 处理。分类优先级 `write > verify > sync > read > none`。
- 子agent的代码写入与验证命令放行（受状态校验约束的是 lead 的 `dev_update`）。
- 任何异常都返回拒绝信息（fail-closed），避免守卫失效放行。

`isCodeFile` 判定：代码/配置扩展名（js/ts/py/json/yaml/env/lock/构建配置等）、`.github/`、`CMakeLists.txt`；`.md`/文档放行。`apply_patch` 从 `*** Add/Update/Delete/Move` 行提取路径；无法提取时按 `code-write` 处理。

## 完成证据

- 模块 `completed`：`tests` 非空且全部 `pass`；每条记录可带 `evidence` 工作区相对路径，校验存在、非空、可读，坏样本拒绝。quick 通道至少一条 `pass` 即 `passed`（不触发独立审核）。
- UI 任务（`ui=true` 或最终 `writeScopes` 命中前端扩展名/目录）：`screenshots` 非空，且每个路径存在、扩展名合法、文件头匹配 PNG/JPEG/GIF/WebP/BMP。
- **截图路径清理（`dev_update` 的 `screenshots` 语义）**：`screenshots` 中每个路径先按相对工作区或绝对路径解析（`resolveScreenshotPath`）；路径当前不存在时**不抛错**——若该路径已在 `flow.screenshots` 中则把它从列表移除（清理已删除截图的残留路径，`changed = true`），不在列表则忽略；路径存在时再走 `validateScreenshot` 校验扩展名与文件头（非图片报「不是有效图片」），并与已记录路径去重后加入。
- 证据不足时的停轮处理：第一次 `steer` 提醒补齐；同一状态再次停轮则标为 `exhausted` 并记录审核失败（不再空转）。

## 独立审核

- 触发：根会话 `agent/turn-stopping`，且流程 `active`、所有模块 `completed`、证据齐全、无进行中审核。
- quick 通道例外：全部模块完成即 `passed`，不触发独立审核，合成 review 带 `quick: true`；`dev_update` 的 `newItems` 在 quick 通道不允许追加。
- 子agent：`subagents.startActivation({ provider: "spawn", label: "独立测试审核", parent: root, delivery: "caller", outputSchema: REVIEW_SCHEMA, ... })`，超时取 `reviewTimeoutMs` 与父 signal 的组合。**`agentPreset` 透传**：配置 `reviewAgentPreset`（非空字符串 trim 后生效）经 `runReview({ agentPreset })` 传入；仅当 `provider.capabilities.agentPreset === true` 且 `agentPreset` 为非空字符串时才写入 activation 参数 `agentPreset`，否则 activation 中不含该键。
- 审核提示词（`buildReviewPrompt`）要求：
  - 不修改任何生产代码/测试/配置，不修复问题，不创建子agent；
  - **证据优先**：先读 `dev_update` 的 `tests.evidence` 证据文件/测试记录/截图，再按需查代码；不把「无法执行测试」当代码缺陷（审核只读，环境限制写入 `failureKind: "environment"`）；
  - **已知问题单列**：launch 传入的 `knownIssues` 在提示词中单独列出，要求「不重复报告已修复项；对未修复项验证是否已闭环」；第 2 轮起只给增量段（上轮未解决阻断 + 本轮增量），不重放历史；
  - **`failureKind`**：每个 `blockingIssues` 项标注 `code`/`document`/`environment`（显式字段优先，缺失时按关键词推断）；
  - **预算约束**：整个审核过程最多约 20 次工具调用；只读取与模块 `writeScopes` 相关的文件、不通读整个插件源码；不重复读取同一文件（再次查看优先 grep 定位行号）；`git diff` 只允许 `--stat`、`git diff -- <单个相关文件>` 或 `--unified=2`，不对 `DESIGNER.md`/`docs/DETAIL.md` 等文档做整文件 diff；先给结论再读代码，读不到或无法确认的问题直接写入 `blockingIssues` 不再遍历文件；控制总读取量、避免不必要的长输出，已运行过的测试不重复运行；
  - **输入瘦身**：模块只输出 `status`/`id`/`title`/`writeScopes`/`dependsOn` 与声明的测试 `command` → `result`（**不输出 `test.summary` 与 `teamTaskId`**）；`notes` 作为「主 agent 备注（已知问题）」截断到 200 字符；`flow.summary` 截断到 500 字符；Team 任务板只输出 `- <id> [<status>] <subject>`（不再含 owner，`deleted` 任务跳过）；
  - 重新运行各模块声明的测试（以及必要的相关测试/构建），只读 git 查看命令检查改动；
  - 若有 UI 截图要求：确认截图真实存在且非伪造/占位，并用图片读取能力查看截图内容；
  - **首轮一次列全阻断项**：第 5 条要求在一次审核中完整列出全部 `blockingIssues`，不要只报告第一个问题；第 1 轮审核额外强调「尤其要尽量在一次审核中列出所有阻断问题，避免后续轮次重复返工」；
  - 结尾要求前先强调：**必须先提交 `structured_output`；若预算即将耗尽或即将被中断（如收到中断/终止信号），立即停止读码并提交 `structured_output`**；
  - 最后调用 `structured_output` 返回固定 schema（`verdict`/`summary`/`tests`/`screenshots`/`blockingIssues`）。
- 结果归一化：`structured` 优先，否则从文本/输出中尝试解析 JSON；`verdict` 非 `pass` 或存在阻断问题都按 `fail`；子agent未正常结束（`stopReason !== "completed"`）按失败轮次处理。其中 `stopReason === "aborted"` 且无结构化结果时，summary 追加提示「可能已被 token-guard 按 killAt 阈值终止（可查看宿主日志中『达到终止阈值』的 token-guard 记录），或审核超时/被用户中断；可重试或将 reviewTimeoutMs 调大」，blockingIssues 仍为「缺少结构化审核结果」；其他 `stopReason` 保持原总结文案。
- **部分解析与去重**：`extractJsonFromOutput` 导出并支持部分文本/截断解析；`normalizeReviewResult` 返回 `knownIssues`（按 `id`/`title` 去重，已知问题复用 id 标 `unresolved`）与 `failureKind`。
- **同轮重试**：`runReview` 对 `aborted` 且无结构化结果同轮重试一次（`REVIEW_RETRY_DELAY_MS=25`，`round` 不变；已有结构化结果不重试；两次失败按原规则 fail），结果带 `retried`/`attempts`。
- **结构化结果落盘**：`writeReviewArtifact` 写 `test-artifacts/review-<round>.json`（失败只记 `artifactWarning` 不阻塞），结果带 `artifactPath`/`artifactWarning`。
- 用量记录：进入审核时记录 `tokensBeforeReview = readTokenTotals()?.tokens` 与起始时间，审核返回（含失败/异常、父 signal 中止不计轮次）后记录 `flow.review.usage = { durationMs, tokens }`（`tokens` 为差值，非数字时为 `undefined`，不抛错）；`dev_status` 的「最近审核」下展示 `- 上次审核用量：<tokens> tokens，用时 <时长>`（缺失时为「暂无」）。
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

### 预存在改动与工作区说明（早于本轮 token 优化，本任务未改动）

- `lib/shell.js` 的 `sync` 命令分类（`git fetch` / `git pull` / `git ls-remote` / `git remote update` 不拦截）、只读管道与内联脚本识别、C 盘只读放行等行为变更（以及本轮新增的 `node --test` → `verify` 分类），本任务的 docs 模块只同步文档不回退这些既有行为；更早的行为变更为 12:15 之前会话的既有未提交改动。
- `lib/guards.js` 的 sync 免拦与只读放行相关改动为更早会话的既有未提交改动，未还原。
- `resolveScreenshotPath` / `dev_update` 截图清理语义（不存在的截图路径不再抛错，而是从 `flow.screenshots` 移除残留路径或忽略；仅当无其它变更时报「没有可应用的变更」）为早于本轮任务的既有未提交改动，未还原。
- 仓库内 `dsh-dev-knowledge/` 下的改动属于另一插件的无关工作区改动，不在本插件模块清单内，本任务不改动、不删除。

插件配置项（`cordis.patch.yml` 中同步）：`tokenGuard.enabled`、`tokenGuard.compressAt`（默认 2000000）、`tokenGuard.notifyAt`（默认 2900000，窗口达到且距 `killAt` 小于 `nearLimitMargin` 时告警）、`tokenGuard.nearLimitMargin`（默认 100000）、`tokenGuard.killAt`（默认 3000000，窗口大小超过时立即 `interrupt` 终止；若 `killAt <= compressAt` 回退到 `Math.max(compressAt + 1, 3000000)`；环境变量 `DSH_DEV_WORKFLOW_TOKEN_GUARD=0` 可禁用）、`quickMaxFiles`（默认 3）与 `quickMaxMinutes`（默认 20，quick 通道准入阈值）、`evaluation.*`（见任务评估节）、`reviewAgentPreset` 与 `evaluateAgentPreset`（均非空字符串 trim 后生效，仅当运行时 `provider.capabilities.agentPreset === true` 时分别透传给 `runReview` 与评估 activation，否则忽略；当前仓库 `cordis.patch.yml` 已将两者都设为 `review-lite`，该 preset 由 `light-preset/` bundle 提供，见「文件结构」与 DESIGNER.md「轻量审核/评估 preset（light-preset）」）；`index.js` 通过 `manager.setTokenGuard(registerTokenGuard(ctx, config))` 把子agent token 守护实例交给 manager，`dev_status` 从中读取 `totals()` 统计（lifetime 累计：`{ sessions, active, completed, tokens, last }` 仅作统计展示，阈值判定用当前窗口；累计值不清零，只在 `dispose()` 或插件重置时清零；kill 兜底保留）。

## 测试

在插件目录用 `node --test test/*.test.mjs` 运行（Node v24.22.3，`package.json` 的 `scripts.test` 等价；`node --test ...` 现归为 `verify` 可直接运行），`test/gui-metrics-verify.test.mjs` 的任务合理率契约检查与 `test/review.test.mjs` 随通配自动纳入。测试临时目录默认 `<插件目录>/test-artifacts/.tmp/tests`（`test/helpers.mjs` 的 `testTmpBase()`，不设环境变量也能运行；可用 `DSH_DEV_WORKFLOW_TEST_TMP` 覆盖）。`test/*.test.mjs` 当前合计 14 个文件、284 个用例：

| 文件 | 用例数 | 覆盖 |
|---|---|---|
| `test/shell.test.mjs` | 12 | shell 命令分类（只读/验证/写入/空）；sync 分类（`git fetch`/`git pull`/`git ls-remote`/`git remote update` 及 `git -C <dir> fetch` 带全局选项变体）；混合命令仍为 `write`；`git -C` 只读识别 |
| `test/guards.test.mjs` | 19 | apply_patch 路径提取、写工具分类（含 shell sync）、C 盘写入检测、无流程/Team lead/流程结束拦截、C 盘 root 与 subagent 拦截；sync 不触发 `dev_plan` 拦截、Team active 时 lead 可 sync；只读 git 同步命令不视为流程外写操作；C 盘只读/verify 放行与写拦截、quick `writeScopes` 放行 |
| `test/evaluate.test.mjs` | 44 | 评估 schema 子集、基线/拆分/合并/保持、自适应阈值、JSON 字符串、覆盖/重叠/越界/阈值/依赖环/非法 ID 与 scope 等拒绝用例、提示词（含只读与预算约束条款与第 14 条合理率/并行性硬性要求）、转换、归一化；`computePlanBalance` 单测（单包/并行 n 包/串行链/4 包 DAG/环/未知依赖/重复 id/自依赖/非法输入坏样本）；`normalizeEvaluation` 返回 `planBalance` |
| `test/metrics.test.mjs` | 18 | 预估公式（并行/链式/单任务/多路径/空/非法/依赖错误）、实测公式（多 agent/同 agent 多 run/单 agent/缺失/非法/零 makespan）、空输入、百分比与摘要；任务合理率（`idleRatio=0.1234` → `reasonableRatio=0.8766` / `87.7%`、`formatReasonablePercent` 数字/对象/非法值） |
| `test/workflow.test.mjs` | 45 | Team 任务/任务栏、非法计划、C 盘拒绝、更新与证据、截图与一次提醒、审核通过/失败/3 轮/不改进终止/审核子agent失败、评估工作包接入、`dev_status` 双指标、评估失败 fail-closed、事件归属与冻结、缺失不伪造、旧流程兼容、预估按需重算；`dev_update` 冻结文案与 `dev_status` 合理率 87.7%（空转 12.3%）、旧流程缺 `reasonableRatio` 时回退推导；清理已删除截图的残留路径（不存在且已在 `flow.screenshots` → 移除；不存在且不在列表 → 忽略不抛错）；`summary`/`notes`/测试摘要超长时按 500/200/200 字符截断加省略号而不抛错；`reviewAgentPreset` 与 `evaluateAgentPreset` 仅在非空字符串且 `provider.capabilities.agentPreset === true` 时分别透传审核/评估子agent；`dev_status` 展示子agent累计 token 用量与上次审核用量（含占位与容错）；quick 通道准入与拒绝原因、跳过评估/Team、完成后 `passed` 不触发独立审核、`newItems` 拒绝、合成 review 带 `quick:true`；`tests.evidence` 校验（工作区相对路径、存在、非空、可读、坏样本拒绝）；`knownIssues`/`reviewMemory` 持久化与旧流程兼容；`评估观测` 回执与 `dev_status` 输出（含 `flow.evaluation.planBalance` 字段）、低合理率（< 0.5）提示文案、旧状态无 `planBalance`/带 `error`/无 `metrics` 的回退展示；本轮新增：provider 不可用（`outputSchema=false`）/401 无可用渠道/无 spawn provider 的 `dev_plan` fail-closed 且报错含 `可操作建议`/`channel="quick"`/`更换可用模型`、`dev_status` 最近审核区块展示 `failureTag=review-execution-error` 与 `reason` 且不伪造通过、401 无可用渠道时 summary/blockingIssues 追加修复提示、`formatBlockingIssues` 展示阻断项 `failureKind`、评估缺失时不输出评估计数的防回归坏样本 |
| `test/workflow-rpc.test.mjs` | 11 | `workflow/summary`：predicted 比例/百分比/`itemStats`/`updatedAt`、旧流程缺 `reasonableRatio` 推导、无 metrics/predicted、实测未冻结 `actual=null`、冻结无执行数据 `available:false`、冻结不完整带 reason、未知会话/无流程 `hasFlow:false`、子会话树根回退、`handleWorkflowRpc` 包装/非本端点 null、与 `subagent-hide/*` 共用 channel handler |
| `test/client-metrics-ui.test.mjs` | 13 | 客户端任务合理率面板：`formatMetricsRows` 各态文案、`formatMetricsCompact`、`apply` 注册 `conversation.session.panel.section`（id/order/label）与同 id 紧凑 actions、metrics store 惰性 connection/1500ms 轮询/失败保留数据/清理 interval、无 connection 或 rpc 静默返回空、`MetricsSection` 渲染与 hasFlow=false/缺 sessionId 不渲染、`MetricsSectionActions` 共用 store 不重复轮询 |
| `test/plugin.test.mjs` | 4 | 注册工具/守卫/系统提示/监听器，递归校验工具 schema 合法；subagent-hide RPC 有 connection 时注册、无 connection 静默跳过、监听器数量不变（0.3 延迟注册由 compat 覆盖）；RULES 含 quick 通道（`channel: "quick"`/`quickMaxFiles`/`quickMaxMinutes`/`estimatedMinutes`/`evidence`/`knownIssues`/`reviewMemory`）与 `dev_plan`/`dev_update`/`dev_status`/`newItems` 说明；`cordis.patch.yml` 含 `quickMaxFiles: 3`、`quickMaxMinutes: 20`、`compressAt: 2000000`、`notifyAt: 2900000`、`killAt: 3000000`、`nearLimitMargin: 100000`、`reviewAgentPreset:`/`evaluateAgentPreset:`，含 2 个内存坏样本 |
| `test/review.test.mjs` | 21 | 审核提示词与结果归一化：预算约束条款（约 20 次工具调用、git diff 限制、读不到直接写 blockingIssues、结尾先提交 structured_output）、首轮列全阻断项、输入瘦身（不输出 test.summary/teamTaskId、notes 200、flow.summary 500、Team 任务板无 owner 跳过 deleted）、aborted 且无结构化结果时 summary 含 token-guard/killAt 提示且 blockingIssues 结构不变、其他 stopReason 不带该提示、`runReview` 仅在 `provider.capabilities.agentPreset === true` 且 `agentPreset` 为非空字符串时透传、verdict 非 pass / 阻断项按 fail 归一化、agent 未完成按失败处理；证据优先 prompt、`knownIssues` 单列、第 2 轮起增量段、`failureKind`（`code`/`document`/`environment` 显式与关键词推断）、按 id/title 去重（已知问题复用 id 标 `unresolved`）、`extractJsonFromOutput` 部分文本/截断解析、`runReview` 对 aborted 且无结构化结果同轮重试一次（`REVIEW_RETRY_DELAY_MS=25`，round 不变，已有结构化结果不重试，两次失败按原规则 fail）、结构化结果落盘 `test-artifacts/review-<round>.json`（失败只记 `artifactWarning`）、`retried`/`attempts`/`artifactPath`/`artifactWarning` |
| `test/token-guard.test.mjs` | 45 | token 守护各场景（详见 DESIGNER.md 通过标准）：默认 `compressAt=2000000`、`killAt=3000000`，`killAt <= compressAt` 回退 `Math.max(compressAt+1, 3000000)`；窗口超 `killAt` 立即 interrupt 终止；compaction 不可用时告警一次仍 interrupt 终止；`totals()` lifetime 累计统计（累计仅统计展示、dispose 清零、`last` 最近会话信息）；含 `agentPresets.serviceFor(agent,'compaction')` 优先/回退/抛错与 compaction 缺席的回归；阈值判定用当前窗口（优先最新 usage/`readOverview`）、`afterCompaction` 回写窗口并清零重试、失败只 warn 不置 compressed、`notifyAt`/`nearLimitMargin`、`disposed` 监听器 thenable 保护 |
| `test/subagent-hide.test.mjs` | 18 | 过滤纯函数、status 判定、`toHiddenSet`、`countHiddenSubagents`/`splitHiddenSubagents`、宿主存储读写/重启恢复/坏 JSON 恢复/非法 id/C 盘拒绝、RPC 端点与错误映射、坏样本（隐藏集合混入 running）、vm 加载 `client.js` 的 `__logic` 与 localStorage 降级/RPC 优先、客户端工厂 inject 声明 slots 回归 |
| `test/compat-0.3.test.mjs` | 20 | DSH 0.3 兼容回归：`ctx.inject(['connection','webServer'])` 延迟注册与缺 webServer 告警降级、token-guard preset compaction 解析/回退、客户端 `slots` 注入、惰性 connection 与 localStorage 降级、`[data-activity-item]`/`[data-activity-row]` + `statusOfNode` + MutationObserver 属性监听、`useSessions` props、`subagentCatalog` mode 解析、`attention`/`waiting` 运行态、内置 3 个坏样本 |
| `test/gui-metrics-verify.test.mjs` | 10 | 任务合理率契约自动核对：客户端注册 id/label/order/紧凑值、两行文案口径、`formatReasonablePercent`、`workflow/summary` 各态字段与格式规则、locale 中英文描述、三份文档关键章节与关键词、8 个故意违规样本自检（失败输出归档 `test-artifacts/gui-metrics-badsamples.txt`） |
| `test/light-preset.test.mjs` | 4 | 轻量 preset 契约核对：`light-preset/package.json` 存在且 `name`/`version`/`dsh.bundle.patch` 正确、根 `package.json` 的 `files` 含 `light-preset`；`light-preset/cordis.patch.yml` 含 `preset-review-lite`/`@deepseek-ai/dsh-agent-preset`/`id: review-lite`/`complete: true`/`includeRuntimeContext: false`、`tool-fs` 只读配置（`read`/`readImage: true`，`write`/`edit`/`applyPatch: false`）、必要插件与会按平台互斥、compaction 插件组（`cordis:group`，`group: true`，`isolate.compaction`/`isolate.toolResultPruner: true`，子插件 `compaction-basic`/`command-compact`/`tool-result-pruner` 与 pruner 配置 `thresholdChars: 8192`/`headChars: 4096`/`tailChars: 1024`）、去注释后不含固定上下文插件名；根 `cordis.patch.yml` 的 `reviewAgentPreset` 与 `evaluateAgentPreset` 均为 `review-lite` 且与 `light-preset` 的 `config.id` 一致；12 个故意违规样本自检（失败输出归档 `test-artifacts/light-preset-badsamples.txt`） |

## 验证与限制

- 单元测试：在插件目录（`H:\DSH\github\dsh-dev-workflow`）执行 `node --test test/*.test.mjs`（不设 `DSH_DEV_WORKFLOW_TEST_TMP`），实测 `tests 284 / pass 284 / fail 0`（exit 0，本轮全量输出存档 `test-artifacts/task-2-test.txt`；历史全量输出见 `test-artifacts/task-5-test.txt`、`test-artifacts/test-run-full.txt` 与 `test-artifacts/light-preset-tests.txt`；另单独运行 `node --test test/light-preset.test.mjs` 实测 `tests 4 / pass 4 / fail 0`；含 `test/light-preset.test.mjs` 4 用例、`test/review.test.mjs` 21 用例、`test/plugin.test.mjs` 4 用例、token-guard `totals()`/当前窗口判定与 3M 默认阈值、workflow quick/evidence/审核记忆/失败降级新用例）；其中 `test/gui-metrics-verify.test.mjs` 单独运行 `node --test test/gui-metrics-verify.test.mjs` 实测 `tests 10 / pass 10 / fail 0`（含 8 个故意违规样本，失败输出存档 `test-artifacts/gui-metrics-badsamples.txt`）。
- 变异/坏样本验证：compat 测试内置 2 个坏样本；另在插件副本中禁用 `ctx.inject(['connection','webServer'])` 的 webServer、`[data-activity-item]` 分支与 `agentPresets.serviceFor` 分支后，compat 20 个用例中 6 个按预期失败（退出码 1），历史证据文件 `test-artifacts/badsample-failures.txt` 当前工作区未保留（仅历史记录，见下）。
- 安装冒烟/运行宿主重载：2026-12-16 22:24 通过 `plugin_manager({ action: "set_plugin", target: "include:dsh-dev-workflow", enabled: false / true })` 重载运行中宿主，日志出现两条 `Plugin enable include:dsh-dev-workflow: applied` 且 `plugins.summary ... failed: 0`；重载后 14:24–14:29 不再出现 `token-guard ... 未找到 compaction 服务` 与 `subagent-hide RPC 注册失败 ... RPC channels require a WebServer`（历史证据文件 `test-artifacts/gui-reload-evidence.txt` 当前工作区未保留（仅历史记录，见下））。`dev_plan`/`dev_update`/`dev_status` 在真实会话中正常注册与调用。2026-12-17 lead 再次通过 `plugin_manager` 两次 `enabled=false → enabled=true` 重载（`application:"applied"`，`plugins.summary ... failed: 0 / notLoaded: 0 / pending: 0`，重载后到日志末尾无 dsh-dev-workflow error；历史证据文件 `test-artifacts/gui-reload-evidence-2.txt` 当前工作区未保留（仅历史记录，见下））。**本轮插件代码改动（quick 通道、evidence 校验、审核同轮重试/落盘、token-guard 当前窗口判定、dev_status 代码新鲜度提示等）尚未在运行中宿主重载后验证，只完成单元测试与静态契约测试；重载后需新开会话复核。**
- 真实 GUI 验证（0.3.0-rc.2，`http://127.0.0.1:61366`，F5 刷新后）：任务栏显示「任务 5 已完成 · 2 待处理」并可展开 7 项任务；子智能体面板（`子智能体 8`）点击已结束行隐藏按钮后该行消失、标题出现「已隐藏 1」，点击「已隐藏 1」后恢复；历史截图 `test-artifacts/gui-01-session.png`、`gui-02-taskbar.png`、`gui-03-subagent-panel.png`、`gui-04-subagent-hidden.png`、`gui-05-subagent-restored.png`、`gui-06-subagent-restored-list.png` 当前工作区未保留（仅历史记录，见下）；当前工作区保留的真实窗口截图为 `test-artifacts/dsh-window-printwindow.png`（采集脚本 `test-artifacts/capture-window.ps1`）。2026-12-17 会话面板「任务合理率」区块实测可见（会话「任务合理率显示未实现」，active 流程 4 个工作包）：`任务合理率` `预估 25.0%`、`预估任务合理率 25.0%`、`空转比例 75.0% · 4 个工作包`、`实测任务合理率 待计算`、`待全部模块完成后计算`；历史截图 `test-artifacts/gui-07-task-reasonableness.png`（1296×848）与 2 倍放大裁剪 `gui-07-task-reasonableness-panel.png` 当前工作区未保留（仅历史记录，见下）。
- **轻量 preset（light-preset）安装与识别状态**：已通过 `plugin_manager({ action: "install_bundle", target: "H:\\DSH\\github\\dsh-dev-workflow\\light-preset" })` 安装 `@local/dsh-review-lite-preset`（link 到 `H:\\DSH\\github\\dsh-dev-workflow\\light-preset`；`application: "applied"`，`warnings: []`；`list_bundles` 显示 `enabled: true` 且 `rows` 含 `preset-review-lite`；`list_plugins` 中 `include:preset-review-lite` 为 `enabled: true`、`fiberPhase: "active"`），证据见 `test-artifacts/light-preset-install.txt`；`test/light-preset.test.mjs` 静态契约与配置核对 4/4 通过（含新增 compaction 插件组契约与 12 个故意违规样本）。**但未重启/重载运行中的 DSH 进程，未验证 `cordis.patch.yml` 中 `reviewAgentPreset`/`evaluateAgentPreset` 是否已热加载、以及运行时审核/评估子agent实际使用 `review-lite` preset；运行中会话是否已读取新配置未实测；新增的 compaction 插件组（compaction-basic / command-compact / tool-result-pruner）仅通过静态契约测试，未在真实 preset 作用域加载验证其压缩效果。**
- **流程编排/评估/审核链路尚未在真实 DSH 会话中完成端到端验证**：评估子agent真实调用、Team 任务认领、`subagent/start`/`subagent/end` 事件归属与独立审核的完整运行链路仍待实测，文档不宣称已端到端通过。
- **隐藏子智能体功能**：0.3 适配后已在真实 GUI 完成运行态 DOM/点击验证（隐藏、恢复、「已隐藏 N」入口、任务栏展开）；历史 `docs/diagnose-findings.md` 第 8 节中的未验证结论以本节与 `test-artifacts/` 证据为准。
- **隐藏集合持久化限制**：0.3 宿主上 RPC 已成功注册；若运行环境缺少 `webServer`/`connection.rpc` 或 channel 被占用，仍会降级为仅浏览器 `localStorage`（键 `dsh-dev-workflow:subagent-hide:<parentId>`），刷新/换设备或清本地数据后会丢失。
