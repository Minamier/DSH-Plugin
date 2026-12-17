# 版本变更记录 / Changelog

## 未发布 — 2026-12-17（知识库质量问题修复）

### 修复（会话入库右键菜单状态显示）

- 根因（诊断证据 `test-artifacts/diagnose/report.md`）：① 客户端 `SessionIngestMenu` 首帧 `info=null` 默认 `red`、状态只在 `title` 提示，加载中/失败被伪装成「未入库」；② 服务端 `ingestState` 带 `?session=` 仍对全部状态记录逐条 `await sessionColor`（单次 5.8–6.7s）；③ 客户端 1.5s 轮询无去重/取消，在途请求堆积（探针 12s 内 8–16 个请求 pending）。
- 客户端修复（`client.js:7242–7410`）：新增 `INGEST_HOLLOW` 空心点（`client.js:7244`，loading 灰 `#8a8f98` / error 红褐 `#b03a2e` / none 灰 `#8a8f98`），`loading/error/none` 不算三色、不占 `red` 语义（`color` 推导 `7312–7318`：有 sid 未拿到状态为 `loading`、读取失败为 `error`、无 sid 为 `none`）；菜单项内联状态文案（`data-kb-ingest-status-text`，`7390–7396`，`statusText` `7347–7355`：读取中「读取中…」/「读取失败：<原因>」/「入库中…」/「提交中…」/「入库失败：<原因>」/「已入库」/「有新对话，可更新」/「未入库」/无 sid「拿不到会话 id，无法入库」）；loading/error/none 禁点（`7367`：`disabled = !sid || busy || active || color === 'loading' || color === 'error'`，`run` 入口 `7321` 同拦截），red/yellow 仍可点；`refresh` 用 `inflightRef` 请求去重（`7258`/`7273–7285`，上一次未完成不再发），`mountedRef` 卸载/切换会话保护（`7257`/`7277`/`7281`/`7288–7296`），`sid` 缺失时不建定时器（`7294`）并明确提示；`ingestRun` 成功后先校验已挂载且仍是同一会话再复位 `busy` 并关闭菜单（`7325–7334`）。
- 服务端修复（`lib/session-ingest/routes.js`）：`ingestState`（`467–533`）每请求只 `readStatus(cwd)` 一次（`474`）并复用快照；带 `?session=` 时只对目标会话实时调 `sessionColor`（`494`，结果写 `colorCache` `499`），未知会话不读宿主快照直接 `red`（`501–512`）；列表中其它会话用 `cachedColor` 或 `recordIngested(record) ? 'green' : 'red'` 推导（`513–517`，`recordIngested` `458–460`），不再逐条 `await`；`colorCache`（`432–457`）TTL `COLOR_CACHE_TTL_MS = 5000`（`432`）/ `COLOR_CACHE_MAX = 256`（`433`）/ key `String(cwd) + '\0' + sessionId` 含 cwd（`435–437`，不跨工作区串），写满淘汰最旧（`438–447`）、过期即删（`448–457`）；无 session 的列表请求用 `Promise.all` 并发计算（`521–531`）。
- 测试：`test/test-session-ingest.mjs` `141 → 146 checks passed, 0 failed`（新增 `?session=` 只读目标会话/无关会话永不返回也 <800ms/不读其它记录/不受其它 reader 抛错影响 `L914/L920/L935`、无 session 并发 `maxInflight>=2` `L956`、`colorCache` key 含 cwd/列表复用/目标实时重算 `L969/L974/L983`、未知会话直接 `red` `L797`、`client.js` 源码断言 `L989–1021`：源码区段可定位、旧 red 兜底片段已移除、loading/error/none 空心与内联文案、`inflightRef` 去重 + `finally` 复位 + `mountedRef`、loading/error 禁点而 red/yellow 可点、`ingestRun` 后校验挂载/同会话再 `setBusy`/`closeMenu`）。
- 真实验证（`test-artifacts/verify/report.md`，证据与截图在 `test-artifacts/verify/`，`evidence.json`、`npm-test.log`）：`npm test` 退出 0，21 个脚本全通过（`session-ingest 146/0`）；`npm run check` 退出 0，10 项全 `ok`。真实 DSH GUI（57710）实测：已入库会话 loading 空心灰「读取中…」（disabled，175ms）→ yellow「有新对话，可更新」（5537ms，可点）；未入库 loading → red「未入库」（5590ms，可点）；CDP 注入 500 → error 空心红褐「读取失败：simulated read failure (CDP Fetch.fulfillRequest)」（123ms，disabled）；10.5s 窗口仅 2 次请求 `maxInFlight=1`（去重生效）；截图为 `ingested-loading.png` / `ingested-loading-menu.png` / `ingested-final.png` / `ingested-final-menu.png` / `uningested-loading-menu.png` / `uningested-red.png` / `uningested-red-menu.png` / `error-state.png` / `error-state-menu.png`。
- 已知局限（如实记录）：真实 GUI 复验时宿主进程 37280（监听 57710）启动于 15:40:45，早于 `lib/session-ingest/routes.js` 修改时间 16:59:09，**运行中的服务端仍是旧代码**（`client.js` 的客户端 bundle 已是最新，含新标记 `data-kb-ingest-status-text`/`INGEST_HOLLOW`/`inflightRef`）；因此宿主侧单次响应仍 5.3–5.6s、未知会话仍约 5.5s，服务端 `colorCache` 与「`?session=` 只实时算目标会话」的线上收益需重启 DSH 或重载插件后复测，本记录不声称已达到 <1s；未在 GUI 中观测到 green 状态（目标会话为 yellow，绿点由源码 `INGEST_DOT` 与单测覆盖），也未在 GUI 中点击触发 `ingestRun`。

### 第 2 轮修复（2026-12-17）

- 注入侧排除 `rejected`：`lib/outline.js` 的 `flattenBase`（L175，跳过 rejected L190）、`renderMixedBase`（L270，`excluded` L273、跳过 rejected 子节点提升 L296-299、links 过滤 L324）、`renderOutline`（L329，`excluded` L372、跳过 rejected L378/L410-414/L418、`liveLinks` 过滤 L424）与 always 常驻块（L440-442）默认跳过 `layer==='rejected'` 节点（子节点提升，被排除节点不输出标题/正文/id）；`freshnessOf`（L225）对 `base.nodes` 加 `Array.isArray` 防御（L228）且不计 rejected（L229）。`test/test-inject-budget.mjs` 追加场景 6（L90-158）。
- 读改写事务整体串行：`lib/store.js:153` 新增底层 `writeBaseFile(path, base)`（不加锁），`saveBase`（L166）保留 `serialize` 包装（L167），`renameBase`（L65，serialize L70）/`removeBase`（L89，serialize L91）读改写整体 `serialize`；`lib/brain/service.js:110 saveNode` 整体在 `serialize(path)` 内（L118），deduped/deferred/near-duplicate 在 L154 返回 `created:false` 不落盘，`reviewNode`（L236，serialize L250）整体串行；`lib/tools.js` 的 `devkb_link`（L574）、`devkb_unlink`（L622）、`devkb_remove_node`（L654）整段 `serialize(path)` 写 `writeBaseFile`；`lib/brain/write.js:158 pendingPath`、L169 `writePendingFile`、L174 `writePending`（serialize L175），`commitNode` L318-334 的 pending 读→push→`writePendingFile` 在 `serialize(pendingPath(cwd))` 内整体执行，pending 项 id 带随机后缀（L321）防同毫秒重复。`lib/session-ingest/write.js:202` `counts` 新增 `nearDuplicate`，L230 对 `action==='near-duplicate'` 计数、L231 未知 action 计 `error`，保证 `counts` 合计等于 `total`。
- 默认数据回退：`dsh-dev-knowledge/.dsh-dev-knowledge/{apps,rules,solutions}.json` 用 `git restore` 恢复 HEAD，撤销 2992 行 session-ingest 追加节点（apps 21→12、rules 30→11、solutions 33→11）；`welcome.json` 未动，三文件 `git diff --stat` 为空。随包默认数据已恢复 HEAD，测试隔离不写默认库（`test/test-session-ingest.mjs:106-111` 两条隔离守卫断言：`knowledgeRoot()` 返回隔离根且不等于 `PLUGIN_ROOT`）。
- 检索关键词清洗：`lib/brain/bm25.js` 导出 `isMetadataKeyword`（L146）、`cleanKeyword`（L152）；`FIELD_WEIGHTS` 去掉 `layer`/`type`（L72-80），`documentTokens`（L86）对 keywords/keywordLayers（`KEYWORD_FIELDS` L83）先 `cleanKeyword` 再切词。`lib/brain/search.js` 新增 `usableKeywords`（L73）与 `flatKeywords`（L90，只取 L2/L3 清洗去重，L1 类型词不参与）；`docsOfBases` 的 `keywordFlat`（L116）、`matchesKeyword`（L129）、`tier1Prefilter` 的 `kw`（L192-195）、`searchDocs` 的 BM25 输入（L320-321）与短语加分（L338-341）、`countsOf`（L276）均用清洗后关键词；检索不使用 L1 类型词/元数据词。
- 测试：`test/test-storage-dedup.mjs` 新增第 4 节 21 checks（L238 起，总 67）；`test/test-session-ingest.mjs` 新增 2 条隔离守卫 + 2 条 near-duplicate 计数断言（总 141）；`test/test-search-quality.mjs` 追加 f 段 18 项（总 46）；`test/test-keywords.mjs` 25；`test/test-inject-budget.mjs` 含 rejected 场景 6。
- 验证（2026-12-17，插件目录 `dsh-dev-knowledge`）：`npm run check` 退出 0（10 项全 `ok`）；`npm test` 退出 0，21 个脚本全通过，未重跑、无失败项：keywords 25/0、search-quality 46/0、storage-dedup 67、inject-budget passed、session-ingest 141/0、store 536/0、brain 70/0、tools 37 assertions、compat-03 27 checks + 10 bad samples、bundle-install 49 files；`git diff --stat` 对 `.dsh-dev-knowledge/{apps,rules,solutions}.json` 为空。

### 新增

- 关键词清洗与逐层关键词规范化：`lib/brain/bm25.js:151` 的 `extractKeywords` 去 Markdown/标点碎片、单字、`type`/`layer` 元数据词与停用词；`lib/brain/taxonomy.js:147` 的 `buildKeywordLayers` 生成 L1 单值类型词、L2 缺失为 `[]` 不回退层名、L3 清洗后的主题词，`all` 合并去重写入 `node.keywords`。
- 检索质量增强（`lib/brain/search.js`）：`tier1Prefilter`（L156）改为软加权预筛并计入正文命中（整段 query 在 title/keywords/meta +8/+6/+4，≥2 字 token 在 title/keywords/meta/body +3/+2.5/+1.5/+1.5，单字 title +1 / body +0.25，正文包含整段 query +4，候选上限 80，返回 `{candidates, scanned, filtered, matched, ms}`）；`searchDocs`（L269）短语加分（title 1.6× / keywords 1.25×，中文单字降噪 ×0.6）；`dedupeRanked`（L411）按标题归一化或正文相似度≥0.75 只留最高分（`normalizeForDedup` L383、`textSimilarity` L388），无查询分支（`listDocs` L471）同样去重。
- `rejected` 默认排除：`searchDocs`/`listDocs`/`counts` 默认排除 `layer==='rejected'`，仅 `options.includeRejected===true`、`filters.includeRejected===true` 或 `filters.layer==='rejected'` 时纳入（`resolveIncludeRejected` L142、`matchesFilters` L121），`lib/brain/service.js` 的 `gatherDocs` 同步 `includeRejected`。
- 新增 `lib/fsjson.js`：`writeText`（L20）、`writeJson`（L42）、`readJson`（L47）、`serialize`（L61）——临时文件 `${path}.${pid}.${n}.tmp` + rename，EPERM/EACCES/EBUSY 重试最多 6 次（退避 `10*2**attempt` ms，失败清 tmp），同 key 串行队列。
- 写入近似重复拦截：`lib/brain/write.js` 的 `nearDuplicateOf`（L86）在精确去重后、冲突检测前对仅新节点生效（同 type/layer、跳过 removed；标题归一化相等且长度≥4 → `title`；token Jaccard≥0.85 且双方 token 数≥8 → `body`）；命中返回 `{action:'near-duplicate', similar, matches:[{id,title,reason}], message}` 且不落盘；`devkb_write` 新增 `onDuplicate`（defer|override）参数透传（`lib/tools.js:387`），`onDuplicate:'override'` 或 `onConflict:'override'` 放行。
- 新增测试并注册到 `npm test`（21 个脚本）：`test/test-keywords.mjs`（关键词清洗与逐层关键词）、`test/test-search-quality.mjs`（检索软预筛/短语加分/去重/rejected）、`test/test-storage-dedup.mjs`（原子写/串行/近似去重）、`test/test-inject-budget.mjs`（注入逐节点预算），均用 `isolateProcess` 隔离。
- 新增存量迁移脚本 `scripts/normalize-keywords.mjs`：`--root <dir>`（或 `DSH_DEV_KNOWLEDGE_ROOT`，都没有则拒绝运行）、默认 `--dry-run` 只读、`--apply` 经 `saveBase` 原子写、`--json`；重算非日记库节点的 `keywords`/`keywordLayers`，跳过 `diary-*` 与不可读文件，幂等。

### 变更

- 存储层原子串行写与保留字段：`lib/store.js` 的 `saveBase` 走 `serialize`+`writeText`（日记库仍 `seal`）；`lib/brain/write.js` 的 `writePending` 走 `writeJson`/`readJson`；`devkb_select` 在 `serialize` 内读改写 `selection.json`，保留 order/inject/live/diary 等任意字段。
- 元数据构建：`buildNodeMeta`（`lib/brain/write.js:181`）的 `keywords` 只取显式 `keywords`（`normalizeStringList(args?.keywords ?? existing?.keywords, 16)`），不再把 `keywordLayers` 平铺进 `keywords`。
- 注入预算：`lib/outline.js` 的 `INJECT_LIMIT = 24000`（L166）；整库 `inject:'full'` 且全文总长超过 24000 时改为按节点 DFS 顺序逐节点装填（`renderOutline` L306 / L328-335 调用 `renderMixedBase(base,'full',{}, {overBudget: whole.length})`），`used + fullText.length <= 24000` 的节点给全文，放不下的降级摘要并带 `（全文额度不足，本节点暂按需读取）`，库头 `overBudget` 说明行（L274）；不再整库回退摘要；`whole.length <= 24000` 仍整库全文，always 3000 额度与 `nodeInject` 覆写不变。
- 文档：`DESIGNER.md`（两级检索、写入管线、工具表、注入预算、开发工具/迁移脚本、测试计数 17→21、隔离说明、通过标准与 2026-12-17 已验证记录）、`CHANGELOG.md` 同步。

### 验证

- `node scripts/normalize-keywords.mjs --help` → 退出 0。
- 迁移脚本隔离冒烟（临时根 `test-artifacts/tmp/normalize-probe2`，复制 `rules.json`/`solutions.json`/`apps.json`）：`--dry-run` 退出 0 且三库 SHA256 不变；`--apply` 退出 0 更新 84 个节点/写回 3 个库；第二次 `--apply` 退出 0 更新 0 个节点（幂等）。
- `npm test` → 21 个测试脚本全部通过，退出 0：`test-keywords.mjs` 25 passed / 0 failed、`test-search-quality.mjs` 28 passed / 0 failed、`test-storage-dedup.mjs` 49 checks passed、`test-inject-budget.mjs` passed；`test-store.mjs` 536 passed / 0 failed、`test-brain.mjs` 70 passed / 0 failed、`test-tools.mjs` 37 assertions passed、`test-session-ingest.mjs` 129 checks passed、`test-compat-03.mjs` 27 checks + 10 bad samples。
- `npm run check` → 10 项全 `ok`，退出 0；`node scripts/prepublish-check.mjs` → 通过；`node check/check-public.mjs` → `ok`。

## 未发布 — 2026-12-17（会话入库）

### 修复（已入库会话三色圆点偶现红色）

- 修复会话入库期间已入库会话右键菜单三色圆点偶尔误显示为红色（未入库）的问题：状态文件（`session-ingest-status.json`）瞬时读取失败或 JSON 损坏时，`lib/session-ingest/status.js` 的 `readStatus` 先做短退避重试（`READ_RETRY_DELAYS_MS = [15, 40]`，共 3 次尝试），仍失败则回退进程内 last-known-good 缓存（`lastKnownGood`，按 `statusPath(cwd)` 键；`clearStatusCache(cwd?)` 可清理，`ENOENT` 视为无记录且不改缓存，所有写路径同步缓存）；`lib/session-ingest/routes.js` 的 `ingestState` 每请求只读一次 `readStatus` 快照并在所有 `sessionColor` 判定中复用（`sessionColor` 支持 `options.status` 直接使用内存快照）。
- 测试：`test/test-session-ingest.mjs` 新增 10 条回归断言（损坏文件回退缓存仍 green/yellow、未知会话 red、`ENOENT` 不清缓存、恢复有效 JSON 后最新文件优先、`clearStatusCache` 后无缓存损坏文件为空结构坏样本、`removeSessionStatus` 清缓存回 red、`options.status` 内存快照、并发 `setPhase` 期间 `ingestState` 仍为 green/yellow），当前实测 `session-ingest: 129 checks passed, 0 failed`；`npm run check` 10 项全 `ok`。

### 新增

- 新增会话入库（`lib/session-ingest/{session-reader,refine,write,status,model-config,routes}.js`）：侧栏会话右键菜单「入库到中枢」按会话手动把对话提炼为候选知识并写入 `rules/solutions/apps` 三类库（完整写入管线：判重 deduped、冲突进入 `pending.json` DEFER、目标库缺失可自动建库）；主面板右上角进度球显示在途阶段（`PHASES`：starting/reading/refining/writing/done/failed）；设置页新增「知识库 Agent 模型」下拉（`GET/PUT ingestModel`，空 provider/model 用宿主默认模型），宿主 `ctx.get('llm')` 的 `stream()` 做流式提炼、`listProviders()`/`listModels()` 提供模型选项。
- 三色圆点：`red` 从未入库、`green` 已入库且无新对话、`yellow` 入库后有新对话；状态文件 `.dsh-dev-knowledge/session-ingest-status.json`（游标 `{seq,time}`，进程内按 sessionId 去重，失败可重试），模型配置 `.dsh-dev-knowledge/session-ingest-model.json`。
- 新增路由：`GET /dsh-dev-knowledge/ingestState?session=<id>`、`PUT/POST /dsh-dev-knowledge/ingestRun`、`GET/PUT|POST /dsh-dev-knowledge/ingestModel`。
- 新增测试 `test/test-session-ingest.mjs` 并加入 `npm test`（第 17 个脚本）：初版 `session-ingest: 113 checks passed, 0 failed`，task-22 修复模型目录与 Cordis 代理安全读后 `session-ingest: 119 checks passed, 0 failed`，覆盖 session-reader / refine / write / status / model-config / routes 全链路与失败路径。

### 变更

- `check/check-identifiers.mjs`：扫描使用前先把 import/export 语句整体置空，修复 `import { x as y }` 中 `as` 与别名被误报为未声明标识符的问题。
- 文档：DESIGNER（功能 8.1 会话入库、路由动作、测试清单 16→17）、DESIGN（会话入库约定与路由契约表）、CHANGELOG 同步。

### 验证

- `node --check test/test-session-ingest.mjs` 退出 0；`node test/test-session-ingest.mjs` → `session-ingest: 119 checks passed, 0 failed`（task-22 修复后）；`npm run check` 10 项全 `ok`；`npm run check:all` 退出 0（10 checks + 17 tests）；`node scripts/prepublish-check.mjs` → `publish preconditions hold`（完整日志见 `dsh-dev-knowledge/test-artifacts/round2/check-all.log`）。
- 真实 GUI 证据已有：`test-artifacts/gui-real-shell-panel.png`（「中枢苏达」主面板三卡首页）、`gui-real-shell-menu.png`（会话右键菜单「入库到中枢」与红色状态点）、`gui-real-settings-kb.png`（设置 → 知识库「知识库 Agent 模型」——task-22 修复前显示「暂无可用模型」的旧证据）；round2 真实点击验证产出 `test-artifacts/round2/gui-settings-model-dropdown.png`、`gui-settings-model-selected.png`、`gui-ingest-running.png`、`gui-status-green.png`、`gui-status-yellow.png`、`evidence.md`（以 round2-ui-evidence 最终交付为准；未取得的文件标「待补/未取得」，不编造）。

### 修复（task-22，模型下拉与真实宿主兼容）

- 模型列表优先读宿主原生路由目录 `modelController.catalog()`（`lib/session-ingest/routes.js` 的 `readModelCatalog`/`catalogEntries`），再回退 `llm.listProviders()`/`listModels()` 与 `models`/`modelGateway`；真实宿主 `GET /dsh-dev-knowledge/ingestModel` 返回 `ok:true`、32 个模型（设置页「暂无可用模型」消失）。
- `ctxProperty`/`serviceOf` 安全读取真实宿主的 Cordis 反射代理（直接读未 inject 属性会抛 `cannot get property "<name>" without inject`），`resolveHostCallModel` 同样先查 catalog。
- 重启后验证：`GET /dsh-dev-knowledge/ingestModel` 返回 `ok:true` 与 32 个模型；`test/test-session-ingest.mjs` 增至 119 checks 并全通过。

## 未发布 — 2026-12-16（DSH 0.3.0-rc.2 兼容）

### 新增

- `lib/session.js` 新增 `sessionWorkspace(subject, ctx)`：优先读 DSH 0.3 的 `ctx.get('workingDirectory').get(session)`（用户在会话中切换工作区根目录后以实时目录为准），无该服务、调用抛错或返回空串时回退 `session.header.cwd`。
- 新增 `test/test-compat-03.mjs` 并加入 `npm test`：覆盖 `workingDirectory` 优先与 `header.cwd` 回退、宿主 routes/tools/index 接线、13 个工具在 `ctx.effect` 内注册、webServer 路由显式 `auth: 'required'`、post-execute 读取 `exec.name`/`exec.arguments`、`ctx.sessions` 只用 `get/list`、客户端 changes 流 `ready`/`change`/旧 `changed` 兼容与 `$stream` 拒绝回退、`unwrap` 对 `ok:false` 抛错、三个 slots 与主面板会话选择；每项关键检查都配一个故意造出的坏样本断言会失败（共 10 个，内存变异、不落盘）。运行输出：`compat-03: 26 checks passed, 10 deliberately broken sample(s) rejected and restored`。
- 新增开发辅助 `scripts/gui-verify.ps1`（真实窗口最大化/截图/点击/输入，仅本机验证用，不进入发布包）。

### 变更

- 工具：`index.js` 的 13 个 `ctx.tools.register` 全部包进 `ctx.effect(() => ..., 'dev-knowledge: tool <name>')`，插件卸载/重载时随 effect 释放；`tools/post-execute` 监听改为 `describeArgs([exec?.name, exec?.arguments])`（0.2 的 `[exec]` 形状在 0.3 不再匹配）。
- 路由：`webServer.register` 的 `/dsh-dev-knowledge` 前缀路由显式声明 `auth: 'required'`，与 0.3 的 WebRoute 默认鉴权保持一致并纳入回归断言。
- 宿主所有工作区解析（`lib/tools.js` 的 `cwdOf`、`lib/routes.js` 的 `listWorkspaces`/`workspaceOf`/`workspaceForWrite`、`index.js` 的 warmer 与 `systemPrompt` provider）统一改用 `sessionWorkspace`。
- 客户端：changes 流同时接受 0.3 的 `{kind:'change', change:{absolutePath, version|absent:true}}` 与旧的 `{kind:'changed'}`，忽略 `ready` 和未知帧；250ms 合并后 `setTick`；目录 watch 不按 `version` 去重；优先 `remote.$stream({ name, open, ended })` 监督重连，不可用或同步抛错时回退直接迭代 `changes()`；`unwrap` 显式处理 `RemoteResult` 的 `ok:false` 抛错并保留旧返回格式。
- 兼容事实：`ctx.sessions` 在 0.3 是只提供 `get(id)`/`list()` 的 SessionStore（无 `create/resume/fork`，插件未使用）；slots `sidebar.panellist` / `main` / `settings.section` 与 `useSessions`、`workspaceFiles` 签名未变；`cordis.patch.yml` 未改。
- 文档：DESIGNER、COMPATIBILITY、README、README.zh、MANUAL 同步记录 0.3 适配点、测试方法与 2026-12-16 验证结果；修复 DESIGNER 中 MainPanel 仍然描述为挂载 `GuardedBody` 的过时内容。

### 验证

- `npm run check:all` 退出 0（10 个 `check/*.mjs` + 16 个 `test/*.mjs`）。
- 真实 GUI（DSH 0.3.0-rc.2，`http://127.0.0.1:61366`）：左侧「中枢苏达」入口、主面板打开、`devkb_create_base` 建库 → `devkb_read` 读回 → 面板卡片与根节点展示均验证通过；截图存 `dsh-dev-knowledge/test-artifacts/gui-verify/`（关键：`07-base-open.png`）。验证库已移除并清理。
- 已知限制（非缺陷）：slot 里的 `/panel` iframe 只在挂载时加载一次，知识文件变化不会自动重挂（切走再切回或刷新宿主页面后更新）；该页是只读展示页，编辑仅改页面内存，真实写入走宿主路由或 `devkb_*` 工具；子代理调用 `devkb_write` 受子代理守卫拒绝，需主会话写入。

## 0.2.0 — 2026-12-15

入口迁移到左侧栏「中枢苏达」，并按 LeapAvid 设计风格库 / Minimalism & Swiss Style 重做面板框架。

### 新增

- **前端重新设计（图书馆式列表 + 阅读详情）**：按 `DESIGN.md` 的约定重写面板框架 —— 页头/眉标/大标题、工具条（搜索 + 上传）、筛选 chip 行、三列库卡片网格（封面预览、标题、元信息、摘要、标签、待读计数、长按排序、右键/⋯ 菜单）；点开进入详情：左列节点目录 + 右列文章（最大 72ch），可编辑、送进对话、看修改历史、废弃/彻底删除；画布视图保留原有节点图编辑能力，默认 100% 不再自动缩到不可读。颜色全部走宿主 `--dsw-alias-*` token，深浅色自动跟随。旧 knowledge-canvas 风格的灰底行卡片/彩色竖条/小药丸不再使用。
- **左侧栏入口「中枢苏达」**：注册 `sidebar.panellist`（id `zhongshu-suda`、order 30、label「中枢苏达」）与同 key 的 `main` 主面板；图标 `LeftIcon` 自绘 SVG，按 `{size, active}` 渲染、用 `currentColor` 跟随主题。
- **主面板会话解析**：`MainPanel` 从标准 prop `useSessions` 按 `retainedBy.mainView > 0`（先按 `ids` 顺序）取当前会话；没有会话显示 `NoSession` 空态，不回退其他会话。
- **视觉重构**：面板框架采用 Minimalism & Swiss Style（标题/搜索/筛选/库卡片/画布外框），颜色只用宿主 `--dsw-alias-*` token + fallback，深浅色自动跟随；`ZS_CSS` 为 scoped 样式。
- **测试**：新增 `test-left-entry.mjs` 并加入 `npm test`；`check-client-loads.mjs` 扩展为断言左侧 id/key/label/order、icon 尺寸与 session 选择；`test-bundle-install.mjs` 同步新入口契约。

### 整理（2026-12-15 晚）

- 删除旧界面遗留的鲸鱼精灵图（`assets/` 五张 PNG）、`WHALE_*` 常量与动画 CSS、`Whale`/`Glyph`/`Collapsible` 组件、未被引用的 `MUTED`/`MIN_BOX_W`/`KB_FILTER_STYLE` 和五条空样式规则；`data-kb-whale` 改名 `data-kb-activity`。
- 删除 `/whale*.png` 路由及 `test-store.mjs` 里的精灵图断言；`package.json` 的 `files` 移除 `assets/`，`check:all` 不再跑 `check-sprites`。
- 教程跟着新界面更新（n1/n2/n3/n8/n9/n21/n22），`SEED_VERSION` 22 → 23，`MANUAL.md` 重新生成。

### 移除

- 右侧栏「知识库」tab：删除 `sidebarRightTabs`、`sidebar.right.pane.tab`、`sidebar.right.pane.tab.title` 注册及 `definition()`、`ChipTitle()`；`inject` 不再声明 `sidebarRightTabs`。单一入口避免两个 `Body` 同时挂载覆盖模块级 `assetSession`。

### 变更

- `package.json` 版本 0.1.0 → 0.2.0；`scripts.test` 加入 `test-left-entry.mjs`。
- 文档：README / README.zh / DESIGNER 的入口、安装与测试说明改为左侧「中枢苏达」，并记录入口/会话选择坏样本。

## 0.1.0 — 2026-12-15

首个 `dsh-dev-knowledge` 版本：在 knowledge-canvas 画布之上接入灵枢式记忆大脑。

### 新增

- **五类分类**：节点带内容类型（文档 RAG / 记忆·经验 / 规则·规范 / 结构化知识 / 代码仓库）、归属层（项目/规范/全局/否证）、验证态（未复核/已复核/存疑/已过期），缺省自动推断。
- **逐层关键词**：写入时纯代码生成 L1（类型）/L2（领域）/L3（主题）关键词层，存于节点 `keywordLayers` 与 `keywords`，面板与工具输出可见。
- **两级检索**：先按层/类型/验证态/标签/关键词预筛，再 BM25 精排；返回可核对信封（`tier1`/`tier2`/`completeness`/`counts`/`note`），无命中时明确说明已扫描全部节点。
- **写入管线**：`devkb_write` 走 `commitNode` —— 内容哈希判重、同层同类型冲突检测并进入 `pending.json` 待复核队列、`onConflict:"override"` 显式覆盖、子代理禁写、错误带修复步骤。
- **事件流**：`.dsh-dev-knowledge/events.jsonl` append-only 哈希链作为单一真值；`devkb_verify` 可校验链完整性。
- **复核**：`devkb_verify(base, node, verdict, by, evidence)` 追加 reviews 并迁移验证态；不带 node 时校验事件链、列出待复核队列。
- **文档入库**：`devkb_ingest`（或面板「导入文档」）把 `.md/.txt/.json/.csv/.html` 或 Office 文档存为 `doc-rag` 节点；原文件存 `assets/` 附件，正文上限 60000 字符，PDF 给出 warning。
- **新工具**：`devkb_search`、`devkb_list`、`devkb_ingest`、`devkb_verify`；连同 `devkb_read`、`devkb_write`、`devkb_create_base`、`devkb_link`、`devkb_unlink`、`devkb_remove_node`、`devkb_select`、`devkb_remove_base`、`devkb_show_images` 共 13 个。
- **新面板能力**：搜索框改为宿主两级检索的富结果（分类/验证态徽章、关键词、命中词、摘录）；工具栏按层/类型/状态/关键词筛选；文档上传按钮；节点编辑器可改 type/layer/state/tags/keywords。
- **新路由**：`search`、`list`、`ingest`、`verify`、`pending`、`getNode`、`review` 等（前缀 `/dsh-dev-knowledge`）。
- **测试**：新增 `test-brain.mjs`（65 用例）与 `test-tools.mjs`（29 断言）；`DESIGNER.md` 记录设计、验证命令与通过标准、已知坏样本。

### 修复

- `lib/brain/write.js` 的 `appendEvents` 误传到工作区根目录，改为数据目录 `<cwd>/.dsh-dev-knowledge/events.jsonl`。
- 判重时排除自身节点（`upsertedNode`），更新节点不再把自己判为重复。
- `write.js` 与 `ingest.js` 的 `contentHashOf` 算法统一为同一 `normalize+JSON` 实现。
- `bm25.js` 支持 `keywordLayers` 字段并计入权重；`taxonomy.js` L2 领域来源改用 `/` 连接，避免文件名与目录名粘连。
- `lib/store.js` 与 `index.js` 忽略 `pending.json`，不把它当作知识库文件。
- `lib/tools.js` 修复 `devkb_write` 复活已移除节点分支的 `picture` TDZ 引用。
- `lib/outline.js` always 注入块对非数组 `base.nodes` 做防御，避免旧库/异常数据导致大纲构建崩溃。
- `lib/routes.js` 的 `readPanelState` 仅在确实读到灵枢记忆（`lingshu.base` 非空）时才挂虚拟库 `ls-lingshu`。
- `scripts/prepublish-check.mjs` 工具名正则从 `knowledge_*` 修正为 `devkb_*`，README/CHANGELOG 工具清单检查真正生效。

### 变更

- 包名、插件 id、标签页 kind、路由前缀与数据目录统一迁移为 `dsh-dev-knowledge` / `dev-knowledge` / `/dsh-dev-knowledge` / `.dsh-dev-knowledge`。
- `package.json` `files[]` 加入 `DESIGNER.md`，`test` 脚本加入 `test-brain.mjs` 与 `test-tools.mjs`。
- `test-cold-session-routes.mjs` 用 `MDCG_STATE_ROOT` 隔离本机灵枢数据，使 `bases` 断言与环境无关。
