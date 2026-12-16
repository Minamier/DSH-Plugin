# dsh-cost-tips

DeepSeek Harness（DSH）插件：在 token 用量详情弹层里追加一行人民币（CNY）费用估算，并在右上角「子智能体」分栏底部汇总子 agent 费用。

- 纯本地计算：宿主只提供只读价格表路由 `GET /dsh-cost-tips/prices`，客户端在浏览器里算，不向第三方发任何请求。
- 支持两个弹层：
  - 本轮用量（TurnUsagePanel）`dl[data-turn-usage-details]`（有「提供方 / 模型」行，按 `provider/model` 查价）
  - 输入框「用量」胶囊弹层 `dl[data-session-stats-usage]`（无模型行，按 `default` 回退并在 title 标注「未标明模型」）
- 兜底胶囊：官方 UsagePill 不渲染时（`tokenUsage` 未加载或用量为 0），插件从 `ctx.sessions` 汇总主会话 + 子 agent 的 token 用量，在输入框 dock 里注入自绘「用量」胶囊（如「用量 140K tok」），弹层含主会话行、子 agent 行与花费行；官方胶囊出现后移除自绘胶囊。无任何用量时显示「暂无 token 用量数据 / 花费 未知」。
  - 0.3.0-rc.2 数据链路：`ctx.sessions.list.getSnapshot()` 返回 `SessionListState`，投影在 `state.projectionsBySession[id].values`（完整投影集，`state.projectionsBySession[id].state` 为 `idle|loading|ready|migration-required|error`），会话行摘要里为 `state.byId[id].projectionValues`（`tokenUsage`/`subagentCatalog` 均在其中）；旧环境仍回退 `sessions.projectionsBySession[id].values`、`binding(id).session.projections.faceOf(key).getSnapshot()`。`sessions.refreshProjections(id)` 仍存在。
- **弹层「花费」= 主会话 + 子 agent 合计**：有子会话时显示合计金额并带行内标注，如 `¥9.2644（含子 agent ¥6.4581）`，title 拆分主/子费用与估算口径；无子会话时保持原样（仅主会话金额，无标注）。「子 agent 用量」行保留，dd 只显示数量文本「N tok（N 个子会话）」，不再重复 label。
- 官方 session-stats 弹层与「本轮用量」弹层有子会话时均补一行「子 agent 用量」（总量 + 子会话数，位于「花费」行之前）；无子会话或本轮无用量时不显示。
- **子 agent 计价**：每个子会话按自己的 `provider/model` 与单价计费（`resolveSubagentPrice`），不再统一套用主会话价格。模型/提供方先从 `sessions` 列表 `byId` 条目取，缺失时回退 `modelSelection` 投影 `lastUsed` → `next`（provider/model 成对）；仅当 `modelSelection` 也缺失（历史会话）时模型未知，按 `default` 回退价估算并在 title 标注「子会话模型未知」。
- **会话面板合计行**：右上角「子智能体」分栏 `section[data-session-panel-section="subagents"]` 列表底部（`[data-session-panel-activities="subagents"]` 之后）幂等注入 `data-cost-tips-subagent-total` 合计行，显示「子 agent 合计 ¥x」；悬停 title 含 N 个子会话、总 tok、费用与占位价/回退说明；随运行中的子会话实时刷新；无子会话时移除；分栏折叠时随活动列表一起隐藏。
- 客户端入口 `inject: ['sessions']`（Cordis 门禁要求显式声明服务，否则真实运行时访问 `ctx.sessions` 会抛 `cannot get property "sessions" without inject` 并被降级吞掉）。
- 界面效果：在弹层 `dl` 末尾追加 `<dt>花费</dt><dd>¥0.0123</dd>` 一行；无价格时显示「未知」，加载中显示「计算中…」；英文界面为 `Cost` / `Unknown` / `Calculating…`。

## 安装

通过 DSH 的插件管理接口安装本仓库目录（0.3.0-rc.2 实测路径 `F:\DeepseekHarness\dsh-cost-tips`）：

```
plugin_manager({ action: 'install_bundle', target: 'F:\\DeepseekHarness\\dsh-cost-tips' })
```

按返回的 `application` / `nextStep` 决定是否重启 DSH；随后在 `list_plugins` 中确认 `dsh-cost-tips` 已启用。0.3.0-rc.2 实测：`install_bundle` 返回 `{"stage":"enable","target":"dsh-cost-tips","enabled":true,"changed":true,"application":"applied","bundle":"dsh-cost-tips","version":"0.1.0","warnings":[]}`（无需重启），随即 `GET http://127.0.0.1:61366/dsh-cost-tips/prices` → `200`，`list_plugins` 输出含 `{"entryId":"include:dsh-cost-tips","moduleName":"dsh-cost-tips","enabled":true,"fiberPhase":"active","patchId":"dsh-cost-tips"}`。安装后打开任一会话的用量弹层即可看到「花费」行（真实截图见 `test-artifacts/gui-usage-dialog-crop.png` / `gui-usage-dialog-2026-12-16.png`）。

## 配置价格表

价格表在本插件目录下的 `config/prices.json`（单位：**元 / 百万 tokens**）。修改后刷新页面即可生效（宿主每次请求重新读取文件），无需重启 DSH。

```json
{
  "currency": "CNY",
  "unit": "per 1M tokens",
  "prices": {
    "deepseek/deepseek-flash": {
      "input": 2.0, "cacheRead": 0.04, "cacheWrite": 2.0, "output": 8.0
    },
    "deepseek/deepseek-v4-pro": {
      "input": 9.0, "cacheRead": 0.30, "cacheWrite": 9.0, "output": 27.0
    },
    "codebuddy-native/deepseek-v4.1-flash": {
      "input": 2.0, "cacheRead": 0.04, "cacheWrite": 2.0, "output": 8.0
    },
    "codebuddy-native/*": {
      "input": 2.0, "cacheRead": 0.04, "cacheWrite": 2.0, "output": 8.0, "placeholder": true
    },
    "baidu/deepseek-v4.1-flash-1214": {
      "input": 2.0, "cacheRead": 0.04, "cacheWrite": 2.0, "output": 8.0, "placeholder": true
    },
    "default": {
      "input": 2.0, "cacheRead": 0.04, "cacheWrite": 2.0, "output": 8.0, "placeholder": true
    }
  }
}
```

格式说明：

- 键：`provider/model`（与 DSH 会话 `AssistantMessage.source` 一致，如 `codebuddy-native/deepseek-v4.1-flash`）；支持通配键 `provider/*`、`*/model`、`*/*`；`default` 为最后回退。
- 每条目必须有四个非负数字桶：`input`（未缓存输入）、`cacheRead`（缓存读取）、`cacheWrite`（缓存写入）、`output`（输出）。缺桶或负数/非数字的条目会被忽略并列入路由响应的 `invalidKeys`。
- 可选字段：`source`（说明文字，不参与计算）、`placeholder: true`（标记为占位价，界面 title 会提示「占位价，请按实际账单核对」）。
- 把 `default` 设为 `null`（或删除）→ 未配置的模型显示「未知」，不会再按默认价估算。

### 计费口径

```
费用(元) = 未缓存输入 × input + 缓存写入 × cacheWrite + 缓存读取 × cacheRead + 输出 × output
          （各桶 token 数 ÷ 1e6 再乘单价）
```

- `output` 已包含 reasoningTokens，不重复相加；`totalTokens` 已包含缓存读写，不当作输入。
- 缺省桶按 0；某桶单价缺失时按该条目的 `input` 兜底（正常条目四桶齐全，不会触发）。
- 查找顺序：完整键（不区分大小写）→ 通配键（`provider/*` > `*/model` > `*/*`）→ `default`。
- 显示：固定 4 位小数 `¥0.0123`；`0 < 金额 < 0.0001` 显示 `<¥0.0001`；恰好 0 显示 `¥0.0000`；无价格/非法值返回 null（界面显示「未知」）。

### 当前默认价格来源与占位价

- `deepseek/deepseek-flash`、`deepseek/deepseek-v4-pro`：DeepSeek 官方 API 2026-12-16 高峰时段价（空闲时段为半价），详见条目内 `source`。
- `baidu/deepseek-v4.1-flash-1214`：**占位价**，按 DeepSeek 官方 flash 高峰价（2/0.04/2/8）占位，不代表 baidu 实际计费，需按 baidu 实际账单核实（真实 GUI 实测路由即此键）。
- `codebuddy-native/deepseek-v4.1-flash`、`codebuddy-native/*`、`default`：**占位价**，按 DeepSeek flash 高峰时段价估算，不代表 CodeBuddy 实际计费，请按你的实际账单修改。

## 限制

- **DOM 注入依赖 data 属性**：只识别 `dl[data-turn-usage-details]` 与 `dl[data-session-stats-usage]`，且解析依赖 `dl` 的 `dt`/`dd` 直接子节点与中文/英文标签（未缓存输入、缓存读取、缓存写入、输出等）。0.3.0-rc.2 实测这两个弹层仍在（`StatsPills.tsx` 的 UsagePill 渲染 `span[data-composer-stat="usage"]` → `button[aria-haspopup=dialog]` → portal `div[role=dialog]` → `dl[data-session-stats-usage]`；`TurnUsagePanel` 为 `dl[data-turn-usage-details]`），`[data-composer-dock]` 兜底点也仍存在；宿主再改属性名或弹层结构后需要适配。
- **多模型 route 按第一个计价**：弹层里出现多个 `provider/model` 时只按第一个模型单价估算全部 token，title 会提示「多模型合计，按第一个模型的单价估算」。
- **占位价需核实**：带 `placeholder: true` 的条目会在 title 提示「价格表为占位价，请按实际账单核对」；`default` 回退时只显示 default 说明（`if/else if`），不追加占位价说明，请阅读 `config/prices.json` 的 `source` 字段。
- **精确键命中时 title 不打印模型名**：子会话使用 `modelSelection` 映射后命中精确键（如 `baidu/deepseek-v4.1-flash-1214`）时，title 只保留合计与占位价提示，不再显示模型名/命中键说明；只有 default/通配/未知模型才追加模型说明（非阻断观察）。
- **失败显示「未知」**：路由读失败/返回非法/网络错误时显示「未知」（加载中显示「计算中…」），不会显示 0 元误导；价格表读失败时 route 返回 `500 {ok:false,error}`。
- **通配键 provider 大小写敏感**：`provider/*` 的 provider 部分按字面匹配；完整键 `provider/model` 不区分大小写。
- **估算而非账单**：不处理套餐折扣、阶梯价、高峰/空闲时段差异（DeepSeek 空闲时段为半价），以实际账单为准。
- **tokenUsage 投影不含子 agent**：主会话投影只含主会话用量，子 agent 需从 `subagentCatalog` 汇总；子会话投影可能未加载，需节流 `refreshProjections` 异步补拉；仅当 `byId` 与 `modelSelection` 都取不到模型时按 `default` 估算并标注「模型未知」。
- **会话面板合计行依赖 data 属性**：只识别 `[data-session-panel-activities="subagents"]` 且其祖先 `data-session-panel-section` 为 `subagents`；宿主改属性名或分栏结构后需适配。折叠分栏后合计行随活动列表隐藏（不额外显示折叠态汇总）。
- **兜底胶囊按钮含 token 数**：按钮文本随用量变化更新（如「用量 140K tok」），仅官方胶囊缺席时显示。

## 开发与测试

```powershell
cd F:\DeepseekHarness\dsh-cost-tips
node --test test/*.test.mjs
node --check client.js
node --check index.js
node --check src/pricing.js
```

测试期望：`node --test test/*.test.mjs` 为 `tests 85 / pass 85 / fail 0`。除原有 73 条（含 6 条 0.3.0-rc.2 契约回归）外，本轮新增 12 条：0.3 契约回归补充（`list 快照 projectionsBySession[id].values` 提供 `tokenUsage`/`subagentCatalog`、子会话 `subagentCatalog` 递归汇总孙会话、投影 `loading`/`error` 回退 `byId.projectionValues`/`binding faceOf`、`projectionsBySession` getter 抛错降级、完整投影集优先）、子 agent 按各自 model/provider 计价（精确/通配/default/占位价）、弹层花费=主+子合计与行内标注（官方 session-stats / 官方 Turn / 无子会话保持原样）、会话面板合计行（注入/title/无子会话移除/加载中「计算中…」/英文文案）、Cordis `inject` 门禁回归（`inject:[]` 读不到 sessions、`inject:['sessions']` 可读、服务缺失安全降级）、`modelSelection` 回退（`lastUsed` / `next` / 缺失坏样本走 default 并标注模型未知）等。

真实 GUI 验证（2026-12-17，四轮，最终通过第 4 轮；证据见 `test-artifacts/verify-evidence-20261217.txt`）：
- 最终截图：`test-artifacts/gui4-model-panel-20261217-0208.png`（子智能体分栏合计行）、`gui4-model-subagent-total-hover-20261217-0208.png`（悬停 title）、`gui4-model-usage-popup-20261217-0209.png`（Token 用量弹层花费含子 agent 标注）、`gui4-model-nosub-session-20261217-0209.png` 与 `gui4-model-nosub-usage-popup-20261217-0209.png`（无子会话不显示合计/标注）；前几轮截图保留作历史对照。
- 团队会话「计费显示插件」（实际路由 `baidu/deepseek-v4.1-flash-1214`，3 个子会话）：面板合计行「子 agent 合计 ¥6.4312」，title 为「子 agent 合计：3 个子会话，共 32,115,474 tok；费用 ¥6.4312；价格表为占位价，请按实际账单核对」（02:08:45，运行中持续增长）；弹层 `Token 用量 9,896,735 tok`，`子 agent 用量` dd「32,414,842 tok（3 个子会话）」，花费「¥9.2644（含子 agent ¥6.4581）」。
- 无子会话「插件交叉重复功能检查」：花费 `¥0.5046`，无标注、无「子 agent 用量」行。

详见 [DESIGNER.md](./DESIGNER.md)（功能、使用方法、开发工具、测试方法与通过标准、已知坏样本）。
