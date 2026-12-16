# DESIGNER.md — dsh-cost-tips

> 遵循仓库根 `F:\DeepseekHarness\AGENTS.md` 规范。
> 更新日期：2026-12-17（子 agent 合计、per-model 计价、modelSelection 回退与 inject 门禁修复）

## 功能

在 DeepSeek Harness 的两个 token 用量详情弹层里追加一行「花费」估算，显示当前对话/会话的人民币（CNY）费用；有子会话时「花费」= 主会话 + 子 agent 合计，并在右上角「子智能体」分栏底部注入一行「子 agent 合计」：

1. **本轮用量弹层**（TurnUsagePanel）：`dl[data-turn-usage-details]`。弹层里有「提供方 / 模型」行，可按 `provider/model` 查价。
2. **输入框「用量」胶囊弹层**（SessionUsage）：`dl[data-session-stats-usage]`。没有「模型」行，按 `default` 回退价估算并在 title 中标注「未标明模型」。

3. **弹层「花费」合计（含子 agent）**：官方 session-stats 弹层、官方 Turn 弹层与自绘兜底弹层在有子会话时，花费文本显示主会话 + 子 agent 合计并带行内标注：`¥9.2644（含子 agent ¥6.4581）`（英文 `¥… (incl. subagents ¥…)`）；title 拆分「主会话 …；子 agent 合计 …（N 个子会话，X tok）」并追加估算口径说明（default/通配/占位价/模型未知/缺少单价）。无子会话时完全沿用原主会话报价，不加标注；价格未就绪显示「计算中…」或「未知」，子会话缺价时显示「主会话 ¥x（含子 agent 未知）」，不显示假 0。
4. **会话面板合计行**：右上角「子智能体」分栏 `section[data-session-panel-section="subagents"]` 的列表底部（`[data-session-panel-activities="subagents"]` 之后、同一父节点）幂等注入 `div[data-cost-tips-subagent-total="1"]` 合计行，左侧 label「子 agent 合计」、右侧金额 `¥x`；悬停 title 含 N 个子会话、总 tok、费用与占位价/回退说明；随运行中子会话 token 增长由 observer 实时刷新；无子会话时移除；行与活动列表同父，分栏折叠时随之隐藏；插件卸载时由 `removeSubagentTotal` 连同样式 `<style id="dsh-cost-tips-subagent-total-style">` 一并清理。
5. **子 agent 按各自模型计价**：`readSessionUsage` 收集每个子会话的 `provider`/`model`（`usageFromProjection` 先从 `sessions` 列表快照 `byId[id]` 取 `model`/`provider`，缺失时回退 `modelSelection` 投影 `lastUsed` → `next`，provider/model 成对读取，只有 provider 无 model 视为不可用）。`summarizeSubagentUsage` 对每个子会话调用 `resolveSubagentPrice`（支持 `provider/model`、裸 model id、通配键、`default`），按 `computeCost` 用各自单价计费，汇总 `amount`、`tokenTotal`、`unknownCount` 与去重说明 `notes`（模型未知、default 回退、通配价、占位价、缺少单价）。`composeCostQuote` 合并主会话报价与子 agent 汇总；`subagentTotalContent` 生成面板行文案与 title。仅当 `byId` 与 `modelSelection` 都取不到模型（历史子会话）时才按 `default` 回退并标注「子会话模型未知」。
6. **兜底胶囊**（官方 UsagePill 不渲染时）：官方 UsagePill 在 `tokenUsage` 投影未加载、或 `billedInputTokens + outputTokens === 0` 时返回 null、不渲染 `[data-composer-stat="usage"]`，此时插件从 `ctx.sessions` 收集用量，在 `[data-composer-dock]` 里注入自绘胶囊：
   - 按钮文本显示如「用量 140K tok」（`formatCompactTokens` 压缩总 token）；点开弹层含主会话行、子 agent 行、花费行。
   - 数据源（`readSessionUsage`/`summarizeSessionUsage`）：主会话 `retainedBy.mainView > 0` 的 `sessions.list.getSnapshot()` 里读投影——0.3.0-rc.2 为 `state.projectionsBySession[id].values.tokenUsage`（完整投影集，优先）→ `state.byId[id].projectionValues.tokenUsage`（摘要投影集）→ 旧环境 `sessions.projectionsBySession[id].values.tokenUsage` → `binding(id).session.projections.faceOf('tokenUsage').getSnapshot()`，并节流调用 `sessions.refreshProjections(id)` 补拉投影。统一由 `projectionValue(sessions, state, id, key)` 读取（每层判 `undefined/null`，抛错继续下一层）。
   - 子 agent 汇总：主会话 `projectionValues.subagentCatalog` 中 `mode !== 'external'` 的子会话，按 id 去重递归；无 catalog 时回退 `byId` 中 `parentId === mainId` 的项；子会话模型/提供方按 `byId` → `modelSelection`（`lastUsed` → `next`）读取，仅都缺失时按 `default` 估算并标注模型未知。
   - 官方胶囊出现后移除自绘胶囊，消失后重新注入（`ensureFallback`/`officialPillPresent`）；无任何用量时按钮保持「用量」、弹层显示「暂无 token 用量数据 / 花费 未知」。
   - 官方 session-stats 弹层有子会话时由 `applySubagentLineToDl` 补一行「子 agent 用量」（`data-cost-tips-line="subagent"`，位于「花费」行之前），无子会话时移除该行；dd 文本由 `formatSubagentLineValue` 生成，只显示「N tok（N 个子会话）」/「N tok（N subagent sessions）」，不再重复 label。
   - 「本轮用量」弹层（`dl[data-turn-usage-details]`）同样由 `injectAll` 调用 `applySubagentLineToDl(dl, uiText(dl), true)` 补一行「子 agent 用量（N 个子会话）X tok」：沿用同一份 `ctx.sessions` 子会话汇总（`subagentCatalog` 中 `mode !== 'external'` 按 id 去重递归）；无子会话时不显示；本轮没有任何 token 桶（`applyLineToDl` 标记 `data-cost-tips-turn-empty="1"`）时也不显示；幂等，React 重渲染删掉后由 observer/injectAll 补回；行位于「花费」行之前。子 agent 行按「是否在本轮用量弹层内」归属分流，turn 与 session-stats 两个弹层各自一条，不互相误删。

实现方式：客户端（`client.js`）用 `MutationObserver` 监听 DOM，发现上述 `dl` 后解析已有行（未缓存输入 / 缓存读取 / 缓存写入 / 输出 等）的 token 数，用价格表在本地算费用，并在 `dl` 末尾追加一对 `<dt data-cost-tips-line="1">花费</dt><dd data-cost-tips-line="1">¥0.0123</dd>`。重复调用幂等，不重复插入；重渲染删掉后会补回。

客户端入口声明 `inject: ['sessions']`：Cordis 客户端运行时对 `ctx` 服务做访问门禁，未在 `inject` 声明而直接读 `ctx.sessions` 会抛 `cannot get property "sessions" without inject`，被 `try/catch` 吞掉后 `sessionsRef` 恒为 null（真实 GUI 首轮验证暴露的阻断问题，`apply` 中仍保留缺失/抛错时安全降级）。`injectAll` 每次扫描弹层后调用 `applySubagentTotal` 注入/清理面板合计行。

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
- 英文弹层标签为 `Cost` / `Unknown` / `Calculating…`；title 追加说明：多模型合计按第一个模型单价、未标明模型按默认价、default 回退、占位价（`if/else if`：`matchedKey === 'default'` 时只提示 default 回退，不追加占位价，即使 default 条目带 `placeholder: true`，见「限制」）。精确键命中且 `placeholder: true` 时追加「价格表为占位价，请按实际账单核对」，不再追加 default 回退说明。

路由（宿主半边，`index.js`）：

- `GET /dsh-cost-tips/prices` → `200 { ok:true, currency:'CNY', prices:{...}, invalidKeys:[...] }`；前缀 `PREFIX = '/dsh-cost-tips'`、`kind:'prefix'`、`auth:'anonymous'`（只读公开价目）。0.3.0-rc.2 实测 `WebAuthPolicy` 仍为 `'anonymous' | 'required' | 'deny'`，`webServer.register({kind:'prefix', path, auth:'anonymous'})` 仍被接受，`/dsh-cost-tips/prices` 返回 200；未带会话认证请求也能读价目表。
- 非前缀路径 → 404；非 GET/HEAD 方法 → 405；读/解析失败 → `500 { ok:false, error }`（错误消息含 `价格表不是合法 JSON（...）` 或文件系统原因）。
- 每次请求重新读 `config/prices.json`，改完价格表刷新页面即可生效，无需重启。

## 使用方法

### 安装

- 通过 DSH 插件管理接口安装本仓库目录：
  `plugin_manager({ action: 'install_bundle', target: 'F:\\DeepseekHarness\\dsh-cost-tips' })`；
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
    "baidu/deepseek-v4.1-flash-1214": { "input": 2.0, "cacheRead": 0.04, "cacheWrite": 2.0, "output": 8.0, "placeholder": true },
    "default":                  { "input": 2.0, "cacheRead": 0.04, "cacheWrite": 2.0, "output": 8.0, "placeholder": true }
  }
}
```

- 键名：`provider/model`（与 DSH `AssistantMessage.source` 一致），或通配 `provider/*`、`*/model`、`*/*`，或 `default`。
- 条目必须有 `input` / `cacheRead` / `cacheWrite` / `output` 四个非负数字，缺一视为无效（进入 `invalidKeys` 并被跳过）；可选 `source`（说明文字）与 `placeholder: true`（界面 title 标注「占位价」）。
- 把 `default` 设为 `null` 或删除，可让未配置模型显示「未知」。
- `baidu/deepseek-v4.1-flash-1214`、`codebuddy-native/*` 与 `default` 当前是占位价（按 DeepSeek 官方 flash 高峰价占位，详见条目内 `source`），需按实际账单核实；真实 GUI 实测路由为 `baidu/deepseek-v4.1-flash-1214`，新增该精确键后命中精确键计价，不再走 default 回退。

### 验证是否生效

打开任一会话，点开「本轮用量」弹层或输入框「用量」胶囊弹层，`dl` 底部应出现「花费」一行（如 `¥0.0022`）；有子会话时会显示「¥x（含子 agent ¥y）」与「子 agent 用量」行，右上角「子智能体」分栏底部出现「子 agent 合计 ¥x」行（悬停看 token 总量与子会话数）。若显示「未知」，检查 `config/prices.json` 是否有对应键或 `default` 是否被置为 `null`。

## 开发工具

- 纯 Node 内置模块（无第三方依赖、无构建步骤），Node v24.x（本机 v24.22.3）。
- 文件：
  - `index.js` — 宿主插件入口（`name`、`inject=['webServer']`、`PREFIX`、`createHandler`、`registerRoutes`、`apply`）。
  - `src/pricing.js` — 计价核心（`resolvePrice`、`computeCost`、`formatCny`、`createQuote`、`normalizePrices`、`loadPrices`、`loadPricesSync`、`DEFAULT_PRICES_FILE`、`DEFAULT_CURRENCY`）。
  - `client.js` — 浏览器 bundle（普通脚本，调用 `window.__ModuleLoader__.load({ id:'dsh-cost-tips', factory(require){...} })`；返回 `{ inject, apply, __logic }`，`__logic` 暴露纯函数供测试）。
  - `config/prices.json`、`locale/zh.json`、`locale/en.json`、`icon.svg`、`cordis.patch.yml`、`package.json`。
  - `test/*.test.mjs` — 测试（`node:test` + `node:assert/strict`，ESM；`pricing.test.mjs`、`index.test.mjs`、`client.test.mjs` 共 85 条）。
- 调研/参考实现见 `_临时/research/trace.md` 与 `_临时/research/selfcheck-client*.mjs`（不提交，仅本地参考）。
- 真实 GUI 截图与验证脚本在 `test-artifacts/`（`.gitignore` 忽略，不提交）：本轮最终证据 `verify-evidence-20261217.txt` 与 `gui4-model-panel-20261217-0208.png`、`gui4-model-subagent-total-hover-20261217-0208.png`、`gui4-model-usage-popup-20261217-0209.png`、`gui4-model-nosub-session-20261217-0209.png`、`gui4-model-nosub-usage-popup-20261217-0209.png`；前几轮截图（`gui-*20261217*`、`gui3-model-*`、`gui4-*`）保留作历史对照；旧版截图 `gui-usage-dialog-crop.png`、`gui-usage-dialog-2026-12-16.png` 等保留。

## 测试方法

### 验证命令与通过标准

```powershell
cd F:\DeepseekHarness\dsh-cost-tips
node --test test/*.test.mjs      # 或 pnpm test（package.json scripts.test 同命令）
node --check client.js
node --check index.js
node --check src/pricing.js
```

通过标准：

1. `node --test test/*.test.mjs`：`tests 85 / pass 85 / fail 0`，退出码 0。覆盖：
   - `test/pricing.test.mjs`：`resolvePrice`（完整键/大小写、`provider/*`、`*/model`、`*/*`、`default`、`default:null`、无效条目跳过）、`computeCost`（四桶公式、缺省桶按 0、price=null→null、`inputTokens` 别名）、`formatCny`（4 位、`<¥0.0001`、`¥0.0000`、null/NaN/负数→null）、`createQuote`、`normalizePrices`（`invalidKeys`）、`loadPrices`/`loadPricesSync`（临时文件）、坏 JSON 与不存在文件抛错、真实 `config/prices.json` 可加载。
   - `test/index.test.mjs`：`registerRoutes` 在假 ctx 注册 `{kind:'prefix', path:'/dsh-cost-tips', auth:'anonymous'}`；`ctx.webServer` 缺失安全跳过；`createHandler` 挂 `node:http` 临时服务器，GET `/dsh-cost-tips/prices` → 200 `{ok:true,currency:'CNY',prices}`，其他路径 404、POST 405、指向不存在文件 500、坏 JSON 500。
   - `test/client.test.mjs`：用 `node:vm` 在带假 `window`/`document`/`MutationObserver`/`fetch` 的上下文执行 `client.js` 源码，验证 factory 返回 `{inject:['sessions'], apply, __logic}`；对 `__logic` 测 `parseTokenCount`、`normalizeLabel`、`splitRoutes`、`parseUsageDl`、`quoteParsedUsage`（中英文 dl 文本解析与费用，期望与 `pricing.js` 同口径）、`applyLineToDl`（幂等、不重复插入、未知显示「未知」、加载中「计算中…」、多 route title 提示、英文标签）、`fetchPrices`（假 fetch 成功/失败/非法结构）、`startInjector`（假 MutationObserver 启动与 dispose 断开、首扫注入、补回被删行）、`injectAll` 同时处理两个弹层；兜底胶囊测试（官方胶囊缺席注入/出现移除/再消失重注入、带 dialog 弹层、点击与 Escape/外点关闭、destroy 清理、dock 不存在安全 no-op、`sessionUsage=null` 与无 `tokenUsage` 时「暂无用量/花费未知」、`renderPanelRows` 主会话段标题「会话用量（主会话）」+主会话四桶/模型行+子 agent 行+花费、官方 dl 有数据及无模型行时也出现主会话段标题、`formatCompactTokens`/`bucketTotal`）；会话数据测试（`summarizeSessionUsage`、`readSessionUsage` 的 `retainedBy.mainView>0`、`projectionValues`/`projectionsBySession`/`faceOf` 三层回退、无用量返回 `main=null`、无 `mainView` 标记回退）；`apply` 链路测试（`ctx.sessions` 缺失/抛错安全降级）；`applySubagentLineToDl`/`injectAll` 子 agent 行测试（有子会话显示总量与子会话数、无子会话不显示、幂等/重渲染删掉后 `injectAll` 补回、本轮无 token 桶时不显示、turn 与 session-stats 弹层并存时各自一条、dd 不重复 label）；本轮新增：`summarizeSubagentUsage` 按子会话各自 model/provider 计价（精确/通配/default/占位价说明）、`renderPanelRows` 子会话各自计价与 `default:null` 未知不造假 0、官方 session-stats / Turn 弹层花费=主+子合计并带行内标注（无子会话保持原文本）、会话面板合计行（`applySubagentTotal` 注入/更新/幂等/无子会话移除/加载中「计算中…」/title 含 token 总量与子会话数/英文文案）、`modelSelection` 回退（`lastUsed`、`next`、均缺失坏样本回退 default 并标注模型未知）、英文界面文案、Cordis `inject` 门禁回归（`inject:[]` 读不到 sessions，`inject:['sessions']` 修复后可读，服务缺失安全降级）。
   - 0.3.0-rc.2 契约回归（`test/client.test.mjs:1100` 起 6 条）：① `list 快照 projectionsBySession[id].values` 提供 `tokenUsage` 与 `subagentCatalog`（`byId` 无 `projectionValues`）；② `projectionsBySession` 里子会话自身的 `subagentCatalog` 可递归汇总孙会话；③ 投影 `loading`（`values` 缺 key）时回退 `byId.projectionValues` 摘要投影；④ 投影 `error`（`values` 空）且无摘要投影时回退 `binding faceOf`；⑤ 坏样本：`projectionsBySession` getter 抛错不会拖垮读取，仍回退 `byId.projectionValues`；⑥ `projectionsBySession` 与 `byId.projectionValues` 同时存在时以完整投影集为准。
2. `node --check client.js`、`node --check index.js`、`node --check src/pricing.js` 均退出 0。
3. JSON 校验：`package.json`、`locale/zh.json`、`locale/en.json`、`config/prices.json` 可被 `JSON.parse`；`icon.svg` 为 36×36、含 `viewBox`/`role="img"`。
4. 安装冒烟：通过 `plugin_manager` 安装到 profile 后 `list_plugins` 确认 `dsh-cost-tips` 已启用（`enabled === true`、`fiberPhase === "active"`）；若返回的 `nextStep` 要求重启则按提示重启。当前已实测（0.3.0-rc.2）：`plugin_manager({ action: 'install_bundle', target: 'F:\\DeepseekHarness\\dsh-cost-tips' })` 返回 `application: "applied"`；`list_plugins` 输出含 `{"entryId":"include:dsh-cost-tips","moduleName":"dsh-cost-tips","enabled":true,"fiberPhase":"active","patchId":"dsh-cost-tips"}`（页面为 DSH Web GUI `http://127.0.0.1:61366`）。
5. 失败输出：断言失败打印具体用例名、期望值与实际值（`node:test` 的 `AssertionError` 含 `actual/expected` 与文件行号）；路由失败返回 `{ok:false,error}` 具体错误消息。

### 已知坏样本（验证检查真的会失败）

测试内临时构造、不留在仓库：

- **价格条目非法 / default:null**：`resolvePrice` 遇到缺桶/负数条目应跳过并回退或返回 `null`，不能伪装成 0；`pricing.test.mjs` 的「坏样本：resolvePrice 遇到非法条目不会伪装成 0」。
- **价格表 JSON 损坏**：`index.test.mjs` 的「bad sample: 价格文件 JSON 损坏时路由返回 500 并给出错误信息」断言 500 且 error 含「不是合法 JSON」。
- **未知价格**：`client.test.mjs` 的「坏样本：价格表故意写坏（default 为 null）时必须显示「未知」而不是 ¥0.0000」与「坏样本：quoteParsedUsage 不返回 amount=0 冒充已知价格」。
- **子会话模型缺失**：`client.test.mjs` 的「renderPanelRows（兜底弹层）：default:null/未知子模型显示未知，不显示假 0」与「modelSelection 缺失（坏样本/回归）：子会话模型仍为空 → 回退 default 单价并标注模型未知」。
- **Cordis inject 门禁**：`client.test.mjs` 的「Cordis inject 门禁：inject:[] 旧代码读不到 sessions，inject:["sessions"] 修复后可读；服务缺失时安全降级」（模拟运行时未声明 inject 就访问 `ctx.sessions` 会抛错，确认旧实现被吞、修复后可读）。
- 手工坏样本（可选）：把 `config/prices.json` 的 `default` 改成 `null` 后刷新页面，未知模型应显示「未知」；恢复后正常显示金额。临时改动不要提交。

### 实测记录（2026-12-17，DSH 0.3.0-rc.2，子 agent 合计四轮 GUI 验证）

- 环境：DSH 运行时 `0.3.0-rc.2`（`C:\Users\aimer\AppData\Local\Programs\DSH NEXT\resources\app.asar\`），Web GUI `http://127.0.0.1:61366`，项目目录 `F:\DeepseekHarness\dsh-cost-tips`；重载方式为 `plugin_manager set_plugin include:dsh-cost-tips enabled=false → enabled=true`（均 `applied`）+ GUI 刷新，未重启 DSH。
- 单测：`node --test test/*.test.mjs` → `tests 85 / pass 85 / fail 0`；`node --check client.js` 退出 0。
- **四轮真实验证（证据 `test-artifacts/verify-evidence-20261217.txt`）**：
  1. 第一轮（01:42–01:52，失败）：真实 GUI 中三项子 agent 功能均未出现，根因是 `client.js` 入口 `inject: []`，Cordis 运行时拒绝未声明的 `ctx.sessions` 访问（`cannot get property "sessions" without inject`），`sessionsRef` 恒为 null；修复为 `inject: ['sessions']` 并补门禁回归测试。
  2. 第二轮（01:54–02:01，通过）：分栏合计行与悬停 title、弹层花费标注、无子会话不显示均已出现；观察 6 个子会话模型显示「模型未知」按 default 估算、dd 文案重复 label。
  3. 第三轮（02:04–02:06，部分通过）：`usageFromProjection` 补 `modelSelection`（`lastUsed` → `next`）回退后子会话模型显示 `deepseek-v4.1-flash-1214`，dd 文案去重通过；但 `config/prices.json` 缺 `baidu` 提供方条目，费用仍走 default 回退。
  4. 第四轮（02:07–02:09，**最终通过**）：`config/prices.json` 新增精确键 `baidu/deepseek-v4.1-flash-1214`（2/0.04/2/8，`placeholder: true`，`source` 写明按 DeepSeek 官方 flash 高峰价占位、需按 baidu 实际账单核实）后，title 不再出现 default 回退，命中精确键并按占位价提示。
- 第四轮真实观察与数字（会话「计费显示插件」，工作区条显示子智能体 3 个，实际路由 `baidu/deepseek-v4.1-flash-1214`）：
  - 面板合计行 `子 agent 合计 ¥6.4312`（`gui4-model-panel-20261217-0208.png`）；悬停截图 `gui4-model-subagent-total-hover-20261217-0208.png`；UIAutomation 读取完整 title（02:08:45）：「子 agent 合计：3 个子会话，共 32,115,474 tok；费用 ¥6.4312；价格表为占位价，请按实际账单核对」；02:08:53 读取增长为「32,214,558 tok；费用 ¥6.4424」，实时刷新正常；title 不打印模型名/命中键（非阻断观察，见「限制」）。
  - Token 用量弹层（`gui4-model-usage-popup-20261217-0209.png`）：`Token 用量 9,896,735 tok`；缓存命中 90%；未缓存输入 935,760 tok；缓存读取 8,888,576 tok；输出 72,399 tok；`子 agent 用量` dd「32,414,842 tok（3 个子会话）」；花费「¥9.2644（含子 agent ¥6.4581）」。
  - 无子会话「插件交叉重复功能检查」（`gui4-model-nosub-session-20261217-0209.png`、`gui4-model-nosub-usage-popup-20261217-0209.png`）：`Token 用量 1,982,575 tok`；花费「¥0.5046」，无「（含子 agent …）」标注、无「子 agent 用量」行、分栏无合计行。
- 遗留（非阻断）：精确键命中时 title 不打印模型名；无 `modelSelection` 的历史子会话仍按 default 回退并标注模型未知；折叠分栏后合计行隐藏（已知限制，未单独复验）；「任务合理率显示未实现」6 个历史子会话与 `codebuddy-native/*` 模型名未在第四轮复验。

### 历史实测记录（2026-12-16，DSH 0.3.0-rc.2）

- 环境：DSH 运行时 `0.3.0-rc.2`（`C:\Users\aimer\AppData\Local\Programs\DSH NEXT\resources\app.asar\`），Web GUI `http://127.0.0.1:61366`，项目目录 `F:\DeepseekHarness\dsh-cost-tips`。
- `node --test test/*.test.mjs`：`tests 73 / pass 73 / fail 0`（含新增 6 条 0.3 契约回归）。
- `plugin_manager({action:'install_bundle', target:'F:\\DeepseekHarness\\dsh-cost-tips'})` → `application:"applied"`、`enabled:true`、`version:"0.1.0"`，`list_plugins` 中 `dsh-cost-tips` 为 `enabled:true, fiberPhase:"active"`；`GET /dsh-cost-tips/prices` → `200`（`ok:true, currency:"CNY"`）。
- 真实 GUI：在 DSH NEXT 桌面窗口会话「Credits 与 token 换算」点击输入框 dock 的用量胶囊，打开 `Token 用量 1,647,017 tok` 弹层，可见 缓存命中 91% / 未缓存输入 149,331 tok / 缓存读取 1,477,888 tok / 输出 19,798 tok / **花费 ¥0.5162**；截图 `test-artifacts/gui-usage-dialog-crop.png`、`test-artifacts/gui-usage-dialog-2026-12-16.png`、`test-artifacts/gui-usage-dialog.png`、`test-artifacts/gui-session-after-reload.png`（均真实运行截图）。
- 0.3 契约变化：客户端 `SessionListState` 投影改到 `state.projectionsBySession[id].values`（完整投影集）/ `state.byId[id].projectionValues`（摘要投影集）；`ctx.sessions.list.getSnapshot()` 仍可用，`refreshProjections`/`binding`/`search` 仍存在；`SessionSnapshot` 无 `tokenUsage` 字段，官方 UI 通过 `useProjection('tokenUsage')`/`useProjection('sessionStats')`（session-projection face）读取。插件按上述优先级读取并保留旧环境回退。
- 以下为旧版本（0.3 之前）记录，保留作历史参考：

- `node --test test/*.test.mjs`：`tests 67 / pass 67 / fail 0`（退出码 0；`test/client.test.mjs` 单项 50 项全过）。此前记录的 `tests 62 / pass 62 / fail 0`（`test/client.test.mjs` 单项 45 项）为上一版；本轮（2026-12-16）新增 5 个「本轮用量」弹层子 agent 行测试后为 67/67。此前记录的 `tests 61 / pass 59 / fail 2` 失败用例（`test/client.test.mjs:1172` 的 `applySubagentLineToDl: 官方 session-stats dl 有子会话时补「子 agent 用量」行，无子会话时移除` 与 `test/client.test.mjs:1217` 的 `injectAll: 官方 session-stats dl 在 apply 后也补上子 agent 行（applySubagentLineToDl 入口）`，均为 `subDt.length 2 !== 1`）已修复：`client.js` 的 `applySubagentLineToDl`（第 885-904 行）改为先定位「花费」行（无则末尾）为插入参照点，创建 dt/dd 后只 `insertBefore(dt, ref)` / `insertBefore(dd, ref)` 各一次（失败兜底 `appendChild` 前检查 `parentNode !== dl`），不再重复 append；无子会话时仍移除已有行。
- `node --check client.js`、`node --check index.js`、`node --check src/pricing.js`、`node --check test/client.test.mjs`：均退出 0。
- 安装冒烟（已做）：`plugin_manager action=list_plugins limit=100 offset=150` 输出含 `{"entryId":"include:dsh-cost-tips","moduleName":"dsh-cost-tips","enabled":true,"fiberPhase":"active","patchId":"dsh-cost-tips"}` —— 插件已安装到当前 profile 并启用，fiber 处于 active（DSH Web GUI `http://127.0.0.1:65120`）。
- git 提交（尚未提交本次改动）：`git -C H:\DSH\github status --short -- dsh-cost-tips` 显示 `DESIGNER.md`、`README.md`、`client.js`、`test/client.test.mjs` 为已修改（未提交）；已有提交为 `9e5b542 feat: add dsh-cost-tips plugin showing CNY cost in token usage details` 与 `0df3fd5 docs: record real-GUI verification of dsh-cost-tips fee row`。本次审核轮修复的改动未执行 `git commit`，留待人工提交。
- 审核轮 1 修复记录（共发现 6 个阻断问题，均已处理）：
  1. `injectAll` 未接线 `applySubagentLineToDl` → 已在 `client.js:947` 接线（官方 session-stats 弹层有子会话时在 `injectAll` 内补「子 agent 用量」行，无子会话时移除）。
  2. 删除残留 `TRACE_ADD` 调试常量。
  3. `findDirectChild` 增加 `value` 参数过滤（`client.js:762`），不再误取非「花费」行的 `dt`/`dd`。
  4. 补「`injectAll` 真实入口」测试（`test/client.test.mjs`）。
  5. `renderPanelRows` 补齐主会话 / 子 agent 段标题（`client.js:1252` 官方弹层主会话段、`client.js:1262` 官方弹层子 agent 段、`client.js:1276` 兜底胶囊主会话段）。
  6. 删除死 helper（`setupDockAndDocs` / `openFallbackPanel`）；`test/client.test.mjs:876` 新增 `panelSectionsOf` helper（`panelRowsOf` 在 `test/client.test.mjs:863`），`client.js` 中无该符号。
  - 修复后复测：`node --test test/*.test.mjs` → `tests 62 / pass 62 / fail 0`（退出码 0）；`node --check client.js`、`node --check index.js`、`node --check src/pricing.js`、`node --check test/client.test.mjs` 全部退出 0。
- 真实 GUI 验证：在 DSH NEXT 桌面窗口（会话「简化面板布局并放大字体」）打开「本轮用量」弹层，模型 `codebuddy-native/deepseek-v4.1-flash`、`7,678,541 tok`；用户确认能看到「花费」费用行（元）。窗口截图（PrintWindow 抓取，弹层底部被视口截断）：`_临时/research/dsh-window-full.png`。

## 限制与已知问题

- **DOM 注入依赖 data 属性**：只识别 `dl[data-turn-usage-details]` 与 `dl[data-session-stats-usage]`；宿主改属性名或弹层结构（非 `dt`/`dd` 直接子节点）会导致不注入或解析不到桶。
- **多模型 route 按第一个计价**：同一弹层出现多个 `provider/model` 时，只按第一个模型单价估算全部 token，并在 title 提示「多模型合计，按第一个模型的单价估算」。
- **占位价需核实**：`codebuddy-native/*` 与 `default` 为占位价（`placeholder: true`）；`default` 回退时 title 只给 default 说明（`if/else if`），不追加占位价说明，因此 default 的占位性质只能通过 `source` 字段阅读，界面不会提示「占位价」；若希望 default 也提示占位价，可把说明改为并列追加（需要改 `client.js`，属本次 writeScopes 之外，已报告 lead）。
- **通配键 provider 大小写敏感**：`provider/*` 的 provider 部分按字面匹配；完整键 `provider/model` 不区分大小写。
- **客户端 `computeCost` 不认 `inputTokens` 别名**（宿主 `src/pricing.js` 认）；客户端解析 dl 时只从 `uncachedInputTokens` 取数，不影响正常弹层。
- **失败显示「未知」**：路由失败（网络/500/结构非法）时状态 `failed`，界面显示「未知」（加载中显示「计算中…」），detail 在 title 中说明；不显示 0 元。
- **费用为估算**：不含套餐折扣、阶梯价、高峰/空闲时段差异（DeepSeek 空闲时段为半价），以实际账单为准。
- **tokenUsage 投影不含子 agent**：主会话的 `projectionValues.tokenUsage` 只反映主会话本身；子 agent 用量需从 `subagentCatalog` 子会话各自的投影汇总，可能不完整（如子会话尚未投影或已归档）。
- **子会话数据可能需异步 refreshProjections**：投影未加载时读不到数字，插件会节流调用 `sessions.refreshProjections(id)` 等待补拉；补拉前可能短暂显示「暂无 token 用量数据」。
- **子会话模型未知按 default 估算（仅限无 `modelSelection`）**：子会话先取 `byId` 的 `model`/`provider`，缺失时回退 `modelSelection` 投影（`lastUsed` → `next`）；两者都取不到（历史会话）时才按 `default` 估算并在 title 标注「子会话模型未知」，可能偏离实际模型价格。
- **精确键命中时 title 不打印模型名**：命中精确键（如 `baidu/deepseek-v4.1-flash-1214`）且为占位价时，title 只有合计与占位价提示，不显示模型名/命中键；模型映射本身已生效（非阻断观察）。
- **会话面板合计行依赖 data 属性**：只识别 `[data-session-panel-activities="subagents"]`（祖先 `data-session-panel-section="subagents"`）；宿主改属性名/结构需适配。折叠分栏时合计行随活动列表隐藏。
- **兜底胶囊按钮含 token 数**：按钮文本如「用量 140K tok」，随会话用量变化更新；官方胶囊出现后自绘胶囊会移除。
