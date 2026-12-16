import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { createHandler } from '../lib/routes.js'
import { newBase, pathFor, saveBase } from '../lib/store.js'
import { buildDemoData, renderPanelHtml } from '../lib/panel.js'

const cwd = await mkdtemp(join(tmpdir(), 'kb-panel-route-'))
// 隔离灵枢投影：不依赖本机 ~/.dsh/.dsh-memory，避免面板数据随机器环境变化。
process.env.MDCG_STATE_ROOT = join(cwd, 'no-lingshu-state')
const ctx = {
  sessions: { get: (id) => id === 's1' ? { header: { id, cwd } } : undefined },
}
const handle = createHandler(ctx)

/** 发一个 GET，按原始字节返回 status + headers + body 文本（路由返回的是 HTML，不是 JSON）。 */
async function get(action) {
  const req = { method: 'GET', url: '/dsh-dev-knowledge/' + action, headers: {}, on() { return this } }
  let status
  let headers = {}
  let body = ''
  await handle(req, {
    writeHead(code, hdrs) { status = code; headers = hdrs || {} },
    setHeader(k, v) { headers[k] = v },
    end(chunk) { body += chunk == null ? '' : String(chunk) },
  })
  return { status, headers, body }
}

/** 取出页面里 #demo-data 标签内的 JSON 文本（与客户端 JSON.parse 用的是同一段）。 */
function demoDataText(html) {
  const marker = '<script id="demo-data" type="application/json">'
  const start = html.indexOf(marker)
  assert.ok(start >= 0, 'body must carry the #demo-data script tag')
  const from = start + marker.length
  const end = html.indexOf('</script>', from)
  assert.ok(end > from, '#demo-data script tag must close')
  return html.slice(from, end)
}

/** 从 demo.html（或 /panel 输出）里取出逻辑脚本：第二个 <script>，第一个是 #demo-data 的 JSON。 */
function panelScript(html) {
  const firstClose = html.indexOf('</script>')
  assert.ok(firstClose >= 0, 'html must close the #demo-data script')
  const open = html.indexOf('<script>', firstClose)
  assert.ok(open >= 0, 'html must carry the demo logic script')
  const from = open + '<script>'.length
  const end = html.indexOf('</script>', from)
  assert.ok(end > from, 'demo logic script must close')
  return html.slice(from, end)
}

/**
 * 在 node:vm 里跑 demo 逻辑脚本（不依赖 jsdom / 无头浏览器）：
 * 假 DOM 只实现 initDemo → bindStaticEvents → applyRoute → renderAll → renderHome 用到的那一小撮 API。
 * 返回 { location, historyCalls, state, html }，可断言无 hash 启动后首页处于 home 且不发历史改写。
 */
function runDemoInVm(html, hash) {
  class El {
    constructor() {
      this.innerHTML = ''
      this.hidden = false
      this.textContent = ''
      this.value = ''
      this.classList = { add() {}, remove() {}, toggle() {}, contains() { return false } }
      this.dataset = {}
      this.style = {}
    }
    addEventListener() {}
    appendChild() {}
    removeChild() {}
    setAttribute() {}
    getBoundingClientRect() { return { left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 } }
    querySelector() { return null }
    querySelectorAll() { return [] }
    focus() {}
    select() {}
    closest() { return null }
    get offsetWidth() { return 100 }
    get clientWidth() { return 400 }
  }
  const byId = new Map()
  const el = (id) => {
    if (!byId.has(id)) byId.set(id, new El())
    return byId.get(id)
  }
  const dataText = demoDataText(html)
  const document = {
    querySelector(sel) {
      const m = /^#(.+)$/.exec(sel)
      return m ? el(m[1]) : new El()
    },
    querySelectorAll() { return [] },
    getElementById(id) {
      const e = el(id)
      if (id === 'demo-data') e.textContent = dataText
      return e
    },
    addEventListener() {},
    documentElement: new El(),
    body: new El(),
    title: '',
  }
  const historyCalls = []
  const location = { hash: hash == null ? '' : hash }
  const setHash = (h) => {
    const s = String(h || '')
    location.hash = s.startsWith('#') ? s : (s ? '#' + s : '')
  }
  const history = {
    // 模拟真实浏览器：pushState/replaceState 同步改 location.hash。
    replaceState(...args) { historyCalls.push(['replaceState', ...args]); setHash(args[2]) },
    pushState(...args) { historyCalls.push(['pushState', ...args]); setHash(args[2]) },
  }
  const window = {
    addEventListener() {},
    localStorage: { getItem() { return null }, setItem() {} },
    scrollTo() {},
    innerWidth: 1200,
  }
  const ctx = {
    document, location, history, window, URLSearchParams, encodeURIComponent, decodeURIComponent,
    requestAnimationFrame: (cb) => cb(), Date, Math, JSON,
  }
  vm.createContext(ctx)
  vm.runInContext(panelScript(html) + '\n;globalThis.__probe = { state, route: parseHash() };', ctx, { filename: 'demo-panel-script.js' })
  const probe = ctx.__probe
  return {
    location, historyCalls, state: probe.state, route: probe.route,
    homeBody: el('home-body').innerHTML,
    views: {
      home: el('view-home').hidden,
      category: el('view-category').hidden,
      detail: el('view-detail').hidden,
      settings: el('view-settings').hidden,
    },
  }
}

try {
  // 一个含两个节点的库；第二个节点正文故意带 </script>，检验服务端转义。
  const base = newBase('base', '测试类目', '根标题', '根正文')
  base.nodes.push({
    id: 'n2', parent: 'n1', title: '危险节点', body: '正文里带 </script><script>alert(1)</script> 的片段',
    change: 'added', at: '2026-12-16 00:00',
  })
  base.links.push({ from: 'n1', to: 'n2', note: '示例链接' })
  await saveBase(pathFor(cwd, 'base'), base)

  // 1) 有会话：200 + text/html + 关键内容
  const res = await get('panel?session=s1')
  assert.equal(res.status, 200, 'GET /panel must answer 200 for a known Session')
  assert.match(String(res.headers['content-type'] || ''), /text\/html/, 'content-type must be text/html')
  assert.match(res.body, /<script id="demo-data" type="application\/json">/, 'body must carry the injected data script')
  assert.ok(res.body.includes('测试类目'), 'body must carry the base display name')
  assert.ok(res.body.includes('根标题'), 'body must carry the node title')
  assert.ok(res.body.includes('危险节点'), 'body must carry the second node title')

  const data = JSON.parse(demoDataText(res.body))
  assert.equal(data.categories.length, 1, 'one non-diary, non-lingshu base becomes one category')
  assert.equal(data.categories[0].id, 'base', 'categories[0].id is the base id')
  assert.equal(data.categories[0].file, '.dsh-dev-knowledge/base.json', 'category file points at the workspace base file')
  assert.equal(typeof data.today, 'string')
  assert.match(data.today, /^\d{4}-\d{2}-\d{2}$/, 'today is a local YYYY-MM-DD date')
  assert.equal(data.lingshu, undefined, 'no lingshu field when the projection is absent')

  // 2) 节点正文里的 </script> 被转义：页面上只该有 demo 自己的那一个 </script> 闭合 demo-data，
  //    并且 JSON.parse 后正文原样可还原。
  const dataEnd = res.body.indexOf('</script>', res.body.indexOf('<script id="demo-data"'))
  const after = res.body.slice(dataEnd + '</script>'.length)
  assert.ok(!after.includes('alert(1)'), 'node body must not escape the demo-data script element')
  const dataText = demoDataText(res.body)
  assert.ok(!dataText.includes('</script'), 'raw </script must not appear inside the data script text')
  assert.ok(dataText.includes('<\\/script'), 'the closers in the data script text are escaped as <\\/')
  assert.ok(JSON.parse(dataText).categories[0].nodes[1].body.includes('</script>'), 'parsed body keeps the original text')
  const direct = await buildDemoData(cwd)
  assert.equal(direct.categories[0].nodes.length, 2, 'buildDemoData exposes both nodes')
  const html = await renderPanelHtml(cwd)
  assert.equal(JSON.parse(demoDataText(html)).categories[0].id, 'base', 'renderPanelHtml injects the same data')

  // 2.5) 初始路由回归（task-11）：
  //   a. demo.html 的启动段不再用 replaceState / location.hash = '#home' 改写无 hash 的 URL
  //      （同源 iframe 里改 URL 会重新加载 iframe → 回到无 hash 地址 → 无限重载，首页三大卡片不显示）。
  const rawDemo = await readFile(fileURLToPath(new URL('../demo.html', import.meta.url)), 'utf8')
  const initStart = rawDemo.indexOf('/* ---------- 启动 ---------- */')
  assert.ok(initStart >= 0, 'demo.html must keep the startup section marker')
  const initClose = rawDemo.indexOf('})();', initStart)
  assert.ok(initClose > initStart, 'demo.html startup IIFE must close')
  const initSection = rawDemo.slice(initStart, initClose + '})();'.length)
  // 注释里会写「不再用 history.replaceState(...)」的说明，断言前先剥掉注释，只看可执行代码。
  const initCode = initSection.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
  assert.ok(initCode.includes('applyRoute(parseHash())'), 'initDemo must keep rendering the parsed route')
  assert.ok(!/replaceState\s*\(/.test(initCode), 'initDemo must not call replaceState to rewrite the URL')
  assert.ok(!/location\.hash\s*=/.test(initCode), 'initDemo must not assign location.hash to rewrite the URL')
  assert.ok(!/pushState\s*\(/.test(initCode), 'initDemo must not call pushState to rewrite the URL')

  //   b. /panel 输出带稳定标记 data-panel="1"，并保留首页容器与空 hash 契约。
  assert.match(res.body, /<body[^>]*data-panel="1"/, 'panel output must carry the stable data-panel marker')
  assert.match(res.body, /id="home-body"/, 'panel output must keep the #home-body container')

  //   c. 在 vm 里用真实模板 + 注入后的数据跑无 hash 启动：落到 home、不发任何历史改写、首页卡片渲染出来。
  const noHash = runDemoInVm(res.body, '')
  assert.equal(noHash.location.hash, '', 'no-hash init must not rewrite location.hash')
  assert.equal(noHash.historyCalls.length, 0, 'no-hash init must not call pushState/replaceState')
  assert.deepEqual(JSON.parse(JSON.stringify(noHash.route)), { page: 'home' }, 'parseHash() with empty hash resolves to home')
  assert.equal(noHash.state.page, 'home', 'state.page must be home after no-hash init')
  assert.equal(noHash.views.home, false, 'view-home must be visible after no-hash init')
  assert.equal(noHash.views.category, true, 'other views stay hidden on home')
  assert.equal(noHash.views.detail, true, 'other views stay hidden on home')
  assert.equal(noHash.views.settings, true, 'other views stay hidden on home')
  assert.equal((noHash.homeBody.match(/class="base-card/g) || []).length, 1, 'home renders one card per category')
  assert.ok(noHash.homeBody.includes('测试类目'), 'home card carries the category name from injected data')

  //   d. 带 hash 的直接打开仍按 hash 路由（类目页 / 详情画布），且 hash 不被改写。
  const catRoute = runDemoInVm(res.body, '#cat/base')
  assert.equal(catRoute.state.page, 'category', '#cat/<id> still resolves to the category page')
  assert.equal(catRoute.state.catMode, 'read', 'category page defaults to read mode')
  assert.equal(catRoute.location.hash, '#cat/base', 'category route keeps its hash')
  const catCanvas = runDemoInVm(res.body, '#cat/base?view=canvas')
  assert.equal(catCanvas.state.page, 'category', '#cat/<id>?view=canvas resolves to the category page')
  assert.equal(catCanvas.state.catMode, 'canvas', '#cat/<id>?view=canvas resolves to canvas mode')
  const detailCanvas = runDemoInVm(res.body, '#base/base/n2?view=canvas')
  assert.equal(detailCanvas.state.page, 'detail', '#base/<b>/<n>?view=canvas resolves to the detail page')
  assert.equal(detailCanvas.state.mode, 'canvas', '#base/<b>/<n>?view=canvas resolves to canvas mode')
  assert.equal(detailCanvas.state.nodeId, 'n2', 'detail route selects the requested node')

  // 3) 未知 session：不是 200（workspaceOf 抛错 → 路由 catch → 400）。
  const missing = await get('panel?session=missing')
  assert.notEqual(missing.status, 200, 'an unknown Session must not get 200')
  assert.equal(missing.status, 400, 'an unknown Session is refused by the route catch')
  const noSession = await get('panel')
  assert.notEqual(noSession.status, 200, 'a missing session parameter must not get 200')

  console.log('panel route: 200 html + injected #demo-data, escaped </script>, no-hash home init without URL rewrite, hash routes, unknown Session refused passed')
} finally {
  await rm(cwd, { recursive: true, force: true })
}
