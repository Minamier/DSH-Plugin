## 兼容与验证：DSH 0.3（2026-12-16，0.3.0-rc.2）

> 本节不来自 `lib/seed.js`，由 `scripts/manual-compat.md` 维护，`scripts/build-manual.mjs` 生成手册时追加在末尾；它只面向维护者，不注入模型上下文。

### 面板与读写链路在 0.3 下怎么工作

- 左侧栏「中枢苏达」入口打开主面板；主面板是宿主 `/dsh-dev-knowledge/panel` 的全局全屏 iframe（有主会话时附 `?session=<id>`，仅用于日记/会话开关语义），**只在挂载时加载一次**。知识文件变化不会自动重挂 iframe，切换左侧入口再切回（或刷新宿主页面）后即可看到最新内容。
- `/panel` 是只读展示页：页面里的「新建知识库」「编辑」只改页面内存或弹出演示提示，**不会写磁盘**。真实写入走宿主路由或 `devkb_create_base` / `devkb_write` / `devkb_ingest` 等工具。
- 通过 `devkb_create_base` 建立的库写入全局知识数据目录 `.dsh-dev-knowledge/<库 id>.json`（默认在插件根下；`DSH_DEV_KNOWLEDGE_ROOT` 非空时位于其下），`devkb_read` 能读回正文，主面板重挂后显示库卡片与节点。
- 子代理/委派会话调用 `devkb_write` 会被写入管线的子代理守卫拒绝（“子代理/委派会话不写知识库；请由主会话合并结论后再写”）；子代理可读，写入由主会话完成。

### 0.3 适配点

| 领域 | 0.3 行为 | 本插件处理 |
|---|---|---|
| 工作区目录 | `workingDirectory` 服务暴露 `get(session)`，返回会话当前目录；`session.header.cwd` 是创建时的目录，不随后续切换变化 | 仅 `devkb_ingest`/图片路径等**来源路径**解析使用 `sessionWorkspace(exec)`（优先 `workingDirectory` 服务，服务缺失、抛错或返回空串时回退 `header.cwd`）；知识库数据读写、面板与路由固定使用全局根 `knowledgeRoot()` |
| SessionStore | `ctx.sessions` 只有 `get(id)` / `list()`，没有 `create` / `resume` / `fork` | 插件只使用 `get` / `list` |
| 工具注册 | `ctx.tools.register` 的注册随插件作用域释放；`tools/post-execute` 的 `exec` 用 `exec.name` / `exec.arguments` | 13 个工具全部包在 `ctx.effect(..., 'dev-knowledge: tool <name>')` 内；post-execute 用 `describeArgs([exec?.name, exec?.arguments])` |
| 路由鉴权 | `webServer.register` 的 WebRoute 默认 `auth: 'required'` | `/dsh-dev-knowledge` 前缀路由显式写 `auth: 'required'`；未登录请求 `/` 或 `/dsh-dev-knowledge/state` 返回 HTTP 401 |
| changes 流 | 先发 `{kind:'ready'}`，再发 `{kind:'change', change:{absolutePath, version\|absent:true}}`；旧宿主发 `{kind:'changed'}` | 同时接受 `change` 与旧 `changed`，忽略 `ready` 与未知帧；250ms 合并后 `setTick`；目录 watch 不按 `version` 去重；优先 `remote.$stream({name,open,ended})`，不可用/同步抛错时回退直接迭代 `changes()` |
| RemoteResult | `ok:false` 带 `error` | `unwrap()` 在 `ok:false` 时抛出 `result.error`，并保留旧格式兼容 |
| slots / props / workspaceFiles | `sidebar.panellist`、`main`、`settings.section` 仍存在；`useSessions` 为 `SnapshotSelectorHook<SessionListState>`；`workspaceFiles` 的 `list/read/changes` 签名未变 | 注册方式与调用未变 |

### 测试方法与 2026-12-16 验证结果

```sh
cd dsh-dev-knowledge
npm run check:all          # 10 个 check/*.mjs + 当前 23 个 test/*.mjs（截至 2026-12-17 返工）
npm run check              # 仅静态检查
npm test                   # 仅测试
node test/test-compat-03.mjs   # 0.3 兼容回归 + 10 个坏样本
```

通过标准与结果（2026-12-16，DSH 0.3.0-rc.2）：

- `npm run check`：10 个静态检查全 `ok`；`npm test`：当时 16 个测试脚本全部退出 0（2026-12-17 返工后 `scripts.test` 为 23 个脚本；逐脚本结果见 `test-artifacts/fix-evidence-tests-summary.json`）；`npm run check:all` 退出 0（完整日志见 `test-artifacts/check-all-2026-12-16.log`）。
- `node test/test-compat-03.mjs` → `compat-03: 26 checks passed, 10 deliberately broken sample(s) rejected and restored`。
- 每个关键检查都配了一个故意造出的坏样本（内存中变异源码或假宿主），断言检查会失败，再恢复：`sessionWorkspace` 禁用 `workingDirectory` 优先分支、`index.js` 回退到只读 `header.cwd`、`unwrap` 不处理 `ok:false`、changes 只认旧 `changed` / 按 `version` 去重、`main` key 与侧栏 id 不一致、路由去掉 `auth:'required'`、工具未包 `ctx.effect` / 缺 label / `ctx.effect` 不执行回调、sessions 缺 `list()`、post-execute 按 0.2 的 `{tool,input}` 取参数。
- 真实 GUI（`http://127.0.0.1:61366`）：左侧入口、主面板打开、`devkb_create_base` 建库 → `devkb_read` 读回 → 重挂后主面板卡片与根节点展示全部验证；截图在 `test-artifacts/gui-verify/`，关键证据 `07-base-open.png`，入口 `01-current.png`，空态 `03-after-click.png`，卡片 `06-panel-after-remount.png`，库内根节点 `10-base-view.png` / `11-node-view.png`。验证库 `verify-gui-03` 已通过 `devkb_remove_base` 移除并清理 `.removed` 产物。
- `cordis.patch.yml` 未改。
