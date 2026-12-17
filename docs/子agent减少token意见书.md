# 子agent 减少 token 消耗意见书

> 日期：2026-12-17　｜　范围：`dsh-dev-workflow` 的独立测试审核子agent（spawn 来源）
> 依据：本机日志 `desktop-next-2026-12-17.0.jsonl`、`lib/token-guard.js`、`lib/review.js`、`lib/workflow.js` 的只读核查

## 1. 问题现象

上一轮开发流程（`screenshot-clean`，revision 2）的独立审核子agent在消耗约 **2.6M token** 后直接停止，没有产出审核结论：

```
03:25:47  token-guard: 会话 a5ed93de… 当前窗口 token 2025978 达到压缩阈值 2000000，触发上下文压缩
03:25:57  token-guard: 会话 a5ed93de… 当前窗口 token 2543527 达到终止阈值 2500000，立即 interrupt 终止
03:25:57  agent "a5ed93de…": agent/disposed listener threw: TypeError: Cannot read properties of undefined (reading 'catch')
```

同一天被同一机制终止的审核子agent会话还有 `ef706994`（2,565,475）、`0dad3228`（2,525,817）、`a793750b`（2,581,292）、`c1f358b6`（2,511,036）等，状态文件里记录的 `stopReason` 均为 `aborted`。

### 1.1 停止原因（客观机制）

- `lib/token-guard.js:45-53` 默认 `compressAt: 2000000`、`killAt: 2500000`；`index.js:36` 的注释也写明了「2M 触发上下文压缩，2.5M 立即 interrupt 终止」。所以 2.6M 不是审核正常结束，而是撞到终止阈值被杀。
- interrupt 之后紧跟着 `agent/disposed listener threw: TypeError: Cannot read properties of undefined (reading 'catch')`，中断清理逻辑又抛了一次异常，导致收尾状态不完整。
- `lib/workflow.js:387` 的 `reviewTimeoutMs` 默认为 **10 分钟**（最小 30 秒），超过即中止审核子agent；这也是反复 `aborted` 的另一条路径。

### 1.2 为什么会烧到 2.6M

1. **spawn 子agent继承完整系统提示**：`lib/review.js:211` 以 `provider: 'spawn'` 启动审核，会继承父会话的系统提示（`AGENTS.md`、全部 skill 目录、知识库大纲、环境规则），这部分每次请求都要重复计费。
2. **`token-guard` 统计的是「累计」而非「当前窗口」**：`lib/token-guard.js:399-435` 把每个 `session/event` 的 `usage.totalTokens` 累加进 `entry.tokens`；`readOverview` 只在 `overview > entry.tokens` 时替换，从不下降。2M 压缩后按 `shadowedTokenCount` 回写（`:559-568`），两次阈值之间只剩 0.5M 余量，压缩稍慢或被大事件抢先就越线。
3. **审核的典型动作是大段读取**：读插件源码、读状态 JSON、挑测试文件、跑 `node --test`，每条工具结果都作为事件再次计入；「认真把模块全审完」的会话很容易走到 2M 量级。
4. **压缩救不了它**：`afterCompaction` 只在压缩结果回来时才把影子 token 从累计里减掉；若压缩未及时完成，就在结果回来前跨过 2.5M 被杀。
5. **prompt 没有预算约束**：`buildReviewPrompt`（`lib/review.js:27`）只写「你是独立测试与审核子agent」，没有限制「读多少东西、跑多少测试、重复读同一文件」。

## 2. 减少 token 消耗的可落地点（按性价比排序）

### 1) 给子agent的任务 prompt 加「预算条款」（最省力，收益最大）
在 `buildReviewPrompt` 里明确写：

- 只读与当前模块 `writeScopes` 相关的文件，不要通读整个插件源码；
- 测试优先运行模块声明的命令，不要重复跑全量中不相关的测试；
- 已跑过的测试不要重跑；同一文件不要反复读，需要时用 grep 定位行号；
- 先汇报结论再读代码；无法确认的问题直接写进 `blockingIssues`，不要为了确认一个细节读十几个大文件。

审核子agent的消耗大头是「Read 返回的整文件内容 + 反复 read」，一句 prompt 限制比后端更难拦截的读入有效。

### 2) 把输入先瘦身再交给审核子agent
`buildReviewPrompt` 目前会把 `flow.items`（含 notes、tests 明细）、`flow.summary`、Team 任务板全部塞进去。建议：

- `dev_update` 写入 `flow.tests[].summary` 时截断长文本（例如 200 字符），`notes` 同理；
- 审核 prompt 只保留「模块 id + writeScopes + 测试命令 + 结果 pass/fail」，其余留在状态文件里按需读取。

### 3) 给审核子agent隔离系统提示（省得最多，但改动最大）
如果 DSH 的 spawn provider 支持自定义 system prompt 或轻量 preset，把审核子agent换到不含 skill 目录的小 preset 上，可以直接砍掉固定上下文。该条需先确认 provider 能力。

### 4) 调整 `token-guard` 的阈值与语义
- `cordis.patch.yml` 当前写死 `compressAt: 2000000 / killAt: 2500000`；可把 `killAt` 放宽（例如 3M），多留余量，减少「压缩未生效就被杀」。
- 更关键的是把终止判断改为按「当前上下文占用」而非无限累加（`tokenMeter` 的 `readOverview` 已能给出总数，但只升不降）。此条改动风险较大，需先补测试。

### 5) 缩短单次审核的工作量
- `maxReviewRounds` 默认 3，每一轮都是全新审核子agent且不共享记忆；应要求第一轮就把阻断项列全，避免第 2、3 轮重复消耗同样的读入量。
- `runReview` 可把 `dev_update` 的 `notes` 作为「已知问题」一并喂给审核，减少它重新发现一遍的消耗。

### 6) 用 `tokenMeter` 做实时上报
让 `dev_status` 显示「本流程累计子agent token / 上次用时」，便于一眼看出哪个模块特别贵，迭代时先动它，而不是等撞到 2M 才暴露。

## 3. 成本收益对照

| 手段 | 改动面 | 预计效果 |
|---|---|---|
| 1. prompt 预算条款 | 改 `lib/review.js` 几行 | 高，直接减少无关 Read |
| 2. 瘦身输入（notes/summary 截断） | `dev_update` + prompt 构建 | 中高 |
| 3. 隔离 spawn 系统提示 | 需确认 provider 能力 | 最高但不确定 |
| 4. 放宽/修正 token-guard 语义 | `lib/token-guard.js` + 测试 | 中（减少被杀，不一定减绝对消耗） |
| 5. 一次列全阻断 + 喂已知问题 | `lib/review.js` / `workflow.js` | 中（减少重复轮次） |
| 6. 显示 token 用量 | `dev_status` 输出 | 低但便于后续判断 |

## 4. 建议实施顺序

先做 **1、2、5**（纯 prompt/序列化层面，风险小、可马上补测试）；再评估 **3** 是否可行；**4** 作为兜底。以上属于代码改动，实施时需按固定开发流程（`dev_plan` 拆模块、委派子agent）进行。
