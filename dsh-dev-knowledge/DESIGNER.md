# DESIGNER.md — dsh-dev-knowledge

> 本插件基于 dsh-knowledge-canvas（MIT, Copyright (c) 2026 NeoHotaru）改造，遵循仓库根 `H:\DSH\github\AGENTS.md` 规范。
> 更新日期：2026-12-15

## 功能

给 DeepSeek Harness 的知识库：**模型靠判断去取，而不是靠相似度**；在「灵枢式记忆大脑」之上保留 knowledge-canvas 的知识画布前端。

### 0. 左侧入口「中枢苏达」与主面板

- 左侧栏入口：`sidebar.panellist` 注册 `id: 'zhongshu-suda'`、`order: 30`、`label: '中枢苏达'`，图标 `LeftIcon` 自绘 SVG，按宿主传入的 `size` 与 `active` 渲染，颜色用 `currentColor` 跟随主题。
- 主面板：`main` 以同一个 `zhongshu-suda` 为 key；`MainPanel` 从根标准 prop `useSessions` 中按宿主 `DocumentTitle` 同款规则（`retainedBy.mainView > 0`，先按 `ids` 顺序）取当前会话，有会话才挂 `GuardedBody({ sessionId, fullscreen: true })`，没有则显示 `NoSession` 空态，**不回退到别的会话**。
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
- **事件流单一真值**：每次写入追加到 `events.jsonl`（append-only 哈希链，`prev`/`hash`），节点 JSON 是投影。`appendEvents` 写到数据目录 `<cwd>/.dsh-dev-knowledge/events.jsonl`。
- **子代理隔离**：`isSubagentExec(exec)` 为真（delegationDepth>0）时拒绝写库，避免调研/RAG 污染。
- **错误可修复**：`withFixSteps` 让拒绝/异常带修复步骤；`by`/`session_name` 是结构化事实，不接受空声明。
- 复核：`reviewNode` 追加 `reviews: [{by, verdict, state, at, hash, evidence}]`、更新 `state`，并追加 `review` 事件。

### 5. 文档入库（`lib/brain/ingest.js` + `service.js: ingestDocument`）

- 一个文档对应一个节点（不分块），`type: doc-rag`。
- 支持 `.md/.txt/.json/.csv/.html` 文本，`.docx/.xlsx/.pptx` 经 `lib/office.js` 提取，PDF 不解析并返回 warning，图片仅作为附件登记。
- 原文件按 sha256 存到 `.dsh-dev-knowledge/assets/<前16位><ext>`，正文中引用（文本为 `附件：assets/...`，图片为 `![](...)`），正文超 `MAX_BODY_CHARS=60000` 截断，完整原文在附件里；上传上限 8 MB。
- 入库走完整写入管线（分类、L1/L2/L3 关键词、判重、冲突、事件日志）。

### 6. 工具面（`lib/tools.js`，13 个工具）

| 工具 | 作用 |
| --- | --- |
| `devkb_read` | 读库/节点；不给 `base` 列出所有库；可读指定附件 |
| `devkb_search` | 两级检索（`query`/`base`/`layer`/`type`/`state`/`tag`/`keyword`/`limit`/`offset`/`include_body`） |
| `devkb_list` | 无关键词枚举，按层/类型/状态/标签/关键词筛选 + 排序 |
| `devkb_create_base` | 建库并自带根节点，立即对当前会话可用 |
| `devkb_write` | 写/改节点，走 `commitNode` 管线；支持 `type/layer/state/tags/aliases/keywords/inject/onConflict`，返回分类摘要 |
| `devkb_ingest` | 把工作区内文件或文本导入为 doc-rag 节点（`path` 或 `text`） |
| `devkb_verify` | 复核节点（verified/doubted/expired，需 `by`）；不带 `node` 时校验事件链并列出待复核队列 |
| `devkb_link` / `devkb_unlink` | 连/断关联线，注释必填 |
| `devkb_remove_node` | 标记移除（可还原） |
| `devkb_select` / `devkb_remove_base` | 会话开关 / 标记移除库 |
| `devkb_show_images` | 把节点图片交给模型 |

### 7. 路由（`lib/routes.js`，前缀 `/dsh-dev-knowledge`）

在原有画布/日记/设置动作之外新增：`search`、`list`、`ingest`（文本/文件 base64）、`verify`、`pending`、`getNode`、`review` 等（具体清单以 `check-actions.mjs` 输出为准）。`readPanelState` 现在只在真的读到灵枢记忆（`lingshu.base` 非空）时才挂虚拟只读库 `ls-lingshu`。

### 8. 前端（`client.js`）

**入口与会话**

- **左侧入口**：`sidebar.panellist`（`id: 'zhongshu-suda'`、`label: '中枢苏达'`）+ `main`（同 key），`MainPanel` 用 `useSessions` 取当前主会话；没有则 `NoSession` 空态。右侧栏 tab 已删除。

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

知识画布（父子/关联线/四种布局/尺寸）、折叠与查找、分层注入（全文/按需 + 节点覆写）、改动审核、会话日记与回复（AES-256-GCM 密文）、附件（按需/必须读取）、灵枢只读投影、侧栏面板与设置页。

### 10. 明确不做

不是聊天记录；不同步云端；日记加密只防顺手看见；不替用户写人设。

## 使用方法

### 安装

- npm：包名 `dsh-dev-knowledge`，在 DSH「添加插件」里填它；或在 profile 目录 `pnpm add dsh-dev-knowledge@latest`，并把 `dsh-dev-knowledge` 加入该 profile 的 `dsh.profile.bundles`（保留已有条目）。仅加 dependencies 不会应用插件补丁。安装/升级后重启 DSH。
- 源码：profile 的 `package.json` 中 `"dependencies": { "dsh-dev-knowledge": "link:<仓库路径>" }`，`dsh.profile.bundles` 加入 `dsh-dev-knowledge`。
- 改 `client.js`（面板）刷新页面即可；改 `index.js` / `lib/*`（宿主）需重启 DSH。

### 基本流程

1. 安装后重启，**左侧栏出现「中枢苏达」**（点击打开主面板）；首次打开工作区会种下「怎么用这个知识库」教程库。
2. 让模型写入：`devkb_write`（工具会要求先给 `session_name`），或让模型/面板导入文档：`devkb_ingest` / 面板「导入文档」。
3. 模型检索：先 `devkb_search`（给关键词 + 可选 layer/type/state 筛选）再 `devkb_read` 读全文；不知道关键词时用 `devkb_list`。
4. 复核：`devkb_verify(base, node, verdict, by, evidence)` 改验证态；`devkb_verify()` 校验事件链并查看 `pending.json` 待复核队列。
5. 面板：顶部搜索框做两级检索；工具栏按层/类型/状态/关键词筛选；节点徽章显示分类与验证态。

### 数据存放

```
<工作区>/.dsh-dev-knowledge/
├── <库 id>.json          每个库一个文件：节点（含 type/layer/state/keywords/keywordLayers）、连线、seed 指纹
├── events.jsonl          写入/复核事件哈希链（单一真值）
├── pending.json          冲突待复核队列（不是知识库，listBases/面板会忽略）
├── selection.json        工作区默认库、注入方式、记录调用过程、附件读取策略
├── layout.json           位置、宽度、形状、颜色
├── .sessions/<id>.json   会话级开关（含日记、命名）
├── assets/               附件与导入文档原文
└── activity.log          工具调用记录（仅「记录调用过程」打开时）
```

### 回退与兼容

旧工作区的库 JSON 没有 `type/layer/state/keywords` 字段：读取时按默认 `memory/project/unverified` 处理；`devkb_search`/`devkb_list` 仍能检索到它们（基于 title/body/tags）。`pending.json` 已加入 `NOT_A_BASE`，不会被当作知识库读取。

## 开发工具

- 纯 Node 内置模块，**无第三方依赖、无构建步骤**，Node v24.x。
- 入口：`index.js`（宿主插件，注册工具/路由/注入点）与 `client.js`（面板，只依赖 `react` 与宿主全局）。
- 核心模块：`lib/brain/{taxonomy,bm25,events,write,search,ingest,service}.js`；数据层 `lib/store.js`、`lib/state.js`；路由 `lib/routes.js`；工具 `lib/tools.js`；注入/大纲 `lib/outline.js`、`lib/inject.js`；日记 `lib/diary-replies.js`、`lib/session.js`；Office 提取 `lib/office.js`；灵枢只读投影 `lib/lingshu.js`。
- 自写静态检查（不依赖 acorn，位于 `check/`）：`check/check-client-loads.mjs`（client 可装载）、`check/check-scope.mjs`（作用域）、`check/check-actions.mjs`（client `post('x')` 与 routes `action === 'x'` 双向核对）、`check/check-identifiers.mjs`、`check/check-tdz.mjs`、`check/check-props.mjs`、`check/check-promise.mjs`、`check/check-duplicate-keys.mjs`、`check/check-placement.mjs`、`check/check-public.mjs`。
- 测试脚本（`package.json` scripts.test，位于 `test/`）：`test/test-store.mjs`、`test/test-brain.mjs`、`test/test-tools.mjs`、`test/test-notebook.mjs`、`test/test-diary-replies.mjs`、`test/test-canvas-performance.mjs`、`test/test-cold-session-routes.mjs`、`test/test-mixed-injection.mjs`、`test/test-state-locks.mjs`、`test/test-subtrees.mjs`、`test/test-left-entry.mjs`、`test/test-bundle-install.mjs`、`test/test-panel-listing.mjs`。

### 文件大小（>5000 token 不许提交）

- 规则：单文件超过 **5000 token**（按 `字节/4` 保守估算，即 **20000 字节**）不进提交。agent 读不完整的大文件只让上下文变脏。
- 检查脚本：`scripts/check-file-size.mjs`，只看暂存区（`git diff --cached --name-only --diff-filter=ACMR --relative`）。改名的脚本按 R 记录识别，不会因为刚从根目录移到 `check/`、`test/` 被当成新文件。
- 白名单（`GRANDFATHERED`）：`client.js`、`test/test-store.mjs`、`lib/tools.js`、`lib/routes.js`、`check/check-client-loads.mjs`、`lib/seed.js`、`lib/state.js`、`lib/store.js`、`lib/outline.js`、`index.js`、`DESIGNER.md`、`README.zh.md`、`MANUAL.md`、`README.md`、`test/test-brain.mjs`。它们允许保留，但只许变小：代码文件容差 **30000 字节**（约 7500 token，够一次正常功能改动），文档容差 **6000 字节**（约 1500 token），超出就被拦。
- 安装：仓库本地钩子 `.git/hooks/pre-commit` 调 `node dsh-dev-knowledge/scripts/check-file-size.mjs`（cwd 是仓库根）；钩子里找不到 node 就放行，避免在没装 Node 的机器上卡死提交。钩子不进版本库，新克隆需要重装：把 `scripts/check-file-size.mjs` 的命令写进 `.git/hooks/pre-commit` 即可。
- 坏样本（已验证）：新增一个 50000 字节的 `test/__probe-big.mjs`，脚本以 1 退出并打印路径；给白名单里的 `client.js` 追加 600 字节后同样被拦；两者恢复后重新通过。`npm run check:all` 不跑这个脚本（它只看暂存区，CI 里没有暂存态）。

## 测试方法

### 验证命令与通过标准

```powershell
cd H:\DSH\github\dsh-dev-knowledge
npm run check:all          # 静态检查 + 全部测试
npm run check              # 仅静态检查
npm test                   # 仅测试
node scripts/prepublish-check.mjs   # 发布前置检查（需 CHANGELOG / npm pack / seed 时间戳等）
```

通过标准（逐项）：

1. `npm run check`：全部 `ok`，最后输出 `and the file computes the visible region from the pan: true`；动作核对中 `client sends` 的每个 action 都在 `host handles` 里。任一检查失败会以非零退出并打印具体文件/行/标识符。
2. `npm test`：全部脚本退出码 0 且打印各自通过行，重点：
   - `test-store.mjs`：存储/路由/工具断言全部通过（`TOOLS.length === 13`）。
   - `test-brain.mjs`：65 passed, 0 failed（五类分类、逐层关键词、写入管线判重/冲突 DEFER/override/子代理拒绝、文档入库、两级检索、复核与事件链、事件篡改检测、`pending.json` 不被列为库）。
   - `test-tools.mjs`：29 assertions 通过（工具真实 execute 路径：create/write/dedup/search filters/list/ingest attachment/verify/chain）。
   - `test-cold-session-routes.mjs`：冷会话仅读 header 解析工作区、失败不写 layout、读句柄关闭；测试设置 `MDCG_STATE_ROOT` 指向不存在目录，避免本机灵枢数据影响 `bases` 数量。
   - `test-bundle-install.mjs`：`npm pack` 离线安装到隔离 profile 后可被按包名 import，client 单 factory 注册，运行时文件（index.js/client.js/lib/routes.js/lib/store.js/lib/office.js/lib/seed.js 等）都在 tarball；客户端断言左侧 `LEFT_ID` / `LEFT_LABEL`、`sidebar.panellist` 与 `main` 使用同一 key，且不再出现 `TAB_KIND` / `sidebarRightTabs`。
   - `test-left-entry.mjs`：apply() 注册 `sidebar.panellist`（id `zhongshu-suda`、label「中枢苏达」、order 30）与 `main`（同 key）；`LeftIcon` 按 size 渲染 svg 且用 `currentColor`；`pickMainSession` 按 `ids` 顺序只认 `retainedBy.mainView > 0`，空列表/null 返回 null；`MainPanel` 无会话渲染 `NoSession`、有会话渲染 `GuardedBody` 并把 sessionId/fullscreen 传下去。
   - 其余（notebook / diary-replies / canvas-performance / mixed-injection / state-locks / subtrees / panel-listing）均须打印 passed 且退出 0。
3. `node check/check-public.mjs`：`ok nothing machine-specific or personal in the published files`。
4. 安装冒烟：`test-bundle-install.mjs` 通过即认为隔离 profile 安装与包名解析冒烟通过；真实 DSH 内加载在本机 profile 由用户按「使用方法」重启后验证（宿主侧改动需重启）。

### 已知坏样本（验证检查真的会失败）

- **事件链篡改**：`test-brain.mjs` 内已有用例——复制工作区并改写 `events.jsonl` 中某条事件后，`verifyKnowledge` 必须返回 `ok:false` 且 `chain.error` 非空；若检查失效该用例会失败。
- **动作不同步**：临时在 `client.js` 加一个 `post('noSuchAction', {})` 或在 `routes.js` 删掉某个 action 分支，`node check/check-actions.mjs` 应以非零退出指出未分发/未发送的 action；恢复后重新通过。
- **TDZ/作用域**：在 `client.js` 的 `NodeBox` 中先用后声明一个 `const` 变量（例如把 `picture` 引用放在声明前），`node check/check-tdz.mjs` 应报 `uses "picture"` 并非零退出；恢复后通过。
- **未记录 `session_name` 的写入**：新会话第一次 `devkb_write` 不传 `session_name` 应被拒绝并提示先传；属于运行态行为，`test-store.mjs` 的既有断言已覆盖同类错误路径。
- **子代理写库**：构造 `exec` 带 `delegationDepth>0` 调用 `saveNode` 应抛错；`test-brain.mjs` 已覆盖。
- **灵枢空壳**：删除/指向不存在的 `MDCG_STATE_ROOT` 后 `readPanelState` 不应把 `ls-lingshu` 加入 `bases`；`test-cold-session-routes.mjs` 使用该设置断言 `bases.length === 1`。
- **入口 id 与 main key 不一致**：临时把 `client.js` 的 `main` 注册 `key: LEFT_ID` 改成 `key: 'zhongshu-soda'`，`node check/check-client-loads.mjs` 必须非零退出并打印 `main key "zhongshu-soda" does not match the sidebar entry id "zhongshu-suda"`；恢复后通过（2026-12-15 已实测）。
- **会话选择忽略 mainView**：临时把 `pickMainSession` 的 `retainedBy.mainView` 判定改成只看 `row` 是否存在，`node test/test-left-entry.mjs` 必须失败并打印 `first main-retained row in ids order wins` 与 `'subagent' !== 'main'`；恢复后通过（2026-12-15 已实测）。
- **右侧 tab 残留**：在 `client.js` 的 `inject` 中保留 `sidebarRightTabs` 或重新注册 `sidebar.right.pane.tab`，`node check/check-client-loads.mjs` 必须指出；`test-bundle-install.mjs` 的源码断言会同时失败。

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
