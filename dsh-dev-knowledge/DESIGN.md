# DESIGN.md — 中枢苏达面板视觉约定

本文件记录用户纠正过的审美意见。改这个面板的前端之前先读这里；用户每纠正一次，就把结论追加进来。
当前实现位于 `H:\DSH\github\dsh-dev-knowledge\client.js`（`ZS_CSS` + `Body`），只作用于 `.zs-*` 与 `[data-kb-*]`。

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
- **首页三张类目卡（规则 / 方案 / 应用）来自工作区真实库文件，不在面板里伪造**（2026-12-16）：用户要求「demo 里面的内容一比一还原到插件里」，但 `/dsh-dev-knowledge/panel` 的 `buildDemoData(cwd)` 只读当前工作区 `.dsh-dev-knowledge/*.json`（经 `store.listBases`），而 `H:\DSH\github\.dsh-dev-knowledge\` 当时只有 `welcome.json` / `selection.json` / `layout.json` / `events.jsonl` / `activity.log`，没有 demo 的 `rules` / `solutions` / `apps` 三个示例库文件 → 首页只剩 1 张卡「怎么用这个知识库」。根因是**数据缺失**而不是渲染或过滤 bug（`liningshu` 过滤只排 `ls-lingshu`，`isDiaryBase` 不匹配这三个 id，`buildDemoData` 已能把 base 的 `cover` 原样带出，卡片封面图由 `cover`/`id` 查 `COVER_ART`）。修复：把 `demo.html` `#demo-data` 的三个类目原样落成工作区 `.dsh-dev-knowledge/{rules,solutions,apps}.json`（11/11/12 节点、各 2 条 links，字段含 `version/id/name/description/icon/cover/at/nodes(parent/title/body/at/keywords)/links`），不触碰 `welcome.json` 等已有文件；`lib` 不改（缺失文件时不伪造空壳卡，真实数据优先）。回归：`test/test-demo-seed.mjs` 用隔离 cwd 按 demo.html 数据写三库 + welcome，断言 `buildDemoData` 与 `renderPanelHtml` 输出里 categories 含 `rules/solutions/apps/welcome` 且 名称/节点数/题目数/links 与 demo 一致，同时断言缺文件的工作区不会凭空多出类目。
- **首页固定三张类目卡：规则 → 方案 → 应用，welcome（怎么用这个知识库）不出类目卡**（2026-12-16，用户要求）：`/dsh-dev-knowledge/panel` 的首页（`buildDemoData(cwd)` 产出的 categories）有且仅有 `rules`（规则）、`solutions`（方案）、`apps`（应用）三张卡，从左到右顺序固定，不依赖 `selection.json` 的 `order`/`readOrder`、也不随 id 字典序漂移；`welcome` 库仍由 `seed.js` 写入磁盘并参与其它功能（侧栏/搜索列表/注入），但 `buildDemoData` 过滤掉 `WELCOME_BASE_ID`（`lib/panel.js` 导出 `HOME_CATEGORY_ORDER = ['rules','solutions','apps']` 与 `WELCOME_BASE_ID = 'welcome'`），缺失类目文件时不伪造空壳卡。`demo.html` 的 `categoriesOf()` 同样兜底：三张固定卡按规则→方案→应用的顺序取，非固定 id 的库（如测试里的 `base`）照常排在末尾。回归：`test/test-demo-seed.mjs` 断言 `HOME_CATEGORY_ORDER`、首页 categories 恰为 `['rules','solutions','apps']`（写入/selection 故意逆序）、`welcome` 被过滤、`renderPanelHtml` 注入一致且不含 welcome、缺文件不伪造（仅 welcome 时为空数组）。
- **别在 iframe 面板里原地改写 URL 来初始化路由**（2026-12-16）：真实面板里首页三大类目卡片不显示。根因是 `demo.html` 的 `initDemo` 在无 hash 时用 `history.replaceState(null, '', '#home')` 改 URL，宿主同源 iframe 因此重新加载回无 hash 地址、反复进出 `initDemo`，无限重载。修复：`initDemo` 不再改写 URL（`parseHash()` 对空 hash 已返回 home，直接 `applyRoute(parseHash())`）；`/panel` 输出的 body 带稳定标记 `data-panel="1"`；`test-panel-route.mjs` 用 `node:vm` 断言无 hash 启动即 home 可见、单卡渲染、historyCalls 为 0，且 `#cat/…`、`#base/…?view=canvas` 路由不回归。

## 布局

- 页头：眉标（12px 大写字距 `.14em`）、大标题、一句说明；右侧操作按钮（全部已读/看未读/撤销改动/刷新）。活动状态只在标题旁留一个小圆点 + 一行字，不放大图；鲸鱼精灵图、对应的四张表与 `check-sprites.mjs` 已随旧界面一起删除。
- 工具条：搜索框（38px，浅底，聚焦变白）+ 上传文档；分段切换只在详情页（阅读/画布）里。
- 筛选行：四个 select + 关键词输入 + 重置。元信息行：库数量 + 日记开关；右侧“开关作用于”分段。
- 网格：3 列（≥1500px 4 列；≤1080px 2 列；≤680px 1 列）。卡片：16:10 封面（内嵌文档预览：标题 + 最多 3 行正文摘要）、标题、节点数/更新时间、3 行摘要、标签、待读计数。
- 详情：返回 → 标题 + 元信息 + 开关/阅读/画布切换；阅读视图左列节点目录（248px）+ 右列文章（最大 72ch）；画布视图保留原有节点图编辑能力。

## 数据与交互约束

- 所有写操作仍走宿主 `PUT /dsh-dev-knowledge/<action>`；动作集合不变：`activity, changes, collapse, color, createNode, diary, ingest, layout, name, order, parent, purgeNode, putAsset, remove, removeNode, rename, revert, search, selection, shape, width`。
- 节点图（Tree/NodeBox/NodeEditor）、日记本（DiaryBook）、历史视图（HistoryView）是既有能力，交互不改；只在外层套新视觉与新的导航（列表 ↔ 详情 ↔ 阅读/画布）。
- 卡片长按 300ms 进入拖动排序；右键或 ⋯ 打开重命名/删除；删除仍走确认行。
- 搜索/筛选生效时主体换成结果列表；点结果会清空检索、打开对应库并定位到该节点（阅读视图）。
- 无障碍：按钮有 `aria-label`/`title`；焦点环用 `--zs-accent`；`prefers-reduced-motion` 下取消位移与过渡。

## 已验证

- 2026-12-15：`npm run check:all` 全部通过（9 项检查 + 13 项测试）；`check-public.mjs`、`scripts/prepublish-check.mjs` 通过。
- 本地预览（`_preview/live`，Chrome headless，1440×1100 与 820×1100，明/暗）：列表、阅读、画布三态截图已核对；真实 DSH 窗口由用户刷新确认。
- 2026-12-15 晚整理：删除旧界面遗留的鲸鱼精灵图（`assets/`）、`WHALE_*` 常量、`Whale`/`Glyph`/`Collapsible` 组件、未被引用的 `MUTED`/`MIN_BOX_W`/`KB_FILTER_STYLE` 与五条空样式规则、精灵图路由与对应测试，`data-kb-whale` 改名 `data-kb-activity`；`package.json` 的 `files` 不再包含 `assets/`，`check:all` 不再跑 `check-sprites`。
