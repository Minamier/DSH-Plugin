# dsh-dev-workflow

DSH 开发任务固定流程插件：任务栏进度、智能团队协作、独立测试与审核（最多 3 轮）、代码改动硬拦截。

纯问答、只读查询不触发流程；任何修改代码或项目配置的开发任务都会被流程守卫拦截，直到主 agent 调用 `dev_plan` 建立流程。

**开发红线：任何开发、修改代码、创建项目文件或修改 DSH 配置/状态都禁止在 C 盘进行**（包括手改 `C:\Users\...\.dsh` 下的配置文件）。`dev_plan` 在 C 盘工作区会直接拒绝；工具守卫对 root 与 subagent 的 C 盘文件写入、C 盘写/验证类 shell 命令一律拦截；只读查看 C 盘文件不受限。DSH 自身的插件与配置变更只能走 `plugin_manager` 等管理接口。

## 安装

本插件是 host-only bundle，无第三方依赖。源码与开发目录固定为 `F:\DeepseekHarness\dsh-dev-workflow`，用插件管理器安装本地目录（使用绝对路径）：

```js
plugin_manager({ action: "install_bundle", target: "F:\\DeepseekHarness\\dsh-dev-workflow" })
```

安装会写入当前 profile 并作用于之后所有 session；安装前需要用户批准。安装后 `application` 字段为 `applied` 表示立即生效，否则按返回的 `nextStep` 处理。不要在运行中的 profile 中手改 `package.json` 或 `cordis.patch.yml`。

## 流程

1. **规划**：开发任务开始时主 agent 调用 `dev_plan`，拆分模块并给出 `writeScopes`、`dependsOn`。插件自动开启 Team、为每个模块创建团队任务（`blockedBy` 对应依赖）、写入内置任务栏。
2. **实现**：主 agent 委派子agent（`subagent`/`subagent_fork`）认领并完成团队任务、修改代码、运行测试。Team 开启时 lead 的直接代码写入和测试/构建/安装命令会被拦截。
3. **更新**：主 agent 在子agent完成后调用 `dev_update`：模块标为 `completed` 必须附带全部通过的测试记录；UI 任务必须提供至少一张真实截图（PNG/JPG/GIF/WebP/BMP，校验文件头）；每个模块必须在 Team 任务板上由非 lead 的所有者标记完成。
4. **独立审核**：全部模块完成后结束本轮，`agent/turn-stopping` 触发独立审核子agent（`spawn`，结构化输出）。审核员重新运行测试、检查改动与截图，返回 `pass`/`fail` 和阻断问题。
5. **修复与上限**：`fail` 时把阻断问题通过 `steer` 交回主 agent 修复，下一轮审核前必须通过 `dev_update` 改变 revision；同一 revision 未改动直接停轮会终止流程，防止空转。连续 3 轮未通过则终止并如实汇报。`pass` 后流程结束。

完成标准：**测试通过 + UI 有真实截图证据 + 审核无阻断意见**。

## 工具

### `dev_plan`

参数（对象）：
- `goal`（必填）：开发目标
- `description`：补充说明
- `items`（必填，至少 1 项，最多 `maxItems`）：`{ id, title, module?, description?, writeScopes: string[], dependsOn?: string[] }`
- `ui`：是否 UI 任务；`writeScopes` 含前端文件扩展名或 `ui/web/client/components/pages` 等目录时也会自动要求截图

返回创建结果；同时写下 `todo/write` 事件，内置任务栏即时显示各模块状态。

### `dev_update`

参数（对象，至少有一项生效变更）：
- `items`：`[{ id, status?, tests?, notes? }]`；`status` 为 `pending`/`in_progress`/`completed`；`tests` 为 `[{ command, result: "pass"|"fail", summary? }]`；`completed` 要求该模块所有测试记录 `pass`
- `newItems`：追加模块（自动创建团队任务并校验依赖图）
- `screenshots`：追加截图路径（相对工作区或绝对路径；校验存在与文件头）
- `summary`：完成说明

拒绝的原因会原样返回给主 agent。流程处于 `reviewing` 或已结束（`passed`/`exhausted`）时不能更新。

### `dev_status`

查看当前流程状态、进度、每个模块的测试与团队任务、Team 开关、最近审核结论。无参数。

## 配置

插件配置（cordis row 的 `config`）：

| 键 | 默认 | 说明 |
|---|---|---|
| `team` | `true` | 自动开启 Team 并强制团队任务/禁止 lead 直接写代码与跑验证 |
| `maxItems` | `50` | 模块上限（1–100） |
| `maxReviewRounds` | `3` | 独立审核上限（1–10） |
| `reviewTimeoutMs` | `600000` | 单次审核超时（>=30000） |
| `stateDir` | 环境变量 `DSH_DEV_WORKFLOW_STATE_DIR` 或 `<插件目录>/.state` | 流程状态持久化目录（默认也在 F 盘插件目录内，不写 C 盘） |

状态按根会话 id 持久化为 `<stateDir>/<rootId>.json`，插件重启/会话恢复后可继续。

## 已知边界

- 开发任务识别基于“工具调用是否修改代码/项目配置/执行写命令”的模式匹配；纯 Markdown 等非代码文档写操作放行。
- 拦截依赖工具名与参数形状（`write`/`edit`/`apply_patch`、`pwsh`/`bash` 等）；未列入的自定义工具或未知写命令按保守规则处理（`apply_patch` 无路径解析时视为代码写）。
- 自动审核只在主会话本轮结束时触发；未全部完成或有未补齐证据时不会发起审核（首次证据不足提醒一次，再次停轮即终止并如实汇报）。
- 需要 `agentTeams` 与 `subagents` 服务，以及支持 `outputSchema` 的 `spawn` provider。
- 独立审核子agent目前只读检查，不会自动修改；无 UI 面板（使用 DSH 内置任务栏与 Team 任务面板）。

## 测试

在插件目录逐个执行（本机沙箱禁止 Node test runner 启动子进程，直接运行每个文件即可）：

```powershell
node test/shell.test.mjs
node test/guards.test.mjs
node test/workflow.test.mjs
node test/plugin.test.mjs
```
