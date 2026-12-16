# 版本变更记录 / Changelog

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
