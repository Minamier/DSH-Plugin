# 实现细节

## 文件结构

- `index.js`：插件入口，导出 `name`、`inject`、`apply`；注册工具、守卫、系统提示段落与 `agent/turn-stopping` 监听。
- `lib/workflow.js`：`DevWorkflowManager`，流程状态机与所有工具逻辑。
- `lib/guards.js`：`tools.guard` 拦截器与工具调用分类。
- `lib/shell.js`：shell 命令分类（`read`/`verify`/`write`/`none`）。
- `lib/review.js`：审核子agent提示词、结构化输出 schema、结果归一化与运行。
- `lib/state.js`：`WorkflowStore`，按根会话 id 写 JSON 文件（原子写）。
- `lib/util.js`：校验（id、writeScopes、截图文件头）、`todo`/消息结构等工具函数。
- `lib/tools.js`：三个工具的注册与参数校验包装。

## 工具参数 schema（禁止手写畸形 schema）

`ctx.tools.register` 的 `parameters` 必须是完整的 JSON Schema 对象：`{ type: "object", properties: {...}, required: ["..."], additionalProperties: false }`，不能把属性表平铺传进去，也不能在单个属性上写 `required: true`（必填只能是对象级字符串数组）。`test/plugin.test.mjs` 的 `assertValidSchema` 会递归检查这一点。

## 状态机

状态持久化结构 `{ rootId, flow }`，`flow` 字段：

- `status`：`active` → `reviewing` → `passed` / `exhausted` / 回到 `active`
- `revision`：每次 `dev_update` 成功递增
- `round`：已进行的独立审核轮数
- `items[]`：`{ id, title, module, description, writeScopes, dependsOn, status, tests, notes, teamTaskId }`
- `screenshots[]`、`summary`、`requiresScreenshots`
- `review`：最近审核结果 `{ verdict, summary, tests, screenshots, blockingIssues, round, revision, at }`
- `reviewForRevision`：该审核针对的 revision，用于检测“审核失败后未改动”
- `evidenceNudged`：是否已因缺少完成证据提醒过一次

流程创建后 `revision=1`。`updatePlan` 先在 `structuredClone` 草稿上校验，全部通过后才落盘并同步任务栏，失败不会污染状态。

## Team 同步

- `createPlan` 调 `agentTeams.setEnabled(root, true)`，再按拓扑序 `createTask`，`subject` 为 `[id] title`，携带 `writeScopes`，`blockedBy` 用已创建任务 id。
- 任务的完成校验在 `assertTeamDone`：必须在 `completed` 状态且 `ownerId` 非根会话；`collectEvidenceIssue` 在停轮时再检查一次。
- 模块状态映射为团队任务状态由子agent通过团队任务工具完成；本插件不自动 claim/complete 团队任务。

## 任务栏同步

每次 `dev_plan` / `dev_update` 向根会话追加 `todo/write` 事件：`{ todos: items.map(item => ({ content: "id · title", status: item.status })) }`。这是内置任务栏唯一数据源，复用其完成态 UI；不使用独立面板。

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
- UI 任务（`ui=true` 或 `writeScopes` 命中前端扩展名/目录）：`screenshots` 非空，且每个路径存在、扩展名合法、文件头匹配 PNG/JPEG/GIF/WebP/BMP。
- 证据不足时的停轮处理：第一次 `steer` 提醒补齐；同一状态再次停轮则标为 `exhausted` 并记录审核失败（不再空转）。

## 独立审核

- 触发：根会话 `agent/turn-stopping`，且流程 `active`、所有模块 `completed`、证据齐全、无进行中审核。
- 子agent：`subagents.startActivation({ provider: "spawn", parent: root, delivery: "caller", outputSchema: REVIEW_SCHEMA, ... })`，超时取 `reviewTimeoutMs` 与父 signal 的组合。
- 审核提示词要求：不修改生产代码/测试/配置，不创建子agent；重新运行声明测试；只读 git 检查改动；查看截图的真实内容；最后调用 `structured_output` 返回固定 schema。
- 结果归一化：`structured` 优先，否则从文本/输出中尝试解析 JSON；`verdict` 非 `pass` 或存在阻断问题都按 `fail`；子agent未正常结束（`stopReason !== "completed"`）按失败轮次处理。
- 轮次：`fail` 且 `round < maxReviewRounds` → `active`，`steer` 阻断问题（主 agent 必须 `dev_update` 使 revision 变化）；`round >= max` → `exhausted`；`pass` → `passed`。
- 防空转：停轮时若 `reviewForRevision === revision`（上一轮失败后没有任何任务证据变化），直接终止。
- 并发：`this.reviews` 按根会话 id 防止重复进入审核；审核期间 `updatePlan` 拒绝。

## 失败处理

- 审核启动/执行异常：记为该轮失败（`review.summary` 含错误），未到上限则回到 `active` 并说明；到上限则终止。
- 父 signal 中止：回滚本轮 round 并保持 `active`，不把中止计为失败。
- 日志：`ctx.logger("dsh-dev-workflow")` 记录审核与停轮处理异常，不影响主流程。

## 配置与持久化

`WorkflowStore` 目录优先级：`config.stateDir` → 环境变量 `DSH_DEV_WORKFLOW_STATE_DIR` → `<插件目录>/.state`，按根会话 id 存 `<rootId>.json`；写入使用临时文件 + rename 原子替换。状态与 DSH session 日志分离，因此会话恢复后仍可读。
