# DESIGNER.md — dsh-dev-workflow 设计说明

## 功能

DSH 开发任务固定流程插件，为“修改代码/项目配置”的开发任务提供硬约束与证据链：

1. **规划与任务栏**：`dev_plan` 把任务拆成模块（`writeScopes` + `dependsOn`），插件自动开启 Team、创建团队任务、同步 DSH 内置任务栏。
2. **分发前评估**：`dev_plan` 调用独立评估子agent（`spawn`，label `任务评估`，结构化输出），按项目复杂度自适应给出阈值，把大模块二次拆分成更小工作包、把无冲突小模块合并成一个工作包，并给出每个最终包的预计工时/复杂度。评估结果经 `lib/evaluate.js` 强校验，失败 fail-closed（不建 Team 任务、不写入流程状态、不写任务栏）。
3. **团队协作**：Team 开启且流程活动时，lead 不得直接改代码或运行测试/构建/安装命令，必须 `subagent`/`subagent_fork` 委派子agent；子agent认领并完成团队任务后，lead 用 `dev_update` 更新任务栏（`completed` + 测试记录 + UI 截图）。**不做运行期自动派单**。
4. **空转指标（预估 + 实测）**：用于后续算法迭代。预估空转在规划时按最终包与依赖 DAG 计算；实测空转通过 `subagent/start`/`subagent/end` 事件按子agent树根归属到流程，在最后一个模块完成时冻结；评估与审核子agent不计入，缺失数据不伪造比例。`dev_status` 同时展示双口径。
5. **独立测试与审核**：全部模块完成后，本轮结束触发独立审核子agent（`spawn` 结构化输出），重新运行测试、检查改动与截图，返回 `pass`/`fail` 与阻断问题；失败通过 `steer` 打回修复，最多 3 轮，仍不通过则终止并如实汇报。
6. **硬拦截守卫**：`tools.guard` 在工具执行前拦截未走流程的代码写入、Team 开启时 lead 的直接写入/验证命令，以及一切 C 盘写入（root 与 subagent 均生效）。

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

本插件为 host-only bundle，无第三方依赖，源码固定位于 `F:\DeepseekHarness\dsh-dev-workflow`。通过插件管理器安装本地目录：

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

### 配置

| 键 | 默认 | 说明 |
|---|---|---|
| `team` | `true` | 自动开启 Team 并强制团队任务/禁止 lead 直接写代码与跑验证 |
| `maxItems` | `50` | 最终工作包上限（1–100） |
| `maxReviewRounds` | `3` | 独立审核上限（1–10） |
| `reviewTimeoutMs` | `600000` | 单次审核超时（>=30000） |
| `evalTimeoutMs` | `600000` | 单次评估子agent超时（>0） |
| `stateDir` | 环境变量 `DSH_DEV_WORKFLOW_STATE_DIR` 或 `<插件目录>/.state` | 流程状态持久化目录 |

### 代码结构

- `index.js`：注册工具/守卫/系统提示段落，监听 `agent/turn-stopping`、`subagent/start`、`subagent/end`。
- `lib/workflow.js`：`DevWorkflowManager` 状态机与工具实现。
- `lib/evaluate.js`：评估 schema/提示词/强校验/转换。
- `lib/metrics.js`：预估/实测空转公式、完整性判定、格式化。
- `lib/review.js`：审核 schema/提示词/归一化。
- `lib/guards.js`、`lib/shell.js`：工具守卫、shell 命令分类、C 盘检测。
- `lib/state.js`：按根会话 id 原子写 JSON 状态；`lib/util.js`：校验工具函数；`lib/tools.js`：工具注册。

更细的实现说明见 `docs/DETAIL.md`。

## 开发工具

- 运行环境：DSH（DeepSeek Harness）插件运行时（ESM，`type: "module"`），无第三方依赖。
- 源码与开发目录：`F:\DeepseekHarness\dsh-dev-workflow`（严禁在 C 盘开发/写入）。
- 插件安装/升级：只能通过 `plugin_manager` 管理接口。
- 测试：Node.js 直接执行测试文件（`node test/<file>.mjs`），不使用 `node --test`。
- 验证文档改动：PowerShell `Select-String` 等只读命令检查关键章节/字段。

## 测试方法

在插件目录逐个直接执行（本机沙箱禁止 Node test runner 启动子进程，**不要用 `node --test`**）：

```powershell
cd F:\DeepseekHarness\dsh-dev-workflow
node test/shell.test.mjs
node test/guards.test.mjs
node test/evaluate.test.mjs
node test/metrics.test.mjs
node test/workflow.test.mjs
node test/plugin.test.mjs
```

### 通过标准

1. 6 个测试文件全部退出码 0，无失败用例；当前合计 85 个用例（shell 4、guards 9、evaluate 38、metrics 16、workflow 17、plugin 1）。
2. 每个关键检查都配有**故意违规的坏样本**（负向用例），确认校验会失败：
   - 评估：漏覆盖原模块、包作用域重叠/越界、合并 package 作用域冲突、依赖环/自依赖、阈值倒置、超 `maxPackageMinutes`/`complexitySplitAt`、非法 ID/`writeScopes`（含 C 盘路径）；
   - 指标：未知依赖/自依赖/环、缺失事件或 `complete:false` 不给数值、非法时间、零 makespan；
   - 守卫：无流程写入、Team 下 lead 直接写入/验证、C 盘写入（含 subagent 与无流程）；
   - 工作流：非法计划、C 盘工作区、评估失败无副作用、未改 revision 停止空转、旧流程兼容。
3. 插件注册测试通过：工具参数是合法 JSON Schema（递归校验），注册 1 个守卫、1 个系统提示段落、3 个事件监听器。
4. 安装冒烟：通过 `plugin_manager` 安装/重载后，新会话中 `dev_plan`/`dev_update`/`dev_status` 已注册且 schema 合法（无 `Invalid schema ...` 报错），`dev_status` 可正常返回状态。
5. 失败时必须给出具体差异（哪个文件/用例/字段），不能只给 0/1 或“通过”。

### 当前验证状态

- 单元测试：6 个文件、85 个用例，已按上述方式运行通过。
- **尚未完成真实 DSH 会话端到端验证**：评估子agent真实调用、Team 任务流、`subagent/start`/`subagent/end` 归属与审核联动仍需在真实会话中实测；在完成前不得宣称端到端已通过。

## 已知限制

- 尚未完成真实 DSH 会话端到端验证（见上）。
- 开发任务识别基于工具调用模式匹配；纯文档写操作放行；未知自定义工具/写命令按保守规则处理。
- `apply_patch` 无法提取路径时按代码写处理。
- 需要 `agentTeams`、`subagents` 服务与支持 `outputSchema` 的 `spawn` provider；缺失时评估/审核路径会报错或拒绝。
- 自动审核只在主会话本轮结束时触发；证据不足首次提醒、再次停轮终止。
- 独立评估/审核子agent只读，不自动修改代码；插件无独立 UI 面板（使用内置任务栏与 Team 任务面板）。
- 实测空转依赖插件进程内观察到的子agent事件；插件重载/漏事件/非正常结束时标记不完整，不伪造比例。
- 旧流程（无 `evaluation`/`metrics` 字段）可继续 `dev_update` 与 `dev_status`，但不补算评估，指标显示暂无/旧流程。
- 插件状态默认写在 `<插件目录>/.state`（F 盘），不写 C 盘。
