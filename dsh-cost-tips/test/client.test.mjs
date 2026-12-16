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

// ---------- 极简 DOM stub（含属性选择器 / contains / 事件监听，供兜底胶囊使用） ----------
function matchSelector(node, selector) {
  if (!node || !node.tagName) return false
  for (const part of selector.split(',')) {
    const s = part.trim()
    if (s === '') continue
    const attr = s.match(/^\[([\w:-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]$/)
    if (attr) {
      const key = attr[1]
      const val = attr[2] ?? attr[3] ?? attr[4]
      if (!node.hasAttribute(key)) continue
      if (val !== undefined && node.getAttribute(key) !== val) continue
      return true
    }
    const tag = s.match(/^([a-zA-Z][\w-]*)\[([\w:-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]$/)
    if (tag) {
      if (node.tagName !== tag[1].toUpperCase()) continue
      const key = tag[2]
      const val = tag[3] ?? tag[4] ?? tag[5]
      if (!node.hasAttribute(key)) continue
      if (val !== undefined && node.getAttribute(key) !== val) continue
      return true
    }
    if (s === node.tagName.toLowerCase()) return true
  }
  return false
}

function createDom(lang = 'zh-CN') {
  const doc = { documentElement: { lang }, body: null }
  doc._listeners = []
  doc.addEventListener = (type, fn) => { doc._listeners.push([type, fn]) }
  doc.removeEventListener = (type, fn) => {
    const idx = doc._listeners.findIndex((l) => l[0] === type && l[1] === fn)
    if (idx >= 0) doc._listeners.splice(idx, 1)
  }
  const makeNode = (tag, attrs = {}) => {
    const node = {
      tagName: String(tag).toUpperCase(),
      attrs: { ...attrs },
      children: [],
      _text: '',
      _parent: null,
      _listeners: [],
      get className() { return this.attrs.class || '' },
      set className(v) { this.attrs.class = String(v) },
      get id() { return this.attrs.id || '' },
      set id(v) { this.attrs.id = String(v) },
      get style() { return this._style || (this._style = {}) },
      get textContent() { return this._text; },
      set textContent(v) { this._text = String(v); },
      get lastElementChild() { return this.children.length ? this.children[this.children.length - 1] : null; },
      get firstChild() { return this.children.length ? this.children[0] : null; },
      get parentNode() { return this._parent; },
      get ownerDocument() { return doc; },
      getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      removeAttribute(k) { delete this.attrs[k]; },
      hasAttribute(k) { return k in this.attrs; },
      addEventListener(type, fn) { this._listeners.push([type, fn]) },
      removeEventListener(type, fn) {
        const idx = this._listeners.findIndex((l) => l[0] === type && l[1] === fn)
        if (idx >= 0) this._listeners.splice(idx, 1)
      },
      getBoundingClientRect() { return { left: 100, top: 600, width: 80, height: 24, right: 180, bottom: 624 } },
      contains(other) {
        let cursor = other
        while (cursor) {
          if (cursor === this) return true
          cursor = cursor.parentNode
        }
        return false
      },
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
      insertBefore(child, ref) {
        // 与真实 DOM 一致：child 已在某父节点（包括本节点）时先摘下，再插入，
        // 否则同一节点会被重复 push 进 children（旧 stub 在同父移动时会出现幽灵重复）。
        if (child.parentNode) {
          const oldIdx = child.parentNode.children.indexOf(child);
          if (oldIdx >= 0) child.parentNode.children.splice(oldIdx, 1);
        }
        if (!ref || ref.parentNode !== this) {
          child._parent = this;
          this.children.push(child);
          return child;
        }
        const idx = this.children.indexOf(ref);
        child._parent = this;
        if (idx < 0) this.children.push(child);
        else this.children.splice(idx, 0, child);
        return child;
      },
    }
    // 深度遍历匹配（简单版，不含后代组合选择器）
    node.querySelectorAll = (selector) => {
      const out = []
      const visit = (n) => {
        for (const child of n.children) {
          if (matchSelector(child, selector)) out.push(child)
          visit(child)
        }
      }
      visit(node)
      return out
    }
    node.querySelector = (selector) => node.querySelectorAll(selector)[0] || null
    return node
  }
  doc.createElement = (tag) => makeNode(tag)
  doc.body = makeNode('body')
  doc.head = makeNode('head')
  // 默认查询：没有任何弹层；测试可覆盖 doc.querySelectorAll
  doc.querySelectorAll = () => []
  doc.querySelector = (sel) => doc.querySelectorAll(sel)[0] || null
  doc.getElementById = (id) => {
    for (const parent of [doc.head, doc.body]) {
      if (!parent) continue
      for (const n of parent.children) {
        if (n && n.id === id) return n
      }
    }
    return null
  }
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

test('client.js: factory 声明 inject 含 sessions、apply 函数与 __logic 全部导出', () => {
  const { mod, logic } = loadClient()
  assert.ok(Array.isArray(mod.inject), 'inject 必须是数组')
  assert.ok(mod.inject.includes('sessions'), 'inject 必须声明 sessions（Cordis 运行时访问 ctx.sessions 的前提）: ' + JSON.stringify(mod.inject))
  assert.deepEqual(plain(mod.inject), ['sessions'], '只声明实际需要的 sessions 服务')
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

// ---------- 兜底胶囊（官方 UsagePill 不渲染时） ----------

/** 让 doc 的 querySelectorAll 认识 dock 与官方胶囊；返回一个句柄便于测试改写 DOM。 */
function withDock(load, { official = false } = {}) {
  const { logic: L, doc, makeNode } = load
  const dock = makeNode('div', { 'data-composer-dock': '' })
  let officialPill = null
  if (official) {
    officialPill = makeNode('span', { 'data-composer-stat': 'usage' })
    dock.appendChild(officialPill)
  }
  doc.body.appendChild(dock)
  // 测试 stub：querySelectorAll 是 doc 的方法，client 通过 documentRef.querySelectorAll 调用
  doc.querySelectorAll = (sel) => {
    if (sel.includes('data-composer-dock')) return [dock]
    return []
  }
  return { L, doc, dock, makeNode, officialPill }
}

/** 给 createFallback 前设置模拟 ctx.sessions（fake list.getSnapshot/refreshProjections）。 */
function makeFakeSessions(snapshot) {
  const refreshed = []
  return {
    list: { getSnapshot: () => snapshot, subscribe: () => () => {} },
    refreshProjections: async (id) => { refreshed.push(id) },
    refreshed,
  }
}

/**
 * 模拟真实 Cordis 客户端 ctx 的 inject 门禁（cordis-reflect get 陷阱）：
 * 访问未在 mod.inject 声明的服务属性时抛 `cannot get property "<prop>" without inject`；
 * ctx 自有成员（effect）不受门禁限制；services 未提供对应服务时返回 undefined（模拟服务缺失）。
 */
function makeInjectGuardedCtx(mod, services = {}) {
  const declared = new Set(Array.isArray(mod.inject) ? mod.inject : [])
  const cleanups = []
  const accessed = []
  const base = {
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return dispose
    },
  }
  const ctx = new Proxy(base, {
    get(target, prop, receiver) {
      if (typeof prop === 'symbol') return Reflect.get(target, prop, receiver)
      if (Object.prototype.hasOwnProperty.call(target, prop)) return Reflect.get(target, prop, receiver)
      accessed.push(prop)
      if (!declared.has(prop)) {
        throw new Error('cannot get property "' + prop + '" without inject')
      }
      return services[prop]
    },
  })
  return { ctx, services, accessed, cleanups }
}

test('兜底胶囊：官方 usage 胶囊缺席时注入自绘胶囊并带 dialog 弹层', () => {
  const load = loadClient()
  const { L, doc, dock, makeNode } = withDock(load)
  L.pricesState.status = 'ready'
  L.pricesState.prices = {
    prices: { 'p/m': { input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8 } },
  }
  const fb = L.createFallback()
  fb.ensure()
  // dock 里出现我们的胶囊
  assert.equal(dock.children.length, 1)
  const pill = dock.children[0]
  assert.equal(pill.getAttribute('data-cost-tips-pill'), '1')
  assert.equal(pill.getAttribute('data-composer-stat'), 'cost-tips')
  const button = pill.children[0]
  assert.equal(button.tagName, 'BUTTON')
  assert.equal(button.textContent, '用量')
  assert.equal(button.getAttribute('aria-haspopup'), 'dialog')
  assert.equal(fb.open, false)
  // 点一下打开弹层
  const clickFn = button._listeners.find((l) => l[0] === 'click')[1]
  clickFn({ stopPropagation() {} })
  assert.equal(fb.open, true)
  assert.equal(button.getAttribute('aria-expanded'), 'true')
  const panel = doc.body.children.find((c) => c.getAttribute('data-cost-tips-panel') === '1')
  assert.ok(panel, '弹层应挂到 body')
  assert.equal(panel.getAttribute('role'), 'dialog')
  const dl = panel.querySelector('dl')
  assert.ok(dl, '弹层里应有 dl')
  // 无数据时显示「暂无用量」与「花费 未知」，不伪造数字
  const dts = dl.children.filter((c) => c.tagName === 'DT').map((c) => c.textContent)
  const dds = dl.children.filter((c) => c.tagName === 'DD').map((c) => c.textContent)
  assert.ok(dts.includes('花费'))
  assert.ok(dts.includes('用量'))
  assert.equal(dds[0], '暂无 token 用量数据')
  assert.equal(dds[1], '未知')
})

test('兜底胶囊：官方 capsule 出现后移除自绘胶囊；再次消失后重新注入', () => {
  const load = loadClient()
  const { L, doc, dock, makeNode } = withDock(load)
  const fb = L.createFallback()
  fb.ensure()
  assert.equal(dock.children.some((c) => c.getAttribute('data-cost-tips-pill') === '1'), true)

  // 官方 usage 胶囊出现（querySelector 深度遍历能直接找到官方胶囊，不用改 doc 查询）
  const official = makeNode('span', { 'data-composer-stat': 'usage' })
  dock.appendChild(official)
  fb.ensure()
  assert.equal(dock.children.some((c) => c.getAttribute('data-cost-tips-pill') === '1'), false, '官方胶囊出现后应移除兜底胶囊')

  // 官方胶囊消失（usage===undefined 时 UsagePill 返回 null）
  dock.removeChild(official)
  fb.ensure()
  assert.equal(dock.children.some((c) => c.getAttribute('data-cost-tips-pill') === '1'), true, '官方消失后应重新注入')
})

test('兜底胶囊：有官方 dl 数据时显示 token 明细与「花费」金额', () => {
  const load = loadClient()
  const { logic: L, doc, makeNode } = load
  const dock = makeNode('div', { 'data-composer-dock': '' })
  doc.body.appendChild(dock)
  const dl = makeDl(makeNode, 'data-session-stats-usage', [
    ['提供方 / 模型', 'p/m'],
    ['未缓存输入', '1,000 tok'],
    ['缓存读取', '2,000 tok'],
    ['输出', '500 tok'],
  ])
  // 模拟「dl 属于 dock 内其它节点」：把 dl 挂到 body 下的一个容器里，querySelectorAll 返回它
  const host = makeNode('div', { 'data-session-stats-usage': '' })
  host.appendChild(dl)
  doc.body.appendChild(host)
  doc.querySelectorAll = (sel) => {
    if (sel.includes('data-composer-dock')) return [dock]
    if (sel.includes('data-turn-usage-details') || sel.includes('data-session-stats-usage')) return [dl]
    return []
  }
  L.pricesState.status = 'ready'
  L.pricesState.prices = { prices: { 'p/m': { input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8 } } }
  const fb = L.createFallback()
  fb.ensure()
  const pill = dock.children[0]
  const button = pill.children[0]
  button._listeners.find((l) => l[0] === 'click')[1]({ stopPropagation() {} })
  const panel = doc.body.children.find((c) => c.getAttribute('data-cost-tips-panel') === '1')
  const panelDl = panel.querySelector('dl')
  const rows = {}
  for (let i = 0; i + 1 < panelDl.children.length; i += 2) {
    const dt = panelDl.children[i]
    if (dt.getAttribute && dt.getAttribute('data-cost-tips-section') === '1') continue
    rows[dt.textContent] = panelDl.children[i + 1].textContent
  }
  assert.equal(rows['提供方 / 模型'], 'p/m')
  assert.equal(rows['未缓存输入'], '1,000 tok')
  assert.equal(rows['缓存读取'], '2,000 tok')
  assert.equal(rows['输出'], '500 tok')
  // 1000*2 + 2000*0.04 + 500*8 = 2000+80+4000 = 6080 → ¥0.0061
  assert.equal(rows['花费'], '¥0.0061')
  // 有官方 dl 数据时也有「会话用量（主会话）」行标题（DESIGNER.md 第 14 行约定）
  assert.ok(panelSectionsOf(panel).includes('会话用量（主会话）'), 'sections=' + JSON.stringify(panelSectionsOf(panel)))
})

test('兜底胶囊：有官方 dl 数据但无模型行（session-stats 形态）时，主会话行标题仍出现且四桶/花费齐全', () => {
  const load = loadClient()
  const { logic: L, doc, makeNode } = load
  const dock = makeNode('div', { 'data-composer-dock': '' })
  doc.body.appendChild(dock)
  const dl = makeDl(makeNode, 'data-session-stats-usage', [
    ['未缓存输入', '1,000 tok'],
    ['输出', '500 tok'],
  ])
  doc.body.appendChild(dl)
  doc.querySelectorAll = (sel) => {
    if (sel.includes('data-composer-dock')) return [dock]
    if (sel.includes('data-turn-usage-details') || sel.includes('data-session-stats-usage')) return [dl]
    return []
  }
  L.pricesState.status = 'ready'
  L.pricesState.prices = { prices: { default: { input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8 } } }
  const fb = L.createFallback()
  fb.ensure()
  const pill = dock.children[0]
  pill.children[0]._listeners.find((l) => l[0] === 'click')[1]({ stopPropagation() {} })
  const panel = doc.body.children.find((c) => c.getAttribute('data-cost-tips-panel') === '1')
  const rows = panelRowsOf(panel)
  const sections = panelSectionsOf(panel)
  assert.ok(sections.includes('会话用量（主会话）'), 'sections=' + JSON.stringify(sections))
  // 无模型行时首行是「未缓存输入」，不再重复出现
  assert.equal(rows['未缓存输入'], '1,000 tok')
  assert.equal(rows['输出'], '500 tok')
  // 无模型行时未缓存输入按 default 价计费：1000*2 + 500*8 = 6000 → ¥0.0060
  assert.equal(rows['花费'], '¥0.0060')
})

test('兜底胶囊：destroy 移除胶囊、弹层与样式；open 状态下 Escape/外点关闭', () => {
  const load = loadClient()
  const { L, doc, dock } = withDock(load)
  const fb = L.createFallback()
  fb.ensure()
  const pill = dock.children[0]
  const button = pill.children[0]
  const click = button._listeners.find((l) => l[0] === 'click')[1]
  click({ stopPropagation() {} })
  assert.equal(fb.open, true)
  // Escape 关闭（keydown 监听绑在 documentRef 上）
  const keydown = doc._listeners ? doc._listeners.find((l) => l[0] === 'keydown') : null
  if (keydown) keydown[1]({ key: 'Escape' })
  else fb.close()
  assert.equal(fb.open, false)
  fb.destroy()
  assert.equal(dock.children.some((c) => c.getAttribute('data-cost-tips-pill') === '1'), false)
  assert.equal(doc.body.children.some((c) => c.getAttribute('data-cost-tips-panel') === '1'), false)
  assert.equal(fb.open, false)
})

test('兜底胶囊：dock 不存在时 ensure 是安全的 no-op', () => {
  const { logic: L } = loadClient()
  const fb = L.createFallback()
  assert.doesNotThrow(() => fb.ensure())
  assert.doesNotThrow(() => fb.destroy())
  assert.equal(fb.open, false)
})

// ---------- 会话用量数据源（ctx.sessions / tokenUsage 投影 / 子 agent 汇总） ----------

/** 四桶 usage 构造器（值可缺省，缺省按 0）。 */
function usage({ input = 0, cacheRead = 0, cacheWrite = 0, output = 0 } = {}) {
  return {
    uncachedInputTokens: input,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    outputTokens: output,
  }
}

/** 主会话 + 子会话（subagentCatalog）的假 sessions 快照。 */
function makeSessionSnapshotWithSubagents() {
  const mainId = 'main-1'
  const childA = { id: 'sub-a', mode: 'internal', label: 'A' }
  const childB = { id: 'sub-b', mode: 'nested', label: 'B' }
  const childExt = { id: 'sub-ext', mode: 'external', label: 'E' }
  return {
    ids: [mainId, 'sub-a', 'sub-b', 'sub-ext'],
    byId: {
      [mainId]: {
        id: mainId,
        title: '主会话',
        model: 'p/m',
        retainedBy: { mainView: 1 },
        projectionValues: {
          tokenUsage: usage({ input: 1000, cacheRead: 2000, output: 500 }),
          subagentCatalog: [childA, childB, childExt, childA], // 重复 childA 用于验证按 id 去重
        },
      },
      'sub-a': { id: 'sub-a', parentId: mainId, origin: 'subagent', retainedBy: {}, projectionValues: { tokenUsage: usage({ input: 100, cacheRead: 0, output: 20 }) } },
      'sub-b': { id: 'sub-b', parentId: mainId, origin: 'subagent', retainedBy: {}, projectionValues: { tokenUsage: usage({ input: 300, output: 40 }) } },
      'sub-ext': { id: 'sub-ext', parentId: mainId, origin: 'subagent', retainedBy: {}, projectionValues: { tokenUsage: usage({ input: 99999, output: 11111 }) } },
    },
  }
}

/** 读取兜底弹层 dl 的行：dt 文本 → dd 文本（阶段小标题行 data-cost-tips-section="1" 跳过，只保留为 sections）。 */
function panelRowsOf(panel) {
  const dl = panel.querySelector('dl')
  const rows = {}
  for (let i = 0; i + 1 < dl.children.length; i += 2) {
    const dt = dl.children[i]
    const dd = dl.children[i + 1]
    if (dt.getAttribute && dt.getAttribute('data-cost-tips-section') === '1') continue
    rows[dt.textContent] = dd.textContent
  }
  return rows
}

/** 阶段小标题行（span 2，data-cost-tips-section="1"）的 dt 文本列表，按出现顺序。 */
function panelSectionsOf(panel) {
  const dl = panel.querySelector('dl')
  const sections = []
  for (let i = 0; i + 1 < dl.children.length; i += 2) {
    const dt = dl.children[i]
    if (dt.getAttribute && dt.getAttribute('data-cost-tips-section') === '1') sections.push(dt.textContent)
  }
  return sections
}

function makeDockLoad() {
  const load = loadClient()
  const ctx = { logic: load.logic, doc: load.doc, makeNode: load.makeNode }
  return { load, ctx }
}

test('兜底胶囊：sessionUsage 为 null 时按钮保持「用量」且弹层显示暂无用量/花费未知', () => {
  const { load, ctx } = makeDockLoad()
  const L = ctx.logic
  const dock = ctx.makeNode('div', { 'data-composer-dock': '' })
  ctx.doc.body.appendChild(dock)
  ctx.doc.querySelectorAll = (sel) => (sel.includes('data-composer-dock') ? [dock] : [])
  L.pricesState.status = 'ready'
  L.pricesState.prices = { prices: { default: { input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8 } } }
  // 没有任何 sessions 引用（旧环境）
  const fb = L.createFallback()
  fb.ensure()
  const pill = dock.children[0]
  const button = pill.children[0]
  assert.equal(button.textContent, '用量')
  button._listeners.find((l) => l[0] === 'click')[1]({ stopPropagation() {} })
  const panel = ctx.doc.body.children.find((c) => c.getAttribute('data-cost-tips-panel') === '1')
  const rows = panelRowsOf(panel)
  assert.equal(rows['用量'], '暂无 token 用量数据')
  assert.equal(rows['花费'], '未知')
})

test('兜底胶囊：sessions 存在但无 tokenUsage 时维持旧「暂无用量/花费未知」', () => {
  const { load, ctx } = makeDockLoad()
  const L = ctx.logic
  const dock = ctx.makeNode('div', { 'data-composer-dock': '' })
  ctx.doc.body.appendChild(dock)
  ctx.doc.querySelectorAll = (sel) => (sel.includes('data-composer-dock') ? [dock] : [])
  L.pricesState.status = 'ready'
  L.pricesState.prices = { prices: { default: { input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8 } } }
  // 假 sessions：主会话存在但没有 tokenUsage、也没有 subagentCatalog
  const sessions = makeFakeSessions({
    ids: ['main-1'],
    byId: { 'main-1': { id: 'main-1', retainedBy: { mainView: 1 }, projectionValues: { title: '主会话' } } },
  })
  // 通过 __logic 的 readSessionUsage 驱动：sessionsRef 为 null 时读不到 → 走旧行为
  assert.equal(L.readSessionUsage(null), null)
  assert.equal(L.readSessionUsage(sessions) && L.readSessionUsage(sessions).main, null)
  const fb = L.createFallback()
  fb.ensure()
  const pill = dock.children[0]
  assert.equal(pill.children[0].textContent, '用量')
  pill.children[0]._listeners.find((l) => l[0] === 'click')[1]({ stopPropagation() {} })
  const panel = ctx.doc.body.children.find((c) => c.getAttribute('data-cost-tips-panel') === '1')
  const rows = panelRowsOf(panel)
  assert.equal(rows['用量'], '暂无 token 用量数据')
  assert.equal(rows['花费'], '未知')
})

test('renderPanelRows: 主会话 + 子 agent 用量 + 花费（default 估算）', () => {
  const { load, ctx } = makeDockLoad()
  const L = ctx.logic
  const dl = ctx.makeNode('dl')
  dl._parent = null
  // 借 doc 的 createElement 生成 dl；dl.ownerDocument 已在 makeNode 中指向 doc
  const strings = {
    label: '用量', title: '会话用量', empty: '暂无 token 用量数据',
    cost: '花费', unknown: '未知', loading: '计算中…',
    mainUsage: '会话用量（主会话）',
    subagentUsage: (n) => '子 agent 用量（' + n + ' 个子会话）',
    subagentEstimate: '按默认单价估算（子会话模型未知）',
    model: '提供方 / 模型', input: '未缓存输入', cacheRead: '缓存读取', cacheWrite: '缓存写入', output: '输出',
  }
  const snapshot = {
    main: usage({ input: 1000, cacheRead: 2000, cacheWrite: 0, output: 500 }),
    mainModel: 'p/m',
    subagents: [{ id: 'sub-a', usage: usage({ input: 100, output: 20 }), model: '' }],
  }
  const prices = { prices: { default: { input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8 } } }
  L.renderPanelRows(dl, { routes: [], usage: {}, hasAnyBucket: false }, prices, strings, snapshot)
  const rows = {}
  for (let i = 0; i + 1 < dl.children.length; i += 2) {
    const dt = dl.children[i]
    if (dt.getAttribute && dt.getAttribute('data-cost-tips-section') === '1') continue
    rows[dt.textContent] = dl.children[i + 1].textContent
  }
  // 主会话四桶合计 1000+2000+500 = 3500
  assert.equal(rows['会话用量（主会话）'], '3,500 tok')
  // 子 agent 合计 120
  assert.equal(rows['子 agent 用量（1 个子会话）'], '120 tok')
  assert.equal(rows['缓存读取'], '2,000 tok')
  assert.equal(rows['输出'], '500 tok')
  // 花费 = 主 0.00608 + 子 0.00036 = 0.00644 → ¥0.0064（含子 agent ¥0.0004）
  assert.equal(rows['花费'], '¥0.0064（含子 agent ¥0.0004）')
})

test('formatCompactTokens / bucketTotal 纯函数', () => {
  const { logic: L } = loadClient()
  assert.equal(L.formatCompactTokens(0), '0')
  assert.equal(L.formatCompactTokens(999), '999')
  assert.equal(L.formatCompactTokens(1000), '1K')
  assert.equal(L.formatCompactTokens(140_000), '140K')
  assert.equal(L.formatCompactTokens(139_497), '139K')
  assert.equal(L.formatCompactTokens(1_500_000), '1.5M')
  assert.equal(L.formatCompactTokens(120_000_000), '120M')
  assert.equal(L.formatCompactTokens(-1), '0')
  assert.equal(L.formatCompactTokens(NaN), '0')
  assert.equal(L.bucketTotal(usage({ input: 1000, cacheRead: 2000, cacheWrite: 0, output: 500 })), 3500)
  assert.equal(L.bucketTotal(usage()), 0)
  assert.equal(L.bucketTotal(null), 0)
})

test('summarizeSessionUsage: 主会话 + 子会话汇总与按钮文本', () => {
  const { logic: L } = loadClient()
  const snapshot = {
    main: usage({ input: 1000, cacheRead: 2000, cacheWrite: 0, output: 500 }),
    mainModel: 'p/m',
    subagents: [
      { id: 'sub-a', usage: usage({ input: 100, output: 20 }), model: '' },
      { id: 'sub-b', usage: usage({ input: 300, output: 40 }), model: '' },
    ],
  }
  const summary = L.summarizeSessionUsage(snapshot, null)
  assert.equal(summary.mainTotal, 3500)
  assert.equal(summary.subagentTotal, 460)
  assert.equal(summary.total, 3960)
  assert.equal(summary.subagentCount, 2)
  assert.equal(summary.text, '4K')
  assert.equal(L.summarizeSessionUsage(null, null), null)
  assert.equal(L.summarizeSessionUsage({ main: null, subagents: [] }, null), null)
  // 按钮文本：有数据 → 「用量 4K tok」；无数据 → 「用量」
  const strings = { label: '用量' }
  assert.equal(L.fallbackButtonText(strings, snapshot, null), '用量 4K tok')
  assert.equal(L.fallbackButtonText(strings, null, null), '用量')
  assert.equal(L.fallbackButtonText({ label: 'Usage' }, snapshot, null), 'Usage 4K tok')
})

test('readSessionUsage: 取 retainedBy.mainView>0 的主会话与 subagentCatalog 子会话（排除 external、按 id 去重）', () => {
  const { logic: L } = loadClient()
  const snapshot = makeSessionSnapshotWithSubagents()
  const sessions = makeFakeSessions(snapshot)
  const result = L.readSessionUsage(sessions)
  assert.ok(result, '应读到会话数据')
  assert.equal(result.main.uncachedInputTokens, 1000)
  assert.equal(result.mainModel, 'p/m')
  // 子会话：sub-a + sub-b（去重后各 1 次），sub-ext 被排除
  assert.equal(result.subagents.length, 2)
  const ids = result.subagents.map((s) => s.id).sort()
  assert.deepEqual(plain(ids), ['sub-a', 'sub-b'])
  assert.equal(result.subagentCount, undefined)
  // sub-ext 的 token 不应被计入
  const subTotal = result.subagents.reduce((acc, s) => acc + L.bucketTotal(s.usage), 0)
  // sub-a (100+20) + sub-b (300+40) = 460
  assert.equal(subTotal, 460)
})

test('readSessionUsage: 主会话无 projectionValues.tokenUsage 时回退到 projectionsBySession', () => {
  const { logic: L } = loadClient()
  const sessions = makeFakeSessions({
    ids: ['main-1'],
    byId: { 'main-1': { id: 'main-1', retainedBy: { mainView: 1 }, model: 'p/m' } },
  })
  sessions.projectionsBySession = {
    'main-1': { values: { tokenUsage: usage({ input: 10, output: 5 }) } },
  }
  const result = L.readSessionUsage(sessions)
  assert.ok(result)
  assert.equal(result.main.uncachedInputTokens, 10)
  assert.equal(result.main.outputTokens, 5)
  assert.equal(result.subagents.length, 0)
})

test('readSessionUsage: 投影缺失时回退到 binding(id).session.projections.faceOf(\'tokenUsage\')', () => {
  const { logic: L } = loadClient()
  const sessions = makeFakeSessions({
    ids: ['main-1'],
    byId: { 'main-1': { id: 'main-1', retainedBy: { mainView: 1 }, model: 'p/m' } },
  })
  sessions.binding = (id) => (id === 'main-1' ? {
    session: {
      projections: {
        faceOf: (name) => (name === 'tokenUsage' ? { getSnapshot: () => usage({ input: 7, output: 3 }) } : null),
      },
    },
  } : null)
  const result = L.readSessionUsage(sessions)
  assert.ok(result)
  assert.equal(result.main.uncachedInputTokens, 7)
  assert.equal(result.main.outputTokens, 3)
})

test('readSessionUsage: 主会话没有任何用量时返回 main=null（走旧「暂无用量」）', () => {
  const { logic: L } = loadClient()
  const sessions = makeFakeSessions({
    ids: ['main-1'],
    byId: { 'main-1': { id: 'main-1', retainedBy: { mainView: 1 }, projectionValues: {} } },
  })
  const result = L.readSessionUsage(sessions)
  assert.equal(result.main, null)
  assert.equal(result.subagents.length, 0)
  // summarizeSessionUsage 对 main=null 返回 null
  assert.equal(L.summarizeSessionUsage(result, null), null)
})

test('readSessionUsage: 没有 retainedBy.mainView 标记时回退到任一有 tokenUsage 的会话', () => {
  const { logic: L } = loadClient()
  const sessions = makeFakeSessions({
    ids: ['a', 'b'],
    byId: {
      'a': { id: 'a', retainedBy: {}, projectionValues: {} },
      'b': { id: 'b', retainedBy: {}, projectionValues: { tokenUsage: usage({ input: 42, output: 8 }) } },
    },
  })
  const result = L.readSessionUsage(sessions)
  assert.ok(result && result.main)
  assert.equal(result.main.uncachedInputTokens, 42)
})

// ---------- DSH 0.3.0-rc.2 契约回归：list 快照的 projectionsBySession ----------
// 0.3 的 SessionListState = { ids, byId, phase, projectionsBySession: Record<id, { values, state, error }> }，
// tokenUsage 与 subagentCatalog 投影都落在 projectionsBySession[id].values 里；
// byId[id].projectionValues 只保留 summary 投影。旧版把 projectionsBySession 挂在 ISessions 顶层。

test('0.3 契约：list 快照 projectionsBySession[id].values 提供 tokenUsage 与 subagentCatalog（byId 无 projectionValues）', () => {
  const { logic: L } = loadClient()
  const childA = { id: 'sub-a', mode: 'internal' }
  const childExt = { id: 'sub-ext', mode: 'external' }
  const snapshot = {
    ids: ['main-1', 'sub-a', 'sub-ext'],
    byId: {
      'main-1': { id: 'main-1', retainedBy: { mainView: 1 }, model: 'p/m' },
      'sub-a': { id: 'sub-a', parentId: 'main-1', origin: 'subagent', retainedBy: {} },
      'sub-ext': { id: 'sub-ext', parentId: 'main-1', origin: 'subagent', retainedBy: {} },
    },
    phase: 'ready',
    projectionsBySession: {
      'main-1': {
        values: {
          tokenUsage: usage({ input: 1000, cacheRead: 2000, output: 500 }),
          subagentCatalog: [childA, childExt, childA],
        },
        state: 'ready',
        error: null,
      },
      'sub-a': { values: { tokenUsage: usage({ input: 100, output: 20 }) }, state: 'ready', error: null },
      'sub-ext': { values: { tokenUsage: usage({ input: 99999, output: 11111 }) }, state: 'ready', error: null },
    },
  }
  const result = L.readSessionUsage(makeFakeSessions(snapshot))
  assert.ok(result, '应读到会话数据')
  assert.equal(result.main.uncachedInputTokens, 1000)
  assert.equal(result.main.cacheReadTokens, 2000)
  assert.equal(result.main.outputTokens, 500)
  assert.equal(result.mainModel, 'p/m')
  assert.deepEqual(plain(result.subagents.map((s) => s.id)), ['sub-a'])
  assert.equal(result.subagents[0].usage.outputTokens, 20)
  // 汇总：主会话 3500 + sub-a 120 = 3620；external 子会话不计入
  const summary = L.summarizeSessionUsage(result, null)
  assert.equal(summary.mainTotal, 3500)
  assert.equal(summary.subagentTotal, 120)
  assert.equal(summary.total, 3620)
})

test('0.3 契约：projectionsBySession 里子会话自身的 subagentCatalog 可递归汇总孙会话', () => {
  const { logic: L } = loadClient()
  const snapshot = {
    ids: ['main-1'],
    byId: { 'main-1': { id: 'main-1', retainedBy: { mainView: 1 }, model: 'p/m' } },
    phase: 'ready',
    projectionsBySession: {
      'main-1': {
        values: {
          tokenUsage: usage({ input: 1000 }),
          subagentCatalog: [{ id: 'sub-a', mode: 'internal' }],
        },
        state: 'ready',
        error: null,
      },
      'sub-a': {
        values: {
          tokenUsage: usage({ input: 100 }),
          subagentCatalog: [{ id: 'sub-b', mode: 'nested' }],
        },
        state: 'ready',
        error: null,
      },
      'sub-b': { values: { tokenUsage: usage({ input: 50 }) }, state: 'ready', error: null },
    },
  }
  const result = L.readSessionUsage(makeFakeSessions(snapshot))
  assert.ok(result)
  assert.deepEqual(plain(result.subagents.map((s) => s.id)), ['sub-a', 'sub-b'])
  const summary = L.summarizeSessionUsage(result, null)
  assert.equal(summary.subagentTotal, 150)
  assert.equal(summary.subagentCount, 2)
  assert.equal(summary.total, 1150)
})

test('0.3 契约：projectionsBySession 处于 loading（values 缺 key）时回退到 byId.projectionValues 摘要投影', () => {
  const { logic: L } = loadClient()
  const snapshot = {
    ids: ['main-1'],
    byId: {
      'main-1': {
        id: 'main-1',
        retainedBy: { mainView: 1 },
        model: 'p/m',
        projectionValues: { tokenUsage: usage({ input: 10, output: 5 }) },
      },
    },
    phase: 'ready',
    projectionsBySession: {
      'main-1': { values: {}, state: 'loading', error: null },
    },
  }
  const result = L.readSessionUsage(makeFakeSessions(snapshot))
  assert.ok(result && result.main)
  assert.equal(result.main.uncachedInputTokens, 10)
  assert.equal(result.main.outputTokens, 5)
})

test('0.3 契约：projectionsBySession 处于 error（values 空）且无摘要投影时回退到 binding faceOf', () => {
  const { logic: L } = loadClient()
  const sessions = makeFakeSessions({
    ids: ['main-1'],
    byId: { 'main-1': { id: 'main-1', retainedBy: { mainView: 1 }, model: 'p/m' } },
    phase: 'ready',
    projectionsBySession: {
      'main-1': { values: {}, state: 'error', error: { message: 'projection failed' } },
    },
  })
  sessions.binding = (id) => (id === 'main-1' ? {
    session: {
      projections: {
        faceOf: (name) => (name === 'tokenUsage' ? { getSnapshot: () => usage({ input: 7, output: 3 }) } : null),
      },
    },
  } : null)
  const result = L.readSessionUsage(sessions)
  assert.ok(result && result.main)
  assert.equal(result.main.uncachedInputTokens, 7)
  assert.equal(result.main.outputTokens, 3)
})

test('0.3 契约（坏样本）：projectionsBySession getter 抛错不会拖垮读取，仍回退到 byId.projectionValues', () => {
  const { logic: L } = loadClient()
  const snapshot = {
    ids: ['main-1'],
    byId: {
      'main-1': {
        id: 'main-1',
        retainedBy: { mainView: 1 },
        model: 'p/m',
        projectionValues: { tokenUsage: usage({ input: 33, output: 44 }) },
      },
    },
  }
  Object.defineProperty(snapshot, 'projectionsBySession', {
    enumerable: true,
    get() { throw new Error('projectionsBySession getter boom') },
  })
  const result = L.readSessionUsage(makeFakeSessions(snapshot))
  assert.ok(result && result.main, 'getter 抛错应被吞掉并继续回退')
  assert.equal(result.main.uncachedInputTokens, 33)
  assert.equal(result.main.outputTokens, 44)
})

test('0.3 契约：projectionsBySession 与 byId.projectionValues 同时存在时以 projectionsBySession 为准', () => {
  const { logic: L } = loadClient()
  const snapshot = {
    ids: ['main-1'],
    byId: {
      'main-1': {
        id: 'main-1',
        retainedBy: { mainView: 1 },
        model: 'p/m',
        projectionValues: { tokenUsage: usage({ input: 1, output: 1 }) },
      },
    },
    phase: 'ready',
    projectionsBySession: {
      'main-1': { values: { tokenUsage: usage({ input: 100, output: 200 }) }, state: 'ready', error: null },
    },
  }
  const result = L.readSessionUsage(makeFakeSessions(snapshot))
  assert.ok(result && result.main)
  assert.equal(result.main.uncachedInputTokens, 100)
  assert.equal(result.main.outputTokens, 200)
})

test('兜底胶囊：官方 usage 胶囊缺失 + sessions 有主会话 tokenUsage → 按钮含 token 数、弹层含主会话行/花费', () => {
  // 走完整链路：apply (ctx.sessions) → readSessionUsage → summarizeSessionUsage → renderPanelRows
  const load = loadClient()
  const L = load.logic
  const doc = load.doc
  const dock = load.makeNode('div', { 'data-composer-dock': '' })
  doc.body.appendChild(dock)
  doc.querySelectorAll = (sel) => (sel.includes('data-composer-dock') ? [dock] : [])
  L.pricesState.status = 'ready'
  L.pricesState.prices = { prices: { default: { input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8 } } }
  const sessions = makeFakeSessions(makeSessionSnapshotWithSubagents())
  const cleanups = []
  load.mod.apply({ sessions, effect(fn) { cleanups.push(fn()) } })
  const pill = dock.children.find((c) => c.getAttribute('data-cost-tips-pill') === '1')
  assert.ok(pill, '官方胶囊缺席时应注入兜底胶囊')
  const button = pill.children[0]
  // 主会话 3500 + 子会话 460 = 3960 → 「用量 4K tok」
  assert.equal(button.textContent, '用量 4K tok')
  button._listeners.find((l) => l[0] === 'click')[1]({ stopPropagation() {} })
  const panel = doc.body.children.find((c) => c.getAttribute('data-cost-tips-panel') === '1')
  const rows = panelRowsOf(panel)
  assert.equal(rows['会话用量（主会话）'], '3,500 tok')
  assert.equal(rows['子 agent 用量（2 个子会话）'], '460 tok')
  // 主 0.00608 + 子 0.00128 = 0.00736 → 合计 ¥0.0074（含子 agent ¥0.0013）
  assert.equal(rows['花费'], '¥0.0074（含子 agent ¥0.0013）')
  for (const fn of cleanups) if (typeof fn === 'function') fn()
})

test('模块级：apply 后 sessionsRef 生效，兜底胶囊按钮与弹层使用 session 数据（完整链路）', () => {
  const load = loadClient()
  const L = load.logic
  const doc = load.doc
  const dock = load.makeNode('div', { 'data-composer-dock': '' })
  doc.body.appendChild(dock)
  doc.querySelectorAll = (sel) => (sel.includes('data-composer-dock') ? [dock] : [])
  const sessions = makeFakeSessions(makeSessionSnapshotWithSubagents())
  const cleanups = []
  // 注意：loadClient 返回的 mod 携带 apply；这里重新拿 mod 需通过 def.factory —— 仅 __logic 不够。
  // 改：用 load.def.factory 再取一次 mod 也可，但 sessionsRef 在 mod 闭包里。
  assert.equal(typeof load.mod.apply, 'function')
  L.pricesState.status = 'ready'
  L.pricesState.prices = { prices: { default: { input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8 } } }
  load.mod.apply({ sessions, effect(fn) { cleanups.push(fn()) } })
  // 应用后兜底胶囊应出现，按钮文本含 token 数
  const pill = dock.children.find((c) => c.getAttribute('data-cost-tips-pill') === '1')
  assert.ok(pill, 'apply 后应注入兜底胶囊')
  const button = pill.children[0]
  // 主会话 3500 + 子会话 460 = 3960 → 「用量 4K tok」
  assert.equal(button.textContent, '用量 4K tok')
  button._listeners.find((l) => l[0] === 'click')[1]({ stopPropagation() {} })
  const panel = doc.body.children.find((c) => c.getAttribute('data-cost-tips-panel') === '1')
  const rows = panelRowsOf(panel)
  assert.equal(rows['会话用量（主会话）'], '3,500 tok')
  assert.equal(rows['子 agent 用量（2 个子会话）'], '460 tok')
  assert.ok(rows['花费'], '花费行应存在')
  // 主 0.00608 + sub-a 0.00036 + sub-b 0.00092 = 0.00736 → 合计 ¥0.0074（含子 agent ¥0.0013）
  assert.equal(rows['花费'], '¥0.0074（含子 agent ¥0.0013）')
  // 清理
  for (const fn of cleanups) if (typeof fn === 'function') fn()
})

test('apply: 没有 ctx.sessions 时兜底胶囊维持「暂无用量」旧行为且不抛错', () => {
  const load = loadClient()
  const L = load.logic
  const doc = load.doc
  const dock = load.makeNode('div', { 'data-composer-dock': '' })
  doc.body.appendChild(dock)
  doc.querySelectorAll = (sel) => (sel.includes('data-composer-dock') ? [dock] : [])
  L.pricesState.status = 'ready'
  L.pricesState.prices = { prices: { default: { input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8 } } }
  const cleanups = []
  load.mod.apply({ effect(fn) { cleanups.push(fn()) } })
  const pill = dock.children.find((c) => c.getAttribute('data-cost-tips-pill') === '1')
  assert.ok(pill)
  const button = pill.children[0]
  assert.equal(button.textContent, '用量')
  button._listeners.find((l) => l[0] === 'click')[1]({ stopPropagation() {} })
  const panel = doc.body.children.find((c) => c.getAttribute('data-cost-tips-panel') === '1')
  const rows = panelRowsOf(panel)
  assert.equal(rows['用量'], '暂无 token 用量数据')
  assert.equal(rows['花费'], '未知')
  for (const fn of cleanups) if (typeof fn === 'function') fn()
})

test('apply: ctx.sessions 访问抛错时安全降级', () => {
  const load = loadClient()
  const doc = load.doc
  const L = load.logic
  const dock = load.makeNode('div', { 'data-composer-dock': '' })
  doc.body.appendChild(dock)
  doc.querySelectorAll = (sel) => (sel.includes('data-composer-dock') ? [dock] : [])
  L.pricesState.status = 'ready'
  L.pricesState.prices = { prices: { default: { input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8 } } }
  const badCtx = {}
  Object.defineProperty(badCtx, 'sessions', { get() { throw new Error('boom') } })
  badCtx.effect = () => {}
  assert.doesNotThrow(() => load.mod.apply(badCtx))
  const pill = dock.children.find((c) => c.getAttribute('data-cost-tips-pill') === '1')
  assert.ok(pill, '仍应注入兜底胶囊')
  assert.equal(pill.children[0].textContent, '用量')
})

test('Cordis inject 门禁：inject:[] 旧代码读不到 sessions，inject:["sessions"] 修复后可读；服务缺失时安全降级', () => {
  const snapshot = makeModeledSnapshot()

  // 门禁本身：未声明 inject 时访问 ctx.sessions 必须抛出与 Cordis 相同的错误
  const gateProbe = makeInjectGuardedCtx({ inject: [] }, { sessions: makeFakeSessions(snapshot) })
  assert.throws(() => gateProbe.ctx.sessions, /cannot get property "sessions" without inject/)

  // 坏样本（旧代码 inject: []）：apply 吞掉门禁异常 → sessionsRef 恒为 null → 弹层无子 agent 行、花费不含子 agent
  {
    const broken = loadClient()
    const L = broken.logic
    const dl = makeDl(broken.makeNode, 'data-session-stats-usage', [['未缓存输入', '1,000 tok']])
    setupTurnDl(broken, dl)
    L.pricesState.status = 'ready'
    L.pricesState.prices = MODELED_PRICES
    const legacyMod = { ...broken.mod, inject: [] }
    const gate = makeInjectGuardedCtx(legacyMod, { sessions: makeFakeSessions(snapshot) })
    assert.doesNotThrow(() => legacyMod.apply(gate.ctx))
    assert.ok(gate.accessed.includes('sessions'), '旧代码会尝试读取 ctx.sessions 并被门禁拒绝')
    const subLines = dl.children.filter((c) => c.getAttribute('data-cost-tips-line') === 'subagent')
    assert.equal(subLines.length, 0, '旧代码未声明 inject 时拿不到 sessions，不应出现子 agent 行（若出现说明门禁模拟无效）')
    const legacyCostDd = dl.children.find((c) => c.getAttribute('data-cost-tips-line') === '1' && c.tagName === 'DD')
    assert.ok(legacyCostDd && !/含子 agent/.test(legacyCostDd.textContent), '旧代码花费不应含子 agent 标注: ' + (legacyCostDd && legacyCostDd.textContent))
    for (const fn of gate.cleanups) fn()
  }

  // 修复后（inject: ['sessions']）：同一门禁下 apply 能正常读取 sessions，子 agent 行与花费合计都出现
  {
    const fixed = loadClient()
    const L = fixed.logic
    const dl = makeDl(fixed.makeNode, 'data-session-stats-usage', [['未缓存输入', '1,000 tok']])
    setupTurnDl(fixed, dl)
    L.pricesState.status = 'ready'
    L.pricesState.prices = MODELED_PRICES
    const gate = makeInjectGuardedCtx(fixed.mod, { sessions: makeFakeSessions(snapshot) })
    assert.doesNotThrow(() => fixed.mod.apply(gate.ctx))
    assert.ok(gate.accessed.includes('sessions'))
    const subDd = dl.children.find((c) => c.getAttribute('data-cost-tips-line') === 'subagent' && c.tagName === 'DD')
    assert.ok(subDd, '声明 inject 后应能读到 sessions 并注入子 agent 行')
    assert.ok(/600 tok/.test(subDd.textContent), 'subDd=' + subDd.textContent)
    const costDd = dl.children.find((c) => c.getAttribute('data-cost-tips-line') === '1' && c.tagName === 'DD')
    assert.equal(costDd.textContent, '¥0.0125（含子 agent ¥0.0105）')
    for (const fn of gate.cleanups) fn()
  }

  // inject 声明了 sessions 但运行时服务未提供（且也没有 hide 等其他可选服务）：apply 不抛错并安全降级
  {
    const missing = loadClient()
    const L = missing.logic
    const dl = makeDl(missing.makeNode, 'data-session-stats-usage', [['未缓存输入', '1,000 tok']])
    const { dock } = setupTurnDl(missing, dl)
    L.pricesState.status = 'ready'
    L.pricesState.prices = MODELED_PRICES
    const gate = makeInjectGuardedCtx(missing.mod, {})
    assert.doesNotThrow(() => missing.mod.apply(gate.ctx))
    assert.ok(gate.accessed.includes('sessions'), '缺失的 sessions 服务被读取时门禁允许，返回 undefined')
    const pill = dock.children.find((c) => c.getAttribute('data-cost-tips-pill') === '1')
    assert.ok(pill, '服务缺失时仍应注入兜底胶囊')
    assert.equal(pill.children[0].textContent, '用量')
    const subLines = dl.children.filter((c) => c.getAttribute('data-cost-tips-line') === 'subagent')
    assert.equal(subLines.length, 0)
    const costDd = dl.children.find((c) => c.getAttribute('data-cost-tips-line') === '1' && c.tagName === 'DD')
    assert.ok(costDd && /^¥/.test(costDd.textContent), '主会话花费仍应显示: ' + (costDd && costDd.textContent))
    for (const fn of gate.cleanups) fn()
  }
})

test('applySubagentLineToDl: 官方 session-stats dl 有子会话时补「子 agent 用量」行，无子会话时移除', () => {
  const load = loadClient()
  const L = load.logic
  const doc = load.doc
  const dock = load.makeNode('div', { 'data-composer-dock': '' })
  doc.body.appendChild(dock)
  const dl = makeDl(load.makeNode, 'data-session-stats-usage', [
    ['未缓存输入', '1,000 tok'],
    ['输出', '500 tok'],
  ])
  doc.body.appendChild(dl)
  doc.querySelectorAll = (sel) => {
    if (sel.includes('data-composer-dock')) return [dock]
    if (sel.includes('data-turn-usage-details') || sel.includes('data-session-stats-usage')) return [dl]
    return []
  }
  const sessions = makeFakeSessions(makeSessionSnapshotWithSubagents())
  L.pricesState.status = 'ready'
  L.pricesState.prices = { prices: { default: { input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8 } } }
  const cleanups = []
  const snapshot = makeSessionSnapshotWithSubagents()
  void snapshot
  load.mod.apply({ sessions, effect(fn) { cleanups.push(fn()) } })
  // 先跑 applyLineToDl 注入「花费」行；再调 applySubagentLineToDl 补「子 agent 用量」行（插在花费行之前）
  L.applyLineToDl(dl)
  L.applySubagentLineToDl(dl, { subagent: '子 agent 用量' })
  const subDt = dl.children.filter((c) => c.getAttribute('data-cost-tips-line') === 'subagent' && c.tagName === 'DT')
  const subDd = dl.children.filter((c) => c.getAttribute('data-cost-tips-line') === 'subagent' && c.tagName === 'DD')
  assert.equal(subDt.length, 1, JSON.stringify(dl.children.map((c) => [c.tagName, c.getAttribute('data-cost-tips-line'), c.textContent])))
  assert.equal(subDd.length, 1)
  assert.equal(subDt[0].textContent, '子 agent 用量')
  assert.equal(subDd[0].textContent, '460 tok（2 个子会话）', 'dd 只显示数量文本，不重复 dt 的 label')
  assert.ok(!subDd[0].textContent.includes('子 agent 用量'), 'dd 不应重复 label：' + subDd[0].textContent)
  // 位置：位于「花费」行之前
  const costDt = dl.children.find((c) => c.getAttribute('data-cost-tips-line') === '1' && c.tagName === 'DT')
  const subDt2 = dl.children.find((c) => c.getAttribute('data-cost-tips-line') === 'subagent' && c.tagName === 'DT')
  assert.ok(costDt, '花费行应存在')
  assert.ok(subDt2 && dl.children.indexOf(subDt2) < dl.children.indexOf(costDt), '子 agent 行应在花费行之前')
  // 无子会话时移除
  for (const fn of cleanups) if (typeof fn === 'function') fn() // dispose 清空 sessionsRef
  L.applySubagentLineToDl(dl, { subagent: '子 agent 用量' })
  const left = dl.children.filter((c) => c.getAttribute('data-cost-tips-line') === 'subagent')
  assert.equal(left.length, 0, '无子会话时应移除了子 agent 行')
})

test('injectAll: 官方 session-stats dl 有子会话时注入子 agent 行、无子会话时移除', () => {
  const load = loadClient()
  const L = load.logic
  const doc = load.doc
  const dock = load.makeNode('div', { 'data-composer-dock': '' })
  doc.body.appendChild(dock)
  const dl = makeDl(load.makeNode, 'data-session-stats-usage', [
    ['未缓存输入', '1,000 tok'],
    ['输出', '500 tok'],
  ])
  doc.body.appendChild(dl)
  doc.querySelectorAll = (sel) => {
    if (sel.includes('data-composer-dock')) return [dock]
    if (sel.includes('data-turn-usage-details') || sel.includes('data-session-stats-usage')) return [dl]
    return []
  }
  const sessions = makeFakeSessions(makeSessionSnapshotWithSubagents())
  const cleanups = []
  L.pricesState.status = 'ready'
  L.pricesState.prices = { prices: { default: { input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8 } } }
  load.mod.apply({ sessions, effect(fn) { cleanups.push(fn()) } })
  const subRows = () => dl.children.filter((c) => c.getAttribute('data-cost-tips-line') === 'subagent')
  assert.equal(subRows().length, 2, 'apply 首扫后应有子 agent 的 dt/dd 两行')
  // 显式走 injectAll 入口（生产路径）再验证两件事：幂等 + 无子会话时移除
  L.injectAll(doc)
  const subDt = dl.children.filter((c) => c.getAttribute('data-cost-tips-line') === 'subagent' && c.tagName === 'DT')
  const subDd = dl.children.filter((c) => c.getAttribute('data-cost-tips-line') === 'subagent' && c.tagName === 'DD')
  assert.equal(subDt.length, 1, '幂等：injectAll 再扫不应新增子 agent 行')
  assert.equal(subDd.length, 1)
  assert.equal(subDt[0].textContent, '子 agent 用量')
  assert.equal(subDd[0].textContent, '460 tok（2 个子会话）')
  assert.ok(!subDd[0].textContent.includes('子 agent 用量'), 'dd 不应重复 label：' + subDd[0].textContent)
  // 位置：位于「花费」行之前
  const costDt = dl.children.find((c) => c.getAttribute('data-cost-tips-line') === '1' && c.tagName === 'DT')
  assert.ok(costDt, '花费行应存在')
  assert.ok(
    dl.children.indexOf(subDt[0]) < dl.children.indexOf(costDt),
    '子 agent 行应在花费行之前',
  )
  // 无子会话时移除：dispose 清空 sessionsRef，再走 injectAll
  for (const fn of cleanups) if (typeof fn === 'function') fn()
  L.injectAll(doc)
  assert.equal(subRows().length, 0, '无子会话时应移除了子 agent 行')
})

// ---------- 「本轮用量」弹层（dl[data-turn-usage-details]）的子 agent 总量行 ----------

/** 给 doc 的 querySelectorAll 接上「本轮用量」弹层 dl，并保留 dock 查询。 */
function setupTurnDl(load, dl, extra = []) {
  const doc = load.doc
  const dock = load.makeNode('div', { 'data-composer-dock': '' })
  doc.body.appendChild(dock)
  doc.body.appendChild(dl)
  const nodes = [dl, ...extra]
  doc.querySelectorAll = (sel) => {
    if (sel.includes('data-composer-dock')) return [dock]
    if (sel.includes('data-turn-usage-details') || sel.includes('data-session-stats-usage')) return nodes
    return []
  }
  return { doc, dock, nodes }
}

test('Turn 弹层：有子会话时补「子 agent 用量」行（总量 + 子会话数，位于花费行之前）', () => {
  const load = loadClient()
  const L = load.logic
  const turnDl = makeDl(load.makeNode, 'data-turn-usage-details', TURN_ROWS)
  const { doc } = setupTurnDl(load, turnDl)
  const sessions = makeFakeSessions(makeSessionSnapshotWithSubagents())
  L.pricesState.status = 'ready'
  L.pricesState.prices = { prices: { 'codebuddy-native/deepseek-v4.1-flash': { input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8 } } }
  const cleanups = []
  load.mod.apply({ sessions, effect(fn) { cleanups.push(fn()) } })
  // apply 首扫已经走 injectAll：花费行与子 agent 行都在
  const subDt = turnDl.children.filter((c) => c.getAttribute('data-cost-tips-line') === 'subagent' && c.tagName === 'DT')
  const subDd = turnDl.children.filter((c) => c.getAttribute('data-cost-tips-line') === 'subagent' && c.tagName === 'DD')
  assert.equal(subDt.length, 1, JSON.stringify(turnDl.children.map((c) => [c.tagName, c.getAttribute('data-cost-tips-line'), c.textContent])))
  assert.equal(subDd.length, 1)
  assert.equal(subDt[0].textContent, '子 agent 用量')
  assert.equal(subDd[0].textContent, '460 tok（2 个子会话）')
  assert.ok(!subDd[0].textContent.includes('子 agent 用量'), 'dd 不应重复 label：' + subDd[0].textContent)
  // 位置：子 agent 行在「花费」行之前；花费行文本仍是费用
  const costDt = turnDl.children.find((c) => c.getAttribute('data-cost-tips-line') === '1' && c.tagName === 'DT')
  const costDd = turnDl.children.find((c) => c.getAttribute('data-cost-tips-line') === '1' && c.tagName === 'DD')
  assert.ok(costDt && costDd, '花费行应存在')
  assert.ok(turnDl.children.indexOf(subDt[0]) < turnDl.children.indexOf(costDt), '子 agent 行应在花费行之前')
  // 子会话模型为空且价格表无 default → 子费用未知；不能显示假 0，也不能丢掉主会话费用
  assert.equal(costDd.textContent, '¥0.0145（含子 agent 未知）')
  assert.equal(costDd.getAttribute('title'), '主会话 ¥0.0145；子 agent 合计 未知（2 个子会话，460 tok）；有 2 个子会话缺少可用单价，子 agent 合计费用未知；子会话 sub-a（模型 未知模型）缺少可用单价，费用未知；子会话 sub-b（模型 未知模型）缺少可用单价，费用未知')
  for (const fn of cleanups) if (typeof fn === 'function') fn()
})

test('Turn 弹层：无子会话时不显示子 agent 行（不留 0 tok 占位），有数据时移除', () => {
  const load = loadClient()
  const L = load.logic
  const turnDl = makeDl(load.makeNode, 'data-turn-usage-details', TURN_ROWS)
  const { doc } = setupTurnDl(load, turnDl)
  const noSubagents = {
    ids: ['main-1'],
    byId: {
      'main-1': { id: 'main-1', model: 'p/m', retainedBy: { mainView: 1 }, projectionValues: { tokenUsage: usage({ input: 1000, cacheRead: 2000, output: 500 }) } },
    },
  }
  const sessions = makeFakeSessions(noSubagents)
  L.pricesState.status = 'ready'
  L.pricesState.prices = { prices: { 'codebuddy-native/deepseek-v4.1-flash': { input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8 } } }
  const cleanups = []
  load.mod.apply({ sessions, effect(fn) { cleanups.push(fn()) } })
  const subRows = () => turnDl.children.filter((c) => c.getAttribute('data-cost-tips-line') === 'subagent')
  assert.equal(subRows().length, 0, '无子会话时不应有子 agent 行')
  // 花费行仍在
  assert.equal(turnDl.children.filter((c) => c.getAttribute('data-cost-tips-line') === '1').length, 2)
  for (const fn of cleanups) if (typeof fn === 'function') fn()
  // 无 ctx.sessions（旧环境）同样不显示
  const turnDl2 = makeDl(load.makeNode, 'data-turn-usage-details', TURN_ROWS)
  const doc2 = load.doc
  doc2.querySelectorAll = (sel) => (sel.includes('data-turn-usage-details') ? [turnDl2] : [])
  L.injectAll(doc2)
  assert.equal(turnDl2.children.filter((c) => c.getAttribute('data-cost-tips-line') === 'subagent').length, 0)
})

test('Turn 弹层：子 agent 行幂等，重渲染删掉后 injectAll 补回', () => {
  const load = loadClient()
  const L = load.logic
  const turnDl = makeDl(load.makeNode, 'data-turn-usage-details', TURN_ROWS)
  const { doc } = setupTurnDl(load, turnDl)
  const sessions = makeFakeSessions(makeSessionSnapshotWithSubagents())
  L.pricesState.status = 'ready'
  L.pricesState.prices = { prices: { 'codebuddy-native/deepseek-v4.1-flash': { input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8 } } }
  const cleanups = []
  load.mod.apply({ sessions, effect(fn) { cleanups.push(fn()) } })
  const subDt = () => turnDl.children.filter((c) => c.getAttribute('data-cost-tips-line') === 'subagent' && c.tagName === 'DT')
  const subDd = () => turnDl.children.filter((c) => c.getAttribute('data-cost-tips-line') === 'subagent' && c.tagName === 'DD')
  // 再扫一次（生产路径 injectAll）：不应新增行
  const countBefore = subDt().length
  const childrenBefore = turnDl.children.length
  L.injectAll(doc)
  assert.equal(countBefore, 1, 'apply 首扫应只有一条子 agent 行: ' + JSON.stringify(turnDl.children.map((c) => [c.tagName, c.getAttribute('data-cost-tips-line'), c.textContent])))
  assert.equal(turnDl.children.length, childrenBefore, 'injectAll 再扫不应改动 dl 子节点: ' + JSON.stringify(turnDl.children.map((c) => [c.tagName, c.getAttribute('data-cost-tips-line'), c.textContent])))
  assert.equal(subDt().length, 1, 'injectAll 再扫不应新增子 agent 行')
  assert.equal(subDd().length, 1)
  assert.equal(countBefore, 1, 'apply 首扫应只有一条子 agent 行: ' + JSON.stringify(turnDl.children.map((c) => [c.tagName, c.getAttribute('data-cost-tips-line'), c.textContent])))
  assert.equal(turnDl.children.length, childrenBefore, 'injectAll 再扫不应改动 dl 子节点: ' + JSON.stringify(turnDl.children.map((c) => [c.tagName, c.getAttribute('data-cost-tips-line'), c.textContent])))
  assert.equal(subDt().length, 1, 'injectAll 再扫不应新增子 agent 行')
  assert.equal(subDd().length, 1)
  assert.ok(/460 tok/.test(subDd()[0].textContent))
  // 模拟 React 重渲染：删掉我们的子 agent 行，只留下官方的 dt/dd 与花费行
  for (const node of [...subDt(), ...subDd()]) turnDl.removeChild(node)
  assert.equal(subDt().length, 0)
  L.injectAll(doc)
  assert.equal(subDt().length, 1, '被删后应补回')
  assert.equal(subDd().length, 1)
  const costDt = turnDl.children.find((c) => c.getAttribute('data-cost-tips-line') === '1' && c.tagName === 'DT')
  assert.ok(turnDl.children.indexOf(subDt()[0]) < turnDl.children.indexOf(costDt), '补回后仍应在花费行之前')
  for (const fn of cleanups) if (typeof fn === 'function') fn()
})

test('Turn 弹层：本轮没有用量桶时显示花费未知且不显示子 agent 行；有桶后再补出', () => {
  const load = loadClient()
  const L = load.logic
  const turnDl = makeDl(load.makeNode, 'data-turn-usage-details', [
    ['提供方 / 模型', 'codebuddy-native/deepseek-v4.1-flash'],
  ])
  const { doc } = setupTurnDl(load, turnDl)
  const sessions = makeFakeSessions(makeSessionSnapshotWithSubagents())
  L.pricesState.status = 'ready'
  L.pricesState.prices = { prices: { 'codebuddy-native/deepseek-v4.1-flash': { input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8 } } }
  const cleanups = []
  load.mod.apply({ sessions, effect(fn) { cleanups.push(fn()) } })
  const subRows = () => turnDl.children.filter((c) => c.getAttribute('data-cost-tips-line') === 'subagent')
  const costDd = turnDl.children.find((c) => c.getAttribute('data-cost-tips-line') === '1' && c.tagName === 'DD')
  assert.equal(costDd.textContent, '未知')
  assert.equal(subRows().length, 0, '本轮无用量时不应显示子 agent 行')
  assert.equal(turnDl.getAttribute('data-cost-tips-turn-empty'), '1')
  // 模拟官方补上 token 桶后重扫：标记清除，子 agent 行出现
  for (const [label, value] of TURN_ROWS) {
    const dt = load.makeNode('dt'); dt.textContent = label
    const dd = load.makeNode('dd'); dd.textContent = value
    turnDl.appendChild(dt); turnDl.appendChild(dd)
  }
  L.injectAll(doc)
  assert.equal(turnDl.getAttribute('data-cost-tips-turn-empty'), null)
  assert.equal(subRows().length, 2, '有桶后应补出子 agent 的 dt/dd')
  assert.ok(/460 tok/.test(subRows().find((c) => c.tagName === 'DD').textContent))
  for (const fn of cleanups) if (typeof fn === 'function') fn()
})

test('Turn 弹层与 Session 弹层同时存在：各自一条子 agent 行，互不误删', () => {
  const load = loadClient()
  const L = load.logic
  const turnDl = makeDl(load.makeNode, 'data-turn-usage-details', TURN_ROWS)
  const sessionDl = makeDl(load.makeNode, 'data-session-stats-usage', [
    ['未缓存输入', '1,000 tok'],
    ['输出', '500 tok'],
  ])
  setupTurnDl(load, turnDl, [sessionDl])
  const sessions = makeFakeSessions(makeSessionSnapshotWithSubagents())
  L.pricesState.status = 'ready'
  L.pricesState.prices = { prices: { default: { input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8 } } }
  const cleanups = []
  load.mod.apply({ sessions, effect(fn) { cleanups.push(fn()) } })
  const subRows = (dl) => dl.children.filter((c) => c.getAttribute('data-cost-tips-line') === 'subagent')
  assert.equal(subRows(turnDl).length, 2)
  assert.equal(subRows(sessionDl).length, 2)
  for (const dl of [turnDl, sessionDl]) {
    const costDt = dl.children.find((c) => c.getAttribute('data-cost-tips-line') === '1' && c.tagName === 'DT')
    const subDt = dl.children.find((c) => c.getAttribute('data-cost-tips-line') === 'subagent' && c.tagName === 'DT')
    assert.ok(costDt && subDt && dl.children.indexOf(subDt) < dl.children.indexOf(costDt), '子 agent 行应在花费行之前')
  }
  for (const fn of cleanups) if (typeof fn === 'function') fn()
})

// ---------- 子 agent 独立计价 / 花费合计 / 会话面板「子 agent 合计」行 ----------

/** 主会话 p/main 与两个不同模型的子会话（p/sub / p/sub2），各自用量 1000 / 100 / 500。 */
function makeModeledSnapshot() {
  const mainId = 'main-1'
  return {
    ids: [mainId, 'sub-a', 'sub-b'],
    byId: {
      [mainId]: {
        id: mainId,
        model: 'p/main',
        retainedBy: { mainView: 1 },
        projectionValues: {
          tokenUsage: usage({ input: 1000 }),
          subagentCatalog: [
            { id: 'sub-a', mode: 'internal' },
            { id: 'sub-b', mode: 'internal' },
          ],
        },
      },
      'sub-a': {
        id: 'sub-a', parentId: mainId, origin: 'subagent', model: 'p/sub',
        projectionValues: { tokenUsage: usage({ input: 100 }) },
      },
      'sub-b': {
        id: 'sub-b', parentId: mainId, origin: 'subagent', model: 'p/sub2',
        projectionValues: { tokenUsage: usage({ input: 500 }) },
      },
    },
  }
}

/** default=2 元/M；p/sub=100 元/M；p/sub2=1 元/M（故意与主会话单价不同）。 */
const MODELED_PRICES = {
  prices: {
    default: { input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8 },
    'p/sub': { input: 100, cacheRead: 0.04, cacheWrite: 2, output: 8 },
    'p/sub2': { input: 1, cacheRead: 0.04, cacheWrite: 2, output: 8 },
    'codebuddy-native/deepseek-v4.1-flash': { input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8 },
  },
}

/** 模型选择投影测试价：default=2、主 p/main=3、p/sub2=20、codebuddy-native/deepseek-v4.1-flash=10（互不相同）。 */
const MODEL_SELECTION_PRICES = {
  prices: {
    default: { input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8 },
    'p/main': { input: 3, cacheRead: 0.04, cacheWrite: 2, output: 8 },
    'p/sub2': { input: 20, cacheRead: 0.04, cacheWrite: 2, output: 8 },
    'codebuddy-native/deepseek-v4.1-flash': { input: 10, cacheRead: 0.04, cacheWrite: 2, output: 8 },
  },
}

/**
 * 真实 GUI 形态的快照：byId 的 SessionSummary 不含 model/provider，模型来自 modelSelection 投影。
 * 主会话 1000 input；sub-a 1000 input（codebuddy-native/deepseek-v4.1-flash）；sub-b 2000 input（p/sub2）。
 */
function makeModelSelectionSnapshot(layout = 'projectionsBySession') {
  const mainId = 'main-1'
  const byId = {
    [mainId]: { id: mainId, retainedBy: { mainView: 1 } },
    'sub-a': { id: 'sub-a', parentId: mainId, origin: 'subagent' },
    'sub-b': { id: 'sub-b', parentId: mainId, origin: 'subagent' },
  }
  const values = {
    [mainId]: {
      tokenUsage: usage({ input: 1000 }),
      subagentCatalog: [
        { id: 'sub-a', mode: 'internal' },
        { id: 'sub-b', mode: 'internal' },
      ],
      modelSelection: { lastUsed: { provider: 'p', model: 'main' }, next: null },
    },
    'sub-a': {
      tokenUsage: usage({ input: 1000 }),
      modelSelection: {
        lastUsed: { provider: 'codebuddy-native', model: 'deepseek-v4.1-flash' },
        next: { provider: 'p', model: 'unused-next' },
      },
    },
    'sub-b': {
      tokenUsage: usage({ input: 2000 }),
      modelSelection: { lastUsed: { provider: 'p', model: 'sub2' }, next: null },
    },
  }
  if (layout === 'projectionValues') {
    const withValues = {}
    for (const id of Object.keys(byId)) withValues[id] = { ...byId[id], projectionValues: values[id] }
    return { ids: [mainId, 'sub-a', 'sub-b'], byId: withValues }
  }
  const projectionsBySession = {}
  for (const id of Object.keys(values)) projectionsBySession[id] = { values: values[id] }
  return { ids: [mainId, 'sub-a', 'sub-b'], byId, projectionsBySession }
}

function panelTestStrings() {
  return {
    label: '用量', title: '会话用量', empty: '暂无 token 用量数据',
    cost: '花费', unknown: '未知', loading: '计算中…',
    mainUsage: '会话用量（主会话）',
    subagentUsage: (n) => '子 agent 用量（' + n + ' 个子会话）',
    subagentEstimate: '按默认单价估算（子会话模型未知）',
    model: '提供方 / 模型', input: '未缓存输入', cacheRead: '缓存读取', cacheWrite: '缓存写入', output: '输出',
  }
}

function panelRowsFromDl(dl) {
  const rows = {}
  for (let i = 0; i + 1 < dl.children.length; i += 2) {
    const dt = dl.children[i]
    if (dt.getAttribute && dt.getAttribute('data-cost-tips-section') === '1') continue
    rows[dt.textContent] = dl.children[i + 1].textContent
  }
  return rows
}

/** 构造会话面板 subagents 分栏：section > (header + body > activities)，并接好 doc.querySelectorAll。 */
function setupPanel(load) {
  const { doc, makeNode } = load
  const dock = makeNode('div', { 'data-composer-dock': '' })
  doc.body.appendChild(dock)
  const section = makeNode('section', { 'data-session-panel-section': 'subagents' })
  const header = makeNode('div')
  header.textContent = '子智能体'
  const body = makeNode('div', { class: 'body' })
  const activities = makeNode('div', { 'data-session-panel-activities': 'subagents' })
  const a1 = makeNode('div', { class: 'activity' })
  a1.textContent = 'sub-a'
  const a2 = makeNode('div', { class: 'activity' })
  a2.textContent = 'sub-b'
  activities.appendChild(a1)
  activities.appendChild(a2)
  body.appendChild(activities)
  section.appendChild(header)
  section.appendChild(body)
  doc.body.appendChild(section)
  const state = { activities }
  doc.querySelectorAll = (sel) => {
    if (sel.includes('data-composer-dock')) return [dock]
    if (sel.includes('data-turn-usage-details') || sel.includes('data-session-stats-usage')) return []
    if (sel === '[data-session-panel-activities="subagents"]') return [state.activities]
    if (sel === '[data-cost-tips-subagent-total="1"]') return doc.body.querySelectorAll(sel)
    return []
  }
  return { dock, section, header, body, state }
}

function panelTotalRows(body) {
  return body.children.filter((c) => c.getAttribute && c.getAttribute('data-cost-tips-subagent-total') === '1')
}

function panelTotalParts(row) {
  return {
    label: row.children[0] && row.children[0].textContent,
    value: row.children[1] && row.children[1].textContent,
    title: row.getAttribute('title'),
  }
}

test('summarizeSubagentUsage: 按子会话各自 model/provider 计价，覆盖精确/通配/default/占位价并给出说明', () => {
  const { logic: L } = loadClient()
  const prices = {
    prices: {
      default: { input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8 },
      'p/sub': { input: 20, cacheRead: 0.04, cacheWrite: 2, output: 8 },
      'p/*': { input: 5, cacheRead: 0.04, cacheWrite: 2, output: 8 },
      'p/placeholder': { input: 10, cacheRead: 0.04, cacheWrite: 2, output: 8, placeholder: true },
    },
  }
  const snapshot = {
    main: usage({ input: 1000 }),
    mainModel: 'p/main',
    subagents: [
      { id: 'w', model: 'p/wild', usage: usage({ input: 1000 }) }, // 通配 p/* → 5 元/M → 0.005
      { id: 'd', model: 'other/model', usage: usage({ input: 1000 }) }, // default → 2 元/M → 0.002
      { id: 'ph', model: 'p/placeholder', usage: usage({ input: 1000 }) }, // 占位价 → 10 元/M → 0.01
      { id: 'prov', provider: 'p', model: 'sub', usage: usage({ input: 1000 }) }, // 精确 p/sub → 20 元/M → 0.02
    ],
  }
  const summary = L.summarizeSubagentUsage(snapshot, prices)
  assert.equal(summary.count, 4)
  assert.equal(summary.tokenTotal, 4000)
  assert.ok(summary.amount !== null && Math.abs(summary.amount - 0.037) < 1e-9, 'amount=' + summary.amount)
  assert.equal(summary.hasUnknown, false)
  const notes = summary.notes.join('；')
  assert.ok(notes.includes('通配价 p/*'), 'notes=' + notes)
  assert.ok(notes.includes('default 回退价'), 'notes=' + notes)
  assert.ok(notes.includes('占位价'), 'notes=' + notes)
  assert.ok(!notes.includes('p/sub），'), '精确命中的子会话不应有回退说明: ' + notes)

  // 坏样本：default 为 null 且某个子模型没有单独配置 → 合计必须为未知，不能是 0
  const unknown = L.summarizeSubagentUsage(
    { main: usage({ input: 1000 }), subagents: [{ id: 'u1', model: 'p/unknown', usage: usage({ input: 1000 }) }] },
    { prices: { default: null } },
  )
  assert.equal(unknown.amount, null, '未知价格不能汇总出 0')
  assert.equal(unknown.hasUnknown, true)
  assert.equal(unknown.unknownCount, 1)
  assert.ok(unknown.notes.join('；').includes('缺少可用单价'))
})

test('renderPanelRows（兜底弹层）：子会话各自模型计价，不再统一套用主会话 price；title 拆分主/子费用', () => {
  const { logic: L, makeNode } = loadClient()
  const sessions = makeFakeSessions(makeModeledSnapshot())
  const snapshot = L.readSessionUsage(sessions)
  const dl = makeNode('dl')
  const strings = panelTestStrings()
  L.renderPanelRows(dl, { routes: [], usage: {}, hasAnyBucket: false }, MODELED_PRICES, strings, snapshot)
  const rows = panelRowsFromDl(dl)
  const costDd = dl.children[dl.children.findIndex((c) => c.tagName === 'DT' && c.textContent === '花费') + 1]
  // 主 1000*2=0.002；sub-a 100*100=0.01；sub-b 500*1=0.0005 → 子合计 0.0105，总 0.0125
  assert.equal(rows['花费'], '¥0.0125（含子 agent ¥0.0105）')
  // 坏样本：若把子会话按主会话/default 单价 2 元/M 统一计价，会得到 0.0032（含子 0.0012）
  assert.notEqual(rows['花费'], '¥0.0032（含子 agent ¥0.0012）')
  assert.equal(costDd.getAttribute('title'),
    '未标明模型（按默认价格估算）；该模型未单独配置单价，按 default 回退价估算；'
    + '主会话 ¥0.0020；子 agent 合计 ¥0.0105（2 个子会话，600 tok）')
})

test('renderPanelRows（兜底弹层）：default:null/未知子模型显示未知，不显示假 0；无子会话时花费保持原逻辑', () => {
  const { logic: L, makeNode } = loadClient()
  const snapshot = L.readSessionUsage(makeFakeSessions(makeModeledSnapshot()))
  const strings = panelTestStrings()
  // 只给 p/sub 定价，p/sub2 无价且 default:null → 子合计未知
  const partialPrices = {
    prices: {
      default: null,
      'p/sub': { input: 100, cacheRead: 0.04, cacheWrite: 2, output: 8 },
    },
  }
  const dl = makeNode('dl')
  L.renderPanelRows(dl, { routes: [], usage: {}, hasAnyBucket: false }, partialPrices, strings, snapshot)
  const rows = panelRowsFromDl(dl)
  assert.equal(rows['花费'], '未知')
  assert.ok(!/¥0(\.0+)?/.test(rows['花费']), '未知费用不能显示为 ¥0: ' + rows['花费'])
  const costDd = dl.children[dl.children.findIndex((c) => c.tagName === 'DT' && c.textContent === '花费') + 1]
  const title = costDd.getAttribute('title') || ''
  assert.ok(title.includes('主会话 未知'), 'title=' + title)
  assert.ok(title.includes('有 1 个子会话缺少可用单价'), 'title=' + title)
  assert.ok(title.includes('sub-b（模型 p/sub2）缺少可用单价'), 'title=' + title)

  // 无子会话 + default:null：主会话无价 → 未知（旧实现会显示 ¥0.0000）
  const noSubs = L.readSessionUsage(makeFakeSessions({
    ids: ['main-1'],
    byId: {
      'main-1': {
        id: 'main-1', model: 'p/main', retainedBy: { mainView: 1 },
        projectionValues: { tokenUsage: usage({ input: 1000 }) },
      },
    },
  }))
  const dl2 = makeNode('dl')
  L.renderPanelRows(dl2, { routes: [], usage: {}, hasAnyBucket: false }, { prices: { default: null } }, strings, noSubs)
  const rows2 = panelRowsFromDl(dl2)
  assert.equal(rows2['花费'], '未知')
  assert.ok(!/¥0(\.0+)?/.test(rows2['花费']))
})

test('官方 session-stats 弹层：花费文本=主+子合计并带行内标注，title 拆分主/子费用与口径', () => {
  const load = loadClient()
  const L = load.logic
  const dl = makeDl(load.makeNode, 'data-session-stats-usage', [
    ['未缓存输入', '1,000 tok'],
  ])
  const { doc } = setupTurnDl(load, dl)
  const sessions = makeFakeSessions(makeModeledSnapshot())
  L.pricesState.status = 'ready'
  L.pricesState.prices = MODELED_PRICES
  const cleanups = []
  load.mod.apply({ sessions, effect(fn) { cleanups.push(fn()) } })
  const costDt = dl.children.find((c) => c.getAttribute('data-cost-tips-line') === '1' && c.tagName === 'DT')
  const costDd = dl.children.find((c) => c.getAttribute('data-cost-tips-line') === '1' && c.tagName === 'DD')
  assert.ok(costDt && costDd)
  assert.equal(costDt.textContent, '花费')
  assert.equal(costDd.textContent, '¥0.0125（含子 agent ¥0.0105）')
  assert.equal(costDd.getAttribute('title'),
    '未标明模型（按默认价格估算）；该模型未单独配置单价，按 default 回退价估算；'
    + '主会话 ¥0.0020；子 agent 合计 ¥0.0105（2 个子会话，600 tok）')
  // 子 agent 用量行保留
  const subDd = dl.children.find((c) => c.getAttribute('data-cost-tips-line') === 'subagent' && c.tagName === 'DD')
  assert.ok(subDd)
  assert.equal(subDd.textContent, '600 tok（2 个子会话）')
  void doc
  for (const fn of cleanups) if (typeof fn === 'function') fn()
})

test('官方 Turn 弹层：有子会话时花费包含子 agent 合计并带行内标注，title 含主/子费用；无子会话时保持原文本', () => {
  const load = loadClient()
  const L = load.logic
  const turnDl = makeDl(load.makeNode, 'data-turn-usage-details', TURN_ROWS)
  setupTurnDl(load, turnDl)
  const cleanups = []
  const sessions = makeFakeSessions(makeModeledSnapshot())
  L.pricesState.status = 'ready'
  L.pricesState.prices = MODELED_PRICES
  load.mod.apply({ sessions, effect(fn) { cleanups.push(fn()) } })
  const costDd = () => turnDl.children.find((c) => c.getAttribute('data-cost-tips-line') === '1' && c.tagName === 'DD')
  // 主 0.01453152 + 子 0.0105 = 0.02503152 → ¥0.0250（含子 agent ¥0.0105）
  assert.equal(costDd().textContent, '¥0.0250（含子 agent ¥0.0105）')
  assert.equal(costDd().getAttribute('title'),
    '主会话 ¥0.0145；子 agent 合计 ¥0.0105（2 个子会话，600 tok）')
  for (const fn of cleanups) if (typeof fn === 'function') fn()

  // 无子会话：仍是原来的「¥0.0145」，不附加行内标注与拆分 title
  const load2 = loadClient()
  const L2 = load2.logic
  const turnDl2 = makeDl(load2.makeNode, 'data-turn-usage-details', TURN_ROWS)
  setupTurnDl(load2, turnDl2)
  const cleanups2 = []
  const noSubs = makeFakeSessions({
    ids: ['main-1'],
    byId: {
      'main-1': {
        id: 'main-1', model: 'p/m', retainedBy: { mainView: 1 },
        projectionValues: { tokenUsage: usage({ input: 1000 }) },
      },
    },
  })
  L2.pricesState.status = 'ready'
  L2.pricesState.prices = MODELED_PRICES
  load2.mod.apply({ sessions: noSubs, effect(fn) { cleanups2.push(fn()) } })
  const costDd2 = turnDl2.children.find((c) => c.getAttribute('data-cost-tips-line') === '1' && c.tagName === 'DD')
  assert.equal(costDd2.textContent, '¥0.0145')
  assert.equal(costDd2.getAttribute('title'), null)
  for (const fn of cleanups2) if (typeof fn === 'function') fn()
})

test('会话面板：subagents 分栏活动列表底部补「子 agent 合计」行，title 含 token 总量与子会话数', () => {
  const load = loadClient()
  const L = load.logic
  const doc = load.doc
  const panel = setupPanel(load)
  L.pricesState.status = 'ready'
  L.pricesState.prices = MODELED_PRICES
  const cleanups = []
  load.mod.apply({ sessions: makeFakeSessions(makeModeledSnapshot()), effect(fn) { cleanups.push(fn()) } })

  const rows = panelTotalRows(panel.body)
  assert.equal(rows.length, 1, '应注入一行「子 agent 合计」')
  const parts = panelTotalParts(rows[0])
  assert.equal(parts.label, '子 agent 合计')
  // 子合计 100*100/1e6 + 500*1/1e6 = 0.01 + 0.0005 = 0.0105
  assert.equal(parts.value, '¥0.0105')
  assert.equal(parts.title, '子 agent 合计：2 个子会话，共 600 tok；费用 ¥0.0105')
  // 位于活动列表之后、同一分栏 body 内（折叠 body 时一起隐藏）
  assert.equal(rows[0].parentNode, panel.body)
  assert.equal(panel.state.activities.parentNode, panel.body)
  assert.ok(panel.body.children.indexOf(rows[0]) > panel.body.children.indexOf(panel.state.activities))
  assert.ok(!panel.header.children.includes(rows[0]), '不应放到分栏标题/其他区域')

  // 独立样式：随文档注入，卸载时移除
  const style = doc.getElementById('dsh-cost-tips-subagent-total-style')
  assert.ok(style, '应注入独立 style')
  assert.ok(style.textContent.includes('.dsh-cost-tips-subagent-total'))
  assert.ok(style.textContent.includes('display:flex'))
  assert.equal(rows[0].getAttribute('class'), 'dsh-cost-tips-subagent-total')

  // 幂等：重复扫描不新增行、不重复插样式
  const before = panel.body.children.length
  L.injectAll(doc)
  L.injectAll(doc)
  assert.equal(panelTotalRows(panel.body).length, 1)
  assert.equal(panel.body.children.length, before)
  assert.equal(doc.head.children.filter((c) => c.id === 'dsh-cost-tips-subagent-total-style').length, 1)

  // 模拟 React 重渲染：行被删 → 补回；活动列表被替换 → 行仍在新列表之后
  panel.body.removeChild(rows[0])
  assert.equal(panelTotalRows(panel.body).length, 0)
  L.injectAll(doc)
  assert.equal(panelTotalRows(panel.body).length, 1)
  const oldActivities = panel.state.activities
  panel.body.removeChild(oldActivities)
  const newActivities = load.makeNode('div', { 'data-session-panel-activities': 'subagents' })
  newActivities.appendChild(load.makeNode('div', { class: 'activity' }))
  panel.body.appendChild(newActivities)
  panel.state.activities = newActivities
  L.injectAll(doc)
  const afterRows = panelTotalRows(panel.body)
  assert.equal(afterRows.length, 1)
  assert.equal(afterRows[0].parentNode, panel.body)
  assert.ok(panel.body.children.indexOf(afterRows[0]) > panel.body.children.indexOf(newActivities))
  assert.equal(panelTotalParts(afterRows[0]).value, '¥0.0105')

  // 卸载：移除合计行与样式
  for (const fn of cleanups) if (typeof fn === 'function') fn()
  assert.equal(panelTotalRows(panel.body).length, 0, 'dispose 后应移除合计行')
  assert.equal(doc.getElementById('dsh-cost-tips-subagent-total-style'), null, 'dispose 后应移除独立样式')
})

test('会话面板：无子会话时不显示合计行；价格为加载中显示「计算中…」，价格未就绪不显示假 0', () => {
  // 无子会话
  const load = loadClient()
  const L = load.logic
  const panel = setupPanel(load)
  L.pricesState.status = 'ready'
  L.pricesState.prices = MODELED_PRICES
  const noSubs = makeFakeSessions({
    ids: ['main-1'],
    byId: {
      'main-1': {
        id: 'main-1', model: 'p/main', retainedBy: { mainView: 1 },
        projectionValues: { tokenUsage: usage({ input: 1000 }) },
      },
    },
  })
  const cleanups = []
  load.mod.apply({ sessions: noSubs, effect(fn) { cleanups.push(fn()) } })
  assert.equal(panelTotalRows(panel.body).length, 0, '无子会话时不应注入合计行')
  assert.equal(load.doc.getElementById('dsh-cost-tips-subagent-total-style'), null, '无子会话时无需注入样式')
  for (const fn of cleanups) if (typeof fn === 'function') fn()

  // 加载中 → 计算中…
  const load2 = loadClient()
  const L2 = load2.logic
  const panel2 = setupPanel(load2)
  L2.pricesState.status = 'loading'
  L2.pricesState.prices = null
  L2.pricesState.promise = new Promise(() => {})
  const cleanups2 = []
  load2.mod.apply({ sessions: makeFakeSessions(makeModeledSnapshot()), effect(fn) { cleanups2.push(fn()) } })
  let rows = panelTotalRows(panel2.body)
  assert.equal(rows.length, 1)
  assert.equal(panelTotalParts(rows[0]).value, '计算中…')
  assert.ok(panelTotalParts(rows[0]).title.includes('费用计算中…'))
  // 价格就绪后重扫恢复为真实金额
  L2.pricesState.status = 'ready'
  L2.pricesState.prices = MODELED_PRICES
  L2.injectAll(load2.doc)
  rows = panelTotalRows(panel2.body)
  assert.equal(panelTotalParts(rows[0]).value, '¥0.0105')

  // 价格解析失败/缺少子模型单价 → 未知，绝不显示 ¥0
  L2.pricesState.prices = { prices: { default: null } }
  L2.injectAll(load2.doc)
  rows = panelTotalRows(panel2.body)
  assert.equal(panelTotalParts(rows[0]).value, '未知')
  assert.ok(!/¥0(\.0+)?/.test(panelTotalParts(rows[0]).value))
  assert.ok(panelTotalParts(rows[0]).title.includes('费用未知'))
  for (const fn of cleanups2) if (typeof fn === 'function') fn()
})

test('modelSelection 回退（lastUsed）：byId 无 model 时按各自模型计价，面板/弹层金额正确且不再说模型未知', () => {
  const load = loadClient()
  const L = load.logic
  const sessions = makeFakeSessions(makeModelSelectionSnapshot())
  const snapshot = L.readSessionUsage(sessions)
  // byId 没有 model/provider，全部来自 modelSelection 投影（lastUsed 优先）
  assert.equal(snapshot.mainModel, 'main')
  assert.equal(snapshot.subagents[0].model, 'deepseek-v4.1-flash')
  assert.equal(snapshot.subagents[0].provider, 'codebuddy-native')
  assert.equal(snapshot.subagents[1].model, 'sub2')
  assert.equal(snapshot.subagents[1].provider, 'p')
  // 子 agent 合计：sub-a 1000*10/1e6=0.01；sub-b 2000*20/1e6=0.04 → 0.05（若按 default=2 会得 0.006）
  const summary = L.summarizeSubagentUsage(snapshot, MODEL_SELECTION_PRICES)
  assert.ok(Math.abs(summary.amount - 0.05) < 1e-9, 'amount=' + summary.amount)
  assert.equal(summary.hasUnknown, false)
  assert.ok(!summary.notes.join('；').includes('模型未知'), 'notes=' + summary.notes.join('；'))

  // 会话面板合计行
  const panel = setupPanel(load)
  L.pricesState.status = 'ready'
  L.pricesState.prices = MODEL_SELECTION_PRICES
  const cleanups = []
  load.mod.apply({ sessions, effect(fn) { cleanups.push(fn()) } })
  const rows = panelTotalRows(panel.body)
  assert.equal(rows.length, 1)
  assert.equal(panelTotalParts(rows[0]).value, '¥0.0500')
  assert.equal(panelTotalParts(rows[0]).title, '子 agent 合计：2 个子会话，共 3,000 tok；费用 ¥0.0500')
  assert.ok(!panelTotalParts(rows[0]).title.includes('未知'), '面板 title 不应再说模型未知: ' + panelTotalParts(rows[0]).title)
  for (const fn of cleanups) if (typeof fn === 'function') fn()

  // 官方 session-stats 弹层：子 agent 金额按各自模型，title 不再出现模型未知；
  // 子 agent 用量 dd 只显示数量文本。
  const load2 = loadClient()
  const L2 = load2.logic
  const dl = makeDl(load2.makeNode, 'data-session-stats-usage', [
    ['提供方 / 模型', 'p/main'],
    ['未缓存输入', '1,000 tok'],
  ])
  setupTurnDl(load2, dl)
  L2.pricesState.status = 'ready'
  L2.pricesState.prices = MODEL_SELECTION_PRICES
  const cleanups2 = []
  load2.mod.apply({ sessions: makeFakeSessions(makeModelSelectionSnapshot()), effect(fn) { cleanups2.push(fn()) } })
  const costDd = dl.children.find((c) => c.getAttribute('data-cost-tips-line') === '1' && c.tagName === 'DD')
  const costTitle = costDd.getAttribute('title')
  // 主 1000*3/1e6=0.003；子 0.05 → 合计 0.053
  assert.equal(costDd.textContent, '¥0.0530（含子 agent ¥0.0500）')
  assert.equal(costTitle, '主会话 ¥0.0030；子 agent 合计 ¥0.0500（2 个子会话，3,000 tok）')
  assert.ok(!costTitle.includes('未知') && !costTitle.includes('未标明模型'), 'title=' + costTitle)
  const subDd = dl.children.find((c) => c.getAttribute('data-cost-tips-line') === 'subagent' && c.tagName === 'DD')
  assert.equal(subDd.textContent, '3,000 tok（2 个子会话）')
  for (const fn of cleanups2) if (typeof fn === 'function') fn()
})

test('modelSelection 回退（next）：lastUsed 为空或只有 provider 无 model 时取 next 的 provider/model', () => {
  const { logic: L } = loadClient()
  const mainId = 'main-1'
  const snap = {
    ids: [mainId, 'sub-a', 'sub-b'],
    byId: {
      [mainId]: {
        id: mainId, retainedBy: { mainView: 1 },
        projectionValues: {
          tokenUsage: usage({ input: 1000 }),
          subagentCatalog: [
            { id: 'sub-a', mode: 'internal' },
            { id: 'sub-b', mode: 'internal' },
          ],
        },
      },
      'sub-a': {
        id: 'sub-a', parentId: mainId, origin: 'subagent',
        projectionValues: {
          tokenUsage: usage({ input: 100 }),
          modelSelection: {
            lastUsed: null,
            next: { provider: 'codebuddy-native', model: 'deepseek-v4.1-flash' },
          },
        },
      },
      'sub-b': {
        id: 'sub-b', parentId: mainId, origin: 'subagent',
        projectionValues: {
          tokenUsage: usage({ input: 2000 }),
          // lastUsed 只有 provider 没有 model → 不视为可用模型，继续用 next
          modelSelection: {
            lastUsed: { provider: 'p', model: '' },
            next: { provider: 'p', model: 'sub2' },
          },
        },
      },
    },
  }
  const snapshot = L.readSessionUsage(makeFakeSessions(snap))
  assert.equal(snapshot.subagents[0].model, 'deepseek-v4.1-flash')
  assert.equal(snapshot.subagents[0].provider, 'codebuddy-native')
  assert.equal(snapshot.subagents[1].model, 'sub2')
  assert.equal(snapshot.subagents[1].provider, 'p')
  const summary = L.summarizeSubagentUsage(snapshot, MODEL_SELECTION_PRICES)
  // 100*10/1e6 + 2000*20/1e6 = 0.001 + 0.04 = 0.041（按 default 会得 0.0042）
  assert.ok(Math.abs(summary.amount - 0.041) < 1e-9, 'amount=' + summary.amount)
  assert.equal(summary.hasUnknown, false)
  const content = L.subagentTotalContent(summary, MODEL_SELECTION_PRICES, 'zh-CN')
  assert.equal(content.value, '¥0.0410')
  assert.ok(!content.title.includes('模型未知'), 'title=' + content.title)
})

test('modelSelection 缺失（坏样本/回归）：子会话模型仍为空 → 回退 default 单价并标注模型未知', () => {
  const { logic: L } = loadClient()
  const mainId = 'main-1'
  const snap = {
    ids: [mainId, 'sub-a'],
    byId: {
      [mainId]: {
        id: mainId, retainedBy: { mainView: 1 },
        projectionValues: {
          tokenUsage: usage({ input: 1000 }),
          subagentCatalog: [{ id: 'sub-a', mode: 'internal' }],
        },
      },
      'sub-a': {
        id: 'sub-a', parentId: mainId, origin: 'subagent',
        projectionValues: { tokenUsage: usage({ input: 1000 }) },
      },
    },
  }
  const snapshot = L.readSessionUsage(makeFakeSessions(snap))
  assert.equal(snapshot.subagents[0].model, '')
  assert.equal(snapshot.subagents[0].provider, '')
  const summary = L.summarizeSubagentUsage(snapshot, MODEL_SELECTION_PRICES)
  // 无 modelSelection：按 default=2 → 1000*2/1e6=0.002；若误套用某模型（0.01/0.003）此断言失败
  assert.ok(Math.abs(summary.amount - 0.002) < 1e-9, 'amount=' + summary.amount)
  assert.notEqual(summary.amount, 0.01, '不能套用 codebuddy-native 模型单价')
  assert.notEqual(summary.amount, 0.003, '不能套用主会话模型单价')
  assert.equal(summary.hasUnknown, false)
  const notes = summary.notes.join('；')
  assert.ok(notes.includes('子会话模型未知（sub-a），按 default 回退价估算'), 'notes=' + notes)
  const content = L.subagentTotalContent(summary, MODEL_SELECTION_PRICES, 'zh-CN')
  assert.equal(content.value, '¥0.0020')
  assert.ok(content.title.includes('费用 ¥0.0020；子会话模型未知（sub-a），按 default 回退价估算'), 'title=' + content.title)
})

test('英文界面：有子会话时花费行与面板合计行使用英文文案，不混入中文标注', () => {
  const load = loadClient({ lang: 'en-US' })
  const L = load.logic
  const dl = makeDl(load.makeNode, 'data-turn-usage-details', [
    ['Uncached input', '1,000 tok'],
  ])
  const panel = setupPanel(load)
  const baseQuery = load.doc.querySelectorAll
  load.doc.querySelectorAll = (sel) => (sel.includes('data-turn-usage-details') ? [dl] : baseQuery(sel))
  L.pricesState.status = 'ready'
  L.pricesState.prices = MODELED_PRICES
  const cleanups = []
  load.mod.apply({ sessions: makeFakeSessions(makeModeledSnapshot()), effect(fn) { cleanups.push(fn()) } })
  const costDt = dl.children.find((c) => c.getAttribute('data-cost-tips-line') === '1' && c.tagName === 'DT')
  const costDd = dl.children.find((c) => c.getAttribute('data-cost-tips-line') === '1' && c.tagName === 'DD')
  assert.equal(costDt.textContent, 'Cost')
  assert.equal(costDd.textContent, '¥0.0125 (incl. subagents ¥0.0105)')
  const title = costDd.getAttribute('title')
  assert.ok(title.includes('Main ¥0.0020; subagent total ¥0.0105 (2 sub-sessions, 600 tok)'), 'title=' + title)
  assert.ok(!title.includes('主会话 ') && !title.includes('子 agent 合计'), '英文 title 的新增拆分段不应混入中文: ' + title)
  const subDtEn = dl.children.find((c) => c.getAttribute('data-cost-tips-line') === 'subagent' && c.tagName === 'DT')
  const subDdEn = dl.children.find((c) => c.getAttribute('data-cost-tips-line') === 'subagent' && c.tagName === 'DD')
  assert.equal(subDtEn.textContent, 'Subagent usage')
  assert.equal(subDdEn.textContent, '600 tok（2 subagent sessions）')
  assert.ok(!subDdEn.textContent.includes('Subagent usage'), 'dd 不应重复 label：' + subDdEn.textContent)
  const row = panelTotalRows(panel.body)[0]
  assert.equal(panelTotalParts(row).label, 'Subagent total')
  assert.equal(panelTotalParts(row).value, '¥0.0105')
  assert.ok(panelTotalParts(row).title.includes('2 sub-sessions, 600 tok'), 'panel title=' + panelTotalParts(row).title)
  assert.ok(!/[\u4e00-\u9fff]/.test(panelTotalParts(row).title), '英文面板合计行 title 不应混入中文: ' + panelTotalParts(row).title)
  for (const fn of cleanups) if (typeof fn === 'function') fn()
})
