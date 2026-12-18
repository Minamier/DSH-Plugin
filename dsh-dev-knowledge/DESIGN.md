# DESIGN.md — 中枢苏达面板视觉约定

本文件记录用户纠正过的审美意见。改这个面板的前端之前先读这里；用户每纠正一次，就把结论追加进来。
当前实现位于 `client.js`（`ZS_CSS` + `Body`）与 `demo.html`（主面板模板），面板样式只作用于 `.zs-*` 与 `[data-kb-*]`。

## 一句话

图书馆式列表 + 阅读详情。浅色/深色都走宿主 `--dsw-alias-*` token；中性底色、细线、大留白；颜色只给状态和当前选中项。

## 用户纠正过的事（不要再犯）

- **不要再参考 dsh-knowledge-canvas 的 UI**（2026-12-15）：“界面太丑”、“不要参考 dsh-knowledge-canvas 的 UI”。旧面板的灰底卡片 + 左侧彩色竖条 + 一堆小药丸/小字/emoji 一律不再使用；新页面以 LeapAvid 设计风格库的展示页为视觉目标。
- **要“高级 UI 效果”**（2026-12-15）：参考截图那种干净页面 —— 大标题 + 一句说明、工具条（搜索 + 分段切换）、筛选 chip 行、三列卡片网格、卡片有封面预览、标题、元信息、摘要、标签；hover 上浮 + 细阴影；留白要够，不要塞满。
- **删除测试**：每行小字、每个标签、每个装饰，删掉不会少信息就删。库封面里的小眉标“知识库”和页面眉标重复，已删；卡片底部的“打开 →”常显（不是仅 hover）。
- **渐变和发光**：不用。唯一的重色是当前选中项（墨色底）与卡片封面上的待读计数。
- **卡片放平**：一层，没有左侧彩色竖条；分组先用空白，再用细线（工具条下一条、元信息行下一条）。
- **字号**：全页四档：12 / 13 / 16 / 标题（页头 clamp 28–36，详情标题 22）。最小 12px。
- **圆角**：卡片封面 12、文档预览 9、按钮 8、分段切换 9。内层圆角 = 外层 − 内边距。
- **文案**：按钮写动作；同一件事只说一遍。旧页面的“键盘：…/按下后没等到长按…”长说明收进详情页底部一行；画布工具栏的提示句删到只剩控件。
- **动画**：只做反馈。hover 上浮 2px、按钮背景 140ms、卡片封面阴影 200ms；无回弹、无漂浮、无自动轮播。
- **画布**：不再用 `zoom-to-fit` 当默认（16 个节点缩到 18% 完全不可读）；默认 100%，需要时点“适应”。画布只剩控件（缩放、适应、宽度、排版、定位），说明句移到底部一行。
- **开关**：未选中浅轨道、选中墨色；不再用旧版绿色开关。
- **日记模式**：从筛选 chip 行移到元信息行（只对本会话），不再和筛选混在一起。
- **类目页用卡片式两级分类**（2026-12-16）：点击首页三大卡片进入后，不再用“左侧分类层级树 + 右侧条目列表”，而是第一级展示该大类下**全部子分类卡片**（名称、条目数、简短描述），点击子分类卡片后第二级展示该子分类下**全部知识题目卡片**；要能返回子分类总览与大类/首页，搜索框跨子分类检索题目。**知识题目名字要提炼**：用最少的字（约 4–8 个字）涵盖文章主旨，同一父分类下不重复、不歧义，节点 id 不变。
- **画布按层级放置，底层画布只画当前知识**（2026-12-16）：最底层的“某个知识”详情页画布不再是整个知识库的同一张脑图，而是**当前知识的脑图**：以该节点为中心，列出它的上级（根/子分类）、下属条目、自己的关键词与要点，以及它在关联中指向/被指向的相关节点（只出现与这条知识有关的节点）。中枢苏达的整体层级脑图搬到各自层级：类目页（如规则、解决方案）右上角加“阅读 / 画布”分段切换，画布态展示该知识库的层级脑图 —— 知识库根 → 子分类 → 条目，有更深层级按父子关系继续展开，父子实线、关联（links）虚线；高层级（子分类/知识库）显示它所包含的底层级。类目画布与详情画布共用同一套平移/缩放/适应/整理/布局/定位/检查器，但各自独立作用域，互不污染。
- **详情页画布 = 该知识点文章脑图，不含知识库层级**（2026-12-16，用户纠正）：用户指出“最底层单一知识点给用户展示只需要显示红框的内容，知识点只需要展示当前知识点的脑图，及当前知识点文章的脑图，帮助用户理解文章内容”。详情页画布（底层单一知识点/非类目库）只展示当前知识点自身的文章脑图：中心知识点（唯一中心节点，标题即该知识点）、关键词（`kw:*`）、正文要点（`pt:*`）、触发时机（`trigger`，“想起它：…”）；**不再**展示知识库根 `__base`、上级链/所属分类、关联知识、下属条目等其他库内节点（库内节点只允许中心节点本身）。整体层级脑图只在类目页右上角“切换画布”里展示。中心知识点与文章分支整体居中排布（不再预留空的左列）。投影库（只读）详情画布与类目库一致走同一套文章脑图。中心知识点卡片固定浅底深字（#efe9df 底 / #171310 字），不随主题反转。
- **首页三张类目卡（规则 / 方案 / 应用）来自全局知识库真实库文件，不在面板里伪造**（2026-12-16，2026-12-17 全局化）：用户要求「demo 里面的内容一比一还原到插件里」。`/dsh-dev-knowledge/panel` 的 `buildDemoData(root)` 读取插件全局根（默认 `knowledgeRoot()`，即插件根目录）下的 `.dsh-dev-knowledge/*.json`（经 `store.listBases`）；当时数据目录只有 `welcome.json` / `selection.json` / `layout.json` / `events.jsonl` / `activity.log`，没有 `rules` / `solutions` / `apps` 三个类目文件 → 首页只剩「怎么用这个知识库」。根因是**数据缺失**而不是渲染或过滤 bug。修复：把 `demo.html` `#demo-data` 的三个类目落成插件根 `.dsh-dev-knowledge/{rules,solutions,apps}.json`（11/11/12 节点、各 2 条 links），并随 `package.json` 的 `files` 打包分发；`lib` 不改（缺失文件时不伪造空壳卡，真实数据优先）。回归：`test/test-demo-seed.mjs` 用隔离根按 demo.html 数据写三库 + welcome，断言 `buildDemoData` 与 `renderPanelHtml` 输出里 categories 恰为 `rules/solutions/apps`、名称/节点数/题目数/links 与 demo 一致，同时断言缺文件的根不会凭空多出类目。
- **首页固定三张类目卡：规则 → 方案 → 应用，welcome（怎么用这个知识库）不出类目卡**（2026-12-16，用户要求）：`/dsh-dev-knowledge/panel` 的首页（`buildDemoData(cwd)` 产出的 categories）有且仅有 `rules`（规则）、`solutions`（方案）、`apps`（应用）三张卡，从左到右顺序固定，不依赖 `selection.json` 的 `order`/`readOrder`、也不随 id 字典序漂移；`welcome` 库仍由 `seed.js` 写入磁盘并参与其它功能（侧栏/搜索列表/注入），但 `buildDemoData` 过滤掉 `WELCOME_BASE_ID`（`lib/panel.js` 导出 `HOME_CATEGORY_ORDER = ['rules','solutions','apps']` 与 `WELCOME_BASE_ID = 'welcome'`），缺失类目文件时不伪造空壳卡。`demo.html` 的 `categoriesOf()` 同样兜底：三张固定卡按规则→方案→应用的顺序取，非固定 id 的库（如测试里的 `base`）照常排在末尾。回归：`test/test-demo-seed.mjs` 断言 `HOME_CATEGORY_ORDER`、首页 categories 恰为 `['rules','solutions','apps']`（写入/selection 故意逆序）、`welcome` 被过滤、`renderPanelHtml` 注入一致且不含 welcome、缺文件不伪造（仅 welcome 时为空数组）。
- **类目页二层子分类同样固定排序**（2026-12-17，用户要求）：类目页（`#cat/<catId>`）第一级的子分类卡片顺序固定，与首页三张类目卡同源、共用 `lib/panel-config.json`；配置字段 `fixedSubcategories`：`rules` → `['r-agent','r-project','r-collab']`、`solutions` → `['s-tools','s-method','s-formula']`、`apps` → `['a-guide','a-plugin','a-api']`。排序规则：固定 id 中实际存在的根节点按配置顺序**置顶**，未列入配置的根节点（如 `r-extra`）保持原有相对顺序**接在尾部**，配置里缺失的固定 id **不伪造**节点、直接跳过；未配置的类目库（如 `custom`）不套用固定列表、保持原顺序。`lib/panel.js` 读配置导出 `FIXED_SUBCATEGORY_ORDER`，`buildDemoData(cwd)` 返回深拷贝的 `fixedSubcategories` 并由 `renderPanelHtml` 注入 `#demo-data`；`demo.html` 内嵌 `DEFAULT_FIXED_SUBCATEGORIES` 同源兜底（单独打开也固定），注入的 `DATA.fixedSubcategories` 存在时优先整体采用。`demo.html` 的 `treeOf` 根节点、目录 `orderedNodes`、类目画布 `cardState` 的 roots/nodes 遍历副本统一走 `sortFixedRoots`，不改写 `base.nodes` 原数组。回归：`test/test-demo-seed.mjs` 断言 `FIXED_SUBCATEGORY_ORDER` 与 demo 三个类目根节点 id/顺序一致、`buildDemoData` 输出与导出配置深相等且为独立拷贝、`renderPanelHtml` 注入一致；`test/test-panel-route.mjs` 在 `node:vm` 假 DOM 里断言乱序+额外根节点的 `.sub-card` 顺序与计数、缺失固定 id 不伪造、配置缺项时未配置根接尾、未配置类目保持原顺序，且不引入真实浏览器依赖。
- **别在 iframe 面板里原地改写 URL 来初始化路由**（2026-12-16）：真实面板里首页三大类目卡片不显示。根因是 `demo.html` 的 `initDemo` 在无 hash 时用 `history.replaceState(null, '', '#home')` 改 URL，宿主同源 iframe 因此重新加载回无 hash 地址、反复进出 `initDemo`，无限重载。修复：`initDemo` 不再改写 URL（`parseHash()` 对空 hash 已返回 home，直接 `applyRoute(parseHash())`）；`/panel` 输出的 body 带稳定标记 `data-panel="1"`；`test-panel-route.mjs` 用 `node:vm` 断言无 hash 启动即 home 可见、单卡渲染、historyCalls 为 0，且 `#cat/…`、`#base/…?view=canvas` 路由不回归。
- **知识库是插件自带的全局长期记忆，不是工作区私有笔记**（2026-12-17，用户产品理念）：所有 DSH 工作区/会话共享插件根 `.dsh-dev-knowledge/` 这一份数据，数据属于「中枢苏达」插件自身并随插件包分发；界面不再随工作区/会话工作区变化。首页固定三张类目卡（规则 → 方案 → 应用），类目页二层子分类固定顺序；没有当前会话时主面板照常显示；`client.js` 不再注册 `settings.section` 的知识库区块（`KnowledgeSettings` 仅保留为未注册的旧实现/测试导出，面板设置页由 `demo.html` 的 `renderSettings` 承担）；设置页「知识库设置」现在有七个板块（注入方式、自动注入的库、附件读取方式、知识库 Agent 模型、记录调用过程、数据与存储、工作区与同步）；`/panel` 与 `/state` 固定使用全局根（`session` 仅保留日记/会话开关语义）；`/workspaces` 只返回单一全局条目（保留旧字段并带 `global`/`scope`/`dataDir`）；工具层 `devkb_*` 读写全局根，`devkb_ingest`/图片路径仍相对当前会话工作区解析并做越界校验；教程 `SEED_VERSION=24` 文案全局化。测试用环境变量 `DSH_DEV_KNOWLEDGE_ROOT` 指向临时目录隔离全局根。本文「已验证」与下方架构节记录现状；跨会话精华自动汇入、云端同步、向量检索均未实现（见 `KNOWLEDGE.md` / `DESIGNER.md`）。

## 全局知识库架构与数据流（2026-12-17）

### 数据归属与目录

- 数据属于「中枢苏达」插件自身：默认在插件根目录下 `<插件根>/.dsh-dev-knowledge/`（`lib/home.js` 导出 `PLUGIN_ROOT` 与 `knowledgeRoot()`；store/state/outline 在传入 root 下再拼 `.dsh-dev-knowledge`）。
- 测试隔离：非空的 `DSH_DEV_KNOWLEDGE_ROOT` 覆盖 `knowledgeRoot()` 返回的根（未设置或空串时回落到插件根）；不改变数据目录名 `.dsh-dev-knowledge`。
- 目录内容：随包默认数据 `welcome.json`、`rules.json`、`solutions.json`、`apps.json`、`selection.json`；运行期产物 `layout.json`、`events.jsonl`、`pending.json`、`.sessions/<id>.json`、`.diary-replies/<owner>.json`、`assets/`（导入文档与附件原文）、`activity.log`、`.attachment-settings.json`（附件读取方式）、`.settings/node-injection.json`（节点注入设定）以及删除节点/库后的 `.removed/`。`pending.json` 不是库（`NOT_A_BASE`），`diary-*` 库按会话隔离。会话入库的运行期产物：`session-ingest-status.json`（各会话入库状态/游标/阶段，顶层不含 id 不是库）、`session-ingest-model.json`（「知识库 Agent 模型」`{provider, model, reasoningEffort}`，空表示宿主默认模型）。
- 打包/发布：`package.json` 的 `files` 显式列出 5 个默认数据 JSON 与文档/运行时文件；`scripts/prepublish-check.mjs` 校验 `npm pack --dry-run` 含默认数据且 `.dsh-dev-knowledge/` 下不出现非 `.json` 运行产物；`test/test-bundle-install.mjs` 在隔离 profile 安装 tarball 后校验数据文件存在、可解析、`selection.enabled` 含 `rules/solutions/apps`，且不含 `activity.log` 等运行产物；仓库根 `.gitignore` 对插件内置数据做白名单（运行产物仍忽略）。

### 入口与固定三页

- 入口：`sidebar.panellist`（`id: 'zhongshu-suda'`、`order: 30`、`label: '中枢苏达'`）+ `main`（同 key）。`MainPanel` 从 `useSessions` 取当前主会话只为日记/会话开关服务；`iframe src` 固定为 `/dsh-dev-knowledge/panel`，有主会话时附加 `?session=<id>`；**没有会话也渲染 iframe**，不回退到空态或其它会话。
- 首页固定三页：`buildDemoData(root)` 只列 `lib/panel-config.json` 的 `homeCategories`（`rules` → `solutions` → `apps`）中实际存在的库，顺序固定，不依赖 `selection.json` 的 `order`/`readOrder` 或文件创建顺序；`welcome`/灵枢/日记/额外自定义库不进入首页卡片；缺失类目文件不伪造空壳卡。
- 类目页二层子分类：`lib/panel-config.json` 的 `fixedSubcategories`（规则 `r-agent/r-project/r-collab`、方案 `s-tools/s-method/s-formula`、应用 `a-guide/a-plugin/a-api`）由 `lib/panel.js` 读取、`buildDemoData` 返回深拷贝并注入 `#demo-data`；`demo.html` 以 `sortFixedRoots` 统一目录、卡片与画布顺序，固定根置顶、未配置根保持相对顺序接尾、缺失固定根不伪造、未配置类目不套用。
- 模板注入：`renderPanelHtml(root)` 把 `demo.html` 的 `#demo-data` 替换为真实数据（`</` 转义为 `<\/`），body 带 `data-panel="1"` 稳定标记；`demo.html` 无 hash 启动直接按 home 渲染、不改写 URL。

### 数据流

1. **写**：模型工具（`devkb_write` / `devkb_create_base` / `devkb_ingest` / `devkb_verify` / `devkb_link` 等）→ `lib/tools.js` 的 `cwdOf()` 返回 `knowledgeRoot()` → `lib/store.js` / `lib/brain/service.js` 落到全局 `.dsh-dev-knowledge/`；面板写操作 → `PUT/POST /dsh-dev-knowledge/<action>`（要求 JSON content-type）→ `lib/routes.js` 的 `rootForWrite()`/`knowledgeRoot()` → 同一全局根。请求里的 `workspace`/`session` 不参与目录解析（`scope:'workspace'` 是旧字段名，表示全局默认选择；`session` 仍用于日记/会话级开关与 `name` 等）。
2. **读**：`index.js` 的大纲/系统提示注入（`outlineFor(knowledgeRoot(), sessionId)`）、`/panel`（`renderPanelHtml`）、`/state`（`readPanelState(knowledgeRoot(), session)`）、`/workspaces`（`listWorkspaces` 读全局根）以及工具读取都指向同一全局根；视图差异只来自会话级开关/日记与当前会话 id。
3. **来源路径**：`devkb_ingest` 的 `path` 与 `devkb_write(image)` / 图片路径不是知识库存储位置，仍相对当前会话工作区解析（`sessionWorkspace(exec)` 优先 `workingDirectory` 服务、回退 `header.cwd`、缺失时 `process.cwd()`），并校验解析结果必须在来源根内且是文件；读到的字节存入全局根 `assets/`，节点写入全局库。
4. **设置集中到面板「知识库设置」页（2026-12-17 返工）**：宿主设置页里的知识库区块已移除（`client.js` 不再向 `settings.section` 注册知识库设置），全部设置集中在中枢苏达面板的「知识库设置」页（`demo.html` 的 `renderSettings`，左侧导航「知识库设置」），分板块：注入方式（按需检索 / 全文注入）、自动注入的库（给模型看的库开关，只读投影不占开关）、附件读取方式（按需 / 必须，`attachmentMode`）、知识库 Agent 模型（宿主模型下拉，`ingestModel`，空 provider/model 表示宿主默认模型）、记录调用过程（`live` 开关，开启后工具调用开始时也写一行 `activity.log`）、数据与存储（`.dsh-dev-knowledge/` 数据目录、复制路径、当前规模）、工作区与同步（可见范围私有/公有、git 仓库地址与分支、保存仓库配置、立即同步、同步状态）；全局默认仍写入 `inject`/`selection`/`attachmentMode`/`live`/`ingestModel` 等全局动作。

### routes 契约（前缀 `/dsh-dev-knowledge`，注册带 `auth: 'required'`）

| 方法 / 路径 | 行为 |
| --- | --- |
| `GET /panel` | 200 HTML（`no-store`），注入全局知识库数据；无 `session` 也返回同一页面；`?session=<id>` 仅用于该会话的日记/会话开关语义 |
| `GET /state` | `{ok, bases, enabled, live, attachmentMode, inject, lingshu?}`，按全局根读取；`session` 只影响日记/会话级选择，缺省也返回同一全局状态 |
| `GET /workspaces` | `{ok, dataDir, workspaces:[{global:true, scope:'global', sessionId, name:'全局知识库', cwd, dataDir, bases, enabled, live, attachmentMode}]}`；单一全局条目（日记库被排除），保留旧字段兼容旧客户端 |
| `GET /asset?path=assets/<16位hex>.<ext>` | 从全局根 `.dsh-dev-knowledge/assets/` 读取附件（路径白名单，无 `..` 可滤） |
| `PUT/POST /<action>` | 需 `content-type: application/json`；动作：`selection`（含 `live` 顺带写入）、`live`、`attachmentMode`、`search`、`list`、`ingest`、`verify`、`assetBytes`、`putAsset`、`createNode`、`createCategory`、`purgeNode`、`removeNode`、`setNodeVisibility`、`diary`、`diary-get`、`diaryreplies`、`diaryreply`、`revert`、`activity`、`parent`、`width`、`shape`、`collapse`、`color`、`order`、`nodeInject`、`inject`、`name`、`layout`、`rename`、`remove`、`linkNote`、`changes`、`ingestRun`、`ingestModel`、`setWorkspaceVisibility`、`setWorkspaceGit`、`syncNow` |
| `GET /syncStatus?workspace=<cwd>` | 返回该工作区同步状态：`{ scope: resolveScope(...), status: engine.status(...) }` |
| `GET /ingestState?session=<id>` | 会话入库状态：`state.active`/`state.color`/`state.phase` 与 `sessions` 列表（红=从未入库、绿=已入库无新对话、黄=入库后有新对话） |
| `GET /ingestModel` | 读取「知识库 Agent 模型」配置并附宿主 `llm` 模型列表 |

说明：日记回复动作是 `diaryreplies`（读）与 `diaryreply`（写），不是带连字符路径；两者都要求会话归属当前请求，`diaryreply` 拒绝携带 `workspace` 字段。`setNodeVisibility` 只改节点自身的 `visibility`（`public`/`private`，非法值返回 400），缺省 `private`；工作区级 `setWorkspaceVisibility` 控制该工作区是否允许 git 同步。动作名以 `check/check-actions.mjs` 双向核对与 `lib/routes.js` 实际分支为准。云端同步、向量检索不存在；本地多设备共享仅通过工作区配置 git 仓库（`setWorkspaceGit`/`syncNow`）实现，私有工作区永不上传。

## 布局

- 页头：眉标（12px 大写字距 `.14em`）、大标题、一句说明；右侧操作按钮（全部已读/看未读/撤销改动/刷新）。活动状态只在标题旁留一个小圆点 + 一行字，不放大图；鲸鱼精灵图、对应的四张表与 `check-sprites.mjs` 已随旧界面一起删除。
- 工具条：搜索框（38px，浅底，聚焦变白）+ 上传文档；分段切换只在详情页（阅读/画布）里。
- 筛选行：四个 select + 关键词输入 + 重置。元信息行：库数量 + 日记开关；右侧“开关作用于”分段。
- 网格：3 列（≥1500px 4 列；≤1080px 2 列；≤680px 1 列）。卡片：16:10 封面（内嵌文档预览：标题 + 最多 3 行正文摘要）、标题、节点数/更新时间、3 行摘要、标签、待读计数。
- 详情：返回 → 标题 + 元信息 + 开关/阅读/画布切换；阅读视图左列节点目录（248px）+ 右列文章（最大 72ch）；画布视图保留原有节点图编辑能力。

## 数据与交互约束

- 所有写操作仍走宿主 `PUT/POST /dsh-dev-knowledge/<action>`，且全部落在全局根；动作集合见上方 routes 契约（以 `check/check-actions.mjs` 与 `lib/routes.js` 为准）。请求里的 `workspace`/`session` 不再决定数据目录；跨工作区共享由「单一全局数据根」实现，会话差异仅限日记与会话级开关。
- 节点图（Tree/NodeBox/NodeEditor）、日记本（DiaryBook）、历史视图（HistoryView）是既有能力，交互不改；只在外层套新视觉与新的导航（列表 ↔ 详情 ↔ 阅读/画布）。
- 卡片长按 300ms 进入拖动排序；右键或 ⋯ 打开重命名/删除；删除仍走确认行。
- 搜索/筛选生效时主体换成结果列表；点结果会清空检索、打开对应库并定位到该节点（阅读视图）。
- 无障碍：按钮有 `aria-label`/`title`；焦点环用 `--zs-accent`；`prefers-reduced-motion` 下取消位移与过渡。
- **会话入库约定（2026-12-17）**：三色圆点语义固定 —— 红=从未入库、绿=已入库且无新对话、黄=入库后有新对话；侧栏会话右键菜单「入库到中枢」带 7px 圆点（`data-kb-ingest-color`）与「入库中…」状态，主面板右上角进度球（`role="status"`，`aria-label="入库进度：<阶段>（N 个会话）"`，空闲隐藏）叠加在主面板外壳上、不改 `/panel` iframe 与 `demo.html`；两者每 1.5s 轮询 `GET /dsh-dev-knowledge/ingestState`。面板「知识库设置」页的「知识库 Agent 模型」板块（`#setting-model-provider` / `#setting-model-model`，写 `ingestModel` {provider, model}）选项/回显来自 `GET ingestModel`；空 provider/model = 宿主默认模型。宿主设置页 `settings.section` 的知识库区块已移除，不再有模型下拉。
- **各层级新建入口与最底层入库（2026-12-17）**：首页、类目页、子分类页、最底层都提供「新建分类」「新建知识」入口（首页不再有单独的「新建知识库」按钮，知识库即分类）。新建弹窗可选父级（下拉含「＋新建分类…」），新建知识弹窗提示「新知识只能落在最底层的分类里，不会直接放到顶层或与二级目录同级」，当所选父级不是最底层时由服务端自动归底并新建分类（页面 toast 回显归类结果）。
- **公有/私有是逐知识点的标签（2026-12-17 返工）**：每个知识点有 `visibility` 字段（缺省 `private`）；卡片上的「公有 / 私有」标签显示为公有绿线框、私有红线框，点一下标签即可切换（`data-node-vis-toggle`，接口 `PUT /dsh-dev-knowledge/setNodeVisibility`，失败 toast 提示）；首页与类目页不再有公有/私有筛选（`#home-vis-filter` 隐藏、`visMatches` 恒真，遗留控件待清理）。详情/子分类标题仍显示当前节点的标签。
- **层级与启动迁移（2026-12-17 返工）**：一级分类（知识库）→ 二级分类 → 知识点；二级分类卡上的题目数（`sub-card-count`）等于其下知识点数。`lib/migrate.js` 的 `migrateHierarchy` 在插件启动时自动把直挂顶层知识点的迁入二级分类（apps n1→a-plugin；rules→r-project/r-collab；solutions→s-tools/s-method），幂等不新增节点。
- **设置集中到面板「知识库设置」页（2026-12-17 返工）**：宿主设置页的知识库区块已移除；全部设置在面板「知识库设置」页分七个板块：注入方式（按需检索 / 全文注入）、自动注入的库（给模型看的库开关）、附件读取方式（按需 / 必须）、知识库 Agent 模型（宿主模型下拉，`ingestModel`）、记录调用过程（`live` 开关）、数据与存储、工作区与同步（可见范围私有/公有、仓库地址、分支、保存、立即同步、同步状态）。私有状态下仓库输入与按钮禁用，提示「私有工作区：知识只保存在本地，永不上传」。
- **工作区行胶囊开关（2026-12-17 返工）**：左侧每个工作区行右侧「...」左边有胶囊滑动开关（`client.js` `installWorkspaceVisibilityPills`）：默认圆形滑块在左、右侧红底「私有」；点击后滑块滑到右侧、左侧绿底「公有」；按工作区持久化（`setWorkspaceVisibility`），并显示当前状态。

## 已验证

- 2026-12-15：`npm run check:all` 全部通过（9 项检查 + 13 项测试）；`check-public.mjs`、`scripts/prepublish-check.mjs` 通过。
- 本地预览（`_preview/live`，Chrome headless，1440×1100 与 820×1100，明/暗）：列表、阅读、画布三态截图已核对；真实 DSH 窗口由用户刷新确认。
- 2026-12-15 晚整理：删除旧界面遗留的鲸鱼精灵图（`assets/`）、`WHALE_*` 常量、`Whale`/`Glyph`/`Collapsible` 组件、未被引用的 `MUTED`/`MIN_BOX_W`/`KB_FILTER_STYLE` 与五条空样式规则、精灵图路由与对应测试，`data-kb-whale` 改名 `data-kb-activity`；`package.json` 的 `files` 不再包含 `assets/`，`check:all` 不再跑 `check-sprites`。
- 2026-12-17 全局知识库改造：`npm run check:all` 退出 0（10 个 check 全过、16 个测试脚本全通：`test-store.mjs` 536 passed / 0 failed、`test-brain.mjs` 70 passed / 0 failed、`test-tools.mjs` 37 assertions、`test-compat-03.mjs` 27 checks + 10 deliberately broken samples rejected、`test-bundle-install.mjs` 42 files，其余脚本均 passed；日志 `test-artifacts/check-all.log`；测试前后真实 `.dsh-dev-knowledge` 未变）。首页在真实 GUI 中显示规则 / 方案 / 应用三卡（`test-artifacts/global-kb-2026-12-17/07-panel-open.png`）；设置页显示单一「全局知识库」视图与全局数据目录（`<插件根>/.dsh-dev-knowledge`，见 `15-settings-knowledge.png`、`16-settings-knowledge-global.png`、`16-settings-knowledge-global-crop.png`）；`verify-settings.mjs` 可用假 React/fetch 冒烟检查全局/旧多工作区/缺字段三种形状的渲染与写入请求（脚本已就绪，本次文档同步未运行产品测试）。限制：宿主 `lib/routes.js` 改动需重启宿主生效，`09-panel-from-github-workspace-session.png` 是在未重启的旧宿主进程下按 session cwd 读取显示空态，待重启后复核。验证命令与通过标准见 `DESIGNER.md` 的「测试方法」。
- 2026-12-17 返工（设置页迁移 / 逐知识点可见性 / 工作区胶囊 / 层级迁移）证据（`test-artifacts/screenshots/`）：`r5-home.png`、`r5-category-rules.png`、`r5-subcategory-agent.png`（知识点红框「私有」）、`r5-subcategory-agent-public.png`（点击后绿框「公有」）、`r5-settings.png`（设置页七板块）、`r5-settings-workspace.png`、`r5-settings-workspace-public.png`（设置页工作区胶囊两态），由 `shoot-r5b.mjs` 用 Edge headless + CDP 从 `file:///…/demo.html` 实测（外层 host 页用模拟 `dsh-kb-response` 应答 `setNodeVisibility`/`setWorkspaceVisibility`）；`r6-host-pill-*.png` 是 `host-pill-harness.html` 对真实 `client.js` `installWorkspaceVisibilityPills` 的效果（harness 非真实 DSH 侧栏，见 `test-artifacts/fix-evidence-result.md`）。
