# dsh-cost-tips

DeepSeek Harness（DSH）插件：在 token 用量详情弹层里追加一行人民币（CNY）费用估算。

- 纯本地计算：宿主只提供只读价格表路由 `GET /dsh-cost-tips/prices`，客户端在浏览器里算，不向第三方发任何请求。
- 支持两个弹层：
  - 本轮用量（TurnUsagePanel）`dl[data-turn-usage-details]`（有「提供方 / 模型」行，按 `provider/model` 查价）
  - 输入框「用量」胶囊弹层 `dl[data-session-stats-usage]`（无模型行，按 `default` 回退并在 title 标注「未标明模型」）
- 兜底胶囊：官方 UsagePill 不渲染时（`tokenUsage` 未加载或用量为 0），插件从 `ctx.sessions` 汇总主会话 + 子 agent 的 token 用量，在输入框 dock 里注入自绘「用量」胶囊（如「用量 140K tok」），弹层含主会话行、子 agent 行与花费行；官方胶囊出现后移除自绘胶囊。无任何用量时显示「暂无 token 用量数据 / 花费 未知」。
- 官方 session-stats 弹层与「本轮用量」弹层有子会话时均补一行「子 agent 用量」（总量 + 子会话数，位于「花费」行之前）；无子会话或本轮无用量时不显示；子会话模型未知按 `default` 估算。
- 界面效果：在弹层 `dl` 末尾追加 `<dt>花费</dt><dd>¥0.0123</dd>` 一行；无价格时显示「未知」，加载中显示「计算中…」；英文界面为 `Cost` / `Unknown` / `Calculating…`。

## 安装

通过 DSH 的插件管理接口安装本仓库目录：

```
plugin_manager({ action: 'install_bundle', target: 'H:\\DSH\\github\\dsh-cost-tips' })
```

按返回的 `application` / `nextStep` 决定是否重启 DSH（宿主侧路由或 bundle 变更通常需要重启）；随后在 `list_plugins` 中确认 `dsh-cost-tips` 已启用。已实测安装冒烟：`list_plugins` 输出含 `{"entryId":"include:dsh-cost-tips","moduleName":"dsh-cost-tips","enabled":true,"fiberPhase":"active","patchId":"dsh-cost-tips"}`，即插件已安装到 profile 并启用。安装后打开任一会话的用量弹层即可看到「花费」行。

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
- `codebuddy-native/deepseek-v4.1-flash`、`codebuddy-native/*`、`default`：**占位价**，按 DeepSeek flash 高峰时段价估算，不代表 CodeBuddy 实际计费，请按你的实际账单修改。

## 限制

- **DOM 注入依赖 data 属性**：只识别 `dl[data-turn-usage-details]` 与 `dl[data-session-stats-usage]`，且解析依赖 `dl` 的 `dt`/`dd` 直接子节点与中文/英文标签（未缓存输入、缓存读取、缓存写入、输出等）。宿主改属性名或弹层结构后需要适配。
- **多模型 route 按第一个计价**：弹层里出现多个 `provider/model` 时只按第一个模型单价估算全部 token，title 会提示「多模型合计，按第一个模型的单价估算」。
- **占位价需核实**：带 `placeholder: true` 的条目会在 title 提示占位价；`default` 回退时只显示 default 说明（`if/else if`），不追加占位价说明，请阅读 `config/prices.json` 的 `source` 字段。
- **失败显示「未知」**：路由读失败/返回非法/网络错误时显示「未知」（加载中显示「计算中…」），不会显示 0 元误导；价格表读失败时 route 返回 `500 {ok:false,error}`。
- **通配键 provider 大小写敏感**：`provider/*` 的 provider 部分按字面匹配；完整键 `provider/model` 不区分大小写。
- **估算而非账单**：不处理套餐折扣、阶梯价、高峰/空闲时段差异（DeepSeek 空闲时段为半价），以实际账单为准。
- **tokenUsage 投影不含子 agent**：主会话投影只含主会话用量，子 agent 需从 `subagentCatalog` 汇总；子会话投影可能未加载，需节流 `refreshProjections` 异步补拉；子会话模型未知时按 `default` 估算。
- **兜底胶囊按钮含 token 数**：按钮文本随用量变化更新（如「用量 140K tok」），仅官方胶囊缺席时显示。

## 开发与测试

```powershell
cd H:\DSH\github\dsh-cost-tips
node --test test/*.test.mjs
node --check client.js
node --check index.js
node --check src/pricing.js
```

测试期望：`node --test test/*.test.mjs` 为 `tests 67 / pass 67 / fail 0`。

详见 [DESIGNER.md](./DESIGNER.md)（功能、使用方法、开发工具、测试方法与通过标准、已知坏样本）。
