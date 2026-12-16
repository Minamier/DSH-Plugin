import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { createHandler } from '../lib/routes.js'
import { newBase, pathFor, saveBase } from '../lib/store.js'
import { buildDemoData, renderPanelHtml } from '../lib/panel.js'
import { isolateProcess } from './test-support.mjs'

const isolation = isolateProcess('panel-route')
const cwd = isolation.globalRoot
process.env.DSH_DEV_KNOWLEDGE_ROOT = cwd
// 隔离灵枢投影：不依赖本机 ~/.dsh/.dsh-memory，避免面板数据随机器环境变化。
process.env.MDCG_STATE_ROOT = join(cwd, 'no-lingshu-state')
const otherCwd = await mkdtemp(join(tmpdir(), 'kb-panel-route-other-workspace-'))
const ctx = {
  sessions: { get: (id) => id === 's1' ? { header: { id, cwd: join(cwd, 'workspace-one') } } : id === 's2' ? { header: { id, cwd: otherCwd } } : undefined },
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

/** 把页面里 #demo-data 的 JSON 文本替换成另一份数据（用于构造配置缺项等场景，不依赖浏览器）。 */
function replaceDemoData(html, data) {
  const marker = '<script id="demo-data" type="application/json">'
  const start = html.indexOf(marker)
  assert.ok(start >= 0, 'body must carry the #demo-data script tag')
  const from = start + marker.length
  const end = html.indexOf('</script>', from)
  assert.ok(end > from, '#demo-data script tag must close')
  return html.slice(0, from) + JSON.stringify(data).replace(/<\//g, '<\\/') + html.slice(end)
}

/** 取出渲染结果里所有 .sub-card 的 data-sub-id，按 DOM 出现顺序返回。 */
function subIdsOf(body) {
  return Array.from(body.matchAll(/data-sub-id="([^"]+)"/g)).map((m) => m[1])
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
 * 返回 { location, historyCalls, state, route, fixedSubcategories, homeBody, catBody, catListHead, categoryRoot, views }，
 * 可断言无 hash 启动后首页处于 home 且不发历史改写，以及类目页 .sub-card 的 DOM 顺序与计数。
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
  vm.runInContext(panelScript(html) + '\n;globalThis.__probe = { state, route: parseHash(), fixedSubcategories: JSON.parse(JSON.stringify(state.fixedSubcategories || {})) };', ctx, { filename: 'demo-panel-script.js' })
  const probe = ctx.__probe
  return {
    location, historyCalls, state: probe.state, route: probe.route,
    fixedSubcategories: probe.fixedSubcategories,
    homeBody: el('home-body').innerHTML,
    catBody: el('cat-body').innerHTML,
    catListHead: el('cat-list-head').innerHTML,
    categoryRoot: el('category-root').innerHTML,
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
  const base = newBase('rules', '测试类目', '根标题', '根正文')
  base.nodes.push({
    id: 'n2', parent: 'n1', title: '危险节点', body: '正文里带 </script><script>alert(1)</script> 的片段',
    change: 'added', at: '2026-12-16 00:00',
  })
  base.links.push({ from: 'n1', to: 'n2', note: '示例链接' })
  await saveBase(pathFor(cwd, 'rules'), base)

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
  assert.equal(data.categories[0].id, 'rules', 'categories[0].id is the base id')
  assert.equal(data.categories[0].file, '.dsh-dev-knowledge/rules.json', 'category file points at the global base file')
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
  assert.equal(JSON.parse(demoDataText(html)).categories[0].id, 'rules', 'renderPanelHtml injects the same data')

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
  const catRules = runDemoInVm(res.body, '#cat/rules')
  assert.equal(catRules.state.page, 'category', '#cat/<id> still resolves to the category page')
  assert.equal(catRules.state.catMode, 'read', 'category page defaults to read mode')
  assert.equal(catRules.location.hash, '#cat/rules', 'category route keeps its hash')
  const catCanvas = runDemoInVm(res.body, '#cat/rules?view=canvas')
  assert.equal(catCanvas.state.page, 'category', '#cat/<id>?view=canvas resolves to the category page')
  assert.equal(catCanvas.state.catMode, 'canvas', '#cat/<id>?view=canvas resolves to canvas mode')
  const detailCanvas = runDemoInVm(res.body, '#base/rules/n2?view=canvas')
  assert.equal(detailCanvas.state.page, 'detail', '#base/<b>/<n>?view=canvas resolves to the detail page')
  assert.equal(detailCanvas.state.mode, 'canvas', '#base/<b>/<n>?view=canvas resolves to canvas mode')
  assert.equal(detailCanvas.state.nodeId, 'n2', 'detail route selects the requested node')

  // 2.6) 类目页二层子分类固定排序（2026-12-17）：
  //   固定配置来自 lib/panel-config.json → buildDemoData → #demo-data，demo.html 的 treeOf 根节点与
  //   .sub-card 渲染都走 sortFixedRoots。这里用真实模板 + 注入数据在 vm 里验证 DOM 顺序与计数。
  const ruleNode = (id, parent, title) => ({
    id, parent, title, body: title + '正文', change: 'added', at: '2026-12-17 01:00', keywords: [],
  })
  //   a. 规则库（id 'rules'）根节点故意乱序为 r-collab, r-extra, r-project, r-agent；
  //      r-extra 是额外的未配置根节点，并带一个子节点，用来验证「固定置顶 + 未配置接尾 + 不吞节点」。
  const rulesBase = {
    version: 1, id: 'rules', name: '规则', description: '规则库（二层子分类排序测试）',
    icon: 'library', cover: 'rules', at: '2026-12-17 01:00',
    nodes: [
      ruleNode('r-collab', null, '协作规则'),
      ruleNode('r-extra', null, '额外根节点'),
      ruleNode('r-project', null, '项目规则'),
      ruleNode('r-agent', null, 'Agent 规则'),
      ruleNode('r-collab-1', 'r-collab', '协作题目'),
      ruleNode('r-extra-1', 'r-extra', '额外题目'),
      ruleNode('r-project-1', 'r-project', '项目题目'),
      ruleNode('r-agent-1', 'r-agent', 'Agent 题目'),
    ],
    links: [],
  }
  //   未配置固定顺序的固定首页类目（solutions）：根节点保持数据里的原始顺序（c-b 在 c-a 前）。
  const solutionsBase = {
    version: 1, id: 'solutions', name: '方案', description: '未配置固定顺序的类目库',
    icon: 'library', cover: 'solutions', at: '2026-12-17 01:00',
    nodes: [
      ruleNode('c-b', null, 'B 根'),
      ruleNode('c-a', null, 'A 根'),
      ruleNode('c-a-1', 'c-a', 'A 子'),
    ],
    links: [],
  }
  await saveBase(pathFor(cwd, 'rules'), rulesBase)
  await saveBase(pathFor(cwd, 'solutions'), solutionsBase)
  const orderRes = await get('panel?session=s1')
  assert.equal(orderRes.status, 200, 'GET /panel with rules/solutions bases still answers 200')
  const orderHtml = orderRes.body
  const orderData = JSON.parse(demoDataText(orderHtml))
  assert.deepEqual(orderData.fixedSubcategories.rules, ['r-agent', 'r-project', 'r-collab'], 'injected #demo-data carries rules fixed subcategory config')

  const rulesRoute = runDemoInVm(orderHtml, '#cat/rules')
  assert.equal(rulesRoute.state.page, 'category', '#cat/rules resolves to the category page')
  assert.equal(rulesRoute.state.baseId, 'rules', '#cat/rules selects the rules base')
  assert.equal(rulesRoute.location.hash, '#cat/rules', 'rules category route keeps its hash')
  assert.equal(rulesRoute.historyCalls.length, 0, 'opening #cat/rules must not call pushState/replaceState')
  assert.deepEqual(rulesRoute.fixedSubcategories.rules, ['r-agent', 'r-project', 'r-collab'], 'demo.html state.fixedSubcategories uses the injected config')
  assert.deepEqual(
    subIdsOf(rulesRoute.catBody),
    ['r-agent', 'r-project', 'r-collab', 'r-extra'],
    'fixed roots render first in configured order, then the extra root r-extra (got ' + JSON.stringify(subIdsOf(rulesRoute.catBody)) + ')'
  )
  assert.equal((rulesRoute.catBody.match(/class="sub-card"/g) || []).length, 4, 'category page renders all 4 sub-cards (extra root not swallowed)')
  assert.ok(rulesRoute.categoryRoot.includes('4 个子分类'), 'category header counts 4 subcategories including the extra root')
  assert.ok(rulesRoute.catListHead.includes('4 个子分类'), 'category list head counts 4 subcategories including the extra root')
  assert.ok(rulesRoute.catListHead.includes('4 个题目'), 'category list head counts all 4 items')

  //   b. 缺失固定 id 不伪造：数据缺 r-collab（配置仍保留它）→ DOM 不出现 r-collab，其余固定根仍按配置顺序在前。
  const missingCwd = await mkdtemp(join(tmpdir(), 'kb-panel-route-missing-'))
  try {
    process.env.MDCG_STATE_ROOT = join(missingCwd, 'no-lingshu-state')
    const missingRules = {
      ...rulesBase,
      nodes: rulesBase.nodes.filter((n) => n.id !== 'r-collab' && n.id !== 'r-collab-1'),
    }
    await saveBase(pathFor(missingCwd, 'rules'), missingRules)
    const missingHtml = await renderPanelHtml(missingCwd)
    const missingRoute = runDemoInVm(missingHtml, '#cat/rules')
    assert.deepEqual(
      subIdsOf(missingRoute.catBody),
      ['r-agent', 'r-project', 'r-extra'],
      'missing fixed id r-collab must be skipped, not fabricated; remaining fixed roots stay first (got ' + JSON.stringify(subIdsOf(missingRoute.catBody)) + ')'
    )
    assert.ok(!missingRoute.catBody.includes('r-collab'), 'missing fixed id r-collab must not appear in #cat-body')
    assert.ok(!missingRoute.categoryRoot.includes('r-collab'), 'missing fixed id r-collab must not appear in the category header')
    assert.ok(missingRoute.catListHead.includes('3 个子分类'), 'missing fixed id reduces the subcategory count to 3')
    assert.deepEqual(missingRoute.fixedSubcategories.rules, ['r-agent', 'r-project', 'r-collab'], 'config still lists the missing id, proving the DOM card is not fabricated from config')
  } finally {
    process.env.MDCG_STATE_ROOT = join(cwd, 'no-lingshu-state')
    await rm(missingCwd, { recursive: true, force: true })
  }

  //   c. 配置少一个固定根（数据仍有 r-collab）：其余固定根仍按配置顺序在前，未配置的根保持原有相对顺序接尾。
  const configMissing = JSON.parse(JSON.stringify(orderData))
  configMissing.fixedSubcategories.rules = ['r-agent', 'r-project']
  const configMissingRoute = runDemoInVm(replaceDemoData(orderHtml, configMissing), '#cat/rules')
  assert.deepEqual(
    subIdsOf(configMissingRoute.catBody),
    ['r-agent', 'r-project', 'r-collab', 'r-extra'],
    'roots removed from fixed config keep their original relative order after the configured fixed roots (got ' + JSON.stringify(subIdsOf(configMissingRoute.catBody)) + ')'
  )

  //   d. 方案类目配置了固定子分类，但数据里只存在自定义根 c-b/c-a：按原相对顺序展示，不凭空补固定根。
  const customRoute = runDemoInVm(orderHtml, '#cat/solutions')
  assert.equal(customRoute.state.page, 'category', '#cat/solutions resolves to the category page')
  assert.equal(customRoute.state.baseId, 'solutions', '#cat/solutions selects the solutions base')
  assert.deepEqual(
    subIdsOf(customRoute.catBody),
    ['c-b', 'c-a'],
    'solutions keeps the data roots (fixed roots not in data are not fabricated) (got ' + JSON.stringify(subIdsOf(customRoute.catBody)) + ')'
  )
  assert.ok(customRoute.catListHead.includes('2 个子分类'), 'solutions list head counts the roots present in data')
  assert.deepEqual(customRoute.fixedSubcategories.solutions, ['s-tools', 's-method', 's-formula'], 'config exposes the fixed solutions subcategories')

  // 3) 全局首页：新增方案/应用库后，三卡固定按 rules→solutions→apps 排列；
  //    有/无/未知 session、以及不同工作区的会话，看到的是同一份全局知识。
  await saveBase(pathFor(cwd, 'apps'), newBase('apps', '应用', '应用根', '应用根正文'))
  const threeRes = await get('panel?session=s1')
  assert.equal(threeRes.status, 200)
  const threeData = JSON.parse(demoDataText(threeRes.body))
  assert.deepEqual(threeData.categories.map((category) => category.id), ['rules', 'solutions', 'apps'],
    'only rules/solutions/apps become home categories (custom/welcome excluded), in fixed order')
  assert.ok(threeData.categories.every((category) => category.file.startsWith('.dsh-dev-knowledge/')),
    'all category files are rooted in the global knowledge directory')
  const threeHome = runDemoInVm(threeRes.body, '')
  assert.equal((threeHome.homeBody.match(/class="base-card/g) || []).length, 3, 'home renders the three fixed category cards')
  const cardPositions = ['rules', 'solutions', 'apps'].map((id) => threeHome.homeBody.indexOf('data-cat-id="' + id + '"'))
  assert.ok(cardPositions.every((position) => position >= 0), 'home exposes rules/solutions/apps cards: ' + JSON.stringify(cardPositions))
  assert.ok(cardPositions[0] < cardPositions[1] && cardPositions[1] < cardPositions[2],
    'home card order is rules → solutions → apps: ' + JSON.stringify(cardPositions))
  const missing = await get('panel?session=missing')
  assert.equal(missing.status, 200, 'an unknown Session still gets the global panel')
  const noSession = await get('panel')
  assert.equal(noSession.status, 200, 'a missing session parameter still gets the global panel')
  const otherWorkspaceRes = await get('panel?session=s2')
  assert.equal(otherWorkspaceRes.status, 200, 'another workspace Session gets the same global panel')
  for (const [label, response] of [['unknown session', missing], ['no session', noSession], ['other workspace session', otherWorkspaceRes]]) {
    const injected = JSON.parse(demoDataText(response.body))
    assert.deepEqual(injected.categories.map((category) => category.id), ['rules', 'solutions', 'apps'],
      label + ' sees the same three global categories')
    assert.deepEqual(injected.categories.map((category) => category.name), threeData.categories.map((category) => category.name),
      label + ' sees the same global category names')
    assert.deepEqual(injected.fixedSubcategories, threeData.fixedSubcategories, label + ' sees the same fixed subcategory config')
    assert.deepEqual(injected.categories.map((category) => category.nodes.length),
      threeData.categories.map((category) => category.nodes.length), label + ' sees the same nodes')
    assert.equal(response.body, threeRes.body, label + ' receives byte-identical global panel HTML')
  }

  console.log('panel route: 200 global html + injected #demo-data, escaped </script>, no-hash home init without URL rewrite, hash routes, fixed subcategory DOM order/count/missing/no-fabrication/unconfigured order, three-card home order, identical data for known/unknown/missing/other-workspace sessions passed')
} finally {
  await rm(otherCwd, { recursive: true, force: true })
  await rm(cwd, { recursive: true, force: true })
}
