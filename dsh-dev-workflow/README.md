# dsh-dev-workflow

DSH 开发任务固定流程插件：任务栏进度、智能团队协作、分发前独立评估、预估/实测任务合理率与空转指标、独立测试与审核（最多 3 轮）、代码改动硬拦截、子agent token 守护、隐藏已结束子智能体、会话面板「任务合理率」区块。

纯问答、只读查询不触发流程；任何修改代码或项目配置的开发任务都会被流程守卫拦截，直到主 agent 调用 `dev_plan` 建立流程。

## 开发红线

**任何开发、修改代码、创建项目文件或修改 DSH 配置/状态都禁止在 C 盘进行**（包括手改 `C:\Users\...\.dsh` 下的配置文件）。

- `dev_plan` 在 C 盘工作区会直接拒绝。
- 工具守卫对 root 与 subagent 的 C 盘文件写入、C 盘写/验证类 shell 命令一律拦截；只读查看 C 盘文件不受限。
- DSH 自身的插件与配置变更只能走 `plugin_manager` 等管理接口，绝不能直接手改 C 盘配置文件。
- 本插件源码与开发目录固定为 `F:\DeepseekHarness\dsh-dev-workflow`。

## 安装与使用

本插件是 bundle（宿主插件 + web 客户端插件），无第三方依赖。源码与开发目录固定为 `F:\DeepseekHarness\dsh-dev-workflow`，用插件管理器安装本地目录（使用绝对路径）：

```js
plugin_manager({ action: "install_bundle", target: "F:\\DeepseekHarness\\dsh-dev-workflow" })
```

安装会写入当前 profile 并作用于之后所有 session；安装前需要用户批准。安装后 `application` 字段为 `applied` 表示立即生效，否则按返回的 `nextStep` 处理。不要在运行中的 profile 中手改 `package.json` 或 `cordis.patch.yml`。

安装冒烟检查：安装或重载后新开一个会话，确认 `dev_plan` / `dev_update` / `dev_status` 三个工具已注册且工具 schema 合法（无 `Invalid schema for function 'dev_plan'` 类报错），并调用一次 `dev_status` 确认可返回「当前没有开发流程」类状态。

> 注意：本插件已通过单元测试（12 个 `test/*.test.mjs` 测试文件共 189 个用例，含 DSH 0.3 兼容回归 20 个与 `test/gui-metrics-verify.test.mjs` 10 个任务合理率契约检查），并已在 DSH 0.3.0-rc.2 的真实运行宿主与 GUI 上完成 0.3 适配与任务合理率面板验证（`plugin_manager` 重载后任务栏显示/展开、子智能体面板隐藏/恢复、「已隐藏 N」入口、会话面板「任务合理率」区块显示 `预估 25.0%` / `空转比例 75.0% · 4 个工作包` / `实测任务合理率 待计算`、RPC 与 token-guard 告警消失；截图与日志证据见 `test-artifacts/gui-01-session.png` 至 `gui-07-task-reasonableness.png`、`gui-07-task-reasonableness-panel.png`、`gui-reload-evidence.txt`、`gui-reload-evidence-2.txt`）。但**流程编排、评估、审核的真实 DSH 会话端到端链路**（评估子agent、Team 任务认领、独立审核、token 守护真实触发压缩/终止）尚未完成实测。详见「已知限制」。

> 排查记录：客户端工厂 export 的 inject 必须声明 slots（inject: ['slots']）。apply(ctx) 里访问 ctx.slots 注册槽位，若 inject 为空，Cordis 会抛 cannot get property "slots" without inject，整个客户端插件 apply 失败、不激活（桌面日志里表现为 dsh-dev-workflow: failed: Error: cannot get property "slots" without inject）。test/subagent-hide.test.mjs 有回归断言防再次退化为 inject: []。

## 流程总览

1. **规划与评估**：开发任务开始时主 agent 调用 `dev_plan`，给出原始模块清单（每项写明 `writeScopes`、`dependsOn`，可选 `estimatedMinutes`）。插件自动启动**独立评估子agent**（`subagent` 之外单独的一次 `spawn`，label 为 `任务评估`），由它按项目复杂度给出自适应阈值、把大模块拆成更小的包、把无冲突的小模块合并成一个工作包，并给出每个最终工作包的预计工时与复杂度。插件对评估结果做**强校验**，任何校验失败都 **fail-closed**：不创建团队任务、不写入流程状态、不写任务栏，并返回明确的中文错误。
2. **建立任务**：评估通过后，最终工作包作为 `flow.items`，插件自动开启 Team、为每个最终工作包创建团队任务（`blockedBy` 对应依赖）、写入内置任务栏，并计算**预估任务合理率与空转比例**。插件**不做运行期自动派单**：主 agent 按最终工作包自己用 `subagent`/`subagent_fork` 委派队友。
3. **实现**：主 agent 委派子agent 认领并完成团队任务、修改代码、运行测试。Team 开启时 lead 的直接代码写入和测试/构建/安装命令会被拦截。
4. **更新**：主 agent 在子agent完成后调用 `dev_update`：模块标为 `completed` 必须附带全部通过的测试记录；UI 任务必须提供至少一张真实截图（PNG/JPG/GIF/WebP/BMP，校验文件头）；每个模块必须在 Team 任务板上由非 lead 的所有者标记完成。**最后一个模块完成时冻结实测任务合理率与空转比例**，`dev_update` 摘要与 `dev_status` 同时输出预估/实测任务合理率与空转比例。
5. **独立审核**：全部模块完成后结束本轮，`agent/turn-stopping` 触发独立审核子agent（`spawn`，结构化输出）。审核员重新运行测试、检查改动与截图，返回 `pass`/`fail` 和阻断问题。
6. **修复与上限**：`fail` 时把阻断问题通过 `steer` 交回主 agent 修复，下一轮审核前必须通过 `dev_update` 改变 revision；同一 revision 未改动直接停轮会终止流程，防止空转。连续 3 轮未通过则终止并如实汇报。`pass` 后流程结束。
7. **token 守护**：流程运行期间按会话累计 token，子agent 达到 `compressAt` 自动压缩上下文、达到 `killAt` 立即 interrupt 终止（见下节）。

完成标准：**测试通过 + UI 有真实截图证据 + 审核无阻断意见**。

## 子agent token 守护

`lib/token-guard.js` 在插件 `apply` 中注册 `subagent/start`、`subagent/end`、`session/event` 监听，默认只跟踪 `subagent/start` 注册的子agent 会话（`trackRoot: true` 时跟踪所有会话含 lead 根会话），按事件 usage 累加**当前累计窗口**（不是未压缩累计）：

- 窗口达到 `compressAt`（默认 `2000000`）触发一次上下文压缩：调用 `compaction.compactIfNeeded(agent, trigger, signal)`（无该接口时回退 `compactNow(agent, signal)`），成功后按 `CompactionResult.shadowedTokenCount` 扣减窗口并标记已压缩，窗口再涨回 `compressAt` 会再次压缩。
- 压缩失败不标记已压缩，按 `maxCompressRetries`（默认 1）与 `compactMinIntervalEvents`（默认 1）去抖后重试。
- 窗口达到 `killAt`（默认 `2500000`）立即 `subagents.interrupt(sessionId, authority)` 终止该子agent，不重复中断。`authority` 优先 `{kind:'ancestor', agent}`（必须是目标会话的 exact live ancestor），拿不到安全祖先时回退 `{kind:'user'}`。
- `subagent/end` 清理该会话计数；`compaction`/`subagents`/`agents` 服务缺失时告警一次并降级运行，不影响主流程。

配置入口：`cordis.patch.yml` 的 `config.tokenGuard` 段（`cordis.patch.yml` 已写入 `enabled`/`compressAt`/`killAt` 默认值），完整键见 DESIGNER.md 配置表；测试脚本入口为 `package.json` 的 `scripts.test`。

## 隐藏已结束的子智能体

会话面板「子智能体」区块过长的活动列表里，可以把**已结束**的子智能体行隐藏起来，需要时再一键恢复。

- **只隐藏已结束的行**：状态为 `running` / `starting` / `pending` / `attention` / `waiting` 的行**永远不可隐藏**，即使其 id 被误写进隐藏集合也不会被过滤掉。已结束行（`done`、`failed`、`canceled`、`inactive` 等非运行中状态）在行内操作区渲染「隐藏」眼睛按钮，点一下隐藏。
- **恢复入口**：区块标题右侧在隐藏数 > 0 时显示「已隐藏 N」按钮，点击恢复该父会话下全部已隐藏的行；恢复后按钮消失（渲染隐藏占位保持挂载）。
- **纯前端视图过滤**：只决定「展示哪些行」，**不删除任何会话日志、不改 `subagentCatalog`、不改 DSH 自身源码**。行本体通过 `data-dsh-dw-hidden` 属性 + 注入的 CSS（`display:none`）视觉隐藏，驱动组件用 `MutationObserver` 在列表与属性变化时重扫；0.3 用属性前缀 `[data-activity-item]`/`[data-activity-row]` 定位并读取 `data-activity-status`。
- **按父会话存储**：隐藏集合按当前会话（父会话）`sessionId` 维度保存，互不干扰。
- **持久化**：优先走宿主 RPC（`ctx.connection.rpc` channel `/dsh-dev-workflow`，端点 `subagent-hide/list|hide|unhide|set`），宿主存到 `<stateDir>/subagent-hide.json`（默认 `<插件目录>/.state/subagent-hide.json`，**拒绝 C 盘路径**，坏 JSON/结构不对时恢复为空表）；无 connection 服务（纯 CLI/headless）时自动降级到浏览器 `localStorage`，键 `dsh-dev-workflow:subagent-hide:<parentId>`。写时两边都写，刷新时以宿主 `list` 返回值为准覆盖本地。0.3 下 `index.js` 用 `ctx.inject(['connection','webServer'], ...)` 延迟注册，取得 `webServer` 后 RPC 注册成功；若宿主缺 `webServer` 或 channel 被占用，仍降级 `localStorage`（见「已知限制」）。

配置入口：`cordis.patch.yml` 的 `config.subagentHide` 段（`enabled: true`、`file: subagent-hide.json`），完整键见下表。

## 评估子agent

- 评估是一个**独立子agent**（`provider: "spawn"`，label `任务评估`），与主 agent 分离，只做评估、不修改代码，默认不污染主 agent 对话。
- 评估输入：用户目标、背景、原始模块清单（含 `writeScopes`、`dependsOn`）、`maxItems` 与工作目录上下文。评估必须按给定的 `EVALUATION_SCHEMA`（结构化输出）返回。
- 阈值由评估**按项目复杂度自适应**，不是硬编码绝对阈值。参考默认值（不同项目可用不同值，只要顺序合法）：`splitMinutes: 120`、`mergeMinutes: 20`、`maxPackageMinutes: 60`、`complexitySplitAt: 4`、`complexityMergeAt: 2`。约束：`0 < mergeMinutes <= maxPackageMinutes <= splitMinutes`，`1 <= complexityMergeAt < complexitySplitAt <= 5`。
- 拆分/合并规则：
  - 原模块预计工时 > `splitMinutes` 或复杂度 >= `complexitySplitAt` 时，必须拆成多个最终包；
  - 最终包预计工时 <= `maxPackageMinutes` 且复杂度 < `complexitySplitAt`；
  - 合并包：成员都是小模块（复杂度 <= `complexityMergeAt` 且单个预计工时 <= `mergeMinutes`）、成员总工时 <= `mergeMinutes`、包预计工时 <= `mergeMinutes`、成员 `writeScopes` 互不冲突；合并包可含多个 `originalIds`；
  - 最终包 `writeScopes` 两两不重叠（含 glob 的保守判断）、不超出其原模块范围、并覆盖每个原模块的全部范围；依赖只引用最终包 id、不能自依赖、不能成环；包数 1..`maxItems`。
- 插件对评估结果做**强校验**（`lib/evaluate.js`），包括覆盖性、作用域重叠/越界、依赖环、阈值一致性、ID/路径合法性等；评估子agent 未正常结束、没有结构化输出或校验失败都按失败处理（fail-closed）。详见 `docs/DETAIL.md`。

## 任务合理率与空转指标（预估 + 实测双口径）

**任务合理率 = 100% - 空转比例**（`reasonableRatio = 1 - idleRatio`，指标与 RPC 同时给出 `reasonableRatio` 与 `idleRatio`，固定一位小数展示；旧流程持久化指标缺 `reasonableRatio` 时按 `1 - idleRatio` 回退推导），用于后续算法迭代（对比预估与实际偏差），由 `dev_plan` / `dev_update` / `dev_status` 文案与会话面板「任务合理率」区块展示。空转比例越低、任务合理率越高，说明并行窗口被有效利用得越充分。

- **预估空转**：规划时按最终工作包计算。公式 `idle = (n * makespan - sum(est)) / (n * makespan)`，其中 `n = 工作包数`，`makespan` 是依赖 DAG 的关键路径工时（分钟），`est` 为各包预计工时。无依赖任务 `makespan = max(est)`。缺合法 `estimatedMinutes` / 依赖信息时显示「暂无可用数据」，不编造比例。
- **实测空转**：只针对**执行最终工作包的子agent**，用 `subagent/start`、`subagent/end` 事件按子agent树根归属到对应流程，并在**最后一个模块完成时冻结**。公式 `idle = 1 - sum(busy) / (n * makespanMs)`，`n` 为去重后的执行子agent数，`makespanMs = max(end) - min(start)`，`busy` 为各执行子agent运行时长之和（同一 agent 多次运行累加，中间空档计为空转）。
- **排除项**：评估子agent（在流程创建之前运行）与独立审核子agent（在全部模块完成、实测冻结之后运行）都**不计入**实测。
- **缺失数据不伪造**：缺少 start/end、运行未正常结束（`complete:false`）、时间为非数字/负数/`end < start` 时，实测标记 `complete:false` 且不给出比例；`makespan` 为 0 时 `idleRatio` 为 `null` 并附说明；没有观察到执行子agent 时显示「暂无可用数据」。
- 旧流程状态（无 `evaluation` / `metrics` 字段）仍可正常 `dev_update` 与 `dev_status`，指标区显示「暂无」或「旧流程」，不会报错。

## 会话面板「任务合理率」区块

- 位置：DSH Web GUI 右上角会话面板（与「环境」「子智能体」「共享任务」同处；由会话标题栏右侧的「子智能体 N」胶囊按钮弹出）。区块 `id = 'dsh-dev-workflow-metrics'`、`label = '任务合理率'`、`order = 150`，注册在公开 slot `conversation.session.panel.section`；同 id 在 `conversation.session.panel.section.actions` 注册紧凑值（如 `预估 25.0%`）。
- 两行文案：
  - `预估任务合理率 25.0%`，副文案 `空转比例 75.0% · 4 个工作包`（`predicted` 缺失时显示 `预估任务合理率 —` / `暂无可用预估数据`，紧凑值 `预估 —`）；
  - `实测任务合理率 待计算`，副文案 `待全部模块完成后计算`（未冻结 `actual = null`）；已冻结但未观察到执行子agent 时显示 `实测任务合理率 —` / `暂无可用数据（未观察到执行子agent）`；可用时显示 `实测任务合理率 <值>` / `空转比例 <空转> · <N> 个执行 agent`。
- 数据来源：宿主 RPC channel `/dsh-dev-workflow` 的 `workflow/summary` 端点，payload `{ sessionId }`，返回 `{ ok: true, value: summary }`；`summary` 字段：`hasFlow, sessionId, rootId, goal, status, revision, itemStats{total,completed,inProgress,pending}, predicted|null{reasonableRatio,idleRatio,reasonablePercent,idlePercent,agentCount,packageCount,makespanMinutes,busyMinutes,totalWindowMinutes}, actual|null{frozen,available,reasonableRatio,idleRatio,reasonablePercent,idlePercent,agentCount,complete,reason}, updatedAt`。`actual = null` 表示实测未冻结；`hasFlow = false`（无流程/未知会话）时客户端不渲染。客户端每 1500ms 轮询一次，请求失败保留上次成功数据。
- 真实截图（2026-12-17，0.3.0-rc.2，`plugin_manager` 重载后）：`test-artifacts/gui-07-task-reasonableness.png`（截图可见 `任务合理率`、`预估 25.0%`、`预估任务合理率 25.0%`、`空转比例 75.0% · 4 个工作包`、`实测任务合理率 待计算`、`待全部模块完成后计算`）与同图裁剪 `test-artifacts/gui-07-task-reasonableness-panel.png`；重载日志 `test-artifacts/gui-reload-evidence-2.txt`。

## 工具

### `dev_plan`

参数（对象）：
- `goal`（必填）：开发目标
- `background`：补充说明与验收约束
- `items`（必填，至少 1 项，最多 `maxItems`）：`{ id, title, writeScopes: string[], module?, description?, dependsOn?: string[], estimatedMinutes?: number }`
- `ui`：是否 UI 任务；`writeScopes` 含前端文件扩展名或 `ui/web/client/components/pages` 等目录时也会自动要求截图

调用后会先运行独立评估子agent并做校验，成功后返回创建结果（含评估摘要、最终工作包、拆分/合并说明、阈值与预估空转比例）；评估失败时抛错且不产生副作用。同时写下 `todo/write` 事件，内置任务栏即时显示各最终工作包状态。

### `dev_update`

参数（对象，至少有一项生效变更）：
- `items`：`[{ id, status?, tests?, notes? }]`；`status` 为 `pending`/`in_progress`/`completed`；`tests` 为 `[{ command, result: "pass"|"fail", summary? }]`；`completed` 要求该模块所有测试记录 `pass`
- `newItems`：追加模块（自动创建团队任务并校验依赖图）
- `screenshots`：追加截图路径（相对工作区或绝对路径；校验存在与文件头）
- `summary`：完成说明

拒绝的原因会原样返回给主 agent。流程处于 `reviewing` 或已结束（`passed`/`exhausted`）时不能更新。全部模块完成时冻结实测空转指标；`newItems` 若都带合法 `estimatedMinutes` 会重算预估空转。

### `dev_status`

查看当前流程状态、进度、每个模块的测试与团队任务、任务评估（原模块数→最终包数、阈值、拆分/合并理由、每包预计工时/复杂度）、任务合理率与空转比例双口径（预估与实测的合理率、空转比例、样本数、耗时、是否完整；实测未冻结显示「待计算」）、Team 开关、最近审核结论。无参数，兼容旧流程状态。

## 配置

插件配置（cordis row 的 `config`）：

| 键 | 默认 | 说明 |
|---|---|---|
| `team` | `true` | 自动开启 Team 并强制团队任务/禁止 lead 直接写代码与跑验证 |
| `maxItems` | `50` | 最终工作包上限（1–100） |
| `maxReviewRounds` | `3` | 独立审核上限（1–10） |
| `reviewTimeoutMs` | `600000` | 单次审核超时（>=30000） |
| `evalTimeoutMs` | `600000` | 单次评估子agent超时（>0，分钟级默认 10 分钟） |
| `stateDir` | 环境变量 `DSH_DEV_WORKFLOW_STATE_DIR` 或 `<插件目录>/.state` | 流程状态持久化目录（默认也在 F 盘插件目录内，不写 C 盘） |
| `tokenGuard.enabled` | `true` | 是否启用子agent token 守护 |
| `tokenGuard.compressAt` | `2000000` | 当前累计窗口达到该值触发一次上下文压缩 |
| `tokenGuard.killAt` | `2500000` | 当前累计窗口达到该值立即 interrupt 终止子agent（须大于 `compressAt`） |
| `tokenGuard.trackRoot` | `false` | 为 `true` 时同时跟踪所有会话（含 lead 根会话） |
| `tokenGuard.compactionTrigger` | `"pressure"` | 传给 `compactIfNeeded` 的 trigger；仅 `"context-overflow"` 生效，其余值回退 `"pressure"` |
| `tokenGuard.maxCompressRetries` | `1` | 压缩失败后最多自动重试次数，`0` 表示不重试 |
| `tokenGuard.compactMinIntervalEvents` | `1` | 压缩失败后至少间隔多少个 `session/event` 再重试（最小 1） |
| `subagentHide.enabled` | `true` | 是否注册 subagent-hide 的宿主 RPC，且客户端是否可用隐藏功能 |
| `subagentHide.stateDir` | 环境变量 `DSH_DEV_WORKFLOW_STATE_DIR` 或 `<插件目录>/.state` | 隐藏集合持久化目录；解析后位于 C 盘会直接抛错拒绝（不静默回退） |
| `subagentHide.file` | `"subagent-hide.json"` | 隐藏集合文件名（可拼接在 `stateDir` 下或给出绝对路径，同样拒绝 C 盘） |

`subagentHide` 下的键也兼容根上的扁平键：`subagentHideDir` / `subagentHideFile`（嵌套写法优先）。`config.stateDir` 作为未显式设置 `subagentHide.stateDir` 时的回退。

`tokenGuard` 下的键也兼容根上的扁平键：`tokenGuardEnabled` / `tokenCompressAt` / `tokenKillAt` / `tokenGuardTrackRoot` / `tokenGuardMaxCompressRetries` / `tokenGuardCompactMinIntervalEvents`（嵌套写法优先）；`compactionTrigger` 仅支持嵌套写法。

状态按根会话 id 持久化为 `<stateDir>/<rootId>.json`（文件名 base64url 编码），插件重启/会话恢复后可继续；隐藏集合另存 `<stateDir>/subagent-hide.json`（`{ version: 1, updatedAt, hidden: { "<parentId>": ["<childId>"] } }`），写入用临时文件 + rename 原子替换。

## 流程约束

- 纯问答、只读查询不触发流程；修改代码/项目配置的开发任务在首次改动前必须 `dev_plan`。
- Team 开启且流程活动时：lead 不得直接改代码，也不得直接运行测试/构建/安装命令，必须委派子agent。
- 不使用 `todo_write` 绕过任务栏，不让用户充当 QA。
- 评估失败 fail-closed；不运行期自动派单；缺失数据不伪造指标。
- C 盘开发红线对 root 与 subagent 一律生效。

## 已知限制

- **流程编排/评估/审核链路尚未在真实 DSH 会话中完成端到端验证**：目前单元测试（12 个 `test/*.test.mjs` 文件、189 个用例，含 `test/gui-metrics-verify.test.mjs` 10 个契约检查）通过；真实评估子agent调用、Team 任务、`subagent/start`/`subagent/end` 事件归属、独立审核以及 token 守护在真实 `compaction`/`subagents.interrupt` 服务上的压缩与终止链路尚未在真实 DSH 会话中实测。任务合理率面板已在真实 GUI 显示，但当前 active 流程的实测值仍为「待计算」。
- **DSH 0.3 适配已在运行宿主与真实 GUI 上验证**（0.3.0-rc.2，`http://127.0.0.1:61366`）：通过 `plugin_manager` 重载 `include:dsh-dev-workflow` 后，任务栏显示与展开（7 项任务）、子智能体面板隐藏按钮→「已隐藏 1」→点击恢复、重载后 `token-guard`/`subagent-hide RPC` 告警消失均已实测，截图与日志证据见 `test-artifacts/gui-01-session.png` 至 `gui-06-subagent-restored-list.png`、`gui-reload-evidence.txt`。隐藏只影响视图，不删日志。
- **隐藏集合持久化**：在 0.3 宿主上 RPC 已成功注册；若部署环境缺少 `webServer`/`connection.rpc` 或 channel 被占用，仍会降级为仅浏览器 `localStorage`（键 `dsh-dev-workflow:subagent-hide:<parentId>`），刷新/换设备或清本地数据后会丢失。
- **任务合理率面板/RPC**：面板通过公开 slot `conversation.session.panel.section` / `conversation.session.panel.section.actions` 注入，`workflow/summary` 与 `subagent-hide/*` 共用 channel `/dsh-dev-workflow` 的单个 handler；slot 契约（id/label/order、sessionId 获取）按 0.3.0-rc.2 验证，后续 DSH 升级若改契约需重新核对；channel 被占用时面板取不到摘要而不渲染。旧流程指标缺 `reasonableRatio` 时按 `1 - idleRatio` 回退，`idleRatio` 非法则显示 `—` / `待计算`，不伪造。
- **客户端 DOM/slot 契约**：`client.js` 依赖 `[data-activity-item]`/`[data-activity-row]` 属性前缀、`useSessions` props、`subagentCatalog` 与 `slots` 注入，按 0.3.0-rc.2 验证；后续 DSH 升级若改动客户端契约需重新核对。
- 开发任务识别基于“工具调用是否修改代码/项目配置/执行写命令”的模式匹配；纯 Markdown 等非代码文档写操作放行。
- 拦截依赖工具名与参数形状（`write`/`edit`/`apply_patch`、`pwsh`/`bash` 等）；未列入的自定义工具或未知写命令按保守规则处理（`apply_patch` 无路径解析时视为代码写）。
- 自动审核只在主会话本轮结束时触发；未全部完成或有未补齐证据时不会发起审核（首次证据不足提醒一次，再次停轮即终止并如实汇报）。
- 需要 `agentTeams` 与 `subagents` 服务，以及支持 `outputSchema` 的 `spawn` provider；缺少任一能力时评估/审核相关路径会报错或被拒绝。
- 评估与审核子agent目前只读检查，不会自动修改代码；无 UI 面板（使用 DSH 内置任务栏与 Team 任务面板）。
- 实测空转依赖插件在进程内观察到的 `subagent/start`/`subagent/end` 事件；插件在运行中重载、漏事件或子agent非正常结束时，实测会标记为不完整而不给出误导比例。
- token 守护同样依赖进程内观察到的事件 usage 与会话注册；插件在子agent运行中重载或 `compaction`/`subagents` 服务缺失时对应压缩/终止不生效（告警一次后降级）。
- 旧流程状态（早期创建、无 `evaluation`/`metrics` 字段）不会补算评估；`dev_status` 显示旧流程标记，实测指标保持「暂无」。

## 测试

Node.js v24 下用内置 test runner 执行：

```powershell
node --test "dsh-dev-workflow/test/*.test.mjs"
```

或在插件目录 `cd F:\DeepseekHarness\dsh-dev-workflow; node --test test/*.test.mjs`，也可 `npm test --prefix "F:\DeepseekHarness\dsh-dev-workflow"`（等价于 `package.json` 的 `scripts.test`）。单独跑部分文件：`node --test test/compat-0.3.test.mjs test/token-guard.test.mjs`。

测试临时目录默认使用插件内 `test-artifacts/.tmp/tests`（`test/helpers.mjs` 的 `testTmpBase()` 从 `os.tmpdir()` 不可靠的历史默认改为插件内派生），**无需设置 `DSH_DEV_WORKFLOW_TEST_TMP`**；如需覆盖可设置该环境变量指向已存在的可写目录。

当前 `test/*.test.mjs` 用例数合计 189 个：shell 4、guards 9、evaluate 38、metrics 18、workflow 19、plugin 3、token-guard 26、subagent-hide 18、compat-0.3 20、workflow-rpc 11、client-metrics-ui 13、gui-metrics-verify 10（Node v24.22.3 实测 `tests 189 / pass 189 / fail 0`，完整输出存档 `test-artifacts/test-run-full.txt`）。其中 `test/gui-metrics-verify.test.mjs` 为任务合理率契约自动核对（10 个用例：客户端注册、文案口径、`formatReasonablePercent`、`workflow/summary` 契约、locale、文档关键章节、8 个故意违规样本自检；失败输出归档 `test-artifacts/gui-metrics-badsamples.txt`），随 `node --test test/*.test.mjs` / `npm test` 自动运行。

## DSH 0.3 兼容适配（0.3.0-rc.2）

- **宿主 RPC 延迟注册**：`index.js` 不再在 `apply` 中同步注册 channel，改为 `ctx.inject(['connection','webServer'], ...)` 等待 webServer 就绪（0.3 要求 RPC channel owner 已注入 webServer）；注册失败只 `logger.warn`，不中断插件加载。
- **token-guard compaction 解析**：`lib/token-guard.js` 优先通过 `agentPresets.serviceFor(agent, 'compaction')` 取压缩服务（0.3 的 preset 作用域），无结果或抛错时回退 `agent.ctx` 的 compaction；仍缺席时 2.5M 只告警不 kill。
- **客户端**：`status` 集合补充 `attention`/`waiting`；`subagentModeFromSessions` 从 `state.projectionsBySession[*].values.subagentCatalog` 解析 mode；`subagentChildAddress(parent, child, mode)` 统一生成子会话地址；行内操作组件改用标准 props `useSessions`；DOM 选择器改用 `[data-activity-item]`/`[data-activity-row]` 属性前缀，`statusOfNode` 从后代 row 读取 `data-activity-status`，`MutationObserver` 监听属性变化；`connection` 改为惰性 getter 并在缺失/抛错时降级 `localStorage`。
- 回归测试见 `test/compat-0.3.test.mjs`（20 个：宿主注入/延迟注册/告警降级、token-guard preset 解析与回退、客户端 slots 注入、DOM 选择器与状态属性变化、`subagentCatalog` mode 解析、`useSessions` props、惰性 connection 降级、坏样本自检）。
