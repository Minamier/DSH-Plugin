// client.test.mjs — client.js 浏览器 bundle 测试（node:test + node:assert/strict，ESM）
//
// client.js 是普通脚本（调用 window.__ModuleLoader__.load），不是 ESM。这里用 node:vm
// 在一个带假 window/document/MutationObserver/fetch 的独立上下文里执行源码，拿到 factory 返回值，
// 通过 __logic 直接测试纯逻辑与注入行为（与真实浏览器同一条代码路径）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLIENT_SOURCE = readFileSync(path.resolve(HERE, '..', 'client.js'), 'utf8')
// vm 上下文有独立 realm，其 Object/Array 原型与主上下文不同，deepStrictEqual 会判"结构相同但不是同一引用"。
// 断言客户端返回值前先 JSON 化再比较（纯数据，无函数）。
const plain = (value) => JSON.parse(JSON.stringify(value))

// ---------- 极简 DOM stub ----------
function createDom(lang = 'zh-CN') {
  const doc = { documentElement: { lang }, body: null }
  const makeNode = (tag, attrs = {}) => {
    const node = {
      tagName: String(tag).toUpperCase(),
      attrs: { ...attrs },
      children: [],
      _text: '',
      _parent: null,
      get textContent() { return this._text; },
      set textContent(v) { this._text = String(v); },
      get lastElementChild() { return this.children.length ? this.children[this.children.length - 1] : null; },
      get parentNode() { return this._parent; },
      get ownerDocument() { return doc; },
      getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      removeAttribute(k) { delete this.attrs[k]; },
      hasAttribute(k) { return k in this.attrs; },
      appendChild(child) {
        if (child.parentNode && child.parentNode !== this) {
          const idx = child.parentNode.children.indexOf(child);
          if (idx >= 0) child.parentNode.children.splice(idx, 1);
        }
        child._parent = this;
        this.children.push(child);
        return child;
      },
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) this.children.splice(idx, 1);
        child._parent = null;
        return child;
      },
    }
    return node
  }
  doc.createElement = (tag) => makeNode(tag)
  doc.body = makeNode('body')
  // 默认查询：没有任何弹层
  doc.querySelectorAll = () => []
  return { doc, makeNode }
}

function makeDl(makeNode, dataAttr, rows) {
  const dl = makeNode('dl', { [dataAttr]: '' })
  for (const [label, value] of rows) {
    const dt = makeNode('dt'); dt.textContent = label
    const dd = makeNode('dd'); dd.textContent = value
    dl.appendChild(dt); dl.appendChild(dd)
  }
  return dl
}

const TURN_ROWS = [
  ['提供方 / 模型', 'codebuddy-native/deepseek-v4.1-flash'],
  ['缓存命中', '98.8%'],
  ['未缓存输入', '1,704 tok'],
  ['缓存读取', '137,088 tok'],
  ['缓存写入', '0 tok'],
  ['输出', '705 tok'],
]

/** 在隔离 vm 上下文里加载 client.js，返回 { mod, logic, dom, observers, fetchLog, setFetch } */
function loadClient({ lang = 'zh-CN', fetchImpl } = {}) {
  const { doc, makeNode } = createDom(lang)
  const observers = []
  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb
      this.observing = false
      this.observes = 0
      this.disconnects = 0
      observers.push(this)
    }
    observe() { this.observing = true; this.observes += 1 }
    disconnect() { this.observing = false; this.disconnects += 1 }
    takeRecords() { return [] }
  }
  const fetchLog = []
  let fetchImplRef = fetchImpl
  const context = {
    console,
    document: doc,
    navigator: { language: lang },
    MutationObserver: FakeMutationObserver,
    queueMicrotask,
    setInterval: () => 0,
    clearInterval: () => {},
    fetch: (...args) => {
      fetchLog.push(args)
      if (typeof fetchImplRef === 'function') return fetchImplRef(...args)
      return Promise.reject(new Error('fetch not stubbed'))
    },
  }
  context.window = {
    __ModuleLoader__: {
      load(def) { context.__loaded = def },
    },
  }
  vm.createContext(context)
  vm.runInContext(CLIENT_SOURCE, context, { filename: 'client.js' })
  const def = context.__loaded
  assert.ok(def, 'client.js 未调用 window.__ModuleLoader__.load')
  assert.equal(def.id, 'dsh-cost-tips')
  const mod = def.factory((name) => {
    assert.equal(name, 'react', 'unexpected require: ' + name)
    return { createElement() {} }
  })
  return {
    def, mod, logic: mod.__logic, doc, makeNode, observers, fetchLog,
    setFetch: (fn) => { fetchImplRef = fn },
  }
}

// ---------- bundle 契约 ----------

test('client.js: factory 返回 inject:[]、apply 函数与 __logic 全部导出', () => {
  const { mod, logic } = loadClient()
  assert.equal(mod.inject.length, 0)
  assert.equal(typeof mod.apply, 'function')
  for (const key of [
    'resolvePrice', 'computeCost', 'formatCny', 'createQuote', 'parseTokenCount',
    'normalizeLabel', 'splitRoutes', 'parseUsageDl', 'quoteParsedUsage', 'applyLineToDl',
    'injectAll', 'fetchPrices', 'pricesState', 'ROW_LABELS', 'TURN_DL_SELECTOR',
    'SESSION_DL_SELECTOR', 'LINE_MARK', 'startInjector',
  ]) {
    assert.ok(key in logic, 'missing __logic.' + key)
  }
  assert.equal(logic.TURN_DL_SELECTOR, 'dl[data-turn-usage-details]')
  assert.equal(logic.SESSION_DL_SELECTOR, 'dl[data-session-stats-usage]')
  assert.equal(logic.LINE_MARK, 'data-cost-tips-line')
  assert.equal(logic.PRICES_URL, '/dsh-cost-tips/prices')
  assert.equal(logic.PACKAGE_ID, 'dsh-cost-tips')
})

// ---------- 纯函数 ----------

test('parseTokenCount: 千分位（逗号/空格/点/不换行空格）与普通数字', () => {
  const { logic: L } = loadClient()
  assert.equal(L.parseTokenCount('139,497 tok'), 139497)
  assert.equal(L.parseTokenCount('1,704 tok'), 1704)
  assert.equal(L.parseTokenCount('705 tok'), 705)
  assert.equal(L.parseTokenCount('1,234,567'), 1234567)
  assert.equal(L.parseTokenCount('1\u00a0704 tok'), 1704)
  assert.equal(L.parseTokenCount('1 704 tok'), 1704)
  assert.equal(L.parseTokenCount('1.704 tok'), 1704)
  assert.equal(L.parseTokenCount(''), null)
  assert.equal(L.parseTokenCount(null), null)
  assert.equal(L.parseTokenCount('tok'), null)
})

test('normalizeLabel: 空白压缩、NBSP、大小写、去首尾空白', () => {
  const { logic: L } = loadClient()
  assert.equal(L.normalizeLabel('  提供方  /  模型 \u00a0'), '提供方 / 模型')
  assert.equal(L.normalizeLabel('  Cache   Hit '), 'cache hit')
  assert.equal(L.normalizeLabel(null), '')
  assert.equal(L.normalizeLabel(undefined), '')
})

test('splitRoutes: 逗号/顿号/分号/换行分割并去空', () => {
  const { logic: L } = loadClient()
  assert.deepEqual(plain(L.splitRoutes('a/m1, b/m2')), ['a/m1', 'b/m2'])
  assert.deepEqual(plain(L.splitRoutes('a/m1，b/m2；c/m3')), ['a/m1', 'b/m2', 'c/m3'])
  assert.deepEqual(plain(L.splitRoutes('')), [])
  assert.deepEqual(plain(L.splitRoutes(null)), [])
})

test('client 计价口径与宿主 src/pricing.js 一致', async () => {
  const { logic: L } = loadClient()
  const host = await import('../src/pricing.js')
  const prices = {
    prices: {
      'p/m': { input: 2.0, cacheRead: 0.04, cacheWrite: 2.0, output: 8.0 },
      'p/*': { input: 1, cacheRead: 0.01, cacheWrite: 1, output: 4 },
      default: { input: 5, cacheRead: 0.5, cacheWrite: 5, output: 10 },
    },
  }
  const usage = { uncachedInputTokens: 1704, cacheReadTokens: 137088, cacheWriteTokens: 0, outputTokens: 705 }
  for (const [provider, model] of [['p', 'm'], ['p', 'other'], ['x', 'y'], ['', '']]) {
    const c = L.resolvePrice(prices, provider, model)
    const h = host.resolvePrice(prices, provider, model)
    assert.deepEqual(plain(c), plain(h), `resolvePrice mismatch for ${provider}/${model}`)
    const cc = L.computeCost(usage, c)
    const hc = host.computeCost(usage, h)
    assert.ok(Math.abs(cc - hc) < 1e-12, `computeCost mismatch for ${provider}/${model}`)
    assert.equal(L.formatCny(cc), host.formatCny(hc))
  }
  // computeCost 签名差异：client 不认 inputTokens 别名（宿主认）；只按四桶字段计算
  assert.equal(L.computeCost({ uncachedInputTokens: 1_000_000 }, { input: 2 }), 2)
  assert.equal(L.computeCost(usage, null), null)
  assert.equal(L.formatCny(0.00001), '<¥0.0001')
  assert.equal(L.formatCny(0), '¥0.0000')
  assert.equal(L.formatCny(null), null)
})

// ---------- parseUsageDl / quoteParsedUsage ----------

test('parseUsageDl: 中文 Turn 弹层解析 route 与四桶', () => {
  const { logic: L, makeNode } = loadClient()
  const dl = makeDl(makeNode, 'data-turn-usage-details', TURN_ROWS)
  const parsed = L.parseUsageDl(dl)
  assert.deepEqual(plain(parsed.routes), [{ provider: 'codebuddy-native', model: 'deepseek-v4.1-flash' }])
  assert.equal(parsed.usage.uncachedInputTokens, 1704)
  assert.equal(parsed.usage.cacheReadTokens, 137088)
  assert.equal(parsed.usage.cacheWriteTokens, 0)
  assert.equal(parsed.usage.outputTokens, 705)
  assert.equal(parsed.hasAnyBucket, true)
  assert.equal(parsed.lang, 'zh')
  const quoted = L.quoteParsedUsage(parsed, {
    prices: { 'codebuddy-native/deepseek-v4.1-flash': { input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8 } },
  })
  assert.equal(quoted.text, '¥0.0145')
  assert.equal(quoted.title, null)
  assert.equal(quoted.route.provider, 'codebuddy-native')
})

test('parseUsageDl: 英文弹层（无缓存写入行）解析与计价', () => {
  const { logic: L, makeNode } = loadClient({ lang: 'en-US' })
  const dl = makeDl(makeNode, 'data-session-stats-usage', [
    ['Provider / model', 'deepseek/deepseek-flash'],
    ['Uncached input', '1,000 tok'],
    ['Cached input', '2,000 tok'],
    ['Output', '500 tok'],
  ])
  const parsed = L.parseUsageDl(dl)
  assert.deepEqual(plain(parsed.routes), [{ provider: 'deepseek', model: 'deepseek-flash' }])
  assert.equal(parsed.usage.uncachedInputTokens, 1000)
  assert.equal(parsed.usage.cacheReadTokens, 2000)
  assert.equal(parsed.usage.cacheWriteTokens, null)
  assert.equal(parsed.usage.outputTokens, 500)
  assert.equal(parsed.lang, 'en')
  const quoted = L.quoteParsedUsage(parsed, {
    prices: { 'deepseek/deepseek-flash': { input: 1, cacheRead: 0.1, cacheWrite: 1, output: 2 } },
  })
  // 1000*1 + 2000*0.1 + 500*2 = 2200 → 0.0022
  assert.equal(quoted.text, '¥0.0022')
})

test('parseUsageDl: session-stats 弹层没有「模型」行时 routes 为空，按 default 回退并带说明', () => {
  const { logic: L, makeNode } = loadClient()
  const dl = makeDl(makeNode, 'data-session-stats-usage', [
    ['未缓存输入', '1,000 tok'],
    ['输出', '500 tok'],
  ])
  const parsed = L.parseUsageDl(dl)
  assert.deepEqual(plain(parsed.routes), [])
  assert.equal(parsed.usage.uncachedInputTokens, 1000)
  const quoted = L.quoteParsedUsage(parsed, {
    prices: { default: { input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8, placeholder: true } },
  })
  // 1000*2 + 500*8 = 6000 → ¥0.0060
  assert.equal(quoted.text, '¥0.0060')
  assert.ok(/未标明模型/.test(quoted.title), 'title=' + quoted.title)
  assert.ok(/default 回退价/.test(quoted.title), 'title=' + quoted.title)
  // default 与 placeholder 说明互斥（if/else if）：default 回退时不追加占位价说明
  assert.ok(!/占位价/.test(quoted.title), 'title=' + quoted.title)
})

test('parseUsageDl: 多 route → 取第一个计价并在 title 中说明', () => {
  const { logic: L, makeNode } = loadClient()
  const dl = makeDl(makeNode, 'data-turn-usage-details', [
    ['提供方 / 模型', 'a/m1, b/m2'],
    ['未缓存输入', '10 tok'],
  ])
  const parsed = L.parseUsageDl(dl)
  assert.equal(parsed.routes.length, 2)
  const quoted = L.quoteParsedUsage(parsed, {
    prices: {
      'a/m1': { input: 1, cacheRead: 1, cacheWrite: 1, output: 1 },
      default: { input: 5, cacheRead: 5, cacheWrite: 5, output: 5 },
    },
  })
  assert.equal(quoted.route.model, 'm1')
  // 10 tok * 1 / 1e6 = 0.00001 → <¥0.0001
  assert.equal(quoted.text, '<¥0.0001')
  assert.ok(/多模型合计/.test(quoted.title), 'title=' + quoted.title)
  assert.ok(/a\/m1/.test(quoted.title) && /b\/m2/.test(quoted.title), 'title=' + quoted.title)
})

test('quoteParsedUsage: 未知价格 text=null，绝不返回 ¥0.0000', () => {
  const { logic: L, makeNode } = loadClient()
  const dl = makeDl(makeNode, 'data-turn-usage-details', [
    ['提供方 / 模型', 'x/y'],
    ['未缓存输入', '1,000 tok'],
    ['输出', '500 tok'],
  ])
  const parsed = L.parseUsageDl(dl)
  const quoted = L.quoteParsedUsage(parsed, { prices: { default: null } })
  assert.equal(quoted.text, null)
  assert.equal(quoted.amount, null)
  assert.equal(quoted.price, null)
})

test('parseUsageDl: 自身注入行（data-cost-tips-line）会被跳过，不污染解析', () => {
  const { logic: L, makeNode } = loadClient()
  const dl = makeDl(makeNode, 'data-turn-usage-details', TURN_ROWS)
  const dt = makeNode('dt', { 'data-cost-tips-line': '1' }); dt.textContent = '花费'
  const dd = makeNode('dd', { 'data-cost-tips-line': '1' }); dd.textContent = '¥9.9999'
  dl.appendChild(dt); dl.appendChild(dd)
  const parsed = L.parseUsageDl(dl)
  assert.equal(parsed.usage.outputTokens, 705)
  assert.equal(parsed.lang, 'zh')
})

// ---------- DOM 注入 ----------

function findMarked(dl, tag) {
  return dl.children.filter((c) => c.tagName === tag && c.hasAttribute('data-cost-tips-line'))
}

test('applyLineToDl: 注入「花费」行，幂等不重复，重渲染被删后能补回', () => {
  const { logic: L, makeNode } = loadClient()
  L.pricesState.status = 'ready'
  L.pricesState.prices = {
    prices: { 'codebuddy-native/deepseek-v4.1-flash': { input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8 } },
  }
  const dl = makeDl(makeNode, 'data-turn-usage-details', TURN_ROWS)
  const ok = L.applyLineToDl(dl)
  assert.equal(ok, true)
  assert.equal(findMarked(dl, 'DT').length, 1)
  assert.equal(findMarked(dl, 'DD').length, 1)
  assert.equal(findMarked(dl, 'DT')[0].textContent, '花费')
  assert.equal(findMarked(dl, 'DD')[0].textContent, '¥0.0145')
  const children = dl.children.length
  assert.equal(dl.children[children - 2], findMarked(dl, 'DT')[0])
  assert.equal(dl.children[children - 1], findMarked(dl, 'DD')[0])

  // 幂等：再跑一次不重复插入、子节点数不变
  assert.equal(L.applyLineToDl(dl), true)
  assert.equal(findMarked(dl, 'DT').length, 1)
  assert.equal(findMarked(dl, 'DD').length, 1)
  assert.equal(dl.children.length, children)

  // 模拟 React 重渲染把我们的节点删掉 → 再注入补回
  dl.removeChild(findMarked(dl, 'DT')[0])
  dl.removeChild(findMarked(dl, 'DD')[0])
  assert.equal(findMarked(dl, 'DT').length, 0)
  assert.equal(L.applyLineToDl(dl), true)
  assert.equal(findMarked(dl, 'DD')[0].textContent, '¥0.0145')
})

test('applyLineToDl: 未知价格显示「未知」与 title 说明；加载中显示「计算中…」', () => {
  const { logic: L, makeNode } = loadClient()
  // 价格表就绪但 default=null → 未知
  L.pricesState.status = 'ready'
  L.pricesState.prices = { prices: { default: null } }
  const dl1 = makeDl(makeNode, 'data-turn-usage-details', TURN_ROWS)
  L.applyLineToDl(dl1)
  assert.equal(findMarked(dl1, 'DD')[0].textContent, '未知')
  // 占位价（精确键 route 带 placeholder:true）→ 显示金额但 title 带占位说明
  L.pricesState.prices = { prices: { 'codebuddy-native/deepseek-v4.1-flash': { input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8, placeholder: true } } }
  const dl2 = makeDl(makeNode, 'data-turn-usage-details', TURN_ROWS)
  L.applyLineToDl(dl2)
  const dd2 = findMarked(dl2, 'DD')[0]
  assert.equal(dd2.textContent, '¥0.0145')
  const title2 = dd2.getAttribute('title') || ''
  assert.ok(/占位价/.test(title2), 'title=' + title2)
  // 加载中 → 「计算中…」
  L.pricesState.status = 'loading'
  const dl3 = makeDl(makeNode, 'data-turn-usage-details', TURN_ROWS)
  L.applyLineToDl(dl3)
  assert.equal(findMarked(dl3, 'DD')[0].textContent, '计算中…')
})

test('applyLineToDl: 英文弹层标签为 Cost / Unknown', () => {
  const { logic: L, makeNode } = loadClient({ lang: 'en-US' })
  L.pricesState.status = 'ready'
  L.pricesState.prices = { prices: { 'deepseek/deepseek-flash': { input: 1, cacheRead: 0.1, cacheWrite: 1, output: 2 } } }
  const dl = makeDl(makeNode, 'data-session-stats-usage', [
    ['Provider / model', 'deepseek/deepseek-flash'],
    ['Uncached input', '1,000 tok'],
    ['Cached input', '2,000 tok'],
    ['Output', '500 tok'],
  ])
  L.applyLineToDl(dl)
  assert.equal(findMarked(dl, 'DT')[0].textContent, 'Cost')
  assert.equal(findMarked(dl, 'DD')[0].textContent, '¥0.0022')
})

test('applyLineToDl: 多模型 title 提示', () => {
  const { logic: L, makeNode } = loadClient()
  L.pricesState.status = 'ready'
  L.pricesState.prices = { prices: { default: { input: 1, cacheRead: 1, cacheWrite: 1, output: 1 } } }
  const dl = makeDl(makeNode, 'data-turn-usage-details', [
    ['提供方 / 模型', 'a/m1, b/m2'],
    ['未缓存输入', '10 tok'],
  ])
  L.applyLineToDl(dl)
  assert.match(findMarked(dl, 'DD')[0].getAttribute('title') || '', /多模型合计/)
})

test('applyLineToDl: 坏节点（无 children）返回 false 不抛错', () => {
  const { logic: L } = loadClient()
  assert.equal(L.applyLineToDl(null), false)
  assert.equal(L.applyLineToDl({}), false)
})

// ---------- fetchPrices ----------

test('fetchPrices: 假 fetch 成功 → ready、缓存复用；失败重试后报错', async () => {
  const { logic: L, fetchLog, setFetch } = loadClient()
  // 初次失败（HTTP 500）
  setFetch(async () => ({ ok: false, status: 500, json: async () => ({}) }))
  await assert.rejects(() => L.fetchPrices(), /HTTP 500/)
  assert.equal(L.pricesState.status, 'failed')
  assert.equal(L.pricesState.attempts, 1)
  // 第二次成功
  setFetch(async () => ({
    ok: true, status: 200,
    json: async () => ({ ok: true, currency: 'CNY', prices: { 'a/b': { input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8 } } }),
  }))
  const prices = await L.fetchPrices()
  assert.equal(L.pricesState.status, 'ready')
  assert.equal(prices['a/b'].input, 2)
  assert.equal(L.fetchPrices === L.fetchPrices, true)
  // 缓存复用：不新增 fetch 调用
  const calls = fetchLog.length
  await L.fetchPrices()
  assert.equal(fetchLog.length, calls)
  // 校验请求参数：同源 /dsh-cost-tips/prices
  assert.equal(fetchLog[0][0], '/dsh-cost-tips/prices')
  assert.equal(fetchLog[0][1].credentials, 'same-origin')
  assert.equal(fetchLog[0][1].cache, 'no-store')
})

test('fetchPrices: 响应结构非法（ok!==true）报错', async () => {
  const { logic: L, setFetch } = loadClient()
  setFetch(async () => ({ ok: true, status: 200, json: async () => ({ ok: false }) }))
  await assert.rejects(() => L.fetchPrices(), /响应格式不正确/)
  assert.equal(L.pricesState.status, 'failed')
})

// ---------- startInjector / apply ----------

test('startInjector + apply: 假 MutationObserver 启动、首扫注入、dispose 后断开并清理节点', () => {
  const { mod, logic: L, doc, makeNode, observers } = loadClient()
  const dl = makeDl(makeNode, 'data-turn-usage-details', TURN_ROWS)
  doc.body.appendChild(dl)
  doc.querySelectorAll = (sel) => {
    if (sel.includes('data-cost-tips-line')) {
      return dl.children.filter((c) => c.hasAttribute('data-cost-tips-line'))
    }
    return [dl]
  }
  L.pricesState.status = 'ready'
  L.pricesState.prices = {
    prices: { 'codebuddy-native/deepseek-v4.1-flash': { input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8 } },
  }
  const cleanups = []
  mod.apply({ effect(fn) { const c = fn(); if (typeof c === 'function') cleanups.push(c) } })
  assert.equal(observers.length, 1, '应创建 1 个 MutationObserver')
  assert.equal(observers[0].observing, true, 'observer 应在监听')
  assert.ok(observers[0].observes >= 1, 'observe 应被调用')
  assert.equal(findMarked(dl, 'DD')[0].textContent, '¥0.0145', '首扫应已注入')
  // 幂等：再次 apply 不新建 observer
  mod.apply({ effect() {} })
  assert.equal(observers.length, 1)
  // 卸载：断开 observer 并移除我们注入的节点
  assert.equal(cleanups.length, 1)
  cleanups[0]()
  assert.equal(observers[0].observing, false, 'dispose 后 observer 应断开')
  assert.equal(findMarked(dl, 'DT').length, 0)
  assert.equal(findMarked(dl, 'DD').length, 0)
})

test('injectAll: 同时处理 Turn 与 Session 两个弹层', () => {
  const { logic: L, makeNode } = loadClient()
  const turnDl = makeDl(makeNode, 'data-turn-usage-details', TURN_ROWS)
  const sessionDl = makeDl(makeNode, 'data-session-stats-usage', [
    ['未缓存输入', '1,000 tok'],
    ['输出', '500 tok'],
  ])
  const rootDocument = {
    querySelectorAll: (sel) => {
      assert.match(sel, /data-turn-usage-details/)
      assert.match(sel, /data-session-stats-usage/)
      return [turnDl, sessionDl]
    },
  }
  L.pricesState.status = 'ready'
  L.pricesState.prices = {
    prices: {
      'codebuddy-native/deepseek-v4.1-flash': { input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8 },
      default: { input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8 },
    },
  }
  L.injectAll(rootDocument)
  assert.equal(findMarked(turnDl, 'DD')[0].textContent, '¥0.0145')
  // session 弹层无 route → default：1000*2 + 500*8 = 6000 → ¥0.0060
  assert.equal(findMarked(sessionDl, 'DD')[0].textContent, '¥0.0060')
})

test('injectAll: rootDocument 为空时安全返回', () => {
  const { logic: L } = loadClient()
  assert.doesNotThrow(() => L.injectAll(null))
  assert.doesNotThrow(() => L.injectAll(undefined))
})

// ---------- 坏样本（验证检查真的会失败）----------

test('坏样本：价格表故意写坏（default 为 null）时必须显示「未知」而不是 ¥0.0000', () => {
  const { logic: L, makeNode } = loadClient()
  L.pricesState.status = 'ready'
  L.pricesState.prices = { prices: { default: null } }
  const dl = makeDl(makeNode, 'data-turn-usage-details', TURN_ROWS)
  L.applyLineToDl(dl)
  const text = findMarked(dl, 'DD')[0].textContent
  assert.notEqual(text, '¥0.0000', '未知价格绝不能显示为 ¥0.0000')
  assert.equal(text, '未知')
  // 对照：若有人把「未知」改成 ¥0.0000，上面断言会失败。
})

test('坏样本：quoteParsedUsage 不返回 amount=0 冒充已知价格', () => {
  const { logic: L, makeNode } = loadClient()
  const dl = makeDl(makeNode, 'data-turn-usage-details', [['未缓存输入', '0 tok']])
  const parsed = L.parseUsageDl(dl)
  const quoted = L.quoteParsedUsage(parsed, { prices: { default: null } })
  assert.equal(quoted.amount, null, 'price 为 null 时 amount 必须为 null（不是 0）')
  assert.equal(quoted.text, null)
})
