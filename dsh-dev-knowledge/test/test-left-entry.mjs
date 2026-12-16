// 左侧入口「中枢苏达」的回归测试：入口注册、主面板会话选择、图标与空态。
//
// 这些决定没有一条能靠截图证明——但它们恰好是“点开左侧按钮却看到别的工作区知识库”这类
// 事故的来源。这里直接加载 client.js 的工厂，用假 ctx 走一遍 apply()，再对导出的纯逻辑
// 逐条断言。
//
// Run: node test/test-left-entry.mjs
import assert from 'node:assert/strict'

let spec
globalThis.window = { __ModuleLoader__: { load: (value) => { spec = value } } }
// createElement 保留 type 与 props，才能按元素类型断言图标与空态。
const React = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  Component: class {},
}
await import('../client.js')
const client = spec.factory(() => React)

// --- 入口注册 -----------------------------------------------------------------

const registered = []
const ctx = {
  remote: {},
  effect(fn) {
    const dispose = fn()
    return typeof dispose === 'function' ? dispose : () => {}
  },
  slots: {
    inject(name, fn) { return fn() },
    register(options, component) {
      registered.push({
        name: options && options.name,
        id: options && options.id,
        key: options && options.key,
        order: options && options.order,
        label: options && options.label,
        component,
      })
      return () => {}
    },
  },
}
client.apply(ctx)

const left = registered.filter((entry) => entry.name === 'sidebar.panellist')
const main = registered.filter((entry) => entry.name === 'main')
assert.equal(left.length, 1, 'apply() must register exactly one sidebar.panellist entry')
assert.equal(main.length, 1, 'apply() must register exactly one main panel')
assert.equal(left[0].id, 'zhongshu-suda', 'sidebar entry id')
assert.equal(typeof left[0].label === 'function' ? left[0].label() : left[0].label, '中枢苏达', 'sidebar label')
assert.equal(left[0].order, 30, 'sidebar order')
assert.equal(main[0].key, left[0].id, 'main key must equal the sidebar entry id')
assert.equal(typeof left[0].component, 'function', 'left icon is a component')
assert.equal(typeof main[0].component, 'function', 'main panel is a component')
assert.ok(!client.inject.includes('sidebarRightTabs'), 'the removed right-pane tab must not stay in inject')
for (const gone of ['sidebar.right.pane.tab', 'sidebar.right.pane.tab.title']) {
  assert.ok(!registered.some((entry) => entry.name === gone), `must not register ${gone}`)
}

// --- 图标 -----------------------------------------------------------------------

const icon = left[0].component
const small = icon({ size: 16, active: false })
const big = icon({ size: 18, active: true })
assert.equal(small.type, 'svg', 'icon renders an svg')
assert.equal(small.props.width, 16, 'icon honours the size the sidebar passes')
assert.equal(small.props.height, 16, 'icon honours the size the sidebar passes')
assert.equal(big.props.width, 18)
assert.equal(small.props.stroke, 'currentColor', 'icon inherits the theme text colour')
assert.equal(small.props['aria-hidden'], true, 'icon is decorative')

// --- pickMainSession ------------------------------------------------------------

const pick = client.__logic.pickMainSession
const state = {
  ids: ['subagent', 'blankish', 'main', 'later'],
  byId: {
    subagent: { id: 'subagent', retainedBy: { mainView: 0, subagent: 2 } },
    blankish: { id: 'blankish', retainedBy: {} },
    main: { id: 'main', retainedBy: { mainView: 1 } },
    later: { id: 'later', retainedBy: { mainView: 2 } },
  },
}
assert.equal(pick(state), 'main', 'first main-retained row in ids order wins')
assert.equal(pick({ ids: ['x'], byId: { x: { id: 'x', retainedBy: { mainView: 0 } } } }), null,
  'a session not retained by mainView is never selected')
assert.equal(pick({ ids: [], byId: {} }), null, 'no sessions means no session, not a fallback')
assert.equal(pick({ ids: [], byId: {} }), null, 'empty list is stable')
assert.equal(pick(null), null)
assert.equal(pick(undefined), null)
assert.equal(pick({ ids: ['a'], byId: { a: { retainedBy: { mainView: 1 } } } }), 'a',
  'a row without its own id still resolves through the ids order')
assert.equal(pick({ ids: [], byId: { a: { id: 'a', retainedBy: { mainView: 1 } } } }), 'a',
  'byId covers snapshots whose ids array is not populated')
assert.equal(pick({ ids: ['a'], byId: { a: { id: 'a', retainedBy: { mainView: -1 } } } }), null,
  'negative retention counts are not a main view')

// --- MainPanel：有会话才挂 Body，否则空态 -----------------------------------------

const { MainPanel, NoSession } = client.__logic
const empty = MainPanel({ useSessions: (selector) => selector({ ids: [], byId: {} }) })
assert.equal(empty.type, NoSession, 'no current Session renders the empty state')
const live = MainPanel({
  useSessions: (selector) => selector({ ids: ['main'], byId: { main: { id: 'main', retainedBy: { mainView: 1 } } } }),
})
assert.notEqual(live.type, NoSession, 'with a current Session the panel renders the iframe, not the empty state')
const wrap = live.type === 'iframe' ? live : (live.children || []).find((child) => child && child.type === 'iframe') || (Array.isArray(live.props && live.props.children) ? live.props.children.find((child) => child && child.type === 'iframe') : null)
assert.ok(wrap, 'with a current Session the panel renders the demo iframe')
assert.equal(wrap.props.src, '/dsh-dev-knowledge/panel?session=main', 'the iframe points at the host panel route for the resolved Session')

// 没有 useSessions（宿主尚未注入）时也不抛错，走空态。
assert.equal(MainPanel({}).type, NoSession, 'missing useSessions degrades to the empty state')

console.log('left entry: registration id/key/label/order, icon size, Session selection, empty vs live panel passed')
