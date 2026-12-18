# 补丁计划：审核 / 评估子agent 执行失败的降级与状态可见性

> 状态：**计划文档，尚未改动任何代码**（本文件是唯一交付物）。
> 编写日期：2026-12-17
> 工作区与仓库：`H:\DSH\github\dsh-dev-workflow`（仓库根 `H:\DSH\github`）。
> 说明：DESIGNER.md 仍写着旧路径 `F:\DeepseekHarness\dsh-dev-workflow`，该目录不存在；本计划以实际工作区为准，文档路径不在本轮修正范围内。

---

## 1. 问题复现与症状

### 1.1 完整通道 `dev_plan` 未创建流程（评估失败）

`dev_status` 输出（快照：`session` 状态，全部字段为实测输出摘录）：

```
开发流程：给 dsh-dev-workflow 新增「插件卸载后自动更新」能力
通道：full（完整通道）
状态：exhausted；审核轮次：0/3；revision：6
进度：2/2
...
任务评估：
- None
任务合理率与空转比例：
- 暂无空转指标（旧流程）
```

对应主agent report 中的原始报错（用户环境，2026-12-17）：

```
spawn turn failed: 401 {"error":{"message":"当前分组 default 下对于模型 deepseek-v4.1-flash 无可用渠道 (distributor)","type":"invalid_request_error","code":"invalid_request_error"}}
```

会话元数据：`sessionId: 2026-12-17T10-12-58-469Z-782875c8`、`rootId: 2026-12-17T10-12-58-469Z-782875c8`、`goal 同上`、`predicted: null`、`actual: null`。也就是说评估子agent在当前 provider/模型上失败，导致 `dev_plan` 直接抛错、流程未创建、任务栏无评估结果，用户看不到"为什么"——只能看到报错或状态里的 `- None` / `暂无评估数据`。

### 1.2 完整通道审核执行失败（review-execution-error）

同一流程另一位置报错（历史记录）：

```
独立测试审核执行失败：独立测试审核子agent执行失败：spawn turn failed: 401 ... 无可用渠道 (distributor)
```

`onTurnStopping` 把异常写进 `flow.review.failureTag = 'review-execution-error'`，但在 `dev_status` 的「最近审核」区块里只显示 `结果：未通过`、`结束状态：正常结束（normal，token-guard 判定 session ended normally）` 和 `阻断问题：`。用户完全看不到 `failureTag` 与 `reason`，使"环境/模型问题"与"代码拦截问题"无法区分。

### 1.3 评估成功、审核失败同时出现的场景

`dev_status` 可能存在 `flow.evaluation` 为空（旧流程/ `channel==='quick'`）却同时 `flow.review.failureTag==='review-execution-error'`。需要区分三种状态：

| 状态 | 触发来源 | `flow.evaluation` | `flow.review` |
|---|---|---|---|
| 评估失败（流程未创建） | `evaluatePlan()` 抛错 | 不落盘 | 不存在 |
| 评估成功、审核失败 | `runReview()` 抛错（catch 分支） | 正常存在 | `failureTag: 'review-execution-error'` |
| 旧流程无评估/quick | 历史状态或 quick 通道 | `null` | 正常审核结果或 `quick` 标记 |

---

## 2. 根因定位（带文件与行号）

### 2.1 评估侧

- `H:\DSH\github\dsh-dev-workflow\lib\workflow.js:977-1065` `async evaluatePlan(root, flow, sourceItems, signal)`：
  - 982-988：`const provider = subagents.getProvider('spawn')` 找不到或 `provider.capabilities?.outputSchema !== true` 时抛 `spawn 子agent provider 不可用，无法启动独立任务评估子agent` / `spawn 子agent provider 不支持结构化输出（outputSchema），无法启动独立任务评估子agent`。
  - 1009-1034：`subagents.startActivation(activationSpec)` 抛错 → `无法启动独立任务评估子agent：...`。
  - 1036-1043：`activation.result` 抛错 → `独立任务评估子agent执行失败：${formatError(error)}`。
  - 1044-1054：`normalizeEvaluationResult` 抛错 → `评估子agent未正常结束（stopReason=...）` / `没有返回结构化评估结果`。
- `H:\DSH\github\dsh-dev-workflow\lib\workflow.js:1067-1150` `createPlan`：
  - **没有 try/catch**。上述任一错误直接向上抛出（fail-closed 语义，在测试 `test/workflow.test.mjs:473-531` 中明确断言"无 state / 无 team task / 无 todo 写入"）。
  - 因此调用者（主agent 工具层 `dev_plan`）只拿到一条抛出的 `WorkflowError`，`dev_status` 永远无法列出"上次评估失败原因"，因为没有任何持久化字段。
- `H:\DSH\github\dsh-dev-workflow\lib\evaluate.js:826-846` `normalizeEvaluationResult`：对 `stopReason !== 'completed'` 直接 throw；无结构化结果时 throw。

### 2.2 审核侧

- `H:\DSH\github\dsh-dev-workflow\lib\review.js:702-710` `runReview`：`subagents.getProvider('spawn')` 缺失或 `capabilities.outputSchema !== true` 时 `throw new WorkflowError(...)`。
- `H:\DSH\github\dsh-dev-workflow\lib\review.js:740-742`：`subagents.startActivation` 抛错 → `无法启动独立测试审核子agent：${formatError(error)}`。
- `H:\DSH\github\dsh-dev-workflow\lib\review.js:745-747`：`activation.result` 抛错 → `独立测试审核子agent执行失败：${formatError(error)}`。
- `H:\DSH\github\dsh-dev-workflow\lib\workflow.js:1769-1812` `onTurnStopping` catch：
  - `1778`：`message = '独立测试审核执行失败：' + formatError(error)`。
  - `1783-1797`：写入 `flow.review = { verdict:'fail', summary: message, blockingIssues:[{title:'独立审核执行失败', detail:message}], status: failureStatus, statusLabel: statusLabel(failureStatus), failureTag:'review-execution-error', reason: formatError(error) }`。
  - `1781-1782`：`failureStatus = endedStatus || 'error'`，其中 `endedStatus = this.readLastEnded()?.status` 可能是 `'normal'`（token-guard 认为会话正常结束），导致 `dev_status` 显示"正常结束（normal）"——误导，看下文 `dev_status` 渲染代码。
- `H:\DSH\github\dsh-dev-workflow\lib\review.js:560-647` `normalizeReviewResult` 对 `stopReason==='aborted'` 等有专门提示（582-595 行），但没有针对 `401 无可用渠道` 这类"provider 无可用渠道"的降级/提示逻辑。
- `H:\DSH\github\dsh-dev-workflow\lib\review.js:718-754`：未做"provider 不可用"和"provider 返回错误"的分支区分，两种情况都直接抛错。

### 2.3 状态渲染侧的缺口

- `H:\DSH\github\dsh-dev-workflow\lib\workflow.js:1416-1418`：`flow.evaluation` 非对象输出 `- 暂无评估数据（旧流程）`，不区分"旧流程"与"评估失败"。
- `H:\DSH\github\dsh-dev-workflow\lib\workflow.js:1442-1454`：最近审核区块只渲染 `verdict` / `statusLabel` / `usage` / `blockingIssues`，**不输出 `failureTag` 与 `reason`**。
- `H:\DSH\github\dsh-dev-workflow\lib\workflow.js:1444-1446`：`statusLabel(status)` 为 `'normal'` 时显示"正常结束（normal）"，即使 `failureTag==='review-execution-error'`。
- `H:\DSH\github\dsh-dev-workflow\lib\workflow.js:1449`：`formatBlockingIssues(flow.review)` 只打印 `title` + `detail`，不打印 `failureKind`；而 `3.1` 中建议的 `failureKind:'environment'` 不会被 renderer 呈现。
- `H:\DSH\github\dsh-dev-workflow\lib\workflow.js:1353-1356`：`dev_plan` 失败没有 catch → 没有走 `dev_update`，所以状态里只有 `exhausted`，没有 `evaluationError` 字段。

### 2.4 一个额外的实际缺陷（`util.js` 路径）

在 2.2 中每条报错都走 `formatError(error)`（`lib/util.js`）。当错误 message 本身以 `spawn turn failed: 401 ... 无可用渠道 (distributor)` 形式提供时，最终字符串会重复拼成：

```
独立测试审核执行失败：独立测试审核子agent执行失败：spawn turn failed: 401 ...
```

本计划建议在 `review.js::runReview` / `workflow.js::evaluatePlan` 的 catch 中保留一次 `formatError(error)` 即可，避免嵌套 `WorkflowError` 造成关键字重复，但这属于可选项（不影响 3 的核心改动）。

---

## 3. 建议 1：评估 / 审核子agent 异常降级与可操作提示

> 目标：当 `getProvider('spawn')` 缺失、`capabilities.outputSchema !== true`、`startActivation` 失败、`activation.result` 抛错（含 401 无可用渠道）时，不再仅抛出一条生硬错误，而是尽可能继续推进流程；无法推进时给出可操作的修复指引（指向 `reviewAgentPreset`/`evaluateAgentPreset`、provider 配置、`dev_update` 补齐证据、降级到 `channel:'quick'` 或重试）。**默认不修改 fail-closed 的“无 state 写入”契约**（测试 `test/workflow.test.mjs:473-531` 强断言无副作用）。

### 3.1 新增 provider 能力探测helper —— `lib/evaluate.js` 或 `lib/review.js`

新建一个共享小函数（放在 `lib/util.js` 更合适，避免 review/evaluate 互相 import 形成循环）：

```js
// lib/util.js
export function describeProviderCapability(subagents) {
  if (!subagents || typeof subagents.getProvider !== 'function' || typeof subagents.startActivation !== 'function') {
    return { ok: false, kind: 'no-subagents-service', message: '子agent服务不可用' }
  }
  const provider = subagents.getProvider('spawn')
  if (!provider) return { ok: false, kind: 'no-spawn-provider', message: 'spawn 子agent provider 不可用' }
  if (provider.capabilities && provider.capabilities.outputSchema !== true) {
    return { ok: false, kind: 'no-structured-output', message: 'spawn 子agent provider 不支持结构化输出（outputSchema）' }
  }
  return { ok: true, provider }
}
```

- `evaluatePlan`（`lib/workflow.js:978-988`）改为使用它；`runReview`（`lib/review.js:703-710`）同样改为使用它。
- 为 `provider` 缺失的两种分支生成统一提示文案（中文）：

```
评估/审核子agent不可用（原因：<kind>）。可操作建议：
1) 检查 DSH 当前 profile 的 provider 配置是否可用（模型/渠道是否有效，401 无可用渠道时请换一个可用模型）；
2) 配置或切换到支持 outputSchema 的 spawn provider；
3) 在 cordis.patch.yml 检查 reviewAgentPreset / evaluateAgentPreset 是否为可用的 agent preset；
4) 完整通道的评估/审核不可用时，可考虑用 channel="quick" 走轻量流程，或简化任务范围后重试 dev_plan。
```

### 3.2 评估失败：把失败信息暴露到工具输出与状态（不改 fail-closed）

`createPlan` 失败时不写 state 的契约保持（测试 473-531 不动）；改为抛出**增强版** WorkflowError：

```js
// lib/workflow.js::createPlan 内，evaluatePlan 调用处包一层
try {
  const evaluation = await this.evaluatePlan(root, flow, sourceItems, signal)
  ...
} catch (error) {
  const message = formatError(error)
  // 诊断：是否 provider 无可用渠道/模型不可用
  const diagnostic = classifyProviderError(message)
  throw new WorkflowError(
    `${message}。评估失败未写入任何状态（fail-closed）；${providerHint(diagnostic)}`,
  )
}
```

- 新增 `classifyProviderError(message)`（`lib/util.js` 或 `lib/workflow.js`）：匹配 `/无可用渠道|no available channel|no available (provider|channels)|invalid_request_error|401|model .* not (found|available)/i` → `'provider-unavailable'`，否则 `'unknown'`。
- `providerHint('provider-unavailable')` 返回上文 3.1 的第 1、2、3 条建议（至少包含"换可用模型/检查 provider"与"或改用 channel=quick"）。
- **是否需要把失败记录持久化？** 有两种选择，计划推荐 **A**：
  - **A（推荐，零污染现有状态）**：不新增 `flow.evaluationError` 字段（因为 fail-closed 要求不写 state）；只在 `dev_plan` 返回的工具错误字符串里给出提示，并在 `dev_status` 现有的 `暂无评估数据（旧流程）` 之外**不加假字段**。用户按工具输出处理。
  - **B（可选）**：若要在 `dev_status` 中看到上次评估失败，可在 `flow` 之外新增 `lastPlanError` 顶层字段，并在 `createPlan` 失败后 `store.ensure/save` 只写该字段；但这违反现有测试 `test/workflow.test.mjs:473-531` 的"失败无写入"断言，需要新增一条测试并明确改变契约。**不建议**，除非产品决定要持久化失败历史。

### 3.3 审核失败：可选"降级为自审 / 可操作提示"，但保持不伪造审核通过

`onTurnStopping` 的 catch 分支（`lib/workflow.js:1769-1812`）当前把失败记为 `verdict:'fail'`、`failureTag:'review-execution-error'`。计划建议做两件事：

1. **不把执行失败计为'审核未通过'**（避免 3 轮耗尽后把环境问题当作"代码未过审"）：
   - 如果把 `review-execution-error` 当成普通未通过，`flow.round` 每轮 +1，第 3 轮后 `exhausted`。更准确的做法是：
     - 仍在 catch 中 `flow.status = 'active'`（已是），但**不要把 `flow.round` 计入有效审核轮次**（或在 `flow.review.round` 标注 `roundExcluded: true`）；
     - 或者在 `dev_status` 的「最近审核」显示 `failureTag` 与 `reason`，让用户/主agent 知道这是环境问题，而不是审核意见。
   - 注意：这一项会影响 `workflow.test.mjs:304-320`（`treats a failed review subagent as a failed round`）的断言。**建议先只做展示层（见 3.4），不改轮次语义**；轮次语义列为可选后续。
2. **错误信息统一给出修复提示**：`runReview` 抛出的 WorkflowError 消息追加 3.1 的 `providerHint`；若命中 `provider-unavailable`，在 catch 分支的 `summary`/`blockingIssues[0].detail` 中也写入同样提示（`dev_status` 直接能看到）。
3. **可选降级策略（不默认启用）**：若希望"评估/审核子agent失败时由 lead 自审"，可新增配置 `config.reviewOnSubagentFailure = 'fail' | 'lead-fallback'`（默认 `'fail'`，保持现状）。设为 `lead-fallback` 时，`onTurnStopping` 不调用 `runReview`，直接 `flow.status='passed'` 并写 `review:{quick:true, fallback:true, summary:'审核子agent不可用，降级为 lead 自审（未独立审核）', ...}`，同时在 steer 文本和 `dev_status` 中显著标注"未经过独立审核"。**计划建议先不做**（会弱化"独立审核"的质量承诺），作为配置开关保留。

### 3.4 `dev_status` 展示（建议 2）
见下一节，属于同一批改动。

---

## 4. 建议 2：`dev_status` / `dev_plan` 输出展示评估与审核执行失败

### 4.1 评估区块（`lib/workflow.js:1394-1418`）

现状：

```js
lines.push('任务评估：')
if (channel === 'quick') {
  lines.push('- quick 通道跳过独立评估子agent（不拆分/合并工作包）')
} else if (flow.evaluation && typeof flow.evaluation === 'object') {
  ...
} else {
  lines.push('- 暂无评估数据（旧流程）')
}
```

改动：

- 新增对"评估失败/缺失"的来源区分，但**不伪造数据**。可选来源：
  1. 如果 `flow.evaluation` 为 `null` 且 `flow.status === 'active'`/`reviewing`/`passed`（说明流程已经创建过），显示 `- 暂无评估数据（旧流程或评估未运行）`；
  2. 若决定采用 3.2-A（不持久化），仅文案微调，不动结构；
  3. 若采用 3.2-B，则 `- 最近评估失败：<reason>；建议：<providerHint>`。
- 建议本次只做**一行文案增强**：把 `- 暂无评估数据（旧流程）` 改为 `- 暂无评估数据（旧流程，或评估子agent未运行/失败；用 dev_plan 重新创建流程可重试评估）`。
- 同时把 `flow.evaluation` 中可能存在的 `error`（若 B 方案）或 `evaluationFailure` 对象（若显式存）展示出来。

### 4.2 最近审核区块（`lib/workflow.js:1442-1454`）

在 `最近审核（第 N 轮，revision X）：未通过` 之后增加：

```js
lines.push(`最近审核（第 ${flow.review.round} 轮，revision ${flow.review.revision}）：${flow.review.verdict === 'pass' ? '通过' : '未通过'}`)
if (flow.review.failureTag === 'review-execution-error') {
  lines.push(`- 审核执行失败（failureTag=review-execution-error）：${flow.review.reason || flow.review.summary}`)
  lines.push(`- 结束状态：${flow.review.statusLabel || statusLabel(flow.review.status)}（${flow.review.status || 'unknown'}；注意：执行失败时该状态可能来自 token-guard 的 env 判定，不代表审核意见）`)
} else {
  const reviewStatus = ... // 保持现有逻辑
  lines.push(`- 结束状态：${reviewStatus}`)
}
```

并在 `formatBlockingIssues` 中（`lib/workflow.js:717-731`）对每条阻断项显示 `failureKind`（若存在）：

```js
const kind = issue.failureKind ? ` [${issue.failureKind}]` : ''
lines.push(`  - 阻断：${issue.title}${kind}`)
```

> `formatBlockingIssues` 当前实现需先读 `lib/workflow.js:717-731` 后按现有格式微调（不改变既有字段顺序，避免破坏现有测试匹配）。

### 4.3 `dev_plan` 工具描述与 RULES

- `lib/tools.js:57-` 的 `dev_plan` description 追加一句：`评估子agent失败（如模型无可用渠道）时不会写入流程状态，错误信息包含修复建议；可改用 channel="quick" 或更换可用模型后重试。`
- `index.js` 的 `RULES`（约第 15-26 行）追加相同提醒 1-2 句。
- 这属于文档一致性改动，需同步 `DESIGNER.md` 与 `docs/DETAIL.md`（如果存在）中的相关说明。

---

## 5. 逐文件改动清单

| 文件 | 改动 | 建议位置 | 是否必做 |
|---|---|---|---|
| `lib/util.js` | 新增 `describeProviderCapability(subagents)`、`classifyProviderError(message)`、`providerHint(kind)` 三个纯函数并 export | 文件末尾（新增导出） | 是 |
| `lib/workflow.js` | `evaluatePlan` 用 `describeProviderCapability` 替代 978-988 三处分支；在 `createPlan` 的 `evaluatePlan` 调用外包 try/catch 增强错误信息；`status` 的评估区块和最近审核区块按 4.1/4.2 输出；`formatBlockingIssues` 显示 `failureKind`；`onTurnStopping` 的 `review-execution-error` 分支 `summary/blockingIssues` 追加修复提示（可选） | 978-988、1112 附近、1416-1418、1442-1454、717-731、1783-1797 | 是（除最后一项可选） |
| `lib/review.js` | `runReview` 用 `describeProviderCapability` 替代 703-710；`runAttempt` 的两处 catch 追加 `providerHint`（仅当 `classifyProviderError` 命中时） | 703-710、740-747 | 是（可选增强） |
| `lib/evaluate.js` | 无需改；如果 3.2 选择 B 方案，才需要加 `evaluationFailure` 字段的规范化 | 826-846 附近 | 否 |
| `lib/tools.js` | `dev_plan` 描述补充失败提示 | 57 附近 | 是（小） |
| `index.js` | `RULES` 补充失败提示 | 15-26 附近 | 是（小） |
| `DESIGNER.md` | 增加「评估/审核子agent不可用」的行为与提示说明，测试计数按实跑更新 | 现有功能/测试章节 | 是（必做，仓库规范） |
| `docs/DETAIL.md` | 若存在，补 `providerHint` / `failureTag` 展示说明 | 视文件 | 否 |

---

## 6. 测试计划（`test/workflow.test.mjs` 新增用例 + 调整说明）

> 约定：每个改动用例与坏样本都要有；测试文件用 `node --test test/*.test.mjs` 运行；不带 `DSH_DEV_WORKFLOW_TEST_TMP` 也可跑。所有新用例都要尽量用现有 `makeWorld`/`makeManager` 的测试桩，不访问真实网络。

1. **`provider 不可用（unknown kind）`**
   - `world.provider.capabilities.outputSchema = false`
   - `dev_plan` 抛错文本同时包含原 `不支持结构化输出` 与 `可操作建议` + `channel=\"quick\"` 提示；`assertNoSideEffects` 保持成立（无 state、无 team、无 todo）。
2. **`provider 无可用渠道（401 现象）`**
   - 让 `world.setEvaluation(() => Promise.reject(new Error('spawn turn failed: 401 ... 无可用渠道 (distributor)')))`
   - 断言 `dev_plan` 拒绝对应文案包含 `无可用渠道` + `更换可用模型`/`provider` + `channel=\"quick\"` 提示，且无 state 写入。
3. **`无 spawn provider`**
   - 用 `makeManager` 创建后，把 `world.ctx.subagents.getProvider = () => undefined` 或 `world.ctx.subagents` 缺少方法；`dev_plan` 抛错包含 `spawn 子agent provider 不可用` + 建议。
4. **`dev_status 中最近审核展示 failureTag 与 reason`**
   - 复用 `treats a failed review subagent as a failed round` 的 setup，让 `world.reviewState.result` 为 `{ stopReason:'error', diagnostic:'401 ... 无可用渠道', structured:null, output:[] }`
   - 调用 `dev_status`，断言输出含 `审核执行失败（failureTag=review-execution-error）` 与 `401 ... 无可用渠道`，且**不再仅显示"结束状态：正常结束（normal）"而没有任何失败解释**。
5. **`formatBlockingIssues 显示 failureKind`**（纯函数/status 文本断言）
   - 构造 `flow.review.blockingIssues=[{title:'环境',detail:'...',failureKind:'environment'}]`，断言状态文本包含 `[environment]`。
6. **`评估区块文案区分失败（若采用 B）`**
   - 仅在采纳 B 方案时新增：`dev_status` 输出含 `最近评估失败` 与 `建议`。
7. **坏样本 / 防回归**
   - 确保不会把 `review-execution-error` 渲染成 `status: passed`（断言 `flow.status!=='passed'`、`verdict!=='pass'`）。
   - 不伪造：`flow.evaluation` 缺失时状态中不应出现 `原模块 N 个 → 最终工作包 M 个`。
   - 旧的评测/审核测试（`test/workflow.test.mjs` 现有 35 例、`test/review.test.mjs` 21 例）必须全部继续通过；若 `formatBlockingIssues` 变更影响既有文本断言，逐条更新。
8. **文档/契约测试**：如果 `test/evaluate.test.mjs`、`test/plugin.test.mjs` 对 RULES/dev_plan 描述有字符串断言，需同步补充关键词。

**测试通过标准**：`node --test test/*.test.mjs` 全部 `pass`、`fail 0`；新增用例 ≥6 个；失败输出（如有）写入 `test-artifacts/task-<n>-test.txt` 作为证据。

---

## 7. 验证命令与通过标准

```powershell
# 在 H:\DSH\github\dsh-dev-workflow 下
node --test test/*.test.mjs
# 或
npm test
```

- 通过标准：`tests N / pass N / fail 0`（N 以运行输出为准，应 ≥ 现有 269 + 新增数）。
- 文档计数：`DESIGNER.md` 中「14 个文件 / 269 用例」必须按实跑后的数字与新增测试文件/用例同步更新，不能写错。
- 端到端（可选，需重载运行宿主才能生效）：
  1. `plugin_manager` 重载 `include:dsh-dev-workflow`；
  2. 在无可用渠道模型下调用 `dev_plan`，确认错误信息含修复建议且 `dev_status` 无脏状态；
  3. 用不可用模型触发审核，确认 `dev_status` 显示 `failureTag` 与 `reason`。

---

## 8. 风险、兼容性与未验证范围

- **fail-closed 契约**：现有 `test/workflow.test.mjs:473-531` 断言评估失败不写 state/team/todo。本计划默认不改该契约（3.2-A）；若要做 3.2-B 持久化 `lastPlanError`，必须同步更新该测试并明确这是契约变更。
- **review-execution-error 的轮次计数**：现有把它当一轮未通过（`test/workflow.test.mjs:304-320` 断言 `round===1, status==='active'`）。本计划建议不改变轮次语义，仅增强展示；若要改需单独决策。
- **`formatBlockingIssues` 文本变更**可能影响既有测试断言（如 `test/workflow.test.mjs`、`test/review.test.mjs` 中对 `阻断问题：` 的匹配），实施时需逐条复核并更新。
- **401 判定依赖字符串匹配**：`classifyProviderError` 用正则匹配 `无可用渠道` / `401` / `invalid_request_error`；真实 provider 文案可能变化，匹配失败时退化为 `unknown`，仅给通用建议，不误判。
- **`provider.capabilities.outputSchema === true` 的 provider**：当前只认 `spawn` provider；若 DSH 引入其他 provider 定位（例如 agent preset），仍可能报"不可用"，本计划不扩展 provider 选择逻辑。
- **未验证**：本次只写计划，未改任何代码、未运行任何测试、未做宿主端到端验证；上述行号基于 2026-12-17 工作区当前快照，实施前需重新核对。
- **工作区归属**：DESIGNER.md 旧路径 `F:\DeepseekHarness\dsh-dev-workflow` 与实际工作区 `H:\DSH\github\dsh-dev-workflow` 不一致，本计划不修正旧文档路径，必要时另起文档修正任务。
