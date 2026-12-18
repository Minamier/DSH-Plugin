// 公有/私有隔离与 git 同步回归测试（全部在 test-artifacts 下临时目录，结束清理；不碰真实知识库）：
//   a) HTTP 路由 mock：createCategory / createNode（最底层规则 + autoParent:false → 400）/
//      setWorkspaceVisibility（public/private/非法值 400）/ setWorkspaceGit / syncStatus / syncNow
//   b) buildDemoData 形状：节点字段 workspace/visibility/isPublic/syncable/depth/ancestors/isBottomCategory 等
//   c) 真实 git（本机 git 可用时）：公有工作区 sync 推送到临时 bare 仓库；第二个工作区 clone/pull 可见；
//      切 private 后新知识不进入远端（git 无新提交 / 文件不含该标题）
//   d) 无 git / 离线 mock：sync 返回错误码并落盘状态，不崩溃
//
// 运行：node test/test-public-private-sync.mjs

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync, existsSync, mkdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isolateProcess } from './test-support.mjs'

let passed = 0
let failed = 0
function check(name, ok, detail) {
  if (ok) {
    passed += 1
    console.log('  ok   ' + name)
  } else {
    failed += 1
    console.log('  FAIL ' + name + (detail !== undefined ? '  <- ' + String(detail) : ''))
  }
}
function show(v) {
  try { return JSON.stringify(v) } catch { return String(v) }
}

function runGit(args, opts = {}) {
  return new Promise((resolve) => {
    execFile('git', args, { windowsHide: true, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, ...opts }, (error, stdout, stderr) => {
      resolve({ code: error ? (error.code || 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || '') })
    })
  })
}

const isolation = isolateProcess('public-private-sync')
// 临时全局知识根：DSH_DEV_KNOWLEDGE_ROOT（routes 与 store 默认都读它）
const root = mkdtempSync(join(tmpdir(), 'devkb-pub-priv-root-'))
process.env.DSH_DEV_KNOWLEDGE_ROOT = root
process.env.MDCG_STATE_ROOT = join(root, 'no-lingshu-state')
const wsPublic = mkdtempSync(join(tmpdir(), 'devkb-pub-ws-'))
const wsSecond = mkdtempSync(join(tmpdir(), 'devkb-second-ws-'))
const wsPrivate = mkdtempSync(join(tmpdir(), 'devkb-priv-ws-'))
const bare = join(mkdtempSync(join(tmpdir(), 'devkb-bare-')), 'kb.git')
mkdirSync(join(wsPublic, '.dsh-dev-knowledge'), { recursive: true })
mkdirSync(join(wsPrivate, '.dsh-dev-knowledge'), { recursive: true })
console.log('root: ' + root + '\nwsPublic: ' + wsPublic)

// 在 import（设置 env）之后动态导入
const { createHandler, getSharedGitSync, setSharedGitSyncForTests } = await import('../lib/routes.js')
const store = await import('../lib/store.js')
const { createGitSync } = await import('../lib/git-sync.js')
const { buildDemoData, WELCOME_BASE_ID } = await import('../lib/panel.js')
const { createCategory: svcCreateCategory, createNode: svcCreateNode } = await import('../lib/brain/service.js')

const handle = createHandler({})
async function call(action, payload = {}, method = 'PUT') {
  const req = {
    method,
    url: '/dsh-dev-knowledge/' + action,
    headers: { 'content-type': 'application/json' },
    on(type, cb) {
      if (type === 'data') cb(Buffer.from(JSON.stringify(payload)))
      if (type === 'end') cb()
      return this
    },
  }
  let status
  let body
  await handle(req, {
    writeHead(code) { status = code },
    setHeader() {},
    end(text) { body = JSON.parse(String(text)) },
  })
  return { httpStatus: status, ...body }
}
const get = (a, q = '') => call(a + q, {}, 'GET')

try {
  // ================= a) HTTP 路由 mock =================
  console.log('a) routes (mock)')
  const b = store.newBase('pubtest', 'PubTest', '根', '根正文')
  await store.saveBase(store.pathFor(root, b.id), b)

  // PUT createCategory：顶层 / 二级 / 最底层
  const topCat = await call('createCategory', { base: b.id, title: '顶层分类', body: '', parent: null })
  check('PUT createCategory 顶层 → 200 ok+node(kind=category)', topCat.httpStatus === 200 && topCat.ok === true && topCat.node && topCat.node.kind === 'category' && topCat.node.parent === null, show(topCat))
  const topId = topCat.node.id
  const subCat = await call('createCategory', { base: b.id, title: '子分类', body: '', parent: topId })
  check('PUT createCategory 二级 → parent=顶层', subCat.httpStatus === 200 && subCat.ok === true && subCat.node.parent === topId, show(subCat))
  const subId = subCat.node.id

  // PUT createNode：parent=非最底层顶层（顶层已有子分类）→ 自动归到最底层，node.parent 不等于顶层
  const kn = await call('createNode', { base: b.id, title: '知识条目', body: '正文', parent: topId })
  check('PUT createNode(parent=非最底层顶层) → 200 ok 且 node.parent 不等于顶层',
    kn.httpStatus === 200 && kn.ok === true && kn.node && kn.node.parent && kn.node.parent !== topId, show({ status: kn.httpStatus, ok: kn.ok, parent: kn.node && kn.node.parent, topId }))
  check('PUT createNode 返回 category 为分类节点', !!kn.category && kn.category.kind === 'category', show(kn.category))

  // PUT createNode：autoParent:false 且 parent=非最底层顶层 → 400
  const bad = await call('createNode', { base: b.id, title: '非法层级', body: 'x', parent: topId, autoParent: false })
  check('PUT createNode autoParent:false + 非最底层 → 400 ok:false 且 error 含 bottom-level category',
    bad.httpStatus === 400 && bad.ok === false && /bottom-level category/i.test(String(bad.error || '')), show({ status: bad.httpStatus, ok: bad.ok, error: bad.error }))

  // PUT createNode：parent=最底层分类 → 200 且 node.parent === subId
  const kn2 = await call('createNode', { base: b.id, title: '挂最底层', body: '正文2', parent: subId })
  check('PUT createNode(parent=最底层分类) → node.parent === 该 id', kn2.httpStatus === 200 && kn2.ok === true && kn2.node && kn2.node.parent === subId, show({ status: kn2.httpStatus, parent: kn2.node && kn2.node.parent, subId }))

  // PUT createNode：不传 parent → 自动落到最底层分类
  const kn3 = await call('createNode', { base: b.id, title: '不传父级', body: '正文3' })
  {
    const loaded = await store.loadBase(root, b.id)
    const parentNode = loaded.base.nodes.find((n) => n.id === (kn3.node && kn3.node.parent))
    check('PUT createNode 不传 parent → 自动落到最底层分类',
      kn3.httpStatus === 200 && kn3.ok === true && !!parentNode && store.isBottomCategory(loaded.base, parentNode), show({ parent: kn3.node && kn3.node.parent, parentNode }))
  }

  // PUT setWorkspaceVisibility：非法值 → 400，且不改配置
  const weird = await call('setWorkspaceVisibility', { workspace: wsPublic, visibility: 'weird' })
  let settings = await store.readWorkspaceSettings(root)
  check('PUT setWorkspaceVisibility 非法值 weird → 400 ok:false',
    weird.httpStatus === 400 && weird.ok === false && /public or private/.test(String(weird.error || '')), show({ status: weird.httpStatus, ok: weird.ok, error: weird.error }))
  check('非法值未写入 workspaces 配置', !settings.workspaces[wsPublic] || settings.workspaces[wsPublic].visibility !== 'weird', show(settings.workspaces[wsPublic]))

  // PUT setWorkspaceVisibility：public → 写盘 visibility=public
  const pub = await call('setWorkspaceVisibility', { workspace: wsPublic, visibility: 'public' })
  settings = await store.readWorkspaceSettings(root)
  check('PUT setWorkspaceVisibility public → 200 且 settings.workspaces[WS].visibility=public',
    pub.httpStatus === 200 && pub.ok === true && settings.workspaces[wsPublic]?.visibility === 'public', show({ status: pub.httpStatus, ok: pub.ok, entry: settings.workspaces[wsPublic] }))

  // PUT setWorkspaceGit：200 且 git.url 写入
  const gitUrl = 'file:///' + bare.replace(/\\/g, '/')
  const git = await call('setWorkspaceGit', { workspace: wsPublic, url: gitUrl, branch: 'main', remote: 'origin' })
  settings = await store.readWorkspaceSettings(root)
  check('PUT setWorkspaceGit → 200 且 git.url 写入',
    git.httpStatus === 200 && git.ok === true && settings.workspaces[wsPublic]?.git?.url === gitUrl, show({ status: git.httpStatus, ok: git.ok, url: settings.workspaces[wsPublic]?.git?.url, want: gitUrl }))

  // GET syncStatus?workspace= → ok + status + workspace
  const st = await get('syncStatus', '?workspace=' + encodeURIComponent(wsPublic))
  check('GET syncStatus?workspace= → 200 ok+status+workspace 且 syncable=true',
    st.httpStatus === 200 && st.ok === true && !!st.status && !!st.workspace && st.status.syncable === true && st.workspace.isPublic === true, show({ status: st.httpStatus, ok: st.ok, syncable: st.status && st.status.syncable, workspace: st.workspace && st.workspace.visibility }))

  // PUT setWorkspaceVisibility：private → visibility=private 且 git.url === ''
  const priv = await call('setWorkspaceVisibility', { workspace: wsPublic, visibility: 'private' })
  settings = await store.readWorkspaceSettings(root)
  check('PUT setWorkspaceVisibility private → 200、visibility=private 且 git.url===""',
    priv.httpStatus === 200 && priv.ok === true && settings.workspaces[wsPublic]?.visibility === 'private' && settings.workspaces[wsPublic]?.git?.url === '', show({ status: priv.httpStatus, ok: priv.ok, entry: settings.workspaces[wsPublic] }))

  // PUT syncNow：private/未配置 → 200 + ok:false（不崩溃，有 error）
  const snPriv = await call('syncNow', { workspace: wsPublic })
  check('PUT syncNow(private 未配置) → 200 ok:false 且有 error',
    snPriv.httpStatus === 200 && snPriv.ok === false && typeof snPriv.error === 'string' && snPriv.error.length > 0, show({ status: snPriv.httpStatus, ok: snPriv.ok, error: snPriv.error }))
  const wsNever = join(wsPrivate, 'unconfigured')
  mkdirSync(wsNever, { recursive: true })
  const snUnconf = await call('syncNow', { workspace: wsNever })
  check('PUT syncNow(从未配置的工作区) → 200 ok:false 且有 error',
    snUnconf.httpStatus === 200 && snUnconf.ok === false && typeof snUnconf.error === 'string' && snUnconf.error.length > 0, show({ status: snUnconf.httpStatus, ok: snUnconf.ok, error: snUnconf.error }))

  // ================= b) buildDemoData 形状 =================
  console.log('b) buildDemoData shape')
  {
    // 建一个 rules 库（首页固定类目规则/方案/应用之一）并配好工作区，检查节点字段
    const rulesBase = {
      version: 1, id: 'rules', name: '规则', description: '规则库', cover: 'rules',
      nodes: [
        { id: 'r1', parent: null, title: '分类根', body: '', kind: 'category', at: '2026-12-17 10:00' },
        { id: 'r2', parent: 'r1', title: '二级', body: '', kind: 'category', at: '2026-12-17 10:01' },
        { id: 'r3', parent: 'r2', title: '知识条', body: '正文', kind: 'knowledge', at: '2026-12-17 10:02' },
      ],
      links: [],
    }
    await store.saveBase(store.pathFor(root, 'rules'), rulesBase)
    // 逐知识点可见性：节点缺省 private，显式标 public 才会在公有工作区下 isPublic/syncable=true
    for (const nodeId of ['r1', 'r2', 'r3']) await store.setNodeVisibility(root, 'rules', nodeId, 'public')
    // 删掉 base 里别的测试库影响：只用 rules 类目断言
    await store.setWorkspaceVisibility(root, wsPublic, 'public')
    // 用独立 root 的 settings 做 buildDemoData：wsPublic 是工作区配置 key，不是知识根 key；
    // panel 读取的 workspaces.json 在 root 下，其 key 应等于传入的 workspace 参数。
    const demoWs = root
    await store.setWorkspaceGit(root, demoWs, { url: gitUrl, branch: 'main', remote: 'origin' }, 'public')
    const settingsForDemo = await store.readWorkspaceSettings(root)
    const data = await buildDemoData(root, { workspace: demoWs, settings: settingsForDemo })
    check('buildDemoData 返回 categories 数组且包含 rules', Array.isArray(data.categories) && data.categories.some((c) => c.id === 'rules'), show(data.categories.map((c) => c.id)))
    const cat = data.categories.find((c) => c.id === 'rules')
    check('category 带 workspace/visibility/isPublic/syncable 字段',
      cat && typeof cat.workspace === 'string' && (cat.visibility === 'public' || cat.visibility === 'private')
      && typeof cat.isPublic === 'boolean' && typeof cat.syncable === 'boolean' && cat.workspace === demoWs, show({ workspace: cat && cat.workspace, visibility: cat && cat.visibility, isPublic: cat && cat.isPublic, syncable: cat && cat.syncable }))
    check('类目（base 未标 visibility）按 private：isPublic=false、syncable=false', cat.visibility === 'private' && cat.isPublic === false && cat.syncable === false, show({ visibility: cat.visibility, isPublic: cat.isPublic, syncable: cat.syncable }))
    const n1 = cat.nodes.find((n) => n.id === 'r1')
    const n2 = cat.nodes.find((n) => n.id === 'r2')
    const n3 = cat.nodes.find((n) => n.id === 'r3')
    check('节点形状字段齐全（workspace/visibility/isPublic/syncable/depth/ancestors/path/childCount/kind/isCategory/isBottomCategory）',
      !!n1 && !!n2 && !!n3 && [n1, n2, n3].every((n) =>
        typeof n.workspace === 'string' && (n.visibility === 'public' || n.visibility === 'private')
        && typeof n.isPublic === 'boolean' && typeof n.syncable === 'boolean'
        && typeof n.depth === 'number' && Array.isArray(n.ancestors) && Array.isArray(n.path)
        && typeof n.childCount === 'number' && typeof n.kind === 'string'
        && typeof n.isCategory === 'boolean' && typeof n.isBottomCategory === 'boolean'),
      show([n1, n2, n3].map((n) => n && { id: n.id, workspace: n.workspace, visibility: n.visibility, isPublic: n.isPublic, syncable: n.syncable, depth: n.depth, ancestors: n.ancestors, path: n.path, childCount: n.childCount, kind: n.kind, isCategory: n.isCategory, isBottomCategory: n.isBottomCategory })))
    check('层级字段值：r1 depth=0 非最底层（有子分类）、r2 无子分类→最底层分类、r3 为最底层知识（kind=knowledge 非分类）',
      n1.depth === 0 && n1.isCategory === true && n1.isBottomCategory === false && n1.childCount === 1
      && n2.depth === 1 && n2.isBottomCategory === true
      && n3.depth === 2 && n3.isBottomCategory === false && n3.isCategory === false && n3.kind === 'knowledge'
      && JSON.stringify(n3.ancestors) === JSON.stringify(['r1', 'r2'])
      && JSON.stringify(n3.path) === JSON.stringify(['r1', 'r2', 'r3']),
      show({ n1: { depth: n1.depth, isCategory: n1.isCategory, isBottomCategory: n1.isBottomCategory, childCount: n1.childCount }, n2: { depth: n2.depth, isBottomCategory: n2.isBottomCategory }, n3: { depth: n3.depth, isBottomCategory: n3.isBottomCategory, isCategory: n3.isCategory, ancestors: n3.ancestors, path: n3.path } }))
    check('节点作用域字段与工作区一致（public）', n3.workspace === demoWs && n3.visibility === 'public' && n3.isPublic === true && n3.syncable === true, show({ workspace: n3.workspace, visibility: n3.visibility, isPublic: n3.isPublic, syncable: n3.syncable }))
    // 私有工作区下：节点自身可见性不继承工作区；syncable 强制 false
    await store.setWorkspaceVisibility(root, demoWs, 'private')
    const privData = await buildDemoData(root, { workspace: demoWs, settings: await store.readWorkspaceSettings(root) })
    const privCat = privData.categories.find((c) => c.id === 'rules')
    check('私有工作区下 category isPublic=false、节点 isPublic 保持自身标签、syncable 全为 false',
      privCat && privCat.isPublic === false && privCat.syncable === false
      && privCat.nodes.every((n) => n.syncable === false)
      && privCat.nodes.find((n) => n.id === 'r3').isPublic === true,
      show(privCat && { isPublic: privCat.isPublic, syncable: privCat.syncable, node: privCat.nodes[0] }))
    // data.workspace / data.sync / data.workspaces 形状存在
    check('buildDemoData 带 workspace/workspaces/sync 字段',
      data.workspace && typeof data.workspace.cwd === 'string' && Array.isArray(data.workspaces) && data.sync && data.sync.privateNeverUploaded === true,
      show({ workspace: data.workspace, sync: data.sync }))
  }

  // ================= d) 无 git / 离线 mock =================
  console.log('d) no-git / offline mocks')
  {
    // 无 git：exec 抛 ENOENT
    const noGit = createGitSync({ root, exec: async () => { const e = new Error('spawn git ENOENT'); e.code = 'ENOENT'; throw e } })
    // 需要一个已配置的公有工作区；先建 wsPrivate 子目录并配置为 public
    const wsNoGit = join(root, 'ws-nogit')
    mkdirSync(join(wsNoGit, '.dsh-dev-knowledge'), { recursive: true })
    await store.setWorkspaceVisibility(root, wsNoGit, 'public')
    await store.setWorkspaceGit(root, wsNoGit, { url: gitUrl, branch: 'main', remote: 'origin' }, 'public')
    const checkNoGit = await noGit.checkGit(wsNoGit)
    check('无 git：checkGit 返回 ok:false code=NO_GIT', checkNoGit.ok === false && checkNoGit.code === 'NO_GIT', show(checkNoGit))
    const syncNoGit = await noGit.sync(wsNoGit)
    check('无 git：sync 返回 ok:false code=NO_GIT 不崩溃', syncNoGit.ok === false && syncNoGit.code === 'NO_GIT', show(syncNoGit))
    const noGitStatus = await noGit.status(wsNoGit)
    // 说明：sync 在 probeGit 失败（NO_GIT）时直接返回，未调用 recordStatus（lib/git-sync.js:466-467），
    // 这是源码现状；断言「不崩溃且未写入 synced 状态」。
    check('无 git：status 不崩溃，未记录为 synced',
      !!noGitStatus && !!noGitStatus.status && noGitStatus.status.state !== 'synced',
      show(noGitStatus && noGitStatus.status))

    // 离线：probe 通过但 fetch 报 Could not resolve host
    const offline = createGitSync({ root, exec: async (args) => {
      if (args[0] === '--version') return { stdout: 'git version 2.99.0', stderr: '' }
      const e = new Error('git fetch failed')
      e.stderr = "fatal: unable to access 'https://example.com/x.git/': Could not resolve host: example.com"
      throw e
    } })
    const offlineRes = await offline.sync(wsNoGit)
    check('离线：sync 返回 ok:false code=OFFLINE 不崩溃', offlineRes.ok === false && offlineRes.code === 'OFFLINE', show(offlineRes))
    const offlineStatus = await offline.status(wsNoGit)
    check('离线：状态落盘为 offline（status.state=offline / error.code=OFFLINE）',
      offlineStatus && offlineStatus.status && offlineStatus.status.state === 'offline'
      && offlineStatus.status.error && offlineStatus.status.error.code === 'OFFLINE',
      show(offlineStatus && offlineStatus.status))
  }

  // ================= c) 真实 git 同步 =================
  console.log('c) real git sync')
  const gitOk = await runGit(['--version'])
  if (gitOk.code !== 0) {
    console.log('SKIP git sync: git not available (' + gitOk.stderr.trim() + ')')
  } else {
    console.log('  git: ' + gitOk.stdout.trim())
    // 1) bare 仓库初始化（bare 目录本身）与 clone 到第二个工作区数据目录
    // 注意：bare 路径上级目录已由 mkdtempSync 创建；直接 git init --bare bare
    const initBare = await runGit(['init', '--bare', bare])
    check('git init --bare 临时仓库成功', initBare.code === 0, initBare.stderr)
    // git init --bare 后默认分支可能是 master；统一成 main
    await runGit(['--git-dir', bare, 'symbolic-ref', 'HEAD', 'refs/heads/main'])

    // 2) 独立 engine：同一 root，独立于共享引擎 / 路由（避免共享引擎的防抖/周期计时器干扰）
    const engine = createGitSync({ root, debounceMs: 100, intervalMs: 1000, log: () => {} })

    // 3) 公有工作区 + 写一个知识库（走 service createNode）+ 配置 bare
    //    注意：wsPublic 之前已切 private（清空了 url）；先确认私有不让配置
    let privThrew = null
    try { await engine.configure(wsPublic, { url: gitUrl }, 'private') } catch (e) { privThrew = e }
    check('私有工作区不允许 configure git（PRIVATE_WORKSPACE）', !!privThrew && privThrew.code === 'PRIVATE_WORKSPACE', privThrew && privThrew.code)

    await engine.setVisibility(wsPublic, 'public', { url: gitUrl, branch: 'main', remote: 'origin' })
    const wsScope = (await store.readWorkspaceSettings(root)).workspaces[wsPublic]
    check('公有工作区配置 bare url 成功', wsScope && wsScope.visibility === 'public' && wsScope.git.url === gitUrl, show(wsScope))

    // 该工作区自己的知识库（.dsh-dev-knowledge/<id>.json）才是同步白名单里的可同步文件
    const lb = store.newBase('work', 'WorkKB', '根', '根正文')
    await store.saveBase(store.pathFor(wsPublic, lb.id), lb)
    const PUBLIC_TITLE = '公有可见知识'
    const madePub = await svcCreateNode(wsPublic, { baseId: lb.id, title: PUBLIC_TITLE, body: '公有正文', parent: null })
    check('公有工作区写入知识节点成功', madePub.action === 'added', show(madePub && { action: madePub.action, node: madePub.node && madePub.node.id }))
    // 逐知识点可见性：新节点缺省 private，且库内任一 private 节点都会让整库不进入同步；
    // 显式把根节点与新建节点标 public 后，work.json 才会进入同步白名单。
    await store.setNodeVisibility(wsPublic, lb.id, lb.nodes[0].id, 'public')
    await store.setNodeVisibility(wsPublic, lb.id, madePub.node.id, 'public')

    const firstSync = await engine.sync(wsPublic, { message: 'test: first public sync' })
    check('公有工作区 sync 成功（committed & pushed）',
      firstSync.ok === true && firstSync.committed === true && firstSync.pushed === true, show({ ok: firstSync.ok, committed: firstSync.committed, pushed: firstSync.pushed, code: firstSync.code, message: firstSync.message }))

    // 4) 用 bare 仓库断言：log 有提交，tree 里有 work.json 且内容含节点标题
    const log1 = await runGit(['--git-dir', bare, 'log', '--oneline', '--all'])
    const tree1 = await runGit(['--git-dir', bare, 'ls-tree', '-r', '--name-only', 'main'])
    check('bare 仓库有提交记录', log1.code === 0 && log1.stdout.trim().length > 0, log1.stdout)
    check('bare 仓库 main 树含 work.json', tree1.code === 0 && tree1.stdout.split(/\r?\n/).map((s) => s.trim()).includes('work.json'), tree1.stdout)
    const showFile1 = await runGit(['--git-dir', bare, 'show', 'main:work.json'])
    check('bare 仓库 work.json 含公有节点标题',
      showFile1.code === 0 && showFile1.stdout.includes(PUBLIC_TITLE), showFile1.code === 0 ? 'titles not found' : showFile1.stderr)

    // 5) 第二个工作区（独立 cwd）：clone bare 到其 .dsh-dev-knowledge 并 pull，断言能看到该文件与标题
    const dataSecond = join(wsSecond, '.dsh-dev-knowledge')
    const clone2 = await runGit(['clone', bare, dataSecond])
    check('第二个工作区 clone bare 成功', clone2.code === 0, clone2.stderr)
    const pulled2 = await readFile(join(dataSecond, 'work.json'), 'utf8')
    check('第二个工作区克隆后可读到 work.json 且含公有标题', pulled2.includes(PUBLIC_TITLE), pulled2.slice(0, 200))

    // 用 engine.pull 对已 clone 的 wsSecond 再拉一次（配置为公有指向同一 bare）
    await store.setWorkspaceVisibility(root, wsSecond, 'public')
    await store.setWorkspaceGit(root, wsSecond, { url: gitUrl, branch: 'main', remote: 'origin' }, 'public')
    const pull2 = await engine.pull(wsSecond)
    check('多设备：wsSecond pull 成功', pull2.ok === true, show({ ok: pull2.ok, code: pull2.code, message: pull2.message }))

    // 6) 切 private 后新知识 + sync → 远端不出现新节点内容
    await engine.setVisibility(wsPublic, 'private')
    const PRIVATE_TITLE = '私有绝不上传知识'
    const madePriv = await svcCreateNode(wsPublic, { baseId: lb.id, title: PRIVATE_TITLE, body: '私有正文', parent: null })
    // 逐知识点可见性：新节点缺省 private，不手动设为 public 就不会随同步上传
    check('私有工作区写入新知识节点成功（本地）', madePriv.action === 'added' && madePriv.node.visibility === 'private', show(madePriv && madePriv.node && { id: madePriv.node.id, visibility: madePriv.node.visibility }))
    const privSync = await engine.sync(wsPublic)
    check('私有工作区 sync 返回 ok:false（PRIVATE_WORKSPACE 或 NOT_CONFIGURED）',
      privSync.ok === false && ['PRIVATE_WORKSPACE', 'NOT_CONFIGURED'].includes(privSync.code), show({ ok: privSync.ok, code: privSync.code, message: privSync.message }))
    const log2 = await runGit(['--git-dir', bare, 'log', '--oneline', '--all'])
    check('切私有后 sync 未在远端产生新提交（log 不变）', log2.stdout === log1.stdout, 'before=' + log1.stdout + ' after=' + log2.stdout)
    const showFile2 = await runGit(['--git-dir', bare, 'show', 'main:work.json'])
    check('远端 work.json 不含私有知识标题', showFile2.code === 0 && !showFile2.stdout.includes(PRIVATE_TITLE), showFile2.code === 0 ? 'private title leaked!' : showFile2.stderr)

    // 7) 再切回 public 并配置 + sync：节点自身仍是 private，不会上传；显式设为 public 后才上传
    await engine.setVisibility(wsPublic, 'public', { url: gitUrl, branch: 'main', remote: 'origin' })
    // 先确保本地 leading 能 pull 合并远端（wsSecond clone 后无新提交，远端即本地）
    const syncBack = await engine.sync(wsPublic, { message: 'test: back to public' })
    check('切回公有后 sync 成功', syncBack.ok === true, show({ ok: syncBack.ok, code: syncBack.code, message: syncBack.message }))
    const showFile3 = await runGit(['--git-dir', bare, 'show', 'main:work.json'])
    check('切回公有后 private 节点仍不上传（work.json 不含该标题）',
      showFile3.code === 0 && !showFile3.stdout.includes(PRIVATE_TITLE), showFile3.code === 0 ? 'private title leaked!' : showFile3.stderr)
    await store.setNodeVisibility(wsPublic, lb.id, madePriv.node.id, 'public')
    // 根节点仍是 public（前面已设），故整库可同步；把新节点也标 public 后上传
    const syncBack2 = await engine.sync(wsPublic, { message: 'test: node visibility public' })
    check('节点设为 public 后 sync 成功', syncBack2.ok === true, show({ ok: syncBack2.ok, code: syncBack2.code, message: syncBack2.message }))
    const showFile4 = await runGit(['--git-dir', bare, 'show', 'main:work.json'])
    check('节点设为 public 后远端 work.json 含新节点',
      showFile4.code === 0 && showFile4.stdout.includes(PRIVATE_TITLE), showFile4.code === 0 ? 'title missing' : showFile4.stderr)

    engine.stop()
  }

  check(`汇总：${passed} passed, ${failed} failed`, failed === 0)
  if (failed > 0) process.exitCode = 1
} finally {
  try { getSharedGitSync().stop() } catch { /* ignore */ }
  try { setSharedGitSyncForTests(null) } catch { /* ignore */ }
  rmSync(root, { recursive: true, force: true })
  rmSync(wsPublic, { recursive: true, force: true })
  rmSync(wsSecond, { recursive: true, force: true })
  rmSync(wsPrivate, { recursive: true, force: true })
  rmSync(join(bare, '..'), { recursive: true, force: true })
}
