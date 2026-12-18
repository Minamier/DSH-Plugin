# DESIGNER.md — dsh-dev-knowledge

> 本插件基于 dsh-knowledge-canvas（MIT, Copyright (c) 2026 NeoHotaru）改造，遵循仓库根 `AGENTS.md` 规范；产品定位与知识库理念见 `KNOWLEDGE.md`。
> 更新日期：2026-12-17

## 功能

给 DeepSeek Harness 的**全局知识库**（插件「中枢苏达」自带、随插件包分发的长期记忆）：所有工作区/会话共享同一份知识数据；**模型靠判断去取，而不是靠相似度**；在「灵枢式记忆大脑」之上保留 knowledge-canvas 的知识画布前端。

### 0. 左侧入口「中枢苏达」与主面板

- 左侧栏入口：`sidebar.panellist` 注册 `id: 'zhongshu-suda'`、`order: 30`、`label: '中枢苏达'`，图标 `LeftIcon` 自绘 SVG，按宿主传入的 `size` 与 `active` 渲染，颜色用 `currentColor` 跟随主题。
- 主面板：`main` 以同一个 `zhongshu-suda` 为 key；`MainPanel` 从根标准 prop `useSessions` 中按宿主 `DocumentTitle` 同款规则（`retainedBy.mainView > 0`，先按 `ids` 顺序）取当前会话，**仅用于给 iframe 附加 `?session=<id>`（日记/会话级开关语义）**；iframe 固定为全屏 `src="/dsh-dev-knowledge/panel"`（无主会话时也渲染同一全局面板，不再显示 `NoSession` 空态，**不回退到别的会话、不依赖工作区**；`NoSession` 仍导出但 `MainPanel` 不再使用）。`Body`/`GuardedBody` 仍保留在 `client.js` 的 `__logic` 导出里供测试与内部复用，但不再直接挂载到 `main` slot。
- **全局知识库**（2026-12-17）：知识数据属于「中枢苏达」插件自身，默认位于插件根 `.dsh-dev-knowledge/`（`lib/home.js` 的 `knowledgeRoot()`；`DSH_DEV_KNOWLEDGE_ROOT` 非空时覆盖根），随插件包分发；首页固定三页「规则 → 方案 → 应用」与固定二层子分类由 `lib/panel-config.json` 控制；`/panel`、`/state`、`/workspaces` 与 `devkb_*` 工具读写同一全局根，界面不随工作区变化；设置页只有一份「全局知识库」视图。架构与路由契约见 `DESIGN.md`「全局知识库架构与数据流（2026-12-17）」。
- 右侧栏「知识库」tab 已移除（`sidebarRightTabs`、`sidebar.right.pane.tab`、`sidebar.right.pane.tab.title`、`definition()`、`ChipTitle()` 均已删除）；单一入口避免两个 `Body` 同时挂载互相覆盖模块级 `assetSession`。
- 视觉：用户选定 Minimalism & Swiss Style（来自 design_recommend / ui-ux-pro-max，不属于 LeapAvid 的 84 套目录；LeapAvid 仅作为视觉手法参考）。面板框架（标题、搜索、筛选、库卡片、画布外框）通过 `ZS_CSS` 做 scoped 样式，颜色只用宿主 `--dsw-alias-*` token 并带 fallback，深浅色自动跟随；节点内部/编辑器/历史视图结构未改。

### 1. 五类分类 + 分层 + 验证态

每个节点带四个结构化元数据（见 `lib/brain/taxonomy.js`）：

| 字段 | 取值 | 中文标签 |
| --- | --- | --- |
| `type` 内容类型 | `doc-rag` / `memory` / `rule` / `structured` / `code` | 文档 RAG / 记忆·经验 / 规则·规范 / 结构化知识 / 代码仓库 |
| `layer` 归属层 | `project` / `standard` / `global` / `rejected` | 项目层 / 规范层 / 全局层 / 否证层 |
| `state` 验证态 | `unverified` / `verified` / `doubted` / `expired` | 未复核 / 已复核 / 存疑 / 已过期 |
| `inject` 注入方式 | `always` / `on-demand` | 常驻注入 / 按需检索 |

`type`/`layer` 省略时由 `normalizeType`/`normalizeLayer` 依标题、正文、标签关键词推断，默认 `memory` + `project`。面板和工具输出都带中文标签。

### 2. 逐层关键词（纯代码生成，不调 LLM）

写入管线为每个节点自动生成 `keywordLayers = { L1, L2, L3, all }`（`lib/brain/taxonomy.js:147 buildKeywordLayers`）：

- **L1 类型层**：单值类型词（`type` 对应的类型名，展开为 `[type]` 一个词；如 `rule` → `rule`）。
- **L2 领域层**：来自 `source`/`sourcePath` 路径首段、`tags[0]`、显式关键词；缺失时为空数组 `[]`，不回退成层名（不把 `project`/`standard` 等元数据词当领域词）。来源用 `/` 拼接，不把文件名和目录名粘成一个词。
- **L3 主题层**：由 `lib/brain/bm25.js:161 extractKeywords` 清洗后的主题词：底层 `cleanKeyword`（L152）/`isMetadataKeyword`（L146）去掉 Markdown/标点碎片（`\p{P}\p{S}` 边缘字符）、单字（长度 < 2）、`type`/`layer` 元数据词（`TYPES`/`LAYERS` 及其中文标签 `TYPE_LABELS`/`LAYER_LABELS`）和停用词；`keywordLayers.all` 合并去重写入 `node.keywords`。

### 3. 两级检索（`lib/brain/search.js`）

1. **第一级 · 软加权预筛**：`tier1Prefilter`（L179）按 `base`/`layer`/`type`/`state`/`tag`/`keyword` 过滤，并对 `title/keywords/meta/body` 做软加权（整段 query 命中 title/keywords/meta 分别 +8/+6/+4；≥2 字 token 命中 title/keywords/meta/body 分别 +3/+2.5/+1.5/+1.5；单字命中 title +1、body +0.25；正文包含整段 query +4），**正文命中同样计入（不再只看标题/关键词）**；候选上限 80，返回 `{candidates, scanned, filtered, matched, ms}`，`matchedTitleOrKeyword` 表示命中语义。默认排除 `layer==='rejected'`（仅 `options.includeRejected===true`、`filters.includeRejected===true` 或 `filters.layer==='rejected'` 时纳入；`resolveIncludeRejected` L165、`matchesFilters` L144 的 rejected 判断在 L146）；`lib/brain/service.js` 的 `gatherDocs` 同步 `includeRejected`。预筛的 `kw` 只取 `usableKeywords([...keywords, ...keywordFlat])`（L192-195），不把 L1 类型词/元数据词当命中。
2. **第二级 · BM25 精排**：`BM25Index`（K1=1.2, B=0.75；中文单字+bigram），字段权重 `title 3/keywords 3/keywordLayers 2/tags 2/aliases 2/body 1`（`lib/brain/bm25.js:72-80 FIELD_WEIGHTS`，已移除 `layer`/`type`，元数据字段不再参与打分）；`documentTokens`（L86）对 `keywords`/`keywordLayers`（`KEYWORD_FIELDS` L83）先 `cleanKeyword` 再切词。
3. **检索去重与短语加分**：`searchDocs`（L295）对命中做短语加分（title 1.6×、keywords/kw 1.25×；中文短语未整体出现且命中 token 全为单字时 ×0.6 降噪，L330/L347；BM25 输入 L317-325 的 keyword 字段已移除 layer/type）；`dedupeRanked`（L438）按 `normalizeForDedup`（L410）标题归一化相等或 `textSimilarity`（L415，Dice bigram，一方≥20 字且被包含视为 1）正文相似度≥0.75 只保留最高分一条；无查询分支（`listDocs` L498）同样去重；`counts`（L373）与 `listDocs` 按同规则排除 `rejected`。
4. **检索关键词清洗（第 2 轮修复）**：`lib/brain/search.js` 新增 `usableKeywords`（L73）与 `flatKeywords`（L90，只取 `keywordLayers` 的 L2/L3 清洗去重，L1 类型词不参与）；`docsOfBases` 的 `keywordFlat`（L116）、`matchesKeyword`（L129，用 `usableKeywords(doc.keywords)`）、`tier1Prefilter` 的 `kw`（L192-195）、`searchDocs` 的 BM25 输入（L320-321 用 `usableKeywords(doc.keywords)`/`usableKeywords(doc.keywordFlat)`）与短语加分（L338-341）、`countsOf`（L276 用 `keywordFlat`）均使用清洗后关键词。**检索不使用 L1 类型词/元数据词**：查询「记忆·经验」「项目层」「规范层」「规则·规范」不会因节点自带的 `type`/`layer` 标签命中（`test-search-quality.mjs` f 段有坏样本反证）。
5. 返回统一信封：`{ok, query, filters, tier1, tier2, total, returned, offset, limit, completeness, items, counts, truncated, note}`；无命中时 `note` 说明已扫描全部节点，截断时 `completeness=false`，不谎报「没有」。
6. `devkb_list` 提供无关键词枚举（`lib/brain/search.js: listDocs`），按 updated/created/title/hits 排序，带 `counts.byLayer/byType/byState`；默认同样排除 `layer==='rejected'`。

### 4. 写入管线（`lib/brain/write.js` + `lib/brain/service.js`）

`commitNode` 是唯一写入口（`lib/brain/service.js: saveNode` → `commitNode`）：

- **判重**：`contentHashOf(title, body)` 与同库已有节点相同 → `action: 'deduped'`，不新增、不落盘。
- **近似重复拦截**：`nearDuplicateOf`（`lib/brain/write.js:86`）在精确 `contentHash` 去重之后、冲突检测之前，对**仅新节点**（`!existing`，且 `onDuplicate`/`onConflict` 均非 `'override'`，L284-290）生效：同 `type`/`layer`、跳过 removed；标题归一化相等且长度≥4 → reason `title`，或 token 集合 Jaccard≥0.85 且双方 token 数≥8 → reason `body`。命中返回 `{action:'near-duplicate', similar, matches:[{id,title,reason}], message}` 且**不落盘**（`service.js:154-157` 提前返回 `{...result, base, created:false}`，不调用 `writeBaseFile`）；显式 `onDuplicate:'override'`（`devkb_write` 工具参数）或 `onConflict:'override'` 放行。
- **冲突检测**：同 `layer` + 同 `type` 下相反断言（否定词/数值/日期差异，`conflictWith`）→ 默认 `action: 'deferred'`，候选写入 `.dsh-dev-knowledge/pending.json`（在 `serialize(pendingPath(cwd))` 内完成读→push→`writePendingFile`，L318-334；pending 项 id 带随机后缀 `'p'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,6)`（L321）防同毫秒重复）；用户确认旧结论作废后传 `onConflict: 'override'` 才覆盖。
- **元数据构建**：`buildNodeMeta`（L191）生成 type/layer/state/tags/aliases/keywords/keywordLayers/inject/writeMode/source/sourcePath/contentHash；其中 `keywords` 只取显式 `keywords`（`normalizeStringList(args?.keywords ?? existing?.keywords, 16)`），**不再把 `keywordLayers` 平铺进 `keywords`**。
- **原子串行写与读改写事务（第 2 轮修复）**：新增 `lib/fsjson.js`：`writeText`（L20）、`writeJson`（L42）、`readJson`（L47）、`serialize`（L61）——写临时文件 `${path}.${pid}.${n}.tmp` 后 rename，遇到 EPERM/EACCES/EBUSY 最多重试 6 次（退避 `10*2**attempt` ms，失败清理 tmp），同 key 任务串行排队。**读—改—写事务按文件路径整体串行（含 pending.json）**：`lib/store.js:153` 新增底层 `writeBaseFile(path, base)`（只负责落盘，不加锁）；`saveBase`（L166）保留 `serialize(path, () => writeBaseFile(...))` 包装；`renameBase`（L65，serialize L70）与 `removeBase`（L89，serialize L91）读改写整体 `serialize`；`lib/brain/service.js:110 saveNode` 的 loadBase→upsertNode→commitNode→writeBaseFile 整体在 `serialize(path)` 内（L118），`reviewNode`（L236）在 `serialize(path)` 内（L250）；`lib/tools.js` 的 `devkb_link`（serialize L574）、`devkb_unlink`（L622）、`devkb_remove_node`（L654）都整段 `serialize(path)` 并调用 `writeBaseFile`（L585/591/625/657）；`lib/brain/write.js:158 pendingPath`、L169 `writePendingFile`（底层、不加锁）、L174 `writePending` 保留 `serialize` 包装（L175）。`devkb_select` 同样在 `serialize` 内读改写 `selection.json`（保留 order/inject/live/diary 等任意其它字段）。因 `writeBaseFile`/`writePendingFile` 不加锁，事务内只调用底层函数，避免同 key 嵌套死锁（write.js L316 注释）。
- **事件流单一真值**：每次写入追加到 `events.jsonl`（append-only 哈希链，`prev`/`hash`），节点 JSON 是投影。`appendEvents` 写到全局数据目录 `<插件根>/.dsh-dev-knowledge/events.jsonl`（默认插件根；测试用 `DSH_DEV_KNOWLEDGE_ROOT` 隔离）。
- **子代理隔离**：`isSubagentExec(exec)` 为真（delegationDepth>0）时拒绝写库，避免调研/RAG 污染。
- **错误可修复**：`withFixSteps` 让拒绝/异常带修复步骤；`by`/`session_name` 是结构化事实，不接受空声明。
- 复核：`reviewNode`（`lib/brain/service.js:236`，整体在 `serialize(path)` 内 L250）追加 `reviews: [{by, verdict, state, at, hash, evidence}]`、更新 `state`，并追加 `review` 事件。

### 5. 文档入库（`lib/brain/ingest.js` + `service.js: ingestDocument`）

- 一个文档对应一个节点（不分块），`type: doc-rag`。
- 支持 `.md/.txt/.json/.csv/.html` 文本，`.docx/.xlsx/.pptx` 经 `lib/office.js` 提取，PDF 不解析并返回 warning，图片仅作为附件登记。
- 原文件按 sha256 存到全局数据目录 `.dsh-dev-knowledge/assets/<前16位><ext>`，正文中引用（文本为 `附件：assets/...`，图片为 `![](...)`），正文超 `MAX_BODY_CHARS=60000` 截断，完整原文在附件里；上传上限 8 MB。`path` 是**来源路径**，相对当前会话工作区解析（`sessionWorkspace(exec)`：优先 `workingDirectory.get(session)`，回退 `header.cwd`，无会话/无 cwd 时回退 `process.cwd()`），并校验解析结果仍在来源根内且是文件；只读取来源字节，节点与附件落全局根（越界会被拒绝）。
- 入库走完整写入管线（分类、L1/L2/L3 关键词、判重、冲突、事件日志）。

### 6. 工具面（`lib/tools.js`，13 个工具）

工具统一读写全局根（`cwdOf()` 返回 `knowledgeRoot()`），不再随会话工作区变化；`devkb_ingest` 的 `path` 与图片路径仍按会话工作区解析并做越界校验。工具 schema 与返回格式保持兼容。

| 工具 | 作用 |
| --- | --- |
| `devkb_read` | 读库/节点；不给 `base` 列出所有库；可读指定附件 |
| `devkb_search` | 两级检索（`query`/`base`/`layer`/`type`/`state`/`tag`/`keyword`/`limit`/`offset`/`include_body`） |
| `devkb_list` | 无关键词枚举，按层/类型/状态/标签/关键词筛选 + 排序 |
| `devkb_create_base` | 建库并自带根节点，写入全局库后对所有工作区/会话可用 |
| `devkb_write` | 写/改节点，走 `commitNode` 管线；支持 `type/layer/state/tags/aliases/keywords/inject/onConflict/onDuplicate`，返回分类摘要 |
| `devkb_ingest` | 把当前会话工作区内的文件（`path`，相对会话工作区解析并校验越界）或文本（`text`）导入为全局库的 doc-rag 节点 |
| `devkb_verify` | 复核节点（verified/doubted/expired，需 `by`）；不带 `node` 时校验事件链并列出待复核队列 |
| `devkb_link` / `devkb_unlink` | 连/断关联线，注释必填；读改写整体在 `serialize(path)` 内（`lib/tools.js:574/622`） |
| `devkb_remove_node` | 标记移除（可还原）；读改写整体在 `serialize(path)` 内（`lib/tools.js:654`） |
| `devkb_select` / `devkb_remove_base` | 默认/会话开关 / 标记移除库 |
| `devkb_show_images` | 把节点图片交给模型 |

### 7. 路由（`lib/routes.js`，前缀 `/dsh-dev-knowledge`）

前缀路由由宿主以 `auth: 'required'` 注册（DSH 0.3 的 WebRoute 默认鉴权为 required，显式声明并纳入回归测试，未登录请求返回 401）。所有读写都指向全局根（`knowledgeRoot()`），请求中的 `workspace`/`session` 不再决定数据目录；`session` 只保留日记与会话级开关语义：

- `GET /panel`（可选 `?session=<id>`）：返回注入全局知识库数据的 HTML（`no-store`）；有/无/未知 `session` 都返回同一全局三卡页面（旧「缺 session 返回 400」已移除）。
- `GET /state`（可选 `?session=<id>`）：返回 `{ok, bases, enabled, live, attachmentMode, inject, lingshu?}`，按全局根读取；`session` 只影响会话级选择/日记。`readPanelState` 只在真的读到灵枢记忆（`lingshu.base` 非空）时才挂虚拟只读库 `ls-lingshu`。
- `GET /workspaces`：返回单一全局条目 `{global: true, scope: 'global', sessionId, name: '全局知识库', cwd, dataDir, bases: 非日记库, enabled, live, attachmentMode}`，保留旧字段兼容；`dataDir` 为全局根。
- `GET /asset?path=assets/<16 位 hex>.<ext>`：从全局根 `.dsh-dev-knowledge/assets/` 读取附件（白名单路径）。
- `GET /ingestState`：返回在途会话 `active` 和各会话的 `sessions`（含 `color/phase/lastIngestedAt`）。无参数时仅供进度轮询，不读历史会话，颜色不保证实时。需要检查新对话时传 `?session=<id>`，读取返回的目标 `state`（见 8.1）。
- `GET /ingestModel` / `PUT|POST /ingestModel`：读取/保存「知识库 Agent 模型」`{provider, model, reasoningEffort}`（存 `.dsh-dev-knowledge/session-ingest-model.json`，读时附宿主可用模型列表；列表优先取 `modelController.catalog()`，回退 `llm.listProviders()`/`listModels()`，真实宿主实测返回 32 个模型，见 8.1 与末尾 2026-12-17 task-22 记录）。
- `PUT|POST /ingestRun`（`{session}`）：异步触发某会话入库并立即返回 `{started, reused}`；结果/失败进状态文件，之后用 `GET /ingestState` 查。
- `PUT/POST /<action>`：要求 JSON `content-type`；动作全集：`selection`、`live`、`attachmentMode`、`search`、`list`、`ingest`、`verify`、`assetBytes`、`putAsset`、`createNode`、`createCategory`、`purgeNode`、`removeNode`、`diary`、`diary-get`、`diaryreplies`、`diaryreply`、`revert`、`activity`、`parent`、`width`、`shape`、`collapse`、`color`、`order`、`nodeInject`、`inject`、`name`、`layout`、`rename`、`remove`、`linkNote`、`changes`、`ingestRun`、`ingestModel`、`setWorkspaceVisibility`、`setWorkspaceGit`、`syncNow`。注意没有 `/diary-reply` 路径：读回复用动作 `diaryreplies`，写回复用 `diaryreply`（要求会话属于当前请求，拒绝携带 `workspace` 字段）。`pending`/`getNode`/`review` 不是 HTTP 动作名；动作清单以 `check/check-actions.mjs` 与 `lib/routes.js` 实际分支为准（见 `DESIGN.md` 契约表）。新增只读 `GET syncStatus?workspace=<cwd>` 返回该工作区的 `{ scope, status }`（工作区同步状态）。

### 7.1 最底层入库规则、任意层级新建与工作区同步（2026-12-17）

**最底层入库规则（`lib/store.js`、`lib/brain/service.js`）**

- `isBottomCategory(base, node)`（`lib/store.js:345`）判定最底层分类：没有分类子节点的分类节点即为最底层。`isBottomParent(base, parentId)` 判定可挂知识的最底层父级（`lib/store.js:362`，最底层分类或其下的知识节点）。
- `createNode(base, { title, body, parent, by, autoParent=true })`（`lib/store.js:443`）：知识节点只能挂到最底层。`parent` 已是可挂的最底层父级时直接挂入；`parent` 指向顶层/非最底层目录或留空时，默认 `autoParent:true` 会自动归到最底层分类（`ensureBottomCategory`：沿分类往下找到最底层；库内没有任何分类时自动新建一个分类节点，标题取知识标题前 24 字或「未分类」，返回 `autoCategory`）；`autoParent:false` 时非法 parent 直接抛错（路由层返回 400），绝不把知识放到顶层或与二级目录同级。
- 服务层 `createNode(cwd, options)`（`lib/brain/service.js:228`）= `saveNode({ ...options, kind:'knowledge', autoParent: options.autoParent === false ? false : true })`，返回 `saveNode` 结果并追加 `{ category, autoCategory }`（`category` 为最终挂载的分类节点）。
- 服务层 `createCategory(cwd, options)`（`lib/brain/service.js:182`）→ 返回 `{ action:'added', node, base, created:true, meta:null }`（`createCategoryInBase` 即 `lib/store.js:424` 的 `createCategory(base, { title, body, parent, by })`）。`parent` 为空/null 表示顶层分类，指向已有节点时挂在其下，**首页、类目页、子分类页、最底层都可以创建自己的分类**；分类节点保持 `kind:'category'`，不经过知识节点的元数据/判重/冲突管线，事件流 `actor` 取 `eventBy` 或 `by`。

**工作区作用域与公有/私有（`lib/workspace-scope.js`、`lib/store.js`）**

- `resolveScope(settings, cwd)`（`lib/workspace-scope.js:224`）返回 `{ cwd, key, visibility:'public'|'private', isPublic, syncable, reason, dataDir, git:{ enabled, url, branch, remote, status, updatedAt } }`。**默认私有**（无配置或字段缺失回退 `visibility:'private'`，`normalizeWorkspace` `lib/store.js:485`）；`reason` 取 `null | 'private' | 'git-disabled' | 'no-remote' | 'c-drive-forbidden' | 'invalid-workspace'`；`syncable = 公有 + git.enabled !== false + 有非空 url + 路径合法`。`assertWorkspacePath(cwd)` 拒绝 C 盘工作区路径（`C_DRIVE_FORBIDDEN`）。
- **两层可见性（2026-12-17 返工）**：逐知识点可见性由节点自身 `node.visibility` 决定（缺省 `private`，`lib/store.js:147-149` 规范化；`setNodeVisibility(cwd, baseId, nodeId, visibility)` `lib/store.js:597` 只改该节点；`lib/routes.js:953` action `setNodeVisibility` 校验 `public`/`private` 否则 400）；工作区级 `visibility` 只作为 git 同步开关（`setWorkspaceVisibility`），私有工作区永不上传。`lib/panel.js` 的节点作用域只看节点显式 visibility，不继承工作区或 base。前端标签：`demo.html` 的 `visTagHTML` 生成 `is-public`（绿线框）/`is-private`（红线框），`toggleNodeVis` 点击切换并 `kbRequest('setNodeVisibility', …)`。
- 配置写回 `<知识根>/.dsh-dev-knowledge/workspaces.json`：`{ version:1, workspaces:{ [cwd]:{ visibility, syncable, git:{ enabled, url, branch, remote, status, updatedAt } } } }`。`setWorkspaceVisibility(root, cwd, visibility, git?)`（`lib/store.js:534`）切为 `private` 时立即清空 `git.url`、`git.enabled=false`、`syncable=false`（私有内容绝不能被上传）；`setWorkspaceGit(root, cwd, git, visibility?)`（`lib/store.js:556`）拒绝指向 C 盘仓库地址，非公有模式下强制回 `private` 并清空 url/enabled；`isWorkspaceSyncable(settings, cwd)`（`lib/store.js:581`）私有永远 false。

**同步引擎与生命周期（`lib/git-sync.js`、`index.js`、`lib/routes.js`）**

- `createGitSync({ root, exec, ... })`（`lib/git-sync.js`）提供 `sync/pull/push/notifyWrite/startInterval/stopInterval/stop/configure/setVisibility/status/listStatus/checkGit`。状态写回 `workspaces.json` 的 `workspaces[key].git`（`enabled`/`url`/`branch`/`remote`/`updatedAt`，运行态 `status` 另存）；错误统一归一化为 `{ code, message }`，含 `NO_GIT`、`C_DRIVE_FORBIDDEN`、`PRIVATE_WORKSPACE`（`lib/git-sync.js:56`）。私有工作区 `configure` 直接抛 `PRIVATE_WORKSPACE`（`:619`），`sync` 对私有返回 `{ ok:false, code:'PRIVATE_WORKSPACE', message:'this workspace is private; private knowledge is never uploaded to git' }`（`:203`）；切私有由 `setVisibility`（`:634`）封装 `store.setWorkspaceVisibility` 并清空仓库。
- **层级迁移（`lib/migrate.js`）**：目标层级 一级分类(base) → 二级分类目录卡（`parent == null` 的分类节点）→ 知识点。`HIERARCHY_MIGRATION`（`lib/migrate.js:21-60`）按库配置迁移规则（apps `default:'a-plugin'`、n1→a-plugin；rules `default:'r-project'`，按标题关键词分流 r-project / r-collab；solutions `default:'s-method'`，n1/n2/n3/n23→s-tools、n24→s-method）；`migrateBase(base, baseId)`（`:136`）把直挂顶层知识点迁入二级分类、嵌套知识点上提，幂等不新增节点不改顺序；`migrateHierarchy(rootOrCwd)`（`:212`）在 `index.js:122` 启动时自动调用（失败只记日志）。二级分类卡题目数取 `kids.length`（`demo.html` `subCardHTML`），即其下知识点数。
- 冲突策略：默认 `manual` 保留本地文件；`ours`/`theirs` 可解冲突（同步参数透传）；数据目录 `.gitignore` 白名单兜底阻止私有内容入库；`notifyWrite` 防抖（`pending` 标记）触发写后同步，`startInterval`/`stopInterval` 管定时同步。
- `index.js` 的 effect `dev-knowledge: git sync lifecycle`：启动时对 `listWorkspaces` 中 `isPublic && syncable` 的工作区 `startInterval`，dispose 时 `stopInterval` 并 `engine.stop()`。
- `lib/routes.js`：`GET syncStatus?workspace=`（`scope` + `status`）；`setWorkspaceVisibility { workspace, visibility }`（切私有后 `stopInterval`）；`setWorkspaceGit { workspace, url, branch, remote, enabled }`（空 url = 清空并 `enabled:false`；当前为私有时先自动切公有再配置，成功后若 `isPublic && syncable` 则 `startInterval`）；`syncNow { workspace, message, pull, push }`（业务失败仍返回 HTTP 200 `{ ok:false, error }`）；`createNode`/`createCategory` 等写操作成功后调 `notifyWorkspaceWrite(cwd)`（私有/未配置时 no-op）。路由中 `workspace` 缺省回退 `knowledgeRoot()`，并经 `assertWorkspacePath` 校验。

### 8.1 会话入库（`lib/session-ingest/*`）

- **入口与三色圆点**：侧栏会话右键菜单项「入库到中枢」（`client.js` 的 `SessionIngestMenu`，7242–7410 行，注册于 slot `sidebar.workspaces.session.menu.item`，`data-kb-ingest-color`、`data-kb-ingest-status`）。三色语义不变：`red` 从未入库、`green` 已入库且无新对话、`yellow` 入库后有新对话（`lib/session-ingest/status.js` 的 `statusOf`/`colorOf`/`sessionColor`；游标对齐 `{seq,time}`，读不到游标不误判黄）；**`loading`/`error`/`none` 不是三色，用空心点表示、不占 red 语义**（`INGEST_HOLLOW`，`client.js:7244`：loading 灰 `#8a8f98`、error 红褐 `#b03a2e`、none 灰 `#8a8f98`；`color` 推导在 7312–7318 行：有 `sid` 但未拿到状态为 `loading`、读取失败为 `error`、无 sid 为 `none`，绝不把未知/失败伪装成 `red`）。菜单项内**内联显示状态文案**（`data-kb-ingest-status-text`，7390–7396 行；`statusText` 7347–7355 行）：无 sid「拿不到会话 id，无法入库」、读取中「读取中…」、读取失败「读取失败：<原因>」、入库中「入库中…」、提交中「提交中…」、提交失败「入库失败：<原因>」、三色状态「已入库」/「有新对话，可更新」/「未入库」；`title`（`reason` 7338–7346 行）同步给出更完整的提示。**读取中/读取失败禁点**（`disabled = !sid || busy || active || color === 'loading' || color === 'error'`，7367 行；`run` 入口 7321 行同样拦截），未入库（red）与有新对话（yellow）可点。点击调 `ingestRun` 启动（成功后先校验已挂载且仍是同一会话再复位 `busy` 并关闭菜单，7325–7334 行）；打开时拉一次并每 1.5s 轮询 `GET ingestState?session=<id>`（7295 行），**`refresh` 做 in-flight 去重**（`inflightRef`，7258/7273–7285 行：上一次未完成不再发新请求），**卸载保护** `mountedRef`（7257/7277/7281/7288–7296 行，卸载或切换会话后丢弃迟到响应）；`sid` 为空时不建定时器（7294 行）。
- **进度列表（`lib/session-ingest/routes.js`）**：进度球空闲时也会轮询，不能逐条或并发解压历史会话。`ingestState` 读一次状态快照，未入库为 `red`，已入库优先显示最近的菜单颜色，没有缓存则为 `green`。`colorCache` 只保存颜色和时间，保留 5 秒、最多 256 条；键包含工作目录、会话 ID、`lastIngestedAt` 和 `lastCursor`，重新入库后不沿用旧游标的颜色。
- **菜单实时判定**：`targetColor` 只检查指定且已入库的会话。同一键的并发请求共享在途查询，结束即清除，下次重新计算。优先通过 `listEvents` 获取事件元数据、排除 `session` 头并计算游标，避免额外读取标题和生成对话文本；宿主内部仍可能解压此会话。没有该接口时回退到旧读取器；读不到游标时沿用已入库的 `green`。未知会话直接返回 `red`，不读宿主。
- **进度球**：主面板右上角 `IngestBall`（`client.js`），同样 1.5s 拉 `GET ingestState`，取 `active/sessions`，按 `PHASES` 显示阶段文案与进度（`INGEST_PHASE_TEXT`/`INGEST_PROGRESS`，`role="status"`，`aria-label="入库进度：<阶段>（N 个会话）"`），空闲不渲染；叠加在主面板外壳上，不改动 `/panel` iframe 与 `demo.html`。
- **设置页模型选择**：已迁移到面板「知识库设置」页的「知识库 Agent 模型」板块（见下条「设置页迁移」）；`settings.section` 的知识库区块已移除，`KnowledgeSettings` 只保留为未注册的旧实现/测试导出。旧实现内「知识库 Agent 模型」下拉（`aria-label` 同名），选项来自 `GET ingestModel` 注入的宿主模型列表（优先 `modelController.catalog()`，回退 `llm.listProviders()`/`listModels()`，真实宿主实测 32 个模型）；切换写 `ingestModel` `{provider, model}`；空 provider/model 表示使用宿主默认模型；说明文案「入库到中枢时，知识库 Agent 用这个模型提炼会话。」（2026-12-17 返工：宿主设置页的知识库设置区块已移除，`KnowledgeSettings` 不再注册到 `settings.section`；模型选择器已迁到面板「知识库设置」页，`client.js` 的 `settings.section` 区块保留为空/不再注册。）
- **模块**：`lib/session-ingest/session-reader.js`（读会话事件/快照、`extractMessages` 默认过滤 tool/system 并按 id 去重、`cursorOf`/`hasNewEvents`/`createHostReader`）、`refine.js`（`buildRefinePrompt` 超长保留尾部并标注截断、`parseJsonLoose`/`normalizeCandidates` 只保留 `rules/solutions/apps` 且归一中英文大类、子分类白名单、`refineSession` 失败自动重试并校验候选全部被过滤视为失败）、`write.js`（候选写进三类库完整写入管线：`resolveBaseId`/`resolveParent`/`writeCandidates`，判重 deduped、冲突 deferred、近似重复 `near-duplicate`（第 2 轮修复：`counts` 新增 `nearDuplicate` 字段 L202、`action==='near-duplicate'` 计入 L230、未知 action 计入 `error` L231，保证 `counts` 各项之和恒等于 `total`）、目标库缺失自动建库或记错）、`status.js`（状态与 `runIngest` 进程内按 sessionId 去重/失败可重试）、`model-config.js`（模型配置读写与原子写）、`routes.js`（`ingestState`/`ingestRun`/`ingestModelGet`/`ingestModelSet`/`resolveCallModel`/`listIngestModels`，含 `ctxProperty`/`serviceOf` 安全读与 `readModelCatalog`/`catalogEntries`）。
- **状态文件读取与缓存策略**：`lib/session-ingest/status.js` 的 `readStatus(cwd)`（76–91 行）读状态文件时，对非 `ENOENT` 错误（`EPERM`/`EACCES`/`EBUSY`/`EMFILE` 等）或 JSON 解析失败做短退避重试，`READ_RETRY_DELAYS_MS = [15, 40]`（58 行）即 2 次退避、共 3 次尝试；仍失败则回退进程内 last-known-good 缓存 `lastKnownGood`（56 行，按 `statusPath(cwd)` 为键，`rememberStatus(path,status)` 在 60–62 行写入），无缓存才返回 `emptyStatus()` 空结构，且失败不污染缓存。文件不存在（`ENOENT`）视为无记录，直接返回空结构且不改动缓存（84 行）。所有写路径同步缓存：`writeStatus`（123–131 行）、`setSessionStatus`（143–159 行）、`removeSessionStatus`（161–173 行）写盘后都调用 `rememberStatus`，所以移除会话后缓存不会让它「复活」为 green。`clearStatusCache(cwd?)`（65–68 行）清理指定 cwd 或全部缓存（测试/运维用）。`ingestState` 将本次请求的快照传给目标会话的 `sessionColor`；其它会话只按上述进度列表规则取色。`sessionColor(cwd, sessionId, options)`（`status.js` 468–498 行）在传入 `options.status`（整份内存快照）时直接使用该快照、不再读盘（469–471 行）。回归用例见 `test/test-session-ingest.mjs`（写坏状态文件回退缓存 / 恢复有效 JSON 优先于缓存 / 清缓存坏样本为空结构 / `options.status` 快照 / 并发 `setPhase` 期间 `ingestState` 仍为 green 或 yellow）。
- **宿主 llm 服务流式调用与模型目录（task-22 修复）**：`lib/session-ingest/routes.js` 通过 `serviceOf(ctx, 'llm')`（先 `ctx.get('llm')`，安全回退直接属性读取）调 `llm.stream({provider, model, reasoningEffort?, system, messages, maxTokens})`（AsyncIterable）完成提炼。模型列表（`listIngestModels`）优先读宿主原生路由目录 `modelController.catalog()`（`catalogEntries` 把 `groups[].models[]` 展开为 `{provider: group.id, model: model.id, label}`，宿主原生 provider 可能不在 `llm.listProviders()` 中可见），回退 `llm.listProviders()`/`llm.listModels(providerId)`，再回退 `models`/`modelGateway` 服务；`resolveHostCallModel` 同样先看 catalog。真实宿主的 Cordis 反射代理在直接读取未 inject 属性时会抛 `cannot get property "<name>" without inject`，因此 `ctxProperty(ctx, name)`/`serviceOf(ctx, name)` 用 try/catch 吞掉异常按缺失处理（回归见 `test/test-session-ingest.mjs` 的 Cordis 代理 ctx 与 `catalogCtx` 断言）。配置读写、解析失败与重试均走测试覆盖的可读错误。
- **文件**：状态 `<cwd|knowledgeRoot()>/.dsh-dev-knowledge/session-ingest-status.json`（顶层故意不含 id，避免被当成知识库；读取策略见上条）；模型 `<cwd|knowledgeRoot()>/.dsh-dev-knowledge/session-ingest-model.json`（`{provider, model, reasoningEffort}`，损坏读回默认值不抛错）。

### 8. 前端（`client.js`）

**入口与会话**

- **左侧入口**：`sidebar.panellist`（`id: 'zhongshu-suda'`、`label: '中枢苏达'`）+ `main`（同 key）。`MainPanel` 用 `useSessions` 取当前主会话只为 iframe 附加可选 `?session=<id>`；**没有会话也渲染 `/dsh-dev-knowledge/panel` 全局 iframe**，不再有 `NoSession` 空态，也不依赖工作区。右侧栏 tab 已删除。下方「列表页 / 详情页」描述的是 `client.js` 内置 `Body` 的富交互实现（当前仅通过 `__logic` 导出与测试使用）；slot 实际展示的是宿主 `/panel` 注入的全局面板页（首页固定三张类目卡 规则/方案/应用 + 阅读/画布视图）。两者读写同一份全局 `.dsh-dev-knowledge` 数据，节点写入由宿主路由或 `devkb_*` 工具完成。

**设置页（全局知识库，`KnowledgeSettings`）**

- 读取 `/workspaces` 的单一全局条目（兼容旧宿主多条目形状：优先 `global`/`scope === 'global'` 条目，否则取名称含 `dsh-dev-knowledge` 的条目或首项），显示「全局知识库」标题及副标题、**全局数据目录**（`dataDir`）、附件读取方式（按需/必须）、记录调用过程开关（`live`）、各库默认开关（`selection`，`scope: 'workspace'` 作为旧字段名表示全局默认）与注入方式（默认按需/默认全文，`inject`）。不再按工作区列出多份知识库。写入 `attachmentMode` / `live` / `selection` / `inject`；为兼容尚未重启的旧宿主仍附 `workspace`/`session` 字段，新宿主忽略。
- **设置页迁移（2026-12-17 返工）**：宿主设置页的知识库区块已移除（`client.js` 不再注册 `settings.section` 的知识库设置；`KnowledgeSettings` 仅保留为未注册的旧实现/测试导出）。全部设置集中在中枢苏达面板「知识库设置」页（`demo.html` `renderSettings`，`#settings` 路由），七个板块：注入方式（`#inject-seg`：按需检索 / 全文注入）、自动注入的库（`data-enabled-base` 给模型看的库开关，只读投影不占开关）、附件读取方式（`#attachment-seg`：按需读取 / 必须读取，写 `attachmentMode`）、知识库 Agent 模型（`#setting-model-provider` / `#setting-model-model` 下拉/输入，`aria-label`「模型 provider」「模型 model」，选项来自 `GET ingestModel` 注入的宿主模型列表，保存写 `ingestModel` {provider, model}，空 = 宿主默认模型）、记录调用过程（`data-setting-live` 开关，写 `live`，开启后工具调用开始时也写一行 `activity.log`）、数据与存储（`.dsh-dev-knowledge/` 目录、复制路径、当前规模）、工作区与同步（可见范围私有/公有、仓库地址、分支、保存仓库配置 `setWorkspaceGit`、立即同步 `syncNow`、同步状态）；私有状态下禁用仓库输入/保存/同步并提示「私有工作区：知识只保存在本地，永不上传」。
- **工作区行胶囊开关（2026-12-17 返工，`client.js`）**：`installWorkspaceVisibilityPills` 在左侧每个工作区行右侧「...」左边注入胶囊开关（`data-kb-ws-pill`，`installWorkspaceVisibilityPills` 注册于 `ctx.effect`）；默认滑块在左、红底「私有」，点击后滑块滑到右、绿底「公有」（`.kb-ws-pill.private/.public`、`.kb-ws-knob` 位移）；切换 `fetch PUT /setWorkspaceVisibility { workspace, visibility }`，按工作区持久化并回显当前状态。

**主面板 iframe 桥与可见范围（2026-12-17）**

- `demo.html`（`/panel` iframe 内）：首页、类目页、子分类页、最底层都有「新建分类」「新建知识」入口；首页不再有单独的「新建知识库」按钮（知识库即分类）。新建弹窗可选父级（含「＋新建分类…」）、显示「新知识只能落在最底层分类」的自动归底提示；公有/私有改为逐知识点标签（`visTagHTML`，绿/红线框，点击切换 `setNodeVisibility`），首页与类目页不再有公有/私有筛选；「知识库设置」页分七个板块：注入方式、自动注入的库、附件读取方式（按需 / 必须）、知识库 Agent 模型（宿主模型下拉，`ingestModel`）、记录调用过程（`live` 开关）、数据与存储、工作区与同步。
- `client.js` 的 `MainPanel` 通过 iframe `postMessage` 桥（白名单 `KB_BRIDGE_ACTIONS`：`createCategory`/`createNode`/`setNodeVisibility`/`setWorkspaceVisibility`/`setWorkspaceGit`/`syncNow` 等 → `PUT /dsh-dev-knowledge/<action>`）转发面板写请求，其余消息忽略。

**列表页（图书馆式）** —— 详见 `DESIGN.md`

- 页头：眉标「知识库」、大标题「中枢苏达」、一句说明；右侧操作按钮（全部已读 / 看未读 / 撤销改动 / 刷新）与活动状态小圆点。
- 工具条：搜索框（走宿主 `search` 两级检索）、上传文档（`ingest`）。
- 筛选 chip 行：层 / 分类 / 验证态 / 库 / 关键词（`data-kb-filters`）；元信息行右侧是「开关作用于 默认/仅本会话」，日记开关（只对本会话）在元信息行左侧。
- 库卡片网格（`[data-kb-group]`、`[data-kb-card]`）：16:10 封面（标题 + 最多 3 行正文摘要）、标题、节点数/更新时间、3 行摘要、标签、待读计数；长按 300ms 拖动排序（写 `order`），右键或 ⋯ 打开重命名/删除（删除走确认行），卡片标题与「打开 →」进入详情。
- 搜索/筛选生效时主体换成结果列表（标题、库/类型/层/状态、关键词、摘录）；点结果清空检索并进入详情、定位到该节点。

**详情页**

- 返回 → 标题 + 元信息 + 「给模型看」开关 + 阅读/画布分段。
- 阅读视图：左列节点目录（248px，层级缩进、添加节点 `+`、待读点），右列文章（最大 72ch）；文章头有编辑、送进对话（附件优先，失败回退文字）、修改历史、标记已读、废弃/彻底删除。编辑保存即写 `changes`。
- 画布视图：原来的节点图（Tree/NodeBox/NodeEditor）原样可用 —— 拖拽、连线、长按、右键菜单、缩进排版、宽度/排版控件、全屏；默认 100%，不再自动缩放到不可读；说明句收在底部一行。
- 日记库（`diary-*`）仍由 `DiaryOrTree` 给出日记本/画布切换；`DiaryBook` 与回复能力不变。

**其它**

- 历史视图 `HistoryView` 仍作为绝对定位层盖在面板上；节点编辑器的 `type/layer/state/tags/aliases/keywords` 能力不变。
- `ZS_CSS` 为全局面板样式，只用宿主 `--dsw-alias-*`/主题 token，明暗自动跟随；仅作用于 `.zs-*` 与 `[data-kb-*]`。
- 旧 knowledge-canvas 风格的灰底行卡片、左侧彩色竖条、小药丸/小字堆叠不再使用。

### 9. 保留既有能力

分层注入预算：整库 `inject:'full'` 且全文总长超过 `INJECT_LIMIT = 24000`（`lib/outline.js:166`）时，改为按节点 DFS 顺序装填（`renderOutline` L351-358 调用 `renderMixedBase(base,'full',{}, {overBudget: whole.length})`，`renderMixedBase` L270）：`used + fullText.length <= 24000`（L307，`used` 只累计已装填节点的全文）的节点给全文，放不下的节点降级为摘要并带 `（全文额度不足，本节点暂按需读取）`，库头 `overBudget` 说明行（L288-289）提示整库超预算；不再整库回退摘要（旧「临时按摘要给…拆成几个库」提示取消）；`whole.length <= 24000` 仍整库全文（L351），always 3000 额度（L444）与节点 `nodeInject` 覆写逻辑不变。**rejected 默认从检索与注入两侧排除（第 2 轮修复）**：`flattenBase`（L175，跳过 rejected L190）、`renderMixedBase`（L270，`excluded` 集合 L273、跳过 rejected 子节点提升 L296-299、links 过滤 excluded L324）、`renderOutline`（L329，`excluded` L372、跳过 rejected 子节点提升 L378、父节点缺失的 rejected 仍下探 L410-414、父节点缺失列表跳过 excluded L418、`liveLinks` 过滤 L424）、always 常驻块（L440-442 过滤 removed 与 rejected）都跳过 `layer==='rejected'` 节点（子节点提升、被排除节点不输出标题/正文/id）；`freshnessOf`（L225）对 `base.nodes` 加 `Array.isArray` 防御（L228）且不计 rejected（L229）。回归见 `test/test-inject-budget.mjs` 场景 6（L90-158）。原有能力：

全局知识库（插件根一份数据、所有工作区/会话共享，内置规则/方案/应用类目与教程随包分发）、知识画布（父子/关联线/四种布局/尺寸）、折叠与查找、分层注入（全文/按需 + 节点覆写）、改动审核、会话日记与回复（AES-256-GCM 密文）、附件（按需/必须读取）、灵枢只读投影、侧栏面板与单一全局设置页。

### 10. 明确不做

不是聊天记录；不同步云端；不做向量检索（检索只有关键词分层预筛 + BM25 倒排）；跨会话精华自动汇总/归档属于后续规划，当前未实现；旧工作区的 `.dsh-dev-knowledge` 不会自动迁移到全局根；日记加密只防顺手看见；不替用户写人设。

### 11. DSH 0.3 适配（2026-12-16，验证于 0.3.0-rc.2）

- **会话工作区解析**：`lib/session.js` 新增 `sessionWorkspace(subject, ctx)`：优先 `ctx.get('workingDirectory')?.get(session)`（服务不存在、抛错或返回空串时回退），再回退 `session.header.cwd`。2026-12-17 全局化后，它只用于 `devkb_ingest`/图片的来源路径解析（`lib/tools.js` 的 `sourceRootOf(exec)`，缺失时回退 `process.cwd()`）；`index.js` 的 warmer 与 `systemPrompt` provider 改用全局 `knowledgeRoot()`；工具读写 `cwdOf()`、路由 `/panel` `/state` `/workspaces` `/asset`/写入与 `listWorkspaces` 全部使用全局根，不再按会话工作区切换数据目录。旧宿主没有 `workingDirectory` 服务或测试使用极简 ctx 时行为与 0.2 相同（来源路径回退 `header.cwd`）。
- **工具注册生命周期**：`index.js` 的 13 个 `ctx.tools.register` 改为 `ctx.effect(() => ctx.tools.register({...}), 'dev-knowledge: tool <name>')`，插件卸载/重载时随 effect 释放。
- **post-execute 参数**：`tools/post-execute` 监听改为 `describeArgs([exec?.name, exec?.arguments])`；0.2 的 `describeArgs([exec])` 在 0.3 下取不到工具名，已移除并有回归守卫。
- **路由鉴权**：`webServer.register` 的 `/dsh-dev-knowledge` 前缀路由显式写明 `auth: 'required'`。
- **SessionStore**：0.3 的 `ctx.sessions` 是 SessionStore，只有 `get(id)` / `list()`，没有 `create/resume/fork`；插件只使用 `get` 与 `list`。
- **客户端 changes 流**：0.3 帧序列为 `{kind:'ready'}` 后 `{kind:'change', change:{absolutePath, version|absent:true}}`；`client.js` 同时接受 `change` 与旧 `changed`，忽略 `ready` 与未知帧；250ms 合并后 `setTick`；目录 watch 不按 `version` 去重（同一版本也要刷新目录列表）。
- **`$stream` 监督重连**：优先 `remote.$stream({ name, open, ended })`（`open` 返回 `changes()` 流，`ended()` 给错误），`$stream` 不可用或同步抛错时回退直接迭代 `REMOTE.workspaceFiles.changes(sessionId, DIR, signal)`。
- **unwrap**：显式处理 `RemoteResult` 的 `ok:false` 并抛出 `result.error`（保留旧格式兼容），避免失败结果被当成功值渲染。
- **slots / 标准 prop**：`sidebar.panellist(list)`、`main(keyed)`、`settings.section(list)` 仍存在；`useSessions` 是 `SnapshotSelectorHook<SessionListState>`；`workspaceFiles` 的 `list/read/changes` 签名未变。`MainPanel` 无会话也渲染全局 `/panel` iframe；`KnowledgeSettings` 只显示单一全局知识库视图（已不注册到 `settings.section`，面板「知识库设置」页承担全部设置）。
- **cordis.patch.yml** 未改。

## 使用方法

### 安装

- npm：包名 `dsh-dev-knowledge`，在 DSH「添加插件」里填它；或在 profile 目录 `pnpm add dsh-dev-knowledge@latest`，并把 `dsh-dev-knowledge` 加入该 profile 的 `dsh.profile.bundles`（保留已有条目）。仅加 dependencies 不会应用插件补丁。安装/升级后重启 DSH。
- 源码：profile 的 `package.json` 中 `"dependencies": { "dsh-dev-knowledge": "link:<仓库路径>" }`，`dsh.profile.bundles` 加入 `dsh-dev-knowledge`。
- 改 `client.js`（面板）刷新页面即可；改 `index.js` / `lib/*`（宿主）需重启 DSH（或通过 `plugin_manager` 禁用再启用插件）。已知限制：宿主 `lib/routes.js` 的改动在未重启的旧宿主进程中不生效，旧进程仍可能按 session 的工作区路径读取 `.dsh-dev-knowledge`（见下方 2026-12-17 截图 `09-panel-from-github-workspace-session.png`），重启 DSH 后需复核。

### 基本流程

1. 安装后重启，**左侧栏出现「中枢苏达」**（点击打开主面板；没有当前会话也能打开）。首次启动会在全局数据目录种下教程库「怎么用这个知识库」；所有工作区/会话共享同一份全局数据，首页固定三页「规则 → 方案 → 应用」。
2. 让模型写入：`devkb_write`（工具会要求先给 `session_name`），或让模型/面板导入文档：`devkb_ingest` / 面板「导入文档」。写入统一落全局数据目录；`devkb_ingest` 的 `path` 相对当前会话工作区解析并校验越界。
3. 模型检索：先 `devkb_search`（软加权预筛含正文命中 + 短语加分 + 去重 + BM25 精排，可带 layer/type/state 筛选）再 `devkb_read` 读全文；不知道关键词时用 `devkb_list`。
4. 复核：`devkb_verify(base, node, verdict, by, evidence)` 改验证态；`devkb_verify()` 校验事件链并查看 `pending.json` 待复核队列。
5. 面板：首页固定三张类目卡（规则 → 方案 → 应用），进入类目后二层子分类按配置固定顺序；顶部搜索框做两级关键词检索；节点徽章显示分类与验证态。设置集中在面板「知识库设置」页（注入方式、自动注入的库、附件读取方式、知识库 Agent 模型、记录调用过程、数据与存储、工作区与同步）；宿主设置页的知识库区块已移除。

### 数据存放

全局知识数据属于「中枢苏达」插件自身，随插件包分发。默认数据目录是**插件根**下的 `.dsh-dev-knowledge/`（`lib/home.js: knowledgeRoot()`）；环境变量 `DSH_DEV_KNOWLEDGE_ROOT` 非空时覆盖「根」，数据目录为 `<DSH_DEV_KNOWLEDGE_ROOT>/.dsh-dev-knowledge/`（测试隔离即用此变量，数据目录名仍为 `.dsh-dev-knowledge`）。

```
<插件根>/.dsh-dev-knowledge/
├── welcome.json / rules.json / solutions.json / apps.json   内置库（教程与规则/方案/应用三类，随包分发）
├── selection.json        全局默认库开关、注入方式、记录调用过程（live）
├── <库 id>.json          其它库：节点（含 type/layer/state/keywords/keywordLayers）、连线、seed 指纹
├── events.jsonl          写入/复核事件哈希链（单一真值）
├── pending.json          冲突待复核队列（不是知识库，listBases/面板会忽略）
├── layout.json           位置、宽度、形状、颜色与库显示名
├── .attachment-settings.json  附件读取策略（on-demand / required）
├── .sessions/<id>.json   会话级开关（含日记、命名）
├── .diary-replies/       日记回复记录
├── assets/               附件与导入文档原文
└── activity.log          工具调用记录（仅「记录调用过程」打开时）
```

`package.json` 的 `files` 显式包含 5 个默认数据 JSON（`welcome/rules/solutions/apps/selection`）与 `KNOWLEDGE.md`；`activity.log`、`events.jsonl`、`pending.json`、`layout.json`、`assets/` 等运行产物不进发布包（`scripts/prepublish-check.mjs` 与 `test/test-bundle-install.mjs` 校验）。

**随包默认数据已恢复 HEAD（2026-12-17 第 2 轮修复）**：`apps.json`（12 节点）/`rules.json`（11 节点）/`solutions.json`（11 节点）已用 `git restore` 撤销此前 session-ingest 误追加的 2992 行节点（原 21/30/33 → 12/11/11），`welcome.json` 未动，`git diff --stat` 对这四个文件为空；测试隔离（`isolateProcess`）只写临时根、不写默认库（`test/test-session-ingest.mjs:106-111` 有两条隔离守卫断言：`knowledgeRoot()` 返回隔离根且不等于 `PLUGIN_ROOT`，数据目录落在隔离根下）。

### 回退与兼容

旧版本/手工放入的库 JSON 没有 `type/layer/state/keywords` 字段：读取时按默认 `memory/project/unverified` 处理；`devkb_search`/`devkb_list` 仍能检索到它们（基于 title/body/tags）。`pending.json` 已加入 `NOT_A_BASE`，不会被当作知识库读取。

全局化兼容：`GET /workspaces` 只返回一个全局条目，但保留旧字段（`sessionId/cwd/bases/enabled/live/attachmentMode`）并新增 `global/scope/dataDir`；`KnowledgeSettings` 同时能读新单条形状与旧宿主多工作区形状；客户端写入仍附 `workspace`/`session` 字段，新宿主忽略（`scope: 'workspace'` 是历史字段名，语义为全局默认）。`session` 参数与 `.sessions/<id>.json` 仍用于日记与按会话开关。旧工作区里的 `.dsh-dev-knowledge` 数据**不会自动迁移**到全局根，需要时手工复制库 JSON（或导入）到全局数据目录。

DSH 0.3 兼容回退：没有 `workingDirectory` 服务时一律用 `header.cwd`（见 `sessionWorkspace`）；changes 流同时识别 0.3 的 `change` 与旧 `changed` 帧；没有 `remote.$stream` 时回退直接迭代 `changes()`；`unwrap` 同时支持 `{ok:true,value}` 与直接返回值两种旧格式。

## 开发工具

- 纯 Node 内置模块，**无第三方依赖、无构建步骤**，Node v24.x。
- 入口：`index.js`（宿主插件，注册工具/路由/注入点）与 `client.js`（面板，只依赖 `react` 与宿主全局）。
- 核心模块：`lib/brain/{taxonomy,bm25,events,write,search,ingest,service}.js`；全局根 `lib/home.js`；数据层 `lib/fsjson.js`（原子串行写）、`lib/store.js`、`lib/state.js`、`lib/seed.js`；面板数据/模板 `lib/panel.js`、`lib/panel-config.json`、`demo.html`；路由 `lib/routes.js`；工具 `lib/tools.js`；注入/大纲 `lib/outline.js`、`lib/inject.js`；日记 `lib/diary-replies.js`、`lib/session.js`；会话入库 `lib/session-ingest/{session-reader,refine,write,status,model-config,routes}.js`；Office 提取 `lib/office.js`；灵枢只读投影 `lib/lingshu.js`。
- 自写静态检查（不依赖 acorn，位于 `check/`）：`check/check-client-loads.mjs`（client 可装载）、`check/check-scope.mjs`（作用域）、`check/check-actions.mjs`（client `post('x')` 与 routes `action === 'x'` 双向核对）、`check/check-identifiers.mjs`、`check/check-tdz.mjs`、`check/check-props.mjs`、`check/check-promise.mjs`、`check/check-duplicate-keys.mjs`、`check/check-placement.mjs`、`check/check-public.mjs`（发布文件不得含本机绝对路径、私人邮箱、个人节点 id）。
- 测试脚本（`package.json` scripts.test，位于 `test/`，共 23 个）：`test/test-store.mjs`、`test/test-brain.mjs`、`test/test-tools.mjs`、`test/test-notebook.mjs`、`test/test-diary-replies.mjs`、`test/test-canvas-performance.mjs`、`test/test-cold-session-routes.mjs`、`test/test-mixed-injection.mjs`、`test/test-state-locks.mjs`、`test/test-subtrees.mjs`、`test/test-left-entry.mjs`、`test/test-bundle-install.mjs`、`test/test-panel-listing.mjs`、`test/test-panel-route.mjs`、`test/test-demo-seed.mjs`、`test/test-compat-03.mjs`（0.3 兼容回归 + 坏样本）、`test/test-session-ingest.mjs`（会话入库：session-reader / refine / write / status / model-config / routes + Cordis 代理安全读与 `modelController.catalog` 回退 + 状态文件 last-known-good 缓存/单次快照回归；当前实测 149 checks）、`test/test-keywords.mjs`（关键词清洗与逐层关键词；当前实测 25 passed / 0 failed）、`test/test-search-quality.mjs`（检索软预筛/短语加分/去重/rejected；当前实测 46 passed / 0 failed）、`test/test-storage-dedup.mjs`（原子写/串行/近似去重；当前实测 67 checks passed）、`test/test-inject-budget.mjs`（注入逐节点预算；passed）、`test/test-bottom-only-rule.mjs`（最底层入库与任意层级新建；当前实测 27 passed / 0 failed）、`test/test-public-private-sync.mjs`（本地 bare 仓库多设备同步、私有工作区永不上传；当前实测 47 passed / 0 failed）。另 `test/test-migrate.mjs`（层级迁移，9 passed）未登记在 `scripts.test`，仅单独运行。
- 存量关键词迁移脚本：`scripts/normalize-keywords.mjs`（纯 Node，无第三方依赖）——`node scripts/normalize-keywords.mjs --help`；`--root <知识库根>`（或环境变量 `DSH_DEV_KNOWLEDGE_ROOT`，两者都没有则拒绝运行并非零退出）；默认 `--dry-run` 只读，`--apply` 才经 `saveBase` 原子写回，`--json` 输出机器可读结果；重算每个非日记库节点的 `keywords` 与 `keywordLayers`，跳过 `diary-*` 与不可读文件，幂等（第二次 0 个节点变化）。
- 真实 GUI 验证辅助：`scripts/gui-verify.ps1`（`-Action max|shot|click|esc|type|reload|list|foreground`，`-ProcessId <pid>`、`-Out <png>`）与 `test-artifacts/gui-fix-2026-12-17/gui.ps1`（本轮 GUI 操作脚本）；仅用于本机人工验证，不属于发布包（`_临时/` 已被忽略，不在仓库内）。
- 手册与面板截图脚本：`node scripts/build-manual.mjs` 从 `lib/seed.js` 的 `SEED_NODE_IDS` 渲染 `MANUAL.md` 并在末尾追加 `scripts/manual-compat.md`（`MANUAL.md` 不可手写，改文案改 seed 后重生成）；`node test-artifacts/screenshots/shoot-r5b.mjs` 用 Edge headless + CDP 打开 `file:///…/demo.html`（外层 host 页模拟 `dsh-kb-response`），产出 `r5-home.png` / `r5-category-rules.png` / `r5-subcategory-agent.png` / `r5-subcategory-agent-public.png` / `r5-settings.png` / `r5-settings-workspace.png` / `r5-settings-workspace-public.png`（`shoot-r5.mjs` 是早期版本，已被 r5b 取代）；`host-pill-harness.html` 是可复现宿主侧栏工作区行的测试页（`shoot-r6.mjs` 用它经本地 HTTP 加载真实 `client.js`、调 `apply(ctx)` 并执行 `installWorkspaceVisibilityPills`，产出 `r6-host-pill-initial/private/public/clicked.png` 与 `r6-shoot.log`；`dbg-r6.mjs` 为调试脚本）；`test-artifacts/run-all-tests.mjs` 逐脚本跑全部测试并输出退出码汇总。
- 2026-12-17 新增模块：`lib/workspace-scope.js`（`resolveScope`/`assertWorkspacePath` 等工作区公有/私有与同步能力判定）、`lib/git-sync.js`（`createGitSync` 同步引擎：debounce 写后同步、定时同步、冲突策略、状态写回）；`lib/store.js` 新增 `createCategory`/`createNode`/`isBottomCategory`/`isBottomParent`/`workspaces.json` 读写与可见性/git 配置；`lib/brain/service.js` 新增 `createCategory`/`createNode`（最底层入库规则）；`lib/routes.js` 新增同步相关动作与 `GET syncStatus`。

### 文件大小（>5000 token 不许提交）

- 规则：单文件超过 **5000 token**（按 `字节/4` 保守估算，即 **20000 字节**）不进提交。agent 读不完整的大文件只让上下文变脏。
- 检查脚本：`scripts/check-file-size.mjs`，只看暂存区（`git diff --cached --name-only --diff-filter=ACMR --relative`）。改名的脚本按 R 记录识别，不会因为刚从根目录移到 `check/`、`test/` 被当成新文件。
- 白名单（`GRANDFATHERED`）：`client.js`、`test/test-store.mjs`、`lib/tools.js`、`lib/routes.js`、`check/check-client-loads.mjs`、`lib/seed.js`、`lib/state.js`、`lib/store.js`、`lib/outline.js`、`index.js`、`DESIGNER.md`、`README.zh.md`、`MANUAL.md`、`README.md`、`test/test-brain.mjs`。它们允许保留，但只许变小：代码文件容差 **30000 字节**（约 7500 token，够一次正常功能改动），文档容差 **6000 字节**（约 1500 token），超出就被拦。
- 安装：仓库本地钩子 `.git/hooks/pre-commit` 调 `node dsh-dev-knowledge/scripts/check-file-size.mjs`（cwd 是仓库根）；钩子里找不到 node 就放行，避免在没装 Node 的机器上卡死提交。钩子不进版本库，新克隆需要重装：把 `scripts/check-file-size.mjs` 的命令写进 `.git/hooks/pre-commit` 即可。
- 坏样本（已验证）：新增一个 50000 字节的 `test/__probe-big.mjs`，脚本以 1 退出并打印路径；给白名单里的 `client.js` 追加 600 字节后同样被拦；两者恢复后重新通过。`npm run check:all` 不跑这个脚本（它只看暂存区，CI 里没有暂存态）。

## 测试方法

### 验证规则（按仓库 `AGENTS.md`「验证方式」）

改动插件后按以下步骤验证（本插件实际情况：纯 Node ESM、无编译/类型检查步骤、无第三方依赖）：

1. **类型检查 / 构建**：本插件没有 `typecheck`/`build` 脚本（无构建步骤），以 `npm run check` 的 10 项静态检查（装载、作用域、动作双向、标识符、TDZ、props、promise、重复键、placement、发布物检查）代替；必须全部通过、无新增错误。
2. **单元测试**：`npm test`（23 个脚本，顺序固定）全部通过；新功能必须带对应测试用例（全局化语义断言写进既有脚本，不新增依赖真实数据的用例）。
3. **安装冒烟**：`test/test-bundle-install.mjs` 用 `npm pack` 打出 tarball 并安装到隔离 profile，按包名 import、加载 client factory、校验运行时文件与内置知识数据（welcome/rules/solutions/apps JSON 可读、`selection.enabled` 含 `rules/solutions/apps`、不含 `activity.log` 等运行产物）；真实 DSH 内加载需重启宿主后确认面板与设置页。
4. **失败输出**：任何验证失败必须给出具体文件/用例/字段与期望值、实际值（脚本打印断言前缀与 `actual/expected`），不能只给 0/1 或「通过」。
5. **已知坏样本**：每个关键检查配一个故意造出的违规样本，确认检查真的会失败，再恢复（见下方「已知坏样本」；坏样本不得留在真实文件中）。

### 验证命令与通过标准

```powershell
cd dsh-dev-knowledge
npm run check:all          # 静态检查 + 全部测试（10 checks + 23 tests）
npm run check              # 仅静态检查（含 check-public.mjs）
npm test                   # 仅测试（23 个脚本）
node test/test-session-ingest.mjs   # 会话入库测试（149 checks）
node test/test-bottom-only-rule.mjs # 最底层入库与任意层级新建（27 passed）
node test/test-public-private-sync.mjs  # 本地 bare 仓库同步与私有永不上传（47 passed）
node scripts/build-manual.mjs       # 由 lib/seed.js 重新生成 MANUAL.md（不要手改 MANUAL.md）
node scripts/prepublish-check.mjs   # 发布前置检查（tarball 含 5 个默认数据、.dsh-dev-knowledge 下不出现运行产物、CHANGELOG/seed 时间戳等）
node check/check-public.mjs         # 发布文件不含本机绝对路径、私人邮箱、个人节点 id
node test-artifacts/global-kb-2026-12-17/verify-settings.mjs   # 设置页全局视图运行时冒烟（假 React/fetch，非 npm test，旧设置页视图）
node test-artifacts/run-all-tests.mjs   # 逐脚本运行全部测试并汇总退出码（产出 fix-evidence-tests-summary.json）
```

**测试隔离方式（`DSH_DEV_KNOWLEDGE_ROOT`）**：知识数据默认落插件根 `.dsh-dev-knowledge/`，测试不能读写真实数据。`lib/home.js` 的 `knowledgeRoot()` 在 `DSH_DEV_KNOWLEDGE_ROOT` 非空时返回它（数据目录仍在其下拼 `.dsh-dev-knowledge`）；21 个测试脚本（store / brain / tools / notebook / diary-replies / canvas-performance / cold-session-routes / mixed-injection / state-locks / subtrees / left-entry / panel-listing / panel-route / demo-seed / compat-03 / session-ingest / bundle-install / keywords / search-quality / storage-dedup / inject-budget）+ 本轮新增的 `test-bottom-only-rule.mjs` / `test-public-private-sync.mjs`（共 23 个 `scripts.test` 脚本；另有未注册的 `test-migrate.mjs`）均调用 `test/test-support.mjs` 的 `isolateProcess(name)`：把 `TMP/TEMP/TMPDIR` 指向 `<插件根>/test-artifacts/tmp`，用 `mkdtemp` 建临时全局根赋给 `DSH_DEV_KNOWLEDGE_ROOT`，进程退出时删除临时目录并恢复环境变量；临时 workspace/工作区 fixture 也放在该临时目录。`test/test-bundle-install.mjs` 是 npm 打包/安装夹具，已接入 `isolateProcess('bundle-install')`，其 npm 安装临时目录同样落在隔离临时根下（不读写真实知识库数据）。`test/test-session-ingest.mjs` 是第 17 个测试脚本（紧接着 `compat-03`），其后注册了 `keywords`/`search-quality`/`storage-dedup`/`inject-budget` 四个新测试（第 18–21 个）。手工调试单个脚本或本地复现时，可先在 PowerShell 设置隔离根（不要指向真实插件根）：

```powershell
$root = Join-Path (Get-Location) ('test-artifacts\tmp\devkb-isolate-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $root -Force | Out-Null
$env:DSH_DEV_KNOWLEDGE_ROOT = $root
node test/test-store.mjs
Remove-Item Env:DSH_DEV_KNOWLEDGE_ROOT
Remove-Item -Recurse -Force $root
```

（接入 `isolateProcess` 的测试脚本自身隔离优先级高于外部环境变量；`DSH_DEV_KNOWLEDGE_ROOT` 只改「根」，插件根下的 `.dsh-dev-knowledge` 目录名不变。`test-bundle-install.mjs` 的 npm 安装临时目录同样放在 `isolateProcess('bundle-install')` 建的临时目录下，不属于真实知识库数据。）

通过标准（逐项）：

1. `npm run check`：全部 `ok`，最后输出 `and the file computes the visible region from the pan: true`；动作核对中 `client sends` 的每个 action 都在 `host handles` 里。任一检查失败会以非零退出并打印具体文件/行/标识符。
2. `npm test`：全部脚本退出码 0 且打印各自通过行，重点：
   - `test-store.mjs`：当前实测 `547 passed, 0 failed`（`TOOLS.length === 13`）；含全局根跨工作区同库、`/workspaces` 返回单一全局条目（`global: true`、`scope: 'global'`、保留兼容字段）、`/panel` 不同 session 返回 byte-identical 全局 HTML、`/state` 跨工作区同库、`ingest`/图片来源按会话工作区解析且落全局根、越界拒绝、另一工作区可读、未知 workspace/无 session 写入仍落全局、`/asset` 404；2026-12-17 返工新增节点级 `visibility` 用例（缺省 private、`setNodeVisibility` public/private 持久化、非法值拒绝）。
   - `test-brain.mjs`：当前实测 `70 passed, 0 failed`（五类分类、逐层关键词、写入管线判重/冲突 DEFER/override/子代理拒绝、文档入库、两级检索、复核与事件链、事件篡改检测、`pending.json` 不被列为库）；不同工作区会话 `/state` 读同一全局 `bases`，写落到全局根且不碰 `sessionPersistence`。
   - `test-tools.mjs`：当前实测 `37 assertions passed`（工具真实 execute 路径：create/write/dedup/search filters/list/ingest attachment/verify/chain，外加全局根写入与来源路径按会话工作区解析/越界校验、另一工作区可读）。
   - `test-cold-session-routes.mjs`：路由不依赖会话持久化；全局根读写成功、读句柄关闭、失败不写 layout；测试设置 `MDCG_STATE_ROOT` 指向不存在目录，避免本机灵枢数据影响 `bases`（只在真正读到灵枢记忆、`lingshu.base` 非空时才挂虚拟只读库 `ls-lingshu`）。
   - `test-bundle-install.mjs`：`npm pack` 离线安装到隔离 profile 后可被按包名 import，client 单 factory 注册，运行时文件（index.js/client.js/lib/routes.js/lib/store.js/lib/office.js/lib/seed.js、lib/home.js、lib/panel.js、lib/panel-config.json 等）都在 tarball；内置数据 `welcome/rules/solutions/apps/selection.json` 都在包内且可读、`selection.enabled` 含 `rules/solutions/apps`，不含 `activity.log`/`events.jsonl`/`pending.json`；客户端断言左侧 `LEFT_ID` / `LEFT_LABEL`、`sidebar.panellist` 与 `main` 使用同一 key，且不再出现 `TAB_KIND` / `sidebarRightTabs`。
   - `test-demo-seed.mjs`：首页固定三张类目卡 `['rules','solutions','apps']`（`welcome` 过滤、写入/selection 逆序不影响）；二层子分类固定序：`FIXED_SUBCATEGORY_ORDER` 存在且与 `demo.html` `#demo-data` 三个类目根节点（`parent` 为 null）的 id 及顺序逐一相等；`buildDemoData(...).fixedSubcategories` 与导出配置深相等且为独立深拷贝（改动返回值不污染导出配置与后续调用）；`renderPanelHtml` 注入的 `#demo-data` 带 `fixedSubcategories` 且与配置一致；缺文件不伪造。隔离根（`DSH_DEV_KNOWLEDGE_ROOT` 临时目录）上的数据不触碰真实插件根。
   - `test-panel-route.mjs`：`node:vm` 假 DOM 不改真实浏览器，验证 `/panel` 200 HTML + 注入全局数据 `#demo-data` + `</script>` 转义 + 无 hash 启动 `historyCalls===0` + hash 路由；有/无/未知 `session` 的 `/panel` 都返回同一份全局数据且首页三卡为 `rules → solutions → apps`；类目页二层子分类固定序：`rules` 根节点故意乱序（`r-collab, r-extra, r-project, r-agent`，`r-extra` 为额外根并带子节点）时 `.sub-card` 的 `data-sub-id` 严格为 `['r-agent','r-project','r-collab','r-extra']`，头部/列表头子分类计数为 4；缺 `r-collab` 数据时 DOM 不出现 `r-collab`、其余固定根仍在前；配置少一个固定根时未配置根保持相对顺序接尾；未配置类目 `custom` 根节点保持原始顺序。
   - `test-left-entry.mjs`：apply() 注册 `sidebar.panellist`（id `zhongshu-suda`、label「中枢苏达」、order 30）与 `main`（同 key）；`LeftIcon` 按 size 渲染 svg 且用 `currentColor`；`pickMainSession` 按 `ids` 顺序只认 `retainedBy.mainView > 0`，空列表/null 返回 null；`MainPanel` **无会话也渲染指向 `/dsh-dev-knowledge/panel` 的全局 iframe（不带 session 参数），有主会话渲染 `/dsh-dev-knowledge/panel?session=<id>`**；`NoSession` 仍导出但 `MainPanel` 不再渲染空态。
   - `test-compat-03.mjs`：当前实测 `27 checks passed, 10 deliberately broken sample(s) rejected and restored`；覆盖全局契约（index.js/routes 用 `knowledgeRoot`、tools 仅 `sourceRootOf` 用 `sessionWorkspace`、`MainPanel` 无 Session 渲染全局 iframe、`listWorkspaces` 单一全局条目）、`sessionWorkspace` 优先 `workingDirectory.get` 与 `header.cwd` 回退（来源路径语义）、宿主 routes/tools/index 全量接线（读写全局根）、13 个工具在 `ctx.effect` 内注册且带 per-tool label、webServer 路由显式 `auth=required`、post-execute 读取 `exec.name/exec.arguments`（并拒绝 0.2 旧形状）、`ctx.sessions` 只用 `get/list`、changes 帧 `ready` 忽略/`change` 刷新/旧 `changed` 兼容/`$stream` 拒绝回退、`unwrap` 的 `ok:false` 抛错、三个 slots 与主面板会话选择；每个关键检查都配了故意造出的坏样本（内存变异源码或假宿主），断言检查会失败。
    - `test-session-ingest.mjs`：当前实测 `session-ingest: 149 checks passed, 0 failed`（会话入库：session-reader 游标/事件提取与宿主读取、refine 提示词与候选规范化/解析/重试、write 写入管线判重/冲突 DEFER/自动建库、status 三色与并发去重/失败重试、model-config 读写与损坏回退、routes 的 `GET ingestState`/`PUT ingestRun`/`GET|PUT ingestModel` 端到端与失败路径；task-22 新增 Cordis 反射代理 ctx 安全读取与 `modelController.catalog()` 模型目录回退断言；新增状态文件瞬时失败回退 last-known-good 缓存、恢复有效 JSON 后最新文件优先、`clearStatusCache` 后损坏文件空结构坏样本、ENOENT 不清缓存、`removeSessionStatus` 清缓存回 red、`sessionColor(options.status)` 内存快照、并发 `setPhase` 期间 `ingestState` 仍为 green/yellow 共 10 条断言；第 2 轮修复新增 L106-111 两条隔离守卫（`knowledgeRoot()` 返回隔离根且不等于 `PLUGIN_ROOT`，数据目录在隔离根下）与 L437/L441 两条 near-duplicate 计数断言（`counts.nearDuplicate` 计入、`counts` 各项之和等于 `total`）；第 3 轮修复（verify）新增服务端断言：`ingestState` 带 `?session=` 只实时算目标会话（无关会话 reader 永不返回也 <800ms、不读其它已入库会话、不受其它会话 reader 抛错影响，L914/L920/L935）、12 个重叠进度请求不读宿主历史、8 个同会话请求只查一次事件元数据、重新入库后旧颜色失效、下次查询能发现新对话（L938–979）、`colorCache` 不跨 cwd 串、列表复用缓存仍返回完整字段、带 `?session=` 目标会话实时重算（L981–1004）、未知会话直接 `red`（L797）；客户端源码断言（`test/test-session-ingest.mjs:1006` 起）：`SessionIngestMenu` 源码区段可定位（非恒真前提）、旧 bug「info 为空/失败一律 red 且只藏在 title」已移除、loading/error/none 空心状态（`INGEST_HOLLOW`）与内联状态文案（`data-kb-ingest-status-text`，含「读取中…」「读取失败：」「拿不到会话 id，无法入库」「已入库」「有新对话，可更新」「未入库」）、`inflightRef` 请求去重 + `finally` 复位与 `mountedRef` 卸载保护、loading/error 禁点而 red/yellow 仍可点、`ingestRun` 成功后先校验已挂载/同一会话再复位 `busy` 并关闭菜单；隔离：`isolateProcess('session-ingest')`）。
    - `test-keywords.mjs`：当前实测 `25 passed, 0 failed`（`extractKeywords` 清洗：去 Markdown/标点碎片、单字、type/layer 元数据词与停用词；`buildKeywordLayers` 的 L1 单值类型词、L2 缺失为 `[]` 不回退层名、L3 清洗后的主题词、`all` 合并去重写入 `node.keywords`）。
    - `test-search-quality.mjs`：当前实测 `46 passed, 0 failed`（`tier1Prefilter` 软加权含正文命中与候选上限 80；`searchDocs` 短语加分 title 1.6×/keywords 1.25×、中文单字降噪 ×0.6；`dedupeRanked` 标题归一化相等或正文相似度≥0.75 只留最高分、无查询分支同样去重；`rejected` 默认排除与 `includeRejected`/`filters.layer==='rejected'` 纳入规则；第 2 轮新增 f 段 18 项（L247 起）：`cleanKeyword`/`usableKeywords`/`flatKeywords` 行为、`keywordFlat` 不含 L1 类型词/层名、只有 L2/L3 清洗词，坏样本反证「未清洗文本会被仅元数据查询（如『记忆』『项目层』『规范层』『规则·规范』）命中、清洗后不命中」，清洗后查询『复用』『写库』『检索』仍命中，`counts.keywords` 用清洗后关键词）。
    - `test-storage-dedup.mjs`：当前实测 `67 checks passed`（`lib/fsjson.js` 原子写序列化、临时文件+rename、重试与失败清理、按 key 串行队列；`saveBase`/`writePending`/`devkb_select` 走原子写；`nearDuplicateOf` 标题归一化相等与 token Jaccard≥0.85 近似重复拦截、`onDuplicate`/`onConflict:'override'` 放行、命中不落盘；第 2 轮新增第 4 节 21 checks（L238 起）：并发 saveNode 14 条不丢节点/不重复 id/无 tmp 残留、并发 DEFER 10 库 pending 项全保留且 id 唯一、直接并发 commitNode 8 条不丢 pending、deduped/near-duplicate/deferred 不落盘（base 文件字节不变）、deferred 只写 pending.json；第 5 节 devkb_select 保留 order/inject/live/diary/自定义字段且并发 select 正确；隔离：`isolateProcess('storage-dedup')`）。
    - `test-inject-budget.mjs`：当前实测 passed（整库 `inject:'full'` 超过 `INJECT_LIMIT = 24000` 时按节点 DFS 顺序装填：放得下的给全文、放不下的降级摘要并带 `（全文额度不足，本节点暂按需读取）`，`overBudget` 说明行存在；`whole.length <= 24000` 仍整库全文，always 3000 额度与 `nodeInject` 覆写不变；第 2 轮新增场景 6（L90-158）：`layer==='rejected'` 节点在 `renderOutline`/`renderMixedBase`/always 常驻块/links/父节点缺失列表里默认被跳过（子节点提升，被排除节点不输出标题/正文/id），`freshnessOf` 对非数组 `base.nodes` 不抛错；隔离：`isolateProcess('inject-budget')`）。
    - `test-bottom-only-rule.mjs`：最底层入库与任意层级新建——`service.createCategory` / `createNode` 在顶层/二级自动归底或新建最底层分类，`autoParent:false` 拒绝非法层级且错误含 `store.js` 关键字；当前实测 `27 passed, 0 failed`。
    - `test-public-private-sync.mjs`：本地 bare 仓库多设备同步——两个工作区 clone/pull/push、切私有后 `sync` 返回 `ok:false`（`PRIVATE_WORKSPACE`/`NOT_CONFIGURED`）、切私有清空仓库且远端无新提交、私有节点/工作区永不上传、节点设 public 后随同步上传；当前实测 `47 passed, 0 failed`（6735ms）。
    - 其余（notebook / diary-replies / canvas-performance / mixed-injection / state-locks / subtrees / panel-listing）均须打印 passed 且退出 0，不访问真实 `.dsh-dev-knowledge`；当前实测全部 passed，`test-bundle-install.mjs` 安装/检查 52 files。
3. `node check/check-public.mjs`：`ok nothing machine-specific or personal in the published files`。
4. 安装冒烟：`test-bundle-install.mjs` 通过即认为隔离 profile 安装与包名解析冒烟通过；真实 DSH 内加载在本机 profile 由用户按「使用方法」重启后验证（宿主侧改动需重启，尤其 `lib/routes.js` 的全局化改动）。
5. 已知坏样本：每个关键检查配一个故意造出的违规样本，确认检查真的会失败，再恢复；恢复后重跑相关检查通过（见下）。

### 已知坏样本（验证检查真的会失败）

- **事件链篡改**：`test-brain.mjs` 内已有用例——在隔离的全局数据目录副本里改写 `events.jsonl` 中某条事件后，`verifyKnowledge` 必须返回 `ok:false` 且 `chain.error` 非空；若检查失效该用例会失败。
- **动作不同步**：临时在 `client.js` 加一个 `post('noSuchAction', {})` 或在 `routes.js` 删掉某个 action 分支，`node check/check-actions.mjs` 应以非零退出指出未分发/未发送的 action；恢复后重新通过。
- **TDZ/作用域**：在 `client.js` 的 `NodeBox` 中先用后声明一个 `const` 变量（例如把 `picture` 引用放在声明前），`node check/check-tdz.mjs` 应报 `uses "picture"` 并非零退出；恢复后通过。
- **未记录 `session_name` 的写入**：新会话第一次 `devkb_write` 不传 `session_name` 应被拒绝并提示先传；属于运行态行为，`test-store.mjs` 的既有断言已覆盖同类错误路径。
- **子代理写库**：构造 `exec` 带 `delegationDepth>0` 调用 `saveNode` 应抛错；`test-brain.mjs` 已覆盖。
- **灵枢空壳**：删除/指向不存在的 `MDCG_STATE_ROOT` 后 `readPanelState` 不应把 `ls-lingshu` 加入 `bases`；`test-cold-session-routes.mjs` 用该设置隔离本机灵枢数据，若空壳被挂上则 `/state` 的 `bases` 会多出 `ls-lingshu` 并使相关断言失败。
- **全局根与工作区解耦（2026-12-17 新增回归点）**：在隔离全局根上分别以不同 `session`/旧 `workspace` 参数请求 `/panel`、`/state` 与 `/workspaces`，必须读同一份数据；`/workspaces` 必须只含一个 `global: true` 条目；`devkb_ingest` 的来源文件越界（`path` 指向工作区外）必须被拒绝；若这些断言失效（例如又按会话 cwd 找库、或把全局根换成工作区目录），对应 `test-store.mjs` / `test-tools.mjs` / `test-panel-route.mjs` / `test-compat-03.mjs` 用例失败。
- **入口 id 与 main key 不一致**：临时把 `client.js` 的 `main` 注册 `key: LEFT_ID` 改成 `key: 'zhongshu-soda'`，`node check/check-client-loads.mjs` 必须非零退出并打印 `main key "zhongshu-soda" does not match the sidebar entry id "zhongshu-suda"`；恢复后通过（2026-12-15 已实测）。
- **会话选择忽略 mainView**：临时把 `pickMainSession` 的 `retainedBy.mainView` 判定改成只看 `row` 是否存在，`node test/test-left-entry.mjs` 必须失败并打印 `first main-retained row in ids order wins` 与 `'subagent' !== 'main'`；恢复后通过（2026-12-15 已实测）。
- **右侧 tab 残留**：在 `client.js` 的 `inject` 中保留 `sidebarRightTabs` 或重新注册 `sidebar.right.pane.tab`，`node check/check-client-loads.mjs` 必须指出；`test-bundle-install.mjs` 的源码断言会同时失败。
- **0.3 坏样本（均在 `test/test-compat-03.mjs` 内，内存变异、不落盘）**：
  - 把 `sessionWorkspace` 的 `workingDirectory` 优先分支禁用（`if (false) return cwd`），必须被优先级断言拒绝。
  - 把 `index.js` 的 `sessionWorkspace(agent, ctx)` 改回 `agent?.session?.header?.cwd`，必须被宿主接线检查拒绝。
  - `unwrap` 删掉 `if (result.ok === false) throw ...`，必须被 `ok:false` 断言拒绝。
  - changes 效应只认旧 `changed` 帧/只按 `version` 去重，必须被 `ready`/`change`/同版本重复帧用例拒绝。
  - 客户端 `main` key 改成 `zhongshu-soda`，必须被 slots 检查拒绝。
  - 路由去掉 `auth: 'required'`、工具注册不包 `ctx.effect`、缺 per-tool label、`ctx.effect` 不执行回调、sessions 只有 `get` 没有 `list`、post-execute 仍按 0.2 的 `{tool,input}` 取参数：各自必须被对应断言拒绝。
- 2026-12-16 实测：`node test/test-compat-03.mjs` 输出 `26 checks passed, 10 deliberately broken sample(s) rejected and restored`（2026-12-17 全局化后为 27 checks / 10 bad samples）。

失败输出要求：任何验证失败必须报告具体文件/用例/字段与期望值、实际值（脚本已打印断言前缀与 `actual/expected`），不能只给 0/1 或「通过」。

### 本次改造已验证记录（2026-12-15）

- `npm run check` 全通过（client 装载、作用域、动作双向、identifiers、tdz、props、promise、duplicate-keys、placement）。
- `node test/test-brain.mjs` → `65 passed, 0 failed`。
- `node test/test-tools.mjs` → `tools: create/write/dedup/search/list/ingest/verify and keyword-state metadata passed (29 assertions)`。
- `node test/test-cold-session-routes.mjs` → passed。
- `node test/test-store.mjs` → 537 passed / 0 failed（含 `TOOLS.length === 13`）。
- `node check/check-public.mjs` → ok。
- 左侧入口改造（2026-12-15 晚）：`npm run check` 9 项通过；`test-left-entry.mjs`、`test-bundle-install.mjs` 通过；上述两个坏样本（main key 不一致、忽略 mainView）均按预期失败并已恢复；`npm run check:all` 退出 0。真实 DSH 窗口刷新后的点击验收入待用户确认。
- 前端重新设计（2026-12-15 晚）：`npm run check` 9 项 + 13 项测试全通过；`check-public.mjs`、`scripts/prepublish-check.mjs` 通过；坏样本与移植过程失误记录见下。
  - 本地预览（`_preview/live` + Chrome headless，1440×1100、820×1100、明/暗）：列表面板、阅读详情、画布三态截图核对；缺 `base` 属性导致详情崩溃、`--dsw-alias-state-*` 被 scope 检查误判为 Body 的 `state`、暗色 token 在 `<head>` 里写 `document.body` 抛错等均为本轮实际遇到并修复的问题。
  - 真实 DSH 窗口刷新后的点击验收仍待用户确认。

### 本次改造已验证记录（2026-12-16，DSH 0.3.0-rc.2）

- 静态检查：`npm run check` 10 个 `check/*.mjs` 全过（client 装载、scope、actions、identifiers、tdz、props、promise、duplicate-keys、placement、public）。
- 全部测试：`npm run check:all` 退出 0（10 checks + 16 个 `test/*.mjs`；逐脚本输出见 `test-artifacts/check-all-2026-12-16.log`；新增 `test/test-compat-03.mjs` 已加入 `scripts.test`）。
- 0.3 回归：`node test/test-compat-03.mjs` → `compat-03: 26 checks passed, 10 deliberately broken sample(s) rejected and restored`（坏样本全部按预期失败并在内存中恢复，无真实文件残留改动）。
- 真实 GUI（`http://127.0.0.1:61366`，DSH 0.3.0-rc.2，Electron 窗口 pid 42352）：左侧栏可见「中枢苏达」入口并打开主面板；通过 `devkb_create_base` 建立验证库 `verify-gui-03`（名字「GUI 验证 0.3」，根节点「验证根节点」），切换左侧入口重挂 iframe 后主面板显示该库卡片，点开卡片后显示根节点标题与正文；`devkb_read` 读回正文一致，证明 0.3 下写入→读取→面板只读展示链路可用。截图（相对插件目录）：`test-artifacts/gui-verify/01-current.png`（入口）、`02-maximized.png`、`03-after-click.png` / `04-panel-loaded.png`（打开面板空态：当时工作区只有 `welcome.json`，demo 列表过滤教程库属正确）、`06-panel-after-remount.png`（验证库卡片）、`07-base-open.png`（库内根节点与正文，关键证据）、`09-panel-card.png`、`10-base-view.png`、`11-node-view.png`（根子分类空态）。验证库已用 `devkb_remove_base('verify-gui-03')` 移除并清理 `.removed` 产物。
- 已确认的 0.3 行为/限制（非本轮代码缺陷）：
  - 面板 iframe 只在挂载时加载一次 `/panel`，知识文件变化时不会自动重挂；切换左侧入口再切回（或刷新宿主页面）后显示最新内容。`client.js` 的 changes 流刷新主要服务于内置 `Body` 逻辑，iframe 主面板不消费该 tick。
  - 主面板 `/panel` 是只读展示页；demo 页里的「新建知识库」「编辑」只改页面内存或弹提示，不写磁盘。真实写入走宿主路由或 `devkb_*` 工具。
  - 子代理会话调用 `devkb_write` 被写入管线的子代理守卫拒绝（`子代理/委派会话不写知识库；请由主会话合并结论后再写`），因此 GUI 验证的节点写入由 `devkb_create_base`（主会话工具）完成，子代理无法直接 `devkb_write` 新建节点。
  - 无 cookie 直接请求 `http://127.0.0.1:61366/` 与 `/dsh-dev-knowledge/state` 返回 HTTP 401，证明路由鉴权生效。

### 本次改造已验证记录（2026-12-17，中枢苏达类目页二层子分类固定排序；以下测试数字为全局化改造前当时结果，最终结果见下一节）

- 测试命令（在插件目录 `dsh-dev-knowledge` 下执行）：
  ```powershell
  node test/test-demo-seed.mjs
  node test/test-panel-route.mjs
  npm run check:all          # 等价于 npm run check && npm test（Node v25.7.0）
  ```
- 通过标准：`test-demo-seed.mjs` / `test-panel-route.mjs` 退出码 0 并打印各自 `... passed` 行；`npm run check:all` 退出码 0，`npm run check` 的 10 个 `check/*.mjs` 全部 `ok`，`npm test` 全部 16 个 `test/*.mjs` 通过（当时 `test-store.mjs` → `535 passed, 0 failed`；`test-brain.mjs` → `65 passed, 0 failed`；`test-compat-03.mjs` → `26 checks passed, 10 deliberately broken sample(s) rejected and restored`；其余脚本打印各自 `passed` 行；全局化后为 536 / 70 / 37 assertions / 27 checks）。任一断言失败必须给出断言行、期望/实际值，不能只报 0/1。
- 本轮结果（2026-12-17 实测）：
  - `node test/test-demo-seed.mjs` → `demo seed: home categories fixed to rules/solutions/apps (welcome filtered), order independent of selection/creation order, node/link parity with demo.html, fixed subcategory order parity/deep-copy/injection, /panel injection and no fabricated categories passed`。
  - `node test/test-panel-route.mjs` → `panel route: 200 html + injected #demo-data, escaped </script>, no-hash home init without URL rewrite, hash routes, fixed subcategory DOM order/count/missing/no-fabrication/unconfigured order, unknown Session refused passed`。
  - `npm run check:all` → 退出码 0（当时 10 checks 全 `ok`；16 个测试脚本全通过：store 535/0、brain 65/0、tools 29 assertions、compat-03 26 checks/10 bad samples，其余均打印 `passed`；全局化后为 536/70/37 assertions/27 checks/10 bad samples）。
- 真实截图（由 task-2 在真实浏览器中按规则库/乱序规则库/类目画布等场景产出，相对插件目录 `test-artifacts/zhongshu-subcategory-order/`）：
  - `rules.png`（规则类目页：r-agent / r-project / r-collab 固定顺序）
  - `solutions.png`（方案类目页：s-tools / s-method / s-formula）
  - `apps.png`（应用类目页：a-guide / a-plugin / a-api）
  - `rules-shuffled.png`（乱序规则库：固定根置顶、额外根 r-extra 接尾）
  - `rules-canvas.png`（规则类目画布：层级脑图同样按固定顺序排布）
- 备注：`test-artifacts/zhongshu-subcategory-order/verify-order.mjs` 只作为辅助参考脚本，正式回归断言已写入 `test/` 下测试文件，测试不依赖 `test-artifacts/`；`test/test-panel-route.mjs` 只用 `node:vm` + 假 DOM，无真实浏览器/网络依赖。

### 本次改造已验证记录（2026-12-17，全局知识库改造）

- 实现事实（文档同步时按源码核对）：`lib/home.js` 的 `knowledgeRoot()` 支持 `DSH_DEV_KNOWLEDGE_ROOT` 覆盖；`index.js`、`lib/routes.js`、`lib/tools.js`、`lib/panel.js`、`lib/seed.js`（`SEED_VERSION = 24`）与 `client.js` 已改为全局根/全局面板；`package.json` 的 `files` 显式包含默认数据；`scripts/prepublish-check.mjs` 与 `test/test-bundle-install.mjs` 已有打包数据断言。产品定位与理念见 `KNOWLEDGE.md`。
- 验收命令与通过标准：与上方「验证命令与通过标准」相同——`npm run check:all` 退出 0（10 个 check + 当前 23 个 test 脚本），`npm run check` / `node check/check-public.mjs` / `node scripts/prepublish-check.mjs` 通过，`test-bundle-install.mjs` 的 tarball 数据断言通过。
  （2026-12-17 最底层入库 + 任意层级新建 + 工作区公有/私有与 git 同步：新增测试文件与用例由另一模块并行加入 `package.json` 的 `scripts.test`，本模块不写死脚本数量；测试命令仍以 `package.json` 的 `scripts.test` 与 `npm run check:all` 为准，文档同步阶段未运行产品测试。）
- 全局化回归测试（2026-12-17 已完成，task-12）：`npm run check:all` 退出 0；10 个 check 全过、16 个测试脚本全过（当时数字；2026-12-17 返工后为 23 个脚本，见下节）；日志 `test-artifacts/check-all.log`。摘要：`test-store.mjs` 536 passed / 0 failed；`test-brain.mjs` 70 passed / 0 failed；`test-tools.mjs` 37 assertions passed；`test-compat-03.mjs` 27 checks passed + 10 deliberately broken samples rejected and restored；`test-bundle-install.mjs` 48 files；notebook / diary-replies / canvas-performance / cold-session-routes / mixed-injection / state-locks / subtrees / left-entry / panel-listing / panel-route / demo-seed 均 passed。测试前后真实插件根 `.dsh-dev-knowledge/` 文件一致（仍只有原 6 个文件，size/mtime tick 未变），`test-artifacts/tmp` 在测试运行后不存在。隔离：15 个测试脚本调用 `isolateProcess(name)`（详见上方「测试隔离方式」）；`test-bundle-install.mjs` 未改隔离。未新增测试文件、未改 `package.json`，`npm test` 仍为 16 个脚本、顺序不变。关键回归断言：`/panel` 有/无/未知 session 与不同工作区返回 byte-identical 全局 HTML、首页三卡 `rules → solutions → apps`；`/state` 不同工作区会话读同一全局 `bases`；`/workspaces` 单一 `global` 条目；`test-left-entry` 中 `MainPanel` 无 Session 渲染全局 iframe（无 session 参数）、有 main Session 带 `?session=main`，`NoSession` 仍导出但不再使用；`test-tools` 中 ingest/image 来源按会话工作区解析、数据/附件落全局根、越界拒绝、另一工作区可读；`test-demo-seed` 首页只列 `rules/solutions/apps` 并过滤 `welcome`；`test-panel-route` 固定配置 `s-tools/s-method/s-formula` 但数据只有 `c-b/c-a` 时不虚构固定根、按原顺序展示。旧工作区假设用例（`/panel` 缺 session 400、`MainPanel` 无会话 `NoSession`、`/workspaces` 多工作区、按会话 cwd 解析库、`bases.length === 1` 作为全局根断言等）已改为全局语义。
- 真实 GUI 截图证据（相对插件目录 `test-artifacts/global-kb-2026-12-17/`）：
  - `07-panel-open.png`：真实 DSH 窗口中打开「中枢苏达」，首页显示规则 / 方案 / 应用三张类目卡（规则卡含 r-agent/r-project/r-collab 计数，方案卡 s-tools/s-method/s-formula，应用卡 a-guide/a-plugin/a-api）。
  - `08-panel-after-switch-session.png`：切换会话后的界面截图（当前主会话不是知识库会话时看到的是会话界面，不是知识库卡片）。
  - `09-panel-from-github-workspace-session.png`：**已知限制证据**——在未重启的旧宿主进程中，宿主 `lib/routes.js` 仍是旧代码，按 session 的 cwd 读取 `.dsh-dev-knowledge`，该工作区没有默认数据，首页只剩空态「+ 新建知识库」。重启 DSH 加载新宿主后需重新打开复核；该截图不能当作全局首页失败的产品缺陷，也不能当作通过证据。
  - `15-settings-knowledge.png`、`16-settings-knowledge-global.png`、`16-settings-knowledge-global-crop.png`：**旧截图（历史记录）**——当时设置 → 知识库只剩一份「全局知识库」视图，显示全局数据目录、附件读取方式、记录调用过程开关、各库默认开关与「默认按需/默认全文」注入方式；2026-12-17 返工后宿主设置页的知识库区块已移除，该设置页视图已被面板「知识库设置」页取代，**以 `test-artifacts/screenshots/r5-settings.png` / `r5-settings-workspace.png` / `r5-settings-workspace-public.png` 为准**。
  - `verify-settings.mjs`：设置页运行时冒烟脚本（假 React/fetch，覆盖全局单条、旧宿主多工作区、缺字段三种 `/workspaces` 形状渲染以及写入请求；运行方式见上方命令，非 npm test）；`settings-snippet.js` 为被测源码片段参考。
- 相关真实 GUI 截图（相对插件目录 `test-artifacts/gui-fix-2026-12-17/`，由 task-5 产出，用于补充首页三卡与规则类目页在真实窗口中的视觉证据；最终证据为 `21-home-three-cards.png`、`22-rules-category.png`、`23-agent-topics.png`，`17`–`20` 是过渡截图不采信）：`21-home-three-cards.png`（首页三张类目卡）、`22-rules-category.png`（规则类目页 Agent 规范/项目规范/协作规范）、`23-agent-topics.png`（Agent 规范题目列表）。注意该目录的 `RESULT.md` 记录的是宿主未重启时的「切回知识库工作区会话才显示」旧状态，属于全局化改造前的行为，不能作为当前架构结论。
- 已知限制：
  - 宿主 `lib/routes.js`、`lib/home.js` 等宿主侧改动必须重启 DSH（或 `plugin_manager` 禁用再启用）才生效；仅刷新客户端页面不会更新宿主路由。重启前旧进程可能仍按 session 工作区显示空态或旧设置页（见 `09-panel-from-github-workspace-session.png`）。
  - 面板 iframe 只在挂载时加载 `/panel`，知识文件变化不会自动重挂（切换左侧入口再切回或刷新宿主页面后看到最新内容）；主面板 `/panel` 为只读展示页，真实写入走宿主路由或 `devkb_*` 工具。
  - 旧工作区数据不会自动迁移；跨会话精华自动汇总/归档（会话入库为按会话手动触发「入库到中枢」）、向量检索、云端同步均未实现。

### 本次改造已验证记录（2026-12-17，会话入库 task-21 收尾）

- 新增测试 `test/test-session-ingest.mjs`（初版 113 checks，task-22 修复后 119 checks，`isolateProcess('session-ingest')` 隔离），已加入 `package.json` 的 `scripts.test`（排在 `test-compat-03.mjs` 之后，第 17 个脚本）。
- 测试命令与结果（在插件目录 `dsh-dev-knowledge` 下）：
  - `node --check test/test-session-ingest.mjs` → 无输出，退出码 0。
  - `node test/test-session-ingest.mjs` → task-21 初版 `session-ingest: 113 checks passed, 0 failed`，task-22 修复后 `session-ingest: 119 checks passed, 0 failed`，退出码 0（修复前 3 个失败均为测试断言与实现不符：tool call/result 共用 id 去重后为 3 条；`normalizeCandidates` 对同类同标题去重后 5→4 条；`buildRefinePrompt` 超长截断取最后 `maxChars` 字符 `fghij`）。
  - `npm run check` → 10 个 check 全 `ok`，退出码 0（`check/check-identifiers.mjs` 修复：import/export 语句先整体置空再扫描使用，避免把 `import { x as y }` 里的 `as` 与别名当作未声明标识符）。
  - `npm test` / `npm run check:all` → 见本节最终实测（收尾时执行）。
- 文档同步：`DESIGNER.md`（功能 8.1 会话入库、路由动作、开发工具模块/测试清单、测试方法 16→17 与通过标准、本条记录）、`DESIGN.md`（会话入库约定与路由动作）、`CHANGELOG.md`（未发布节新增条目）；`check/check-actions.mjs` 无需改（入库请求走 `ingestFetch`，不经 `client.js` 的 `post()`，不触发双向核对）。
- 真实 GUI 截图证据（相对插件目录 `test-artifacts/`，2026-12-17 task-22/round2 验证阶段产出，补齐 task-21 时未点击验证的界面入口）：
  - `gui-real-shell-panel.png`：真实 DSH 窗口打开「中枢苏达」主面板，首页显示规则 / 方案 / 应用三张类目卡（含计数与摘要）。
  - `gui-real-shell-menu.png`：侧栏会话右键菜单展开，可见「入库到中枢」菜单项与会话前的红色状态圆点（红色=从未入库）。
  - `gui-real-settings-kb.png`：**旧截图（历史记录）**——task-22 修复前设置 → 知识库页的「全局知识库」视图与模型选择器（下拉当时显示「暂无可用模型」）；该宿主设置页区块已在 2026-12-17 返工移除，模型选择器迁到面板「知识库设置」页，以 `test-artifacts/screenshots/r5-settings.png` 为准。
  - round2 新增截图（`test-artifacts/round2/`，由 round2-ui-evidence 在真实 GUI 中点击验证）：`gui-settings-model-dropdown.png`（设置页模型下拉展开）、`gui-settings-model-selected.png`（选中模型后的回显）、`gui-ingest-running.png`（入库中进度球）、`gui-status-green.png`（入库完成后的绿色状态点）、`gui-status-yellow.png`（入库后产生新对话的黄色状态点）、`evidence.md`（每步 HTTP 响应/回显/截图要点）。这些文件以 round2-ui-evidence 的最终交付为准，本记录定稿时按实际取得情况填写；未取得的文件标注「待补/未取得」，不编造。

### 本次改造已验证记录（2026-12-17，知识库质量问题修复）

- 实现事实（按源码核对，行号为 2026-12-17 改后源码）：
  - 关键词：`lib/brain/taxonomy.js:147 buildKeywordLayers`（L1 单值类型词；L2 缺失为 `[]` 不回退层名；L3 经 `lib/brain/bm25.js:161 extractKeywords` 清洗去 Markdown/标点碎片、单字、type/layer 元数据词与停用词；`all` 合并去重写入 `node.keywords`）；`lib/brain/write.js:191 buildNodeMeta` 的 `keywords` 只取显式 `keywords`（`normalizeStringList(args?.keywords ?? existing?.keywords, 16)`），不再把 `keywordLayers` 平铺进 `keywords`。
  - 检索：`lib/brain/search.js` 的 `matchesFilters` L144 / `resolveIncludeRejected` L165（默认排除 `layer==='rejected'`，仅 `options.includeRejected===true`、`filters.includeRejected===true` 或 `filters.layer==='rejected'` 纳入）/ `tier1Prefilter` L179（软加权预筛含正文命中与候选上限 80，返回 `{candidates, scanned, filtered, matched, ms}`）/ `searchDocs` L295（短语加分 title 1.6×、keywords 1.25×；中文短语未整体出现且命中 token 全为单字时 ×0.6 降噪，L330/L347）/ `normalizeForDedup` L410 / `textSimilarity` L415（Dice bigram，一方≥20 字且被包含视为 1）/ `dedupeRanked` L438（同归一化标题或正文相似度≥0.75 只留最高分）/ `listDocs` L498；查询与无查询分支均去重，`counts`（L373）与 `listDocs` 同规则排除 rejected；`lib/brain/service.js` 的 `gatherDocs` 同步 `includeRejected`。注意：`includeRejected` 目前只在库 API 层（`options`/`filters`）可用，`devkb_search`/`devkb_list` 工具参数未加 `includeRejected`，模型侧查 rejected 需用 `filters.layer:'rejected'`。
  - 存储与写入：新增 `lib/fsjson.js`（`writeText` L20、`writeJson` L42、`readJson` L47、`serialize` L61：临时文件 `${path}.${pid}.${n}.tmp` + rename，EPERM/EACCES/EBUSY 最多 6 次重试，退避 `10*2**attempt` ms，失败清理 tmp，按 key 串行队列）；`lib/store.js` 的 `saveBase` 走 `serialize`+`writeBaseFile`（L166/L167，日记库仍 `seal`）；`lib/brain/write.js` 的 `writePending` 走 `serialize`+`writePendingFile`（L174/L175）；`devkb_select` 在 `serialize` 内读改写 `selection.json`（保留 order/inject/live/diary 等任意字段）。`lib/brain/write.js`：`nearDuplicateOf` L86；`commitNode` L234 在精确 `contentHash` 去重后、冲突检测前，对仅新节点（`!existing`，且 `onDuplicate!=='override' && onConflict!=='override'`，L284-290）做近似重复拦截（同 type/layer、跳过 removed；标题归一化相等且长度≥4 → reason `title`；或 token 集合 Jaccard≥0.85 且双方 token 数≥8 → reason `body`），命中返回 `{action:'near-duplicate', similar, matches:[{id,title,reason}], message}` 且不落盘（`service.js:154-157` 返回 `created:false`），`onDuplicate:'override'` 或 `onConflict:'override'` 放行；`lib/tools.js:387` 的 `devkb_write` 新增 `onDuplicate`（defer|override）参数透传，L473 返回 near-duplicate 文案。
  - 注入预算：`lib/outline.js` 的 `INJECT_LIMIT = 24000`（L166）；`renderMixedBase` L270 第 4 参 `options = {}`，`overBudget` 说明行 L288-289；`renderOutline` L351-358 整库 `inject:'full'` 且 `whole.length > INJECT_LIMIT` 时改走 `renderMixedBase(base,'full',{}, {overBudget: whole.length})`，按节点 DFS 顺序装填，`used + fullText.length <= 24000`（L307，`used` 只累计已装填节点全文），放不下的节点降级摘要并带 `（全文额度不足，本节点暂按需读取）`；不再整库回退摘要；`whole.length <= 24000` 仍整库全文（L351），always 3000 额度（L444）与 `nodeInject` 覆写逻辑不变。
  - 测试注册：`package.json` `scripts.test` 末尾注册 `test-keywords.mjs`、`test-search-quality.mjs`、`test-storage-dedup.mjs`、`test-inject-budget.mjs`（共 21 个脚本）；21 个脚本（含 `test-bundle-install.mjs`，`isolateProcess('bundle-install')`）都调用 `test/test-support.mjs` 的 `isolateProcess(name)`。
- 本轮验证（在插件目录 `dsh-dev-knowledge` 下执行，2026-12-17 实测）：
  - `node scripts/normalize-keywords.mjs --help` → 退出 0，打印用法与选项（`--root`/`--dry-run`/`--apply`/`--json`/`--help`）。
  - 迁移脚本隔离冒烟（临时根 `test-artifacts/tmp/normalize-probe2`，复制 `rules.json`/`solutions.json`/`apps.json`，隔离目录由 `isolateProcess` 同层 `test-artifacts/tmp` 承载）：`--root <tmp> --dry-run` 退出 0，三个库文件 SHA256 前后不变（`合计：3 个库，84 个节点，84 个节点将变化（未写任何文件）`）；`--apply` 退出 0（`84 个节点已更新，写回 3 个库`）；连续第二次 `--apply` 退出 0（`0 个节点已更新，写回 0 个库`，幂等）。
  - `npm test` → 退出 0，21 个脚本全部通过（第 2 轮修复后实测；括号内为第 1 轮时数字）：`test-keywords.mjs` `25 passed, 0 failed`（25）；`test-search-quality.mjs` `46 passed, 0 failed`（28）；`test-storage-dedup.mjs` `67 checks passed`（49）；`test-inject-budget.mjs` passed（含 rejected 场景 6）；`test-store.mjs` `536 passed, 0 failed`；`test-brain.mjs` `70 passed, 0 failed`；`test-tools.mjs` `37 assertions passed`；`test-session-ingest.mjs` `141 checks passed, 0 failed`（129）；`test-compat-03.mjs` `27 checks passed, 10 deliberately broken sample(s) rejected and restored`；`test-bundle-install.mjs` 通过（49 files）。
  - `npm run check` → 退出 0，10 项全 `ok`。
  - `node scripts/prepublish-check.mjs` → 通过；`node check/check-public.mjs` → `ok`。
- 未验证点：未在真实 DSH 窗口中对本轮改动做界面点击验收（前序 GUI 证据见上文各节，本轮仅跑命令与隔离脚本验证）；未对真实插件根 `.dsh-dev-knowledge/` 执行 `--apply` 迁移（冒烟只在隔离临时根进行，真实数据是否迁移由用户决定）。

### 本次改造已验证记录（2026-12-17，第 2 轮修复：rejected 排除 / 读改写事务串行 / 默认数据回退 / 检索关键词清洗）

- 第 2 轮修复事实（行号按 2026-12-17 改后源码逐个 grep 核对）：
  - **注入侧排除 rejected（fix-rejected）**：`lib/outline.js` 的 `flattenBase`（L175，跳过 rejected L190）、`renderMixedBase`（L270，`excluded` L273、跳过 rejected 子节点提升 L296-299、links 过滤 L324）、`renderOutline`（L329，`excluded` L372、跳过 rejected L378/L410-414/L418、`liveLinks` 过滤 L424）和 always 常驻块（L440-442 过滤 removed 与 rejected）默认跳过 `layer==='rejected'` 节点（子节点提升，被排除节点不输出标题/正文/id）；`freshnessOf`（L225）对 `base.nodes` 加 `Array.isArray` 防御（L228）且不计 rejected（L229）。`test/test-inject-budget.mjs` 追加场景 6（L90-158，rejected 排除）。
  - **读改写事务整体串行（fix-storage-tx）**：`lib/store.js:153 writeBaseFile(path, base)` 底层落盘（不加锁），`saveBase`（L166）保留 `serialize` 包装（L167），`renameBase`（L65，serialize L70）/`removeBase`（L89，serialize L91）读改写整体 `serialize`；`lib/brain/service.js:110 saveNode` 的 loadBase→upsertNode→commitNode→writeBaseFile 整体 `serialize(path)`（L118，落盘 L158），deduped/deferred/near-duplicate 在 L154 返回 `created:false` 不落盘，`reviewNode`（L236，serialize L250）整体串行；`lib/tools.js:574/622/654` 的 `devkb_link`/`devkb_unlink`/`devkb_remove_node` 整段 `serialize(path)` 写 `writeBaseFile`（L585/591/625/657）；`lib/brain/write.js:158 pendingPath`、L169 `writePendingFile`、L174 `writePending`（serialize L175）保留包装，`commitNode` L318-334 的 pending 读→push→`writePendingFile` 在 `serialize(pendingPath(cwd))` 内整体执行，pending 项 id 带随机后缀（L321：`'p'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,6)`）防同毫秒重复。`lib/session-ingest/write.js:202` `counts` 新增 `nearDuplicate`，L230 对 `action==='near-duplicate'` 计数、L231 未知 action 计 `error`，保证 `counts` 合计等于 `total`。测试：`test/test-storage-dedup.mjs` 新增第 4 节 21 checks（L238 起，总 67），`test/test-session-ingest.mjs` 新增隔离守卫 2 条（L106-111：`knowledgeRoot()` 返回隔离根且不等于 `PLUGIN_ROOT`）+ near-duplicate 计数 2 条（L437/L441，总 141）。
  - **默认数据回退（fix-default-data）**：`dsh-dev-knowledge/.dsh-dev-knowledge/{apps,rules,solutions}.json` 已用 `git restore` 恢复 HEAD，撤销 2992 行 session-ingest 追加节点（apps 21→12、rules 30→11、solutions 33→11），`welcome.json` 未动；`git diff --stat` 对这三个文件为空，`git status --porcelain` 该目录无条目。随包默认数据已恢复 HEAD，测试隔离不写默认库。
  - **检索关键词清洗（fix-search-keywords）**：`lib/brain/bm25.js` 导出 `isMetadataKeyword`（L146）、`cleanKeyword`（L152）；`FIELD_WEIGHTS` 去掉 `layer`/`type`（L72-80，`title 3/keywords 3/keywordLayers 2/tags 2/aliases 2/body 1`），`KEYWORD_FIELDS = keywords/keywordLayers`（L83），`documentTokens`（L86）对 keywords/keywordLayers 先 `cleanKeyword` 再切词。`lib/brain/search.js` 新增 `usableKeywords`（L73）与 `flatKeywords`（L90，只取 `keywordLayers` 的 L2/L3 清洗去重，L1 类型词不参与）；`docsOfBases` 的 `keywordFlat`（L116）、`matchesKeyword`（L129）、`tier1Prefilter` 的 `kw`（L192-195）、`searchDocs` 的 BM25 输入（L320-321）与短语加分（L338-341）、`countsOf`（L276）均用清洗后关键词。`test/test-search-quality.mjs` 追加 f 段 18 项（L247 起，总 46）。
- 第 2 轮验证命令与真实结果（在插件目录 `dsh-dev-knowledge` 下执行，2026-12-17 16:55，日志 `test-artifacts/tmp/fix-docs-round2-test.log`）：
  - `npm run check` → 退出 0，10 项全 `ok`（含 `nothing machine-specific or personal in the published files`）。
  - `npm test` → 退出 0，21 个脚本全部通过，未重跑、无失败项：`test-keywords.mjs` `25 passed, 0 failed`；`test-search-quality.mjs` `46 passed, 0 failed`；`test-storage-dedup.mjs` `67 checks passed`；`test-inject-budget.mjs` passed（含 rejected exclusion）；`test-session-ingest.mjs` `141 checks passed, 0 failed`；`test-store.mjs` `536 passed, 0 failed`；`test-brain.mjs` `70 passed, 0 failed`；`test-tools.mjs` `37 assertions passed`；`test-compat-03.mjs` `27 checks passed, 10 deliberately broken sample(s) rejected and restored`；`test-bundle-install.mjs` `49 files`。
  - 默认数据核验：`git diff --stat -- dsh-dev-knowledge/.dsh-dev-knowledge/{apps,rules,solutions}.json` 输出为空（退出 0），`git status --porcelain -- dsh-dev-knowledge/.dsh-dev-knowledge/` 无条目；`package.json` `scripts.test` 已含 keywords/search-quality/storage-dedup/inject-budget 四个新测试（`node -e` 校验均 true，未改 `package.json`）。

### 第 3 轮复验记录（2026-12-17，会话入库右键菜单状态显示，真实 GUI 复验）

- 证据目录 `test-artifacts/verify/`（`report.md`、`evidence.json`、`npm-test.log` 与截图 `ingested-loading.png` / `ingested-loading-menu.png` / `ingested-final.png` / `ingested-final-menu.png` / `uningested-loading-menu.png` / `uningested-red.png` / `uningested-red-menu.png` / `error-state.png` / `error-state-menu.png`）：`npm test` 退出 0（21 脚本全过，`session-ingest: 146 checks passed, 0 failed`）；`npm run check` 退出 0（10 项全 `ok`）。真实 DSH GUI（57710）：已入库会话 loading 空心灰「读取中…」→ yellow「有新对话，可更新」；未入库 loading → red「未入库」；CDP 注入 500 → error 空心红褐「读取失败：…」；10.5s 内 `maxInFlight=1`（轮询去重生效）。
- 已知局限：复验时宿主进程 37280 启动于 15:40:45，早于 `lib/session-ingest/routes.js` 修改时间 16:59:09，运行中服务端仍是旧代码（客户端 bundle 已含新标记），宿主侧响应仍 5.3–5.6s、未知会话约 5.5s；服务端 `colorCache`/`?session=` 只算目标会话的线上收益需重启 DSH 或重载插件后复测，不声称 <1s。诊断与根因见 `test-artifacts/diagnose/report.md`，修复条目见 `CHANGELOG.md`「修复（会话入库右键菜单状态显示）」。
