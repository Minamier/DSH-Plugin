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

写入管线为每个节点自动生成 `keywordLayers = { L1, L2, L3, all }`（`lib/brain/taxonomy.js: buildKeywordLayers`）：

- **L1 类型层**：由 `type` 及其同义词、标签生成（如 `rule` → 规则/规范/约束；`code` → 代码/源码/仓库/架构）。
- **L2 领域层**：来自 `source`/`sourcePath` 路径首段、`tags[0]`、显式关键词。来源用 `/` 拼接，不把文件名和目录名粘成一个词。
- **L3 主题层**：`extractKeywords(title + body)` 的高频 bigram（中文按单字+bigram，英文按词）。
- 合并去重后写入 `node.keywords` 与 `node.keywordLayers`；`l1/l2/l3` 也在 `keywordLayers.layers` 里。

### 3. 两级检索（`lib/brain/search.js`）

1. **第一级 · 预筛**：按 `base`/`layer`/`type`/`state`/`tag`/`keyword` 过滤 + 对 `title/keywords/tags/aliases` 做关键词匹配（不做正文），候选上限 80，返回 `tier1={candidates,scanned}`。
2. **第二级 · BM25 精排**：`BM25Index`（K1=1.2, B=0.75；中文单字+bigram），字段权重 `title 3/keywords 3/tags 2/aliases 2/keywordLayers 2/layer 1/type 1/body 1`（`lib/brain/bm25.js: FIELD_WEIGHTS`）。
3. 返回统一信封：`{ok, query, filters, tier1, tier2, total, returned, offset, limit, completeness, items, counts, truncated, note}`；无命中时 `note` 说明已扫描全部节点，截断时 `completeness=false`，不谎报「没有」。
4. `devkb_list` 提供无关键词枚举（`lib/brain/search.js: listDocs`），按 updated/created/title/hits 排序，带 `counts.byLayer/byType/byState`。

### 4. 写入管线（`lib/brain/write.js` + `lib/brain/service.js`）

`commitNode` 是唯一写入口（`lib/brain/service.js: saveNode` → `commitNode`）：

- **判重**：`contentHashOf(title, body)` 与同库已有节点相同 → `action: 'deduped'`，不新增、不落盘。
- **冲突检测**：同 `layer` + 同 `type` 下相反断言（否定词/数值/日期差异，`conflictWith`）→ 默认 `action: 'deferred'`，候选写入 `.dsh-dev-knowledge/pending.json`；用户确认旧结论作废后传 `onConflict: 'override'` 才覆盖。
- **元数据构建**：`buildNodeMeta` 生成 type/layer/state/tags/aliases/keywords/keywordLayers/inject/writeMode/source/sourcePath/contentHash。
- **事件流单一真值**：每次写入追加到 `events.jsonl`（append-only 哈希链，`prev`/`hash`），节点 JSON 是投影。`appendEvents` 写到全局数据目录 `<插件根>/.dsh-dev-knowledge/events.jsonl`（默认插件根；测试用 `DSH_DEV_KNOWLEDGE_ROOT` 隔离）。
- **子代理隔离**：`isSubagentExec(exec)` 为真（delegationDepth>0）时拒绝写库，避免调研/RAG 污染。
- **错误可修复**：`withFixSteps` 让拒绝/异常带修复步骤；`by`/`session_name` 是结构化事实，不接受空声明。
- 复核：`reviewNode` 追加 `reviews: [{by, verdict, state, at, hash, evidence}]`、更新 `state`，并追加 `review` 事件。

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
| `devkb_write` | 写/改节点，走 `commitNode` 管线；支持 `type/layer/state/tags/aliases/keywords/inject/onConflict`，返回分类摘要 |
| `devkb_ingest` | 把当前会话工作区内的文件（`path`，相对会话工作区解析并校验越界）或文本（`text`）导入为全局库的 doc-rag 节点 |
| `devkb_verify` | 复核节点（verified/doubted/expired，需 `by`）；不带 `node` 时校验事件链并列出待复核队列 |
| `devkb_link` / `devkb_unlink` | 连/断关联线，注释必填 |
| `devkb_remove_node` | 标记移除（可还原） |
| `devkb_select` / `devkb_remove_base` | 默认/会话开关 / 标记移除库 |
| `devkb_show_images` | 把节点图片交给模型 |

### 7. 路由（`lib/routes.js`，前缀 `/dsh-dev-knowledge`）

前缀路由由宿主以 `auth: 'required'` 注册（DSH 0.3 的 WebRoute 默认鉴权为 required，显式声明并纳入回归测试，未登录请求返回 401）。所有读写都指向全局根（`knowledgeRoot()`），请求中的 `workspace`/`session` 不再决定数据目录；`session` 只保留日记与会话级开关语义：

- `GET /panel`（可选 `?session=<id>`）：返回注入全局知识库数据的 HTML（`no-store`）；有/无/未知 `session` 都返回同一全局三卡页面（旧「缺 session 返回 400」已移除）。
- `GET /state`（可选 `?session=<id>`）：返回 `{ok, bases, enabled, live, attachmentMode, inject, lingshu?}`，按全局根读取；`session` 只影响会话级选择/日记。`readPanelState` 只在真的读到灵枢记忆（`lingshu.base` 非空）时才挂虚拟只读库 `ls-lingshu`。
- `GET /workspaces`：返回单一全局条目 `{global: true, scope: 'global', sessionId, name: '全局知识库', cwd, dataDir, bases: 非日记库, enabled, live, attachmentMode}`，保留旧字段兼容；`dataDir` 为全局根。
- `GET /asset?path=assets/<16 位 hex>.<ext>`：从全局根 `.dsh-dev-knowledge/assets/` 读取附件（白名单路径）。
- `PUT/POST /<action>`：要求 JSON `content-type`；动作全集：`selection`、`live`、`attachmentMode`、`search`、`list`、`ingest`、`verify`、`assetBytes`、`putAsset`、`createNode`、`purgeNode`、`removeNode`、`diary`、`diary-get`、`diaryreplies`、`diaryreply`、`revert`、`activity`、`parent`、`width`、`shape`、`collapse`、`color`、`order`、`nodeInject`、`inject`、`name`、`layout`、`rename`、`remove`、`linkNote`、`changes`。注意没有 `/diary-reply` 路径：读回复用动作 `diaryreplies`，写回复用 `diaryreply`（要求会话属于当前请求，拒绝携带 `workspace` 字段）。`pending`/`getNode`/`review` 不是 HTTP 动作名；动作清单以 `check/check-actions.mjs` 与 `lib/routes.js` 实际分支为准（见 `DESIGN.md` 契约表）。

### 8. 前端（`client.js`）

**入口与会话**

- **左侧入口**：`sidebar.panellist`（`id: 'zhongshu-suda'`、`label: '中枢苏达'`）+ `main`（同 key）。`MainPanel` 用 `useSessions` 取当前主会话只为 iframe 附加可选 `?session=<id>`；**没有会话也渲染 `/dsh-dev-knowledge/panel` 全局 iframe**，不再有 `NoSession` 空态，也不依赖工作区。右侧栏 tab 已删除。下方「列表页 / 详情页」描述的是 `client.js` 内置 `Body` 的富交互实现（当前仅通过 `__logic` 导出与测试使用）；slot 实际展示的是宿主 `/panel` 注入的全局面板页（首页固定三张类目卡 规则/方案/应用 + 阅读/画布视图）。两者读写同一份全局 `.dsh-dev-knowledge` 数据，节点写入由宿主路由或 `devkb_*` 工具完成。

**设置页（全局知识库，`KnowledgeSettings`）**

- 读取 `/workspaces` 的单一全局条目（兼容旧宿主多条目形状：优先 `global`/`scope === 'global'` 条目，否则取名称含 `dsh-dev-knowledge` 的条目或首项），显示「全局知识库」标题及副标题、**全局数据目录**（`dataDir`）、附件读取方式（按需/必须）、记录调用过程开关（`live`）、各库默认开关（`selection`，`scope: 'workspace'` 作为旧字段名表示全局默认）与注入方式（默认按需/默认全文，`inject`）。不再按工作区列出多份知识库。写入 `attachmentMode` / `live` / `selection` / `inject`；为兼容尚未重启的旧宿主仍附 `workspace`/`session` 字段，新宿主忽略。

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
- **slots / 标准 prop**：`sidebar.panellist(list)`、`main(keyed)`、`settings.section(list)` 仍存在；`useSessions` 是 `SnapshotSelectorHook<SessionListState>`；`workspaceFiles` 的 `list/read/changes` 签名未变。`MainPanel` 无会话也渲染全局 `/panel` iframe；`KnowledgeSettings` 只显示单一全局知识库视图。
- **cordis.patch.yml** 未改。

## 使用方法

### 安装

- npm：包名 `dsh-dev-knowledge`，在 DSH「添加插件」里填它；或在 profile 目录 `pnpm add dsh-dev-knowledge@latest`，并把 `dsh-dev-knowledge` 加入该 profile 的 `dsh.profile.bundles`（保留已有条目）。仅加 dependencies 不会应用插件补丁。安装/升级后重启 DSH。
- 源码：profile 的 `package.json` 中 `"dependencies": { "dsh-dev-knowledge": "link:<仓库路径>" }`，`dsh.profile.bundles` 加入 `dsh-dev-knowledge`。
- 改 `client.js`（面板）刷新页面即可；改 `index.js` / `lib/*`（宿主）需重启 DSH（或通过 `plugin_manager` 禁用再启用插件）。已知限制：宿主 `lib/routes.js` 的改动在未重启的旧宿主进程中不生效，旧进程仍可能按 session 的工作区路径读取 `.dsh-dev-knowledge`（见下方 2026-12-17 截图 `09-panel-from-github-workspace-session.png`），重启 DSH 后需复核。

### 基本流程

1. 安装后重启，**左侧栏出现「中枢苏达」**（点击打开主面板；没有当前会话也能打开）。首次启动会在全局数据目录种下教程库「怎么用这个知识库」；所有工作区/会话共享同一份全局数据，首页固定三页「规则 → 方案 → 应用」。
2. 让模型写入：`devkb_write`（工具会要求先给 `session_name`），或让模型/面板导入文档：`devkb_ingest` / 面板「导入文档」。写入统一落全局数据目录；`devkb_ingest` 的 `path` 相对当前会话工作区解析并校验越界。
3. 模型检索：先 `devkb_search`（关键词分层预筛 + BM25 精排，可带 layer/type/state 筛选）再 `devkb_read` 读全文；不知道关键词时用 `devkb_list`。
4. 复核：`devkb_verify(base, node, verdict, by, evidence)` 改验证态；`devkb_verify()` 校验事件链并查看 `pending.json` 待复核队列。
5. 面板：首页固定三张类目卡（规则 → 方案 → 应用），进入类目后二层子分类按配置固定顺序；顶部搜索框做两级关键词检索；节点徽章显示分类与验证态。设置 → 知识库只有一份「全局知识库」视图（显示全局数据目录、各库默认开关与注入方式）。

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

### 回退与兼容

旧版本/手工放入的库 JSON 没有 `type/layer/state/keywords` 字段：读取时按默认 `memory/project/unverified` 处理；`devkb_search`/`devkb_list` 仍能检索到它们（基于 title/body/tags）。`pending.json` 已加入 `NOT_A_BASE`，不会被当作知识库读取。

全局化兼容：`GET /workspaces` 只返回一个全局条目，但保留旧字段（`sessionId/cwd/bases/enabled/live/attachmentMode`）并新增 `global/scope/dataDir`；`KnowledgeSettings` 同时能读新单条形状与旧宿主多工作区形状；客户端写入仍附 `workspace`/`session` 字段，新宿主忽略（`scope: 'workspace'` 是历史字段名，语义为全局默认）。`session` 参数与 `.sessions/<id>.json` 仍用于日记与按会话开关。旧工作区里的 `.dsh-dev-knowledge` 数据**不会自动迁移**到全局根，需要时手工复制库 JSON（或导入）到全局数据目录。

DSH 0.3 兼容回退：没有 `workingDirectory` 服务时一律用 `header.cwd`（见 `sessionWorkspace`）；changes 流同时识别 0.3 的 `change` 与旧 `changed` 帧；没有 `remote.$stream` 时回退直接迭代 `changes()`；`unwrap` 同时支持 `{ok:true,value}` 与直接返回值两种旧格式。

## 开发工具

- 纯 Node 内置模块，**无第三方依赖、无构建步骤**，Node v24.x。
- 入口：`index.js`（宿主插件，注册工具/路由/注入点）与 `client.js`（面板，只依赖 `react` 与宿主全局）。
- 核心模块：`lib/brain/{taxonomy,bm25,events,write,search,ingest,service}.js`；全局根 `lib/home.js`；数据层 `lib/store.js`、`lib/state.js`、`lib/seed.js`；面板数据/模板 `lib/panel.js`、`lib/panel-config.json`、`demo.html`；路由 `lib/routes.js`；工具 `lib/tools.js`；注入/大纲 `lib/outline.js`、`lib/inject.js`；日记 `lib/diary-replies.js`、`lib/session.js`；Office 提取 `lib/office.js`；灵枢只读投影 `lib/lingshu.js`。
- 自写静态检查（不依赖 acorn，位于 `check/`）：`check/check-client-loads.mjs`（client 可装载）、`check/check-scope.mjs`（作用域）、`check/check-actions.mjs`（client `post('x')` 与 routes `action === 'x'` 双向核对）、`check/check-identifiers.mjs`、`check/check-tdz.mjs`、`check/check-props.mjs`、`check/check-promise.mjs`、`check/check-duplicate-keys.mjs`、`check/check-placement.mjs`、`check/check-public.mjs`（发布文件不得含本机绝对路径、私人邮箱、个人节点 id）。
- 测试脚本（`package.json` scripts.test，位于 `test/`）：`test/test-store.mjs`、`test/test-brain.mjs`、`test/test-tools.mjs`、`test/test-notebook.mjs`、`test/test-diary-replies.mjs`、`test/test-canvas-performance.mjs`、`test/test-cold-session-routes.mjs`、`test/test-mixed-injection.mjs`、`test/test-state-locks.mjs`、`test/test-subtrees.mjs`、`test/test-left-entry.mjs`、`test/test-bundle-install.mjs`、`test/test-panel-listing.mjs`、`test/test-panel-route.mjs`、`test/test-demo-seed.mjs`、`test/test-compat-03.mjs`（0.3 兼容回归 + 坏样本）。
- 真实 GUI 验证辅助：`scripts/gui-verify.ps1`（`-Action max|shot|click|esc|type|reload|list|foreground`，`-ProcessId <pid>`、`-Out <png>`）与 `test-artifacts/gui-fix-2026-12-17/gui.ps1`（本轮 GUI 操作脚本）；仅用于本机人工验证，不属于发布包（`_临时/` 已被忽略，不在仓库内）。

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
2. **单元测试**：`npm test`（16 个脚本，顺序固定）全部通过；新功能必须带对应测试用例（全局化语义断言写进既有脚本，不新增依赖真实数据的用例）。
3. **安装冒烟**：`test/test-bundle-install.mjs` 用 `npm pack` 打出 tarball 并安装到隔离 profile，按包名 import、加载 client factory、校验运行时文件与内置知识数据（welcome/rules/solutions/apps JSON 可读、`selection.enabled` 含 `rules/solutions/apps`、不含 `activity.log` 等运行产物）；真实 DSH 内加载需重启宿主后确认面板与设置页。
4. **失败输出**：任何验证失败必须给出具体文件/用例/字段与期望值、实际值（脚本打印断言前缀与 `actual/expected`），不能只给 0/1 或「通过」。
5. **已知坏样本**：每个关键检查配一个故意造出的违规样本，确认检查真的会失败，再恢复（见下方「已知坏样本」；坏样本不得留在真实文件中）。

### 验证命令与通过标准

```powershell
cd dsh-dev-knowledge
npm run check:all          # 静态检查 + 全部测试（10 checks + 16 tests）
npm run check              # 仅静态检查（含 check-public.mjs）
npm test                   # 仅测试（16 个脚本）
node scripts/prepublish-check.mjs   # 发布前置检查（tarball 含 5 个默认数据、.dsh-dev-knowledge 下不出现运行产物、CHANGELOG/seed 时间戳等）
node check/check-public.mjs         # 发布文件不含本机绝对路径、私人邮箱、个人节点 id
node test-artifacts/global-kb-2026-12-17/verify-settings.mjs   # 设置页全局视图运行时冒烟（假 React/fetch，非 npm test）
```

**测试隔离方式（`DSH_DEV_KNOWLEDGE_ROOT`）**：知识数据默认落插件根 `.dsh-dev-knowledge/`，测试不能读写真实数据。`lib/home.js` 的 `knowledgeRoot()` 在 `DSH_DEV_KNOWLEDGE_ROOT` 非空时返回它（数据目录仍在其下拼 `.dsh-dev-knowledge`）；15 个测试脚本（store / brain / tools / notebook / diary-replies / canvas-performance / cold-session-routes / mixed-injection / state-locks / subtrees / left-entry / panel-listing / panel-route / demo-seed / compat-03）在开头调用 `test/test-support.mjs` 的 `isolateProcess(name)`：把 `TMP/TEMP/TMPDIR` 指向 `<插件根>/test-artifacts/tmp`，用 `mkdtemp` 建临时全局根赋给 `DSH_DEV_KNOWLEDGE_ROOT`，进程退出时删除临时目录并恢复环境变量；临时 workspace/工作区 fixture 也放在该临时目录。`test/test-bundle-install.mjs` 是 npm 打包/安装夹具，未接入该 helper，仍用 `os.tmpdir()` 建安装临时目录（不读写知识库数据）。手工调试单个脚本或本地复现时，可先在 PowerShell 设置隔离根（不要指向真实插件根）：

```powershell
$root = Join-Path (Get-Location) ('test-artifacts\tmp\devkb-isolate-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $root -Force | Out-Null
$env:DSH_DEV_KNOWLEDGE_ROOT = $root
node test/test-store.mjs
Remove-Item Env:DSH_DEV_KNOWLEDGE_ROOT
Remove-Item -Recurse -Force $root
```

（接入 `isolateProcess` 的测试脚本自身隔离优先级高于外部环境变量；`DSH_DEV_KNOWLEDGE_ROOT` 只改「根」，插件根下的 `.dsh-dev-knowledge` 目录名不变。`test-bundle-install.mjs` 的 npm 安装临时目录不属于知识库数据。）

通过标准（逐项）：

1. `npm run check`：全部 `ok`，最后输出 `and the file computes the visible region from the pan: true`；动作核对中 `client sends` 的每个 action 都在 `host handles` 里。任一检查失败会以非零退出并打印具体文件/行/标识符。
2. `npm test`：全部脚本退出码 0 且打印各自通过行，重点：
   - `test-store.mjs`：当前实测 `536 passed, 0 failed`（`TOOLS.length === 13`）；含全局根跨工作区同库、`/workspaces` 返回单一全局条目（`global: true`、`scope: 'global'`、保留兼容字段）、`/panel` 不同 session 返回 byte-identical 全局 HTML、`/state` 跨工作区同库、`ingest`/图片来源按会话工作区解析且落全局根、越界拒绝、另一工作区可读、未知 workspace/无 session 写入仍落全局、`/asset` 404。
   - `test-brain.mjs`：当前实测 `70 passed, 0 failed`（五类分类、逐层关键词、写入管线判重/冲突 DEFER/override/子代理拒绝、文档入库、两级检索、复核与事件链、事件篡改检测、`pending.json` 不被列为库）；不同工作区会话 `/state` 读同一全局 `bases`，写落到全局根且不碰 `sessionPersistence`。
   - `test-tools.mjs`：当前实测 `37 assertions passed`（工具真实 execute 路径：create/write/dedup/search filters/list/ingest attachment/verify/chain，外加全局根写入与来源路径按会话工作区解析/越界校验、另一工作区可读）。
   - `test-cold-session-routes.mjs`：路由不依赖会话持久化；全局根读写成功、读句柄关闭、失败不写 layout；测试设置 `MDCG_STATE_ROOT` 指向不存在目录，避免本机灵枢数据影响 `bases`（只在真正读到灵枢记忆、`lingshu.base` 非空时才挂虚拟只读库 `ls-lingshu`）。
   - `test-bundle-install.mjs`：`npm pack` 离线安装到隔离 profile 后可被按包名 import，client 单 factory 注册，运行时文件（index.js/client.js/lib/routes.js/lib/store.js/lib/office.js/lib/seed.js、lib/home.js、lib/panel.js、lib/panel-config.json 等）都在 tarball；内置数据 `welcome/rules/solutions/apps/selection.json` 都在包内且可读、`selection.enabled` 含 `rules/solutions/apps`，不含 `activity.log`/`events.jsonl`/`pending.json`；客户端断言左侧 `LEFT_ID` / `LEFT_LABEL`、`sidebar.panellist` 与 `main` 使用同一 key，且不再出现 `TAB_KIND` / `sidebarRightTabs`。
   - `test-demo-seed.mjs`：首页固定三张类目卡 `['rules','solutions','apps']`（`welcome` 过滤、写入/selection 逆序不影响）；二层子分类固定序：`FIXED_SUBCATEGORY_ORDER` 存在且与 `demo.html` `#demo-data` 三个类目根节点（`parent` 为 null）的 id 及顺序逐一相等；`buildDemoData(...).fixedSubcategories` 与导出配置深相等且为独立深拷贝（改动返回值不污染导出配置与后续调用）；`renderPanelHtml` 注入的 `#demo-data` 带 `fixedSubcategories` 且与配置一致；缺文件不伪造。隔离根（`DSH_DEV_KNOWLEDGE_ROOT` 临时目录）上的数据不触碰真实插件根。
   - `test-panel-route.mjs`：`node:vm` 假 DOM 不改真实浏览器，验证 `/panel` 200 HTML + 注入全局数据 `#demo-data` + `</script>` 转义 + 无 hash 启动 `historyCalls===0` + hash 路由；有/无/未知 `session` 的 `/panel` 都返回同一份全局数据且首页三卡为 `rules → solutions → apps`；类目页二层子分类固定序：`rules` 根节点故意乱序（`r-collab, r-extra, r-project, r-agent`，`r-extra` 为额外根并带子节点）时 `.sub-card` 的 `data-sub-id` 严格为 `['r-agent','r-project','r-collab','r-extra']`，头部/列表头子分类计数为 4；缺 `r-collab` 数据时 DOM 不出现 `r-collab`、其余固定根仍在前；配置少一个固定根时未配置根保持相对顺序接尾；未配置类目 `custom` 根节点保持原始顺序。
   - `test-left-entry.mjs`：apply() 注册 `sidebar.panellist`（id `zhongshu-suda`、label「中枢苏达」、order 30）与 `main`（同 key）；`LeftIcon` 按 size 渲染 svg 且用 `currentColor`；`pickMainSession` 按 `ids` 顺序只认 `retainedBy.mainView > 0`，空列表/null 返回 null；`MainPanel` **无会话也渲染指向 `/dsh-dev-knowledge/panel` 的全局 iframe（不带 session 参数），有主会话渲染 `/dsh-dev-knowledge/panel?session=<id>`**；`NoSession` 仍导出但 `MainPanel` 不再渲染空态。
   - `test-compat-03.mjs`：当前实测 `27 checks passed, 10 deliberately broken sample(s) rejected and restored`；覆盖全局契约（index.js/routes 用 `knowledgeRoot`、tools 仅 `sourceRootOf` 用 `sessionWorkspace`、`MainPanel` 无 Session 渲染全局 iframe、`listWorkspaces` 单一全局条目）、`sessionWorkspace` 优先 `workingDirectory.get` 与 `header.cwd` 回退（来源路径语义）、宿主 routes/tools/index 全量接线（读写全局根）、13 个工具在 `ctx.effect` 内注册且带 per-tool label、webServer 路由显式 `auth=required`、post-execute 读取 `exec.name/exec.arguments`（并拒绝 0.2 旧形状）、`ctx.sessions` 只用 `get/list`、changes 帧 `ready` 忽略/`change` 刷新/旧 `changed` 兼容/`$stream` 拒绝回退、`unwrap` 的 `ok:false` 抛错、三个 slots 与主面板会话选择；每个关键检查都配了故意造出的坏样本（内存变异源码或假宿主），断言检查会失败。
   - 其余（notebook / diary-replies / canvas-performance / mixed-injection / state-locks / subtrees / panel-listing）均须打印 passed 且退出 0，不访问真实 `.dsh-dev-knowledge`；当前实测全部 passed，`test-bundle-install.mjs` 安装/检查 42 files。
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
- 验收命令与通过标准：与上方「验证命令与通过标准」相同——`npm run check:all` 退出 0（10 个 check + 16 个 test 脚本），`npm run check` / `node check/check-public.mjs` / `node scripts/prepublish-check.mjs` 通过，`test-bundle-install.mjs` 的 tarball 数据断言通过。
- 全局化回归测试（2026-12-17 已完成，task-12）：`npm run check:all` 退出 0；10 个 check 全过、16 个测试脚本全过；日志 `test-artifacts/check-all.log`。摘要：`test-store.mjs` 536 passed / 0 failed；`test-brain.mjs` 70 passed / 0 failed；`test-tools.mjs` 37 assertions passed；`test-compat-03.mjs` 27 checks passed + 10 deliberately broken samples rejected and restored；`test-bundle-install.mjs` 42 files；notebook / diary-replies / canvas-performance / cold-session-routes / mixed-injection / state-locks / subtrees / left-entry / panel-listing / panel-route / demo-seed 均 passed。测试前后真实插件根 `.dsh-dev-knowledge/` 文件一致（仍只有原 6 个文件，size/mtime tick 未变），`test-artifacts/tmp` 在测试运行后不存在。隔离：15 个测试脚本调用 `isolateProcess(name)`（详见上方「测试隔离方式」）；`test-bundle-install.mjs` 未改隔离。未新增测试文件、未改 `package.json`，`npm test` 仍为 16 个脚本、顺序不变。关键回归断言：`/panel` 有/无/未知 session 与不同工作区返回 byte-identical 全局 HTML、首页三卡 `rules → solutions → apps`；`/state` 不同工作区会话读同一全局 `bases`；`/workspaces` 单一 `global` 条目；`test-left-entry` 中 `MainPanel` 无 Session 渲染全局 iframe（无 session 参数）、有 main Session 带 `?session=main`，`NoSession` 仍导出但不再使用；`test-tools` 中 ingest/image 来源按会话工作区解析、数据/附件落全局根、越界拒绝、另一工作区可读；`test-demo-seed` 首页只列 `rules/solutions/apps` 并过滤 `welcome`；`test-panel-route` 固定配置 `s-tools/s-method/s-formula` 但数据只有 `c-b/c-a` 时不虚构固定根、按原顺序展示。旧工作区假设用例（`/panel` 缺 session 400、`MainPanel` 无会话 `NoSession`、`/workspaces` 多工作区、按会话 cwd 解析库、`bases.length === 1` 作为全局根断言等）已改为全局语义。
- 真实 GUI 截图证据（相对插件目录 `test-artifacts/global-kb-2026-12-17/`）：
  - `07-panel-open.png`：真实 DSH 窗口中打开「中枢苏达」，首页显示规则 / 方案 / 应用三张类目卡（规则卡含 r-agent/r-project/r-collab 计数，方案卡 s-tools/s-method/s-formula，应用卡 a-guide/a-plugin/a-api）。
  - `08-panel-after-switch-session.png`：切换会话后的界面截图（当前主会话不是知识库会话时看到的是会话界面，不是知识库卡片）。
  - `09-panel-from-github-workspace-session.png`：**已知限制证据**——在未重启的旧宿主进程中，宿主 `lib/routes.js` 仍是旧代码，按 session 的 cwd 读取 `.dsh-dev-knowledge`，该工作区没有默认数据，首页只剩空态「+ 新建知识库」。重启 DSH 加载新宿主后需重新打开复核；该截图不能当作全局首页失败的产品缺陷，也不能当作通过证据。
  - `15-settings-knowledge.png`、`16-settings-knowledge-global.png`、`16-settings-knowledge-global-crop.png`：设置 → 知识库只剩一份「全局知识库」视图，显示全局数据目录（本机插件根下的 `.dsh-dev-knowledge`，截图中显示为该目录的完整路径；文档不写本机绝对路径）、附件读取方式（按需/必须）、记录调用过程开关、各库默认开关（规则/方案/应用/怎么用这个知识库）与「默认按需/默认全文」注入方式。
  - `verify-settings.mjs`：设置页运行时冒烟脚本（假 React/fetch，覆盖全局单条、旧宿主多工作区、缺字段三种 `/workspaces` 形状渲染以及写入请求；运行方式见上方命令，非 npm test）；`settings-snippet.js` 为被测源码片段参考。
- 相关真实 GUI 截图（相对插件目录 `test-artifacts/gui-fix-2026-12-17/`，由 task-5 产出，用于补充首页三卡与规则类目页在真实窗口中的视觉证据；最终证据为 `21-home-three-cards.png`、`22-rules-category.png`、`23-agent-topics.png`，`17`–`20` 是过渡截图不采信）：`21-home-three-cards.png`（首页三张类目卡）、`22-rules-category.png`（规则类目页 Agent 规范/项目规范/协作规范）、`23-agent-topics.png`（Agent 规范题目列表）。注意该目录的 `RESULT.md` 记录的是宿主未重启时的「切回知识库工作区会话才显示」旧状态，属于全局化改造前的行为，不能作为当前架构结论。
- 已知限制：
  - 宿主 `lib/routes.js`、`lib/home.js` 等宿主侧改动必须重启 DSH（或 `plugin_manager` 禁用再启用）才生效；仅刷新客户端页面不会更新宿主路由。重启前旧进程可能仍按 session 工作区显示空态或旧设置页（见 `09-panel-from-github-workspace-session.png`）。
  - 面板 iframe 只在挂载时加载 `/panel`，知识文件变化不会自动重挂（切换左侧入口再切回或刷新宿主页面后看到最新内容）；主面板 `/panel` 为只读展示页，真实写入走宿主路由或 `devkb_*` 工具。
  - 旧工作区数据不会自动迁移；跨会话精华自动汇总/归档、向量检索、云端同步均未实现。
