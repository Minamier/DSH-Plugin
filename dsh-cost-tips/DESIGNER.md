# DESIGNER.md — dsh-cost-tips

> 遵循仓库根 `H:\DSH\github\AGENTS.md` 规范。
> 更新日期：2026-12-16

## 功能

在 DeepSeek Harness 的两个 token 用量详情弹层里追加一行「花费」估算，显示当前对话/会话的人民币（CNY）费用：

1. **本轮用量弹层**（TurnUsagePanel）：`dl[data-turn-usage-details]`。弹层里有「提供方 / 模型」行，可按 `provider/model` 查价。
2. **输入框「用量」胶囊弹层**（SessionUsage）：`dl[data-session-stats-usage]`。没有「模型」行，按 `default` 回退价估算并在 title 中标注「未标明模型」。

实现方式：客户端（`client.js`）用 `MutationObserver` 监听 DOM，发现上述 `dl` 后解析已有行（未缓存输入 / 缓存读取 / 缓存写入 / 输出 等）的 token 数，用价格表在本地算费用，并在 `dl` 末尾追加一对 `<dt data-cost-tips-line="1">花费</dt><dd data-cost-tips-line="1">¥0.0123</dd>`。重复调用幂等，不重复插入；重渲染删掉后会补回。

计费口径（与 `src/pricing.js` 一致）：

```
cost = uncachedInputTokens × input
     + cacheWriteTokens    × cacheWrite
     + cacheReadTokens     × cacheRead
     + outputTokens        × output
```

- 单价单位：**元 / 百万 tokens**，每个桶 token 数 ÷ 1e6 再乘单价。
- `outputTokens` 已含 reasoningTokens，不重复相加；`totalTokens` 已含 cacheRead/cacheWrite，不作为输入。
- 入口别名：`inputTokens` 等价于 `uncachedInputTokens`。
- 缺省桶按 0；某桶单价缺失时按该条目的 `input` 兜底（价格条目要求四个桶齐全，缺失则整条无效）。
- 查找顺序：完整键 `provider/model`（不区分大小写）→ 通配键（priority：`provider/*` 2 < `*/model` 3 < `*/*` 4，同 priority 按字面长度降序；通配键 provider 部分大小写敏感）→ `default`；`default` 显式为 `null` 或整表为空 → 无价格。
- 无价格时显示「未知」，绝不显示 `¥0.0000` 冒充 0 元；`formatCny(null)` 返回 null。
- 金额显示：固定 4 位小数 `¥0.0123`；`0 < amount < 0.0001` 显示 `<¥0.0001`；恰好 0 显示 `¥0.0000`；非法/负数/NaN 返回 null。
- 英文弹层标签为 `Cost` / `Unknown` / `Calculating…`；title 追加说明：多模型合计按第一个模型单价、未标明模型按默认价、default 回退、占位价（`if/else if`：`matchedKey === 'default'` 时只提示 default 回退，不追加占位价，即使 default 条目带 `placeholder: true`，见「限制」）。

路由（宿主半边，`index.js`）：

- `GET /dsh-cost-tips/prices` → `200 { ok:true, currency:'CNY', prices:{...}, invalidKeys:[...] }`；前缀 `PREFIX = '/dsh-cost-tips'`、`kind:'prefix'`、`auth:'anonymous'`（只读公开价目）。
- 非前缀路径 → 404；非 GET/HEAD 方法 → 405；读/解析失败 → `500 { ok:false, error }`（错误消息含 `价格表不是合法 JSON（...）` 或文件系统原因）。
- 每次请求重新读 `config/prices.json`，改完价格表刷新页面即可生效，无需重启。

## 使用方法

### 安装

- 通过 DSH 插件管理接口安装本仓库目录：
  `plugin_manager({ action: 'install_bundle', target: 'H:\\DSH\\github\\dsh-cost-tips' })`；
  安装后按其返回的 `application` / `nextStep` 决定是否需要重启；`list_plugins` 确认 `dsh-cost-tips` 已启用。
- `package.json` 暴露 `exports`：`.`→`index.js`、`./client`→`client.js`、`./locale/*.json`、`./icon`→`icon.svg`；`dsh.bundle.patch` 指向 `cordis.patch.yml`；`dsh.client.platform = 'web'`、`immediately: true`、`inject: ['@deepseek-ai/dsh-client-ui-conversation']`。

### 配置价格表

编辑本插件目录下的 `config/prices.json`：

```json
{
  "currency": "CNY",
  "unit": "per 1M tokens",
  "prices": {
    "deepseek/deepseek-flash": { "input": 2.0, "cacheRead": 0.04, "cacheWrite": 2.0, "output": 8.0 },
    "codebuddy-native/*":       { "input": 2.0, "cacheRead": 0.04, "cacheWrite": 2.0, "output": 8.0, "placeholder": true },
    "default":                  { "input": 2.0, "cacheRead": 0.04, "cacheWrite": 2.0, "output": 8.0, "placeholder": true }
  }
}
```

- 键名：`provider/model`（与 DSH `AssistantMessage.source` 一致），或通配 `provider/*`、`*/model`、`*/*`，或 `default`。
- 条目必须有 `input` / `cacheRead` / `cacheWrite` / `output` 四个非负数字，缺一视为无效（进入 `invalidKeys` 并被跳过）；可选 `source`（说明文字）与 `placeholder: true`（界面 title 标注「占位价」）。
- 把 `default` 设为 `null` 或删除，可让未配置模型显示「未知」。
- `codebuddy-native/*` 与 `default` 当前是占位价（详见条目内 `source`），需按实际账单核实。

### 验证是否生效

打开任一会话，点开「本轮用量」弹层或输入框「用量」胶囊弹层，`dl` 底部应出现「花费」一行（如 `¥0.0022`）。若显示「未知」，检查 `config/prices.json` 是否有对应键或 `default` 是否被置为 `null`。

## 开发工具

- 纯 Node 内置模块（无第三方依赖、无构建步骤），Node v24.x（本机 v24.22.3）。
- 文件：
  - `index.js` — 宿主插件入口（`name`、`inject=['webServer']`、`PREFIX`、`createHandler`、`registerRoutes`、`apply`）。
  - `src/pricing.js` — 计价核心（`resolvePrice`、`computeCost`、`formatCny`、`createQuote`、`normalizePrices`、`loadPrices`、`loadPricesSync`、`DEFAULT_PRICES_FILE`、`DEFAULT_CURRENCY`）。
  - `client.js` — 浏览器 bundle（普通脚本，调用 `window.__ModuleLoader__.load({ id:'dsh-cost-tips', factory(require){...} })`；返回 `{ inject, apply, __logic }`，`__logic` 暴露纯函数供测试）。
  - `config/prices.json`、`locale/zh.json`、`locale/en.json`、`icon.svg`、`cordis.patch.yml`、`package.json`。
  - `test/*.test.mjs` — 测试（`node:test` + `node:assert/strict`，ESM）。
- 调研/参考实现见 `_临时/research/trace.md` 与 `_临时/research/selfcheck-client*.mjs`（不提交，仅本地参考）。

## 测试方法

### 验证命令与通过标准

```powershell
cd H:\DSH\github\dsh-cost-tips
node --test test/*.test.mjs      # 或 pnpm test（package.json scripts.test 同命令）
node --check client.js
node --check index.js
node --check src/pricing.js
```

通过标准：

1. `node --test test/*.test.mjs`：`tests 40 / pass 40 / fail 0`，退出码 0。覆盖：
   - `test/pricing.test.mjs`：`resolvePrice`（完整键/大小写、`provider/*`、`*/model`、`*/*`、`default`、`default:null`、无效条目跳过）、`computeCost`（四桶公式、缺省桶按 0、price=null→null、`inputTokens` 别名）、`formatCny`（4 位、`<¥0.0001`、`¥0.0000`、null/NaN/负数→null）、`createQuote`、`normalizePrices`（`invalidKeys`）、`loadPrices`/`loadPricesSync`（临时文件）、坏 JSON 与不存在文件抛错、真实 `config/prices.json` 可加载。
   - `test/index.test.mjs`：`registerRoutes` 在假 ctx 注册 `{kind:'prefix', path:'/dsh-cost-tips', auth:'anonymous'}`；`ctx.webServer` 缺失安全跳过；`createHandler` 挂 `node:http` 临时服务器，GET `/dsh-cost-tips/prices` → 200 `{ok:true,currency:'CNY',prices}`，其他路径 404、POST 405、指向不存在文件 500、坏 JSON 500。
   - `test/client.test.mjs`：用 `node:vm` 在带假 `window`/`document`/`MutationObserver`/`fetch` 的上下文执行 `client.js` 源码，验证 factory 返回 `{inject:[], apply, __logic}`；对 `__logic` 测 `parseTokenCount`、`normalizeLabel`、`splitRoutes`、`parseUsageDl`、`quoteParsedUsage`（中英文 dl 文本解析与费用，期望与 `pricing.js` 同口径）、`applyLineToDl`（幂等、不重复插入、未知显示「未知」、加载中「计算中…」、多 route title 提示、英文标签）、`fetchPrices`（假 fetch 成功/失败/非法结构）、`startInjector`（假 MutationObserver 启动与 dispose 断开、首扫注入、补回被删行）、`injectAll` 同时处理两个弹层。
2. `node --check client.js`、`node --check index.js`、`node --check src/pricing.js` 均退出 0。
3. JSON 校验：`package.json`、`locale/zh.json`、`locale/en.json`、`config/prices.json` 可被 `JSON.parse`；`icon.svg` 为 36×36、含 `viewBox`/`role="img"`。
4. 安装冒烟：通过 `plugin_manager` 安装到 profile 后 `list_plugins` 确认 `dsh-cost-tips` 已启用，返回 `application.applied === true` 或按 `nextStep` 重启；重启后插件日志无报错、`/dsh-cost-tips/prices` 可返回 200。
5. 失败输出：断言失败打印具体用例名、期望值与实际值（`node:test` 的 `AssertionError` 含 `actual/expected` 与文件行号）；路由失败返回 `{ok:false,error}` 具体错误消息。

### 已知坏样本（验证检查真的会失败）

测试内临时构造、不留在仓库：

- **价格条目非法 / default:null**：`resolvePrice` 遇到缺桶/负数条目应跳过并回退或返回 `null`，不能伪装成 0；`pricing.test.mjs` 的「坏样本：resolvePrice 遇到非法条目不会伪装成 0」。
- **价格表 JSON 损坏**：`index.test.mjs` 的「bad sample: 价格文件 JSON 损坏时路由返回 500 并给出错误信息」断言 500 且 error 含「不是合法 JSON」。
- **未知价格**：`client.test.mjs` 的「坏样本：价格表故意写坏（default 为 null）时必须显示「未知」而不是 ¥0.0000」与「坏样本：quoteParsedUsage 不返回 amount=0 冒充已知价格」。
- 手工坏样本（可选）：把 `config/prices.json` 的 `default` 改成 `null` 后刷新页面，未知模型应显示「未知」；恢复后正常显示金额。临时改动不要提交。

### 实测记录（2026-12-16）

- `node --test test/*.test.mjs`：`tests 40 / pass 40 / fail 0`。
- `node --check client.js`、`node --check index.js`、`node --check src/pricing.js`：均退出 0。
- 安装冒烟与 git 提交见交付汇报（由 verify-docs 执行）。
- 真实 GUI 验证：在 DSH NEXT 桌面窗口（会话「简化面板布局并放大字体」）打开「本轮用量」弹层，模型 `codebuddy-native/deepseek-v4.1-flash`、`7,678,541 tok`；用户确认能看到「花费」费用行（元）。窗口截图（PrintWindow 抓取，弹层底部被视口截断）：`_临时/research/dsh-window-full.png`。

## 限制与已知问题

- **DOM 注入依赖 data 属性**：只识别 `dl[data-turn-usage-details]` 与 `dl[data-session-stats-usage]`；宿主改属性名或弹层结构（非 `dt`/`dd` 直接子节点）会导致不注入或解析不到桶。
- **多模型 route 按第一个计价**：同一弹层出现多个 `provider/model` 时，只按第一个模型单价估算全部 token，并在 title 提示「多模型合计，按第一个模型的单价估算」。
- **占位价需核实**：`codebuddy-native/*` 与 `default` 为占位价（`placeholder: true`）；`default` 回退时 title 只给 default 说明（`if/else if`），不追加占位价说明，因此 default 的占位性质只能通过 `source` 字段阅读，界面不会提示「占位价」；若希望 default 也提示占位价，可把说明改为并列追加（需要改 `client.js`，属本次 writeScopes 之外，已报告 lead）。
- **通配键 provider 大小写敏感**：`provider/*` 的 provider 部分按字面匹配；完整键 `provider/model` 不区分大小写。
- **客户端 `computeCost` 不认 `inputTokens` 别名**（宿主 `src/pricing.js` 认）；客户端解析 dl 时只从 `uncachedInputTokens` 取数，不影响正常弹层。
- **失败显示「未知」**：路由失败（网络/500/结构非法）时状态 `failed`，界面显示「未知」（加载中显示「计算中…」），detail 在 title 中说明；不显示 0 元。
- **费用为估算**：不含套餐折扣、阶梯价、高峰/空闲时段差异（DeepSeek 空闲时段为半价），以实际账单为准。
