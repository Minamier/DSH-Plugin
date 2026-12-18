/**
 * DSH 0.3.0-rc.2 兼容回归测试。
 *
 * 覆盖本次 0.3 适配点（宿主 / 客户端各自的失败模式）：
 *   - 宿主：RPC 延迟注册（ctx.inject(['connection','webServer'])）、缺少 webServer 时的告警降级；
 *   - token-guard：优先 agentPresets.serviceFor(agent,'compaction')，保留 agent.ctx 回退，
 *     有 agentPresets 时 apply 阶段不误报警告；
 *   - 客户端：inject 仅声明 slots、slots.inject / register 调用、connection 惰性读取与降级；
 *   - 客户端：0.3 DOM 结构 [data-activity-item] / [data-activity-row] + statusOfNode + MutationObserver；
 *   - 客户端：标准 props.useSessions 解析 subagentCatalog mode、openSession(address) 形状；
 *   - 客户端：行内隐藏/恢复、区块「已隐藏 N」恢复入口。
 *
 * 另含坏样本（negative control）用例：故意把旧版行为注入测试，确认断言真的会失败。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { apply, inject } from '../index.js'
import { makeWorld, makeTmp } from './helpers.mjs'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const CLIENT_JS = path.join(ROOT, 'client.js')
const HIDDEN_ATTR = 'data-dsh-dw-hidden'
const STYLE_ID = 'dsh-dev-workflow-subagent-hide-style'

/* --------------------------------- 通用工具 --------------------------------- */

async function flush() {
  for (let i = 0; i < 5; i += 1) await Promise.resolve()
  await new Promise((resolve) => setImmediate(resolve))
}

function overrideServices(world, overrides) {
  const original = world.ctx.get.bind(world.ctx)
  world.ctx.get = (name) => {
    if (Object.prototype.hasOwnProperty.call(overrides, name)) return overrides[name]
    return original(name)
  }
  return original
}

function assistantMessageEvent(inputTokens, outputTokens) {
  return {
    type: 'assistant/message',
    seq: 1,
    time: 0,
    data: {
      turn: 1,
      step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
      stream: [],
      usage: { inputTokens, outputTokens },
    },
  }
}

function feed(world, session, usages) {
  for (const [inputTokens, outputTokens] of usages) {
    world.emit('session/event', session, assistantMessageEvent(inputTokens, outputTokens))
  }
}

function makeConnection(channels, options = {}) {
  return {
    rpc: {
      handle(channel, handler) {
        if (options.throwOnRegister) throw new Error(options.throwOnRegister)
        channels.push({ channel, handler })
        return async () => {}
      },
    },
  }
}

function hideConfig(stateDir) {
  return { stateDir, subagentHide: { enabled: true, stateDir, file: 'subagent-hide.json' } }
}

/* ------------------------------ 客户端加载与桩 ------------------------------ */

function createReact() {
  return {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children }
    },
    useState(initial) {
      return [typeof initial === 'function' ? initial() : initial, () => {}]
    },
    useEffect(fn) {
      return fn()
    },
    useSyncExternalStore(_subscribe, getSnapshot) {
      return getSnapshot()
    },
  }
}

function loadClientModule(options = {}) {
  const sandbox = { console, ...(options.globals || {}) }
  const win = {
    __ModuleLoader__: {
      load(entry) {
        sandbox.__entry = entry
      },
    },
    ...(options.window || {}),
  }
  sandbox.window = win
  sandbox.globalThis = sandbox
  const code = options.source || fs.readFileSync(CLIENT_JS, 'utf8')
  vm.runInNewContext(code, sandbox, { filename: options.filename || 'client.js', timeout: 2000 })
  const entry = sandbox.__entry
  assert.ok(entry, 'client.js 未调用 window.__ModuleLoader__.load')
  assert.equal(entry.id, 'dsh-dev-workflow')
  const react = options.react || createReact()
  const mod = entry.factory((name) => {
    if (name === 'react') return react
    return {}
  })
  return { entry, mod, logic: mod.__logic, react }
}

function memoryStorage() {
  const backing = new Map()
  return {
    backing,
    storage: {
      getItem: (key) => (backing.has(key) ? backing.get(key) : null),
      setItem: (key, value) => backing.set(key, String(value)),
      removeItem: (key) => backing.delete(key),
    },
  }
}

function makeClientCtx(options = {}) {
  const record = { injected: [], slots: [], effects: [], gets: [] }
  const ctx = {
    get(name) {
      record.gets.push(name)
      if (options.get) return options.get(name)
      return undefined
    },
    effect(fn, label) {
      const result = fn()
      record.effects.push({ label, result })
      return () => {
        if (typeof result === 'function') result()
      }
    },
    slots: {
      inject(name, callback) {
        record.injected.push({ name, callback })
        const disposer = callback()
        return () => {
          if (typeof disposer === 'function') disposer()
        }
      },
      register(options_, component) {
        record.slots.push({ options: options_, component })
        return () => {}
      },
    },
  }
  return { ctx, record }
}

/* -------------------------------- 宿主：inject ------------------------------- */

test('compat 0.3: index.js 不声明 compaction/connection 注入，保持原有 4 个 inject', () => {
  assert.deepEqual(inject, ['tools', 'systemPrompt', 'subagents', 'agentTeams'])
  assert.ok(!inject.includes('compaction'), '不得声明 compaction（host 平面没有该 provider）')
  assert.ok(!inject.includes('connection') && !inject.includes('webServer'))
})

test('compat 0.3: 宿主 apply 通过 ctx.inject([connection, webServer]) 延迟注册 RPC', async (t) => {
  const world = makeWorld(t)
  const stateDir = makeTmp(t, 'dsh-compat-rpc-')
  const channels = []
  const injectCalls = []
  world.ctx.inject = (names, callback) => {
    injectCalls.push({ names, callback })
  }
  overrideServices(world, { connection: makeConnection(channels) })

  apply(world.ctx, hideConfig(stateDir))

  // 0.3 要求 RPC owner 已注入 webServer：apply 阶段不得同步注册
  assert.equal(injectCalls.length, 1, '应只调用一次 ctx.inject')
  assert.deepEqual([...injectCalls[0].names], ['connection', 'webServer'])
  assert.equal(channels.length, 0, 'webServer 未就绪前不得注册 RPC channel')
  assert.equal(world.listeners.length, 6)

  // 回调收到就绪的 ctx 后才注册
  const readyCtx = {
    get(name) {
      if (name === 'connection') return makeConnection(channels)
      return undefined
    },
    logger: () => ({ warn() {}, info() {} }),
  }
  injectCalls[0].callback(readyCtx)
  assert.equal(channels.length, 1)
  assert.equal(channels[0].channel, '/dsh-dev-workflow')
  assert.equal(typeof channels[0].handler, 'function')
  const listed = await channels[0].handler('list', { parentId: 'root1' })
  assert.deepEqual(listed, { ok: true, value: { parentId: 'root1', hidden: [] } })
})

test('compat 0.3: 缺少 webServer 导致 RPC 注册抛错时仅告警不中断 apply', (t) => {
  const world = makeWorld(t)
  const stateDir = makeTmp(t, 'dsh-compat-rpc-fail-')
  const channels = []
  const injectCalls = []
  world.ctx.inject = (names, callback) => {
    injectCalls.push({ names, callback })
  }
  overrideServices(world, { connection: makeConnection(channels, { throwOnRegister: 'connection: RPC channels require a WebServer' }) })

  assert.doesNotThrow(() => apply(world.ctx, hideConfig(stateDir)))
  assert.equal(injectCalls.length, 1)
  const readyCtx = {
    get(name) {
      if (name === 'connection') {
        return makeConnection(channels, { throwOnRegister: 'connection: RPC channels require a WebServer' })
      }
      return undefined
    },
    logger: (scope) => ({
      warn(message) {
        world.logs.push(`[${scope}] ${message}`)
      },
      info() {},
    }),
  }
  assert.doesNotThrow(() => injectCalls[0].callback(readyCtx))
  assert.equal(channels.length, 0)
  assert.ok(
    world.logs.some((line) => /subagent-hide RPC 注册失败.*WebServer/.test(line)),
    `应记录 RPC 注册失败告警，实际日志：${JSON.stringify(world.logs)}`,
  )
})

/* --------------------------- token-guard：preset 解析 -------------------------- */

function makePresetCompaction(calls, result = { compactionId: 'cmp-preset', summary: 'preset ok', shadowedTokenCount: 2000000 }) {
  return {
    async compactIfNeeded(agent, trigger, signal) {
      calls.push({ method: 'compactIfNeeded', agent, trigger, signal })
      return result
    },
    async compactNow(agent, signal) {
      calls.push({ method: 'compactNow', agent, signal })
      return result
    },
  }
}

test('compat 0.3: token-guard 优先通过 agentPresets.serviceFor(agent, compaction) 解析', async (t) => {
  const world = makeWorld(t)
  const stateDir = makeTmp(t, 'dsh-compat-preset-')
  const calls = []
  const serviceForArgs = []
  const presets = {
    serviceFor(agent, key) {
      serviceForArgs.push({ agent, key })
      return makePresetCompaction(calls)
    },
  }
  overrideServices(world, { compaction: undefined, agentPresets: presets })

  apply(world.ctx, { stateDir, tokenGuard: { enabled: true } })
  // host 平面没有 compaction，但 agentPresets 可用：apply 阶段不应误报警告
  assert.equal(
    world.logs.filter((line) => /未找到 compaction 服务/.test(line)).length,
    0,
    `有 agentPresets 时不应误报缺 compaction：${JSON.stringify(world.logs)}`,
  )

  world.emit('subagent/start', { id: 'sub1', runId: 'run-sub1', parentSessionId: 'root1', provider: 'spawn', agent: world.sub })
  feed(world, world.sub, [
    [1200000, 0],
    [2000000, 0],
  ])
  await flush()

  assert.equal(calls.length, 1, '窗口快照增长到 2M 应触发一次 preset compaction')
  assert.equal(calls[0].method, 'compactIfNeeded')
  // 传给 compaction 的 agent 是带 session/options/runMaintenance 的合并上下文（不是原对象引用）
  assert.equal(calls[0].agent.id, world.sub.id)
  assert.equal(calls[0].agent.session, world.sub.session)
  assert.equal(calls[0].agent.options, world.sub.options)
  assert.equal(typeof calls[0].agent.runMaintenance, 'function')
  assert.equal(calls[0].trigger, 'pressure')
  assert.equal(typeof calls[0].signal?.aborted, 'boolean')
  assert.equal(serviceForArgs.at(-1).key, 'compaction')
  assert.equal(serviceForArgs.at(-1).agent.id, world.sub.id)
  assert.equal(serviceForArgs.at(-1).agent.session, world.sub.session)
  // host 平面的旧 stub 不应被调用
  assert.equal(world.compaction.calls.length, 0)
})

test('compat 0.3: serviceFor 无结果时回退 agent.ctx（host compaction 仍缺席）', async (t) => {
  const world = makeWorld(t)
  const stateDir = makeTmp(t, 'dsh-compat-agentctx-')
  const scopedCalls = []
  const scopedCompaction = makePresetCompaction(scopedCalls)
  world.sub.ctx = {
    get(name) {
      return name === 'compaction' ? scopedCompaction : undefined
    },
  }
  const presets = { serviceFor: () => undefined }
  overrideServices(world, { compaction: undefined, agentPresets: presets })

  apply(world.ctx, { stateDir, tokenGuard: { enabled: true } })
  world.emit('subagent/start', { id: 'sub1', runId: 'run-sub1', parentSessionId: 'root1', provider: 'spawn', agent: world.sub })
  feed(world, world.sub, [
    [1200000, 0],
    [2000000, 0],
  ])
  await flush()

  assert.equal(scopedCalls.length, 1, 'serviceFor 返回空时应回退到 agent.ctx 的 compaction')
  assert.equal(scopedCalls[0].agent.id, world.sub.id)
  assert.equal(scopedCalls[0].agent.session, world.sub.session)
  assert.equal(world.compaction.calls.length, 0)
})

test('compat 0.3: serviceFor 抛错时静默回退 agent.ctx，不破坏事件处理', async (t) => {
  const world = makeWorld(t)
  const stateDir = makeTmp(t, 'dsh-compat-servicefor-throw-')
  const scopedCalls = []
  world.sub.ctx = {
    get(name) {
      return name === 'compaction' ? makePresetCompaction(scopedCalls) : undefined
    },
  }
  const presets = {
    serviceFor() {
      throw new Error('preset realm not ready')
    },
  }
  overrideServices(world, { compaction: undefined, agentPresets: presets })

  assert.doesNotThrow(() => apply(world.ctx, { stateDir, tokenGuard: { enabled: true } }))
  world.emit('subagent/start', { id: 'sub1', runId: 'run-sub1', parentSessionId: 'root1', provider: 'spawn', agent: world.sub })
  feed(world, world.sub, [
    [1200000, 0],
    [2000000, 0],
  ])
  await flush()
  assert.equal(scopedCalls.length, 1)
  assert.equal(world.logs.filter((line) => /preset realm not ready/.test(line)).length, 0, 'serviceFor 抛错不应泄漏为事件告警')
})

test('坏样本：无 agentPresets 且 host 无 compaction 时必须告警且 3M 仍 interrupt 终止', async (t) => {
  const world = makeWorld(t)
  const stateDir = makeTmp(t, 'dsh-compat-bad-guard-')
  overrideServices(world, { compaction: undefined })
  apply(world.ctx, { stateDir, tokenGuard: { enabled: true } })

  assert.ok(
    world.logs.some((line) => /未找到 compaction 服务/.test(line)),
    `缺少 preset 时 apply 应告警，实际日志：${JSON.stringify(world.logs)}`,
  )
  world.emit('subagent/start', { id: 'sub1', runId: 'run-sub1', parentSessionId: 'root1', provider: 'spawn', agent: world.sub })
  feed(world, world.sub, [
    [1200000, 0],
    [2000000, 0],
  ])
  await flush()
  assert.equal(world.compaction.calls.length, 0)
  // 窗口快照增长到 3M 才触发 interrupt（窗口口径取快照最大值而非增量累加）
  feed(world, world.sub, [[3000000, 0]])
  await flush()
  assert.equal(world.interrupts.length, 1, 'compaction 不可用时 3M 必须 interrupt 终止（不得被跳过）')
  assert.equal(world.interrupts[0].targetSessionId, 'sub1')
  assert.equal(world.interrupts[0].authority.kind, 'ancestor')
  assert.equal(world.interrupts[0].authority.agent, world.root)
  assert.ok(world.logs.some((line) => /compaction 服务不可用，直接 interrupt 终止/.test(line)))
})

/* ------------------------------ 客户端：slots 注入 ----------------------------- */

test('compat 0.3: 客户端 factory 只 inject slots，apply 通过 slots.inject/register 注册五处扩展', () => {
  const { mod } = loadClientModule()
  assert.deepEqual([...mod.inject], ['slots'], '0.3 只有 slots 是声明注入；connection/uiWorkspace 走 ctx.get 可选读取')
  const { ctx, record } = makeClientCtx()
  mod.apply(ctx)

  assert.deepEqual(
    record.injected.map((item) => item.name),
    [
      'conversation.session.panel.activity.item.actions',
      'conversation.session.panel.section.actions',
      'conversation.session.header.utilities',
      'conversation.session.panel.section',
      'conversation.session.panel.section.actions',
    ],
  )
  assert.equal(record.slots.length, 5)
  const [row, section, driver, metricsSection, metricsActions] = record.slots
  assert.equal(row.options.key, 'subagents')
  assert.equal(row.options.priority, -10, '需遮蔽内置同 key 箭头')
  assert.equal(typeof row.component, 'function')
  assert.equal(section.options.key, 'subagents')
  assert.equal(section.options.name, 'conversation.session.panel.section.actions')
  assert.equal(driver.options.id, 'dsh-dev-workflow-hide-driver')
  assert.equal(driver.options.order, 100)
  assert.equal(typeof driver.options.inject, 'function')
  assert.deepEqual(Object.keys(driver.options.inject()).sort(), ['domHider', 'hideStore'])
  // 任务合理率区块：公开 slot conversation.session.panel.section，id/order/label 固定
  assert.equal(metricsSection.options.name, 'conversation.session.panel.section')
  assert.equal(metricsSection.options.id, 'dsh-dev-workflow-metrics')
  assert.equal(metricsSection.options.order, 150)
  assert.equal(metricsSection.options.label, '任务合理率')
  assert.equal(typeof metricsSection.component, 'function')
  // 同 id 的紧凑数值 actions（keyed slot 用 key=dsh-dev-workflow-metrics）
  assert.equal(metricsActions.options.name, 'conversation.session.panel.section.actions')
  assert.equal(metricsActions.options.key, 'dsh-dev-workflow-metrics')
  assert.equal(typeof metricsActions.component, 'function')
  assert.equal(record.effects.length, 6)
  assert.match(record.effects[3].label, /cleanup/)
  assert.equal(typeof record.effects[3].result, 'function')
  assert.match(record.effects[4].label, /metrics section/)
  assert.match(record.effects[5].label, /metrics section actions/)
  // apply 阶段不得同步读取 connection（惰性 getter；真实宿主中可能稍后才就绪）
  assert.equal(record.gets.filter((name) => name === 'connection').length, 0, `apply 期间不应读取 connection：${JSON.stringify(record.gets)}`)
})

test('compat 0.3: apply 期间 connection getter 抛错也不影响注册，渲染时降级', () => {
  const { mod } = loadClientModule()
  const memory = memoryStorage()
  const { ctx, record } = makeClientCtx({
    get(name) {
      if (name === 'connection') throw new Error('cannot get property "connection" without inject')
      return undefined
    },
  })
  assert.doesNotThrow(() => mod.apply(ctx))
  assert.equal(record.slots.length, 5)
  const RowActions = record.slots[0].component
  const injected = record.slots[0].options.inject()
  const node = RowActions({ itemId: 'c1', status: 'done', sessionId: 'root1', useSessions: undefined })
  assert.equal(node.props['data-dsh-dw-subagent-hide'], 'hide')
  assert.ok(record.gets.includes('connection'), '渲染 refresh 时才读取 connection')
  assert.equal(injected.hideStore.snapshot('root1').size, 0)
  // 无 window.localStorage 的沙箱内 fallback 不可用也不应抛错
  assert.equal(memory.storage.getItem('missing'), null)
})

/* ---------------------------- 客户端：惰性 connection ---------------------------- */

test('compat 0.3: hideStore 惰性读取 connection，未就绪/抛错/无 rpc 时降级 localStorage', async () => {
  const { logic } = loadClientModule()
  const memory = memoryStorage()
  const fallback = logic.createLocalHiddenStorage({ localStorage: memory.storage })
  let reads = 0
  let connection
  const store = logic.createHideStore(() => {
    reads += 1
    if (reads === 1) throw new Error('connection not ready')
    return connection
  }, fallback)

  assert.equal(reads, 0, '构造 store 时不应读取 connection')
  assert.equal(store.snapshot('root1').size, 0)

  // 第一次：getter 抛错 → 本地降级，返回 false
  assert.equal(await store.hide('root1', 'c1'), false)
  assert.equal(reads, 1)
  assert.equal(store.snapshot('root1').has('c1'), true)
  assert.equal(JSON.stringify(fallback.read('root1')), JSON.stringify(['c1']))

  // 第二次：connection 就绪 → RPC 覆盖本地
  const rpcCalls = []
  connection = {
    rpc: {
      async call(channel, endpoint, payload) {
        rpcCalls.push({ channel, endpoint, payload })
        if (endpoint === 'subagent-hide/list') return { ok: true, value: { parentId: payload.parentId, hidden: ['c1', 'c2'] } }
        return { ok: true, value: { parentId: payload.parentId, hidden: [payload.childId] } }
      },
    },
  }
  const refreshed = await store.refresh('root1')
  assert.equal(reads, 2)
  assert.deepEqual([...refreshed].sort(), ['c1', 'c2'])
  assert.equal(rpcCalls[0].channel, '/dsh-dev-workflow')
  assert.equal(rpcCalls[0].endpoint, 'subagent-hide/list')
  assert.equal(rpcCalls[0].payload.parentId, 'root1')
  assert.equal(JSON.stringify(fallback.read('root1').sort()), JSON.stringify(['c1', 'c2']))

  // 第三次：RPC 同步抛错 → 仍返回 false 且不抛出
  connection = {
    rpc: {
      call() {
        throw new Error('rpc channel closed')
      },
    },
  }
  assert.equal(await store.hide('root1', 'c3'), false)
  assert.equal(store.snapshot('root1').has('c3'), true)

  // 第四次：connection 无 rpc → 静默降级
  connection = {}
  assert.equal(await store.unhide('root1', 'c3'), false)
  assert.equal(store.snapshot('root1').has('c3'), false)
})

/* ------------------------- 客户端：subagentCatalog mode ------------------------ */

test('compat 0.3: subagentModeFromSessions 跨会话解析 catalog mode 并过滤 external/非法值', () => {
  const { logic } = loadClientModule()
  const sessions = {
    projectionsBySession: {
      root2: { values: { subagentCatalog: [{ id: 'c1', mode: 'continuable' }] } },
      root1: {
        values: {
          subagentCatalog: [
            { id: 'c2', mode: 'one-shot' },
            { id: 'c3', mode: 'unknown' },
            { id: 'c4', mode: 'external' },
            { id: 'c5', mode: 'mystery' },
            { id: 'c6' },
          ],
        },
      },
    },
  }
  assert.equal(logic.subagentModeFromSessions('c1', sessions), 'continuable')
  assert.equal(logic.subagentModeFromSessions('c2', sessions), 'one-shot')
  assert.equal(logic.subagentModeFromSessions('c3', sessions), 'unknown')
  assert.equal(logic.subagentModeFromSessions('c4', sessions), undefined, 'external 无本地会话')
  assert.equal(logic.subagentModeFromSessions('c5', sessions), undefined)
  assert.equal(logic.subagentModeFromSessions('missing', sessions), undefined)
  assert.equal(logic.subagentModeFromSessions('c1', undefined), undefined)
  assert.equal(logic.subagentModeFromSessions('c1', { projectionsBySession: { root1: { values: {} } } }), undefined)
})

test('compat 0.3: RowActions 通过 props.useSessions 取 mode 并调用 uiWorkspace.openSession(address)', () => {
  const { logic } = loadClientModule()
  const sessions = {
    projectionsBySession: {
      root1: {
        values: {
          subagentCatalog: [
            { id: 'c1', mode: 'continuable' },
            { id: 'c2', mode: 'external' },
            { id: 'c3', mode: 'unknown' },
          ],
        },
      },
    },
  }
  const opened = []
  let dismissed = 0
  const memory = memoryStorage()
  const store = logic.createHideStore(() => undefined, logic.createLocalHiddenStorage({ localStorage: memory.storage }))
  const ctx = {
    get(name) {
      if (name === 'uiWorkspace') {
        return {
          openSession(address) {
            opened.push(address)
          },
        }
      }
      return undefined
    },
  }
  const icons = logic.createIcons(createReact())
  const RowActions = logic.createRowActions(createReact(), store, icons, ctx)
  const click = () => ({ stopPropagation() {}, preventDefault() {} })

  const renderOpen = (itemId) =>
    RowActions({ itemId, status: 'running', sessionId: 'root1', useSessions: (selector) => selector(sessions), dismissOverlay: () => (dismissed += 1) })

  let node = renderOpen('c1')
  assert.equal(node.type, 'button')
  assert.equal(node.props['data-dsh-dw-subagent-open'], '')
  node.props.onClick(click())
  assert.equal(JSON.stringify(opened.at(-1)), JSON.stringify({ parentSessionId: 'root1', childSessionId: 'c1', mode: 'continuable' }))
  assert.equal(dismissed, 1)

  node = renderOpen('c2')
  node.props.onClick(click())
  assert.equal(JSON.stringify(opened.at(-1)), JSON.stringify({ parentSessionId: 'root1', childSessionId: 'c2', mode: 'one-shot' }))

  node = renderOpen('c3')
  node.props.onClick(click())
  assert.equal(JSON.stringify(opened.at(-1)), JSON.stringify({ parentSessionId: 'root1', childSessionId: 'c3', mode: 'unknown' }))

  // 没有 useSessions（旧宿主/缺省）也不抛错，回退 one-shot
  const legacy = RowActions({ itemId: 'c2', status: 'waiting', sessionId: 'root1', dismissOverlay: () => {} })
  legacy.props.onClick(click())
  assert.equal(JSON.stringify(opened.at(-1)), JSON.stringify({ parentSessionId: 'root1', childSessionId: 'c2', mode: 'one-shot' }))
  assert.equal(logic.subagentChildAddress('root1', 'c1', 'bogus').mode, 'one-shot')
  assert.equal(logic.subagentChildAddress('bad/id', 'c1', 'one-shot'), null)
})

/* ----------------------------- 客户端：隐藏/恢复 UI ---------------------------- */

test('compat 0.3: 已结束行（done/failed/canceled/inactive）隐藏与撤销、运行态（attention/waiting）不隐藏', () => {
  const { logic, react } = loadClientModule()
  const memory = memoryStorage()
  const store = logic.createHideStore(() => undefined, logic.createLocalHiddenStorage({ localStorage: memory.storage }))
  const icons = logic.createIcons(react)
  const ctx = { get: () => undefined }
  const RowActions = logic.createRowActions(react, store, icons, ctx)
  const click = () => ({ stopPropagation() {}, preventDefault() {} })

  const render = (itemId, status) => RowActions({ itemId, status, sessionId: 'root1', useSessions: () => undefined })

  // 已结束：眼睛（隐藏）按钮
  let node = render('c1', 'done')
  assert.equal(node.props['data-dsh-dw-subagent-hide'], 'hide')
  assert.equal(node.children[0].children[0].props.d, icons.eyeOff().children[0].props.d)
  node.props.onClick(click())
  assert.equal(store.snapshot('root1').has('c1'), true)
  assert.equal(memory.backing.get('dsh-dev-workflow:subagent-hide:root1'), JSON.stringify(['c1']))

  // 已隐藏：撤销按钮 + eye 图标
  node = render('c1', 'done')
  assert.equal(node.props['data-dsh-dw-subagent-hide'], 'undo')
  assert.equal(node.children[0].children[0].props.d, icons.eye().children[0].props.d)
  node.props.onClick(click())
  assert.equal(store.snapshot('root1').has('c1'), false)

  // 0.3 新状态 attention / waiting 属于运行态：即使 id 在隐藏集合里也只能渲染「打开」而不是隐藏
  for (const status of ['attention', 'waiting', 'running', 'starting', 'pending']) {
    store.hide('root1', `run-${status}`)
    node = render(`run-${status}`, status)
    assert.equal(node.props['data-dsh-dw-subagent-open'], '', `${status} 应为运行态打开按钮`)
    assert.equal(node.props['data-dsh-dw-subagent-hide'], undefined)
  }
  // 其余已结束状态均可隐藏
  for (const status of ['done', 'failed', 'canceled', 'inactive']) {
    store.hide('root1', `end-${status}`)
    node = render(`end-${status}`, status)
    assert.equal(node.props['data-dsh-dw-subagent-hide'], 'undo', `${status} 应可隐藏`)
  }
  // 非法 id / 空 sessionId 点击不写入
  store.hide('root1', 'bad/id')
  assert.equal(store.snapshot('root1').has('bad/id'), false)
  const versionBefore = store.version()
  const orphan = RowActions({ itemId: 'c-orphan', status: 'done', sessionId: undefined, useSessions: undefined })
  assert.equal(orphan.props['data-dsh-dw-subagent-hide'], 'hide')
  orphan.props.onClick(click())
  assert.equal(store.version(), versionBefore, 'sessionId 缺失时点击不得写入隐藏集合')
})

test('compat 0.3: 区块标题「已隐藏 N」入口展示与点击全部恢复', () => {
  const { logic, react } = loadClientModule()
  const memory = memoryStorage()
  const store = logic.createHideStore(() => undefined, logic.createLocalHiddenStorage({ localStorage: memory.storage }))
  const SectionActions = logic.createSectionActions(react, store)
  const click = () => ({ stopPropagation() {}, preventDefault() {} })

  let node = SectionActions({ sessionId: 'root1' })
  assert.equal(node.type, 'span')
  assert.equal(node.props['data-dsh-dw-subagent-hidden-count'], '0')
  assert.equal(node.props.style.display, 'none')

  store.hide('root1', 'c1')
  store.hide('root1', 'c2')
  node = SectionActions({ sessionId: 'root1' })
  assert.equal(node.type, 'button')
  assert.equal(node.props['data-dsh-dw-subagent-show-all'], '')
  assert.match(node.props.title, /恢复已隐藏的子智能体（2）/)
  assert.ok(node.children.includes('已隐藏 2'), `按钮文案应为「已隐藏 2」：${JSON.stringify(node.children)}`)

  node.props.onClick(click())
  assert.equal(store.snapshot('root1').size, 0)
  node = SectionActions({ sessionId: 'root1' })
  assert.equal(node.type, 'span')
})

/* ------------------------------ 客户端：0.3 DOM 隐藏 ----------------------------- */

function parseSelectorPart(part) {
  const match = /^(\w+)?\[([\w-]+)\]$/.exec(part.trim())
  if (!match) return null
  return { tag: match[1] ? match[1].toLowerCase() : null, attr: match[2] }
}

function matchesSelector(node, selector) {
  for (const part of selector.split(',')) {
    const parsed = parseSelectorPart(part)
    if (!parsed) continue
    if ((!parsed.tag || node.tag === parsed.tag) && node.hasAttribute(parsed.attr)) return true
  }
  return false
}

class FakeNode {
  constructor(tag) {
    this.tag = String(tag).toLowerCase()
    this.attrs = new Map()
    this.children = []
    this.parentNode = null
    this.textContent = ''
    this.id = ''
  }
  getAttribute(name) {
    return this.attrs.has(name) ? this.attrs.get(name) : null
  }
  hasAttribute(name) {
    return this.attrs.has(name)
  }
  setAttribute(name, value) {
    this.attrs.set(name, String(value))
    if (name === 'id') this.id = String(value)
  }
  removeAttribute(name) {
    this.attrs.delete(name)
  }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child)
    this.children.push(child)
    child.parentNode = this
    return child
  }
  removeChild(child) {
    const index = this.children.indexOf(child)
    if (index !== -1) this.children.splice(index, 1)
    child.parentNode = null
    return child
  }
  descendants() {
    const out = []
    for (const child of this.children) {
      out.push(child)
      out.push(...child.descendants())
    }
    return out
  }
  querySelector(selector) {
    return this.descendants().find((node) => matchesSelector(node, selector)) || null
  }
}

class FakeDocument {
  constructor() {
    this.documentElement = new FakeNode('html')
    this.head = new FakeNode('head')
    this.body = new FakeNode('body')
    this.documentElement.appendChild(this.head)
    this.documentElement.appendChild(this.body)
  }
  createElement(tag) {
    return new FakeNode(tag)
  }
  getElementById(id) {
    return [this.documentElement, ...this.documentElement.descendants()].find(
      (node) => node.id === id || node.getAttribute('id') === id,
    ) || null
  }
  querySelectorAll(selector) {
    return this.documentElement.descendants().filter((node) => matchesSelector(node, selector))
  }
}

function createObserverClass() {
  const instances = []
  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback
      this.target = null
      this.options = null
      this.disconnected = false
      instances.push(this)
    }
    observe(target, options) {
      this.target = target
      this.options = options
    }
    disconnect() {
      this.disconnected = true
    }
    trigger() {
      if (!this.disconnected) this.callback([], this)
    }
  }
  return { FakeMutationObserver, instances }
}

function setupDom(options = {}) {
  const doc = new FakeDocument()
  const { FakeMutationObserver, instances } = createObserverClass()
  const loaded = loadClientModule({
    source: options.source,
    globals: { document: doc, MutationObserver: FakeMutationObserver },
  })
  const hider = loaded.logic.createDomHider()
  return { doc, hider, instances, logic: loaded.logic }
}

function addItem(doc, id, status) {
  const li = doc.createElement('li')
  li.setAttribute('data-activity-item', id)
  doc.body.appendChild(li)
  if (status === undefined) return { li, row: null }
  const row = doc.createElement('div')
  row.setAttribute('data-activity-row', id)
  row.setAttribute('data-activity-status', status)
  li.appendChild(row)
  return { li, row }
}

test('compat 0.3 DOM: li[data-activity-item] 不含 status 时从后代 row 读取，done 的行与行本体都打隐藏标记', () => {
  const { doc, hider, instances } = setupDom()
  const done = addItem(doc, 'c-done', 'done')
  const waiting = addItem(doc, 'c-wait', 'waiting')
  const attention = addItem(doc, 'c-att', 'attention')
  const failed = addItem(doc, 'c-fail', 'failed')

  hider.update('root1', new Set(['c-done', 'c-wait', 'c-att']))

  // li 本身无 data-activity-status：必须从 row 取，才能隐藏
  assert.equal(done.li.getAttribute('data-activity-status'), null)
  assert.equal(done.li.getAttribute(HIDDEN_ATTR), '1', 'li[data-activity-item] 应被标记隐藏')
  assert.equal(done.row.getAttribute(HIDDEN_ATTR), '1', 'div[data-activity-row] 应被标记隐藏')
  for (const item of [waiting, attention]) {
    assert.equal(item.li.hasAttribute(HIDDEN_ATTR), false, '0.3 运行态 attention/waiting 不得隐藏 li')
    assert.equal(item.row.hasAttribute(HIDDEN_ATTR), false, '0.3 运行态 attention/waiting 不得隐藏 row')
  }
  assert.equal(failed.li.hasAttribute(HIDDEN_ATTR), false, '不在隐藏集合中的已结束行不隐藏')
  assert.equal(failed.row.hasAttribute(HIDDEN_ATTR), false)

  // 注入的 CSS 只匹配本插件属性，且同时覆盖 li 与 row
  const style = doc.getElementById(STYLE_ID)
  assert.ok(style, '应注入样式表')
  assert.equal(style.parentNode, doc.head)
  assert.match(style.textContent, /\[data-activity-item\]\[data-dsh-dw-hidden\]\{display:none!important\}/)
  assert.match(style.textContent, /\[data-activity-row\]\[data-dsh-dw-hidden\]\{display:none!important\}/)

  // MutationObserver 监听属性与子树变化
  const observer = instances.at(-1)
  assert.ok(observer, '应创建 MutationObserver')
  assert.equal(observer.target, doc.body)
  assert.equal(observer.options.childList, true)
  assert.equal(observer.options.subtree, true)
  assert.equal(observer.options.attributes, true)
  assert.deepEqual([...observer.options.attributeFilter].sort(), [
    'data-activity-item',
    'data-activity-row',
    'data-activity-status',
  ])
})

test('compat 0.3 DOM: 无 row 的 pending li 不提前隐藏；row 挂载后属性变化触发重扫并隐藏', () => {
  const { doc, hider, instances } = setupDom()
  const pending = addItem(doc, 'c-pend', undefined)
  hider.update('root1', new Set(['c-pend']))
  assert.equal(pending.li.hasAttribute(HIDDEN_ATTR), false, 'row 尚未挂载时不得提前隐藏（避免运行中的行闪隐）')

  const row = doc.createElement('div')
  row.setAttribute('data-activity-row', 'c-pend')
  row.setAttribute('data-activity-status', 'done')
  pending.li.appendChild(row)
  instances.at(-1).trigger()

  assert.equal(pending.li.getAttribute(HIDDEN_ATTR), '1')
  assert.equal(row.getAttribute(HIDDEN_ATTR), '1')
})

test('compat 0.3 DOM: 状态属性变化触发 MutationObserver 重扫（done→running 恢复显示，running→done 再隐藏）', () => {
  const { doc, hider, instances } = setupDom()
  const item = addItem(doc, 'c1', 'done')
  hider.update('root1', new Set(['c1']))
  assert.equal(item.li.getAttribute(HIDDEN_ATTR), '1')
  assert.equal(item.row.getAttribute(HIDDEN_ATTR), '1')

  const observer = instances.at(-1)
  item.row.setAttribute('data-activity-status', 'running')
  observer.trigger()
  assert.equal(item.li.hasAttribute(HIDDEN_ATTR), false, '变为 running 后 li 应恢复显示')
  assert.equal(item.row.hasAttribute(HIDDEN_ATTR), false, '变为 running 后 row 应恢复显示')

  item.row.setAttribute('data-activity-status', 'attention')
  observer.trigger()
  assert.equal(item.li.hasAttribute(HIDDEN_ATTR), false)
  assert.equal(item.row.hasAttribute(HIDDEN_ATTR), false)

  item.row.setAttribute('data-activity-status', 'done')
  observer.trigger()
  assert.equal(item.li.getAttribute(HIDDEN_ATTR), '1')
  assert.equal(item.row.getAttribute(HIDDEN_ATTR), '1')
})

test('compat 0.3 DOM: dispose 断开观察器、清除隐藏属性并移除样式', () => {
  const { doc, hider, instances } = setupDom()
  const item = addItem(doc, 'c1', 'done')
  hider.update('root1', new Set(['c1']))
  const observer = instances.at(-1)
  const style = doc.getElementById(STYLE_ID)
  assert.ok(style)
  hider.dispose()
  assert.equal(observer.disconnected, true)
  assert.equal(item.li.hasAttribute(HIDDEN_ATTR), false)
  assert.equal(item.row.hasAttribute(HIDDEN_ATTR), false)
  assert.equal(doc.getElementById(STYLE_ID), null, 'dispose 应移除样式节点')
})

/* ------------------------------ 坏样本（negative control） ------------------------------ */

test('坏样本：旧版 selector（只查 li[data-activity-item]）无法隐藏 0.3 的 row，兼容断言会失败', () => {
  const original = fs.readFileSync(CLIENT_JS, 'utf8')
  const oldSelector = '[data-activity-item], [data-activity-row]'
  assert.ok(original.includes(oldSelector), '测试自检：client.js 应包含新 selector，否则坏样本构造失效')
  const badSource = original.replaceAll(oldSelector, 'li[data-activity-item]')

  const { doc, hider } = setupDom({ source: badSource })
  const item = addItem(doc, 'c-done', 'done')
  hider.update('root1', new Set(['c-done']))

  // 旧 selector 仍然只能给 li 打标记（因为 li.query row 还在，li 被隐藏），但 row 未被标记
  assert.equal(item.li.getAttribute(HIDDEN_ATTR), '1', '坏样本自检：旧 selector 会隐藏 li')
  assert.throws(
    () => assert.equal(item.row.getAttribute(HIDDEN_ATTR), '1', '0.3 要求 row 也被隐藏'),
    /0.3 要求 row 也被隐藏/,
    '坏样本必须让 0.3 DOM 断言失败，证明该断言不是空转',
  )
})

test('坏样本：旧版同步 RPC 注册（忽略 ctx.inject）会被 0.3 延迟注册断言拦下', async (t) => {
  const badDir = path.join(ROOT, 'test-artifacts', '.bad-compat')
  fs.mkdirSync(badDir, { recursive: true })
  const badFile = path.join(badDir, 'bad-index.mjs')
  const source = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8').replace(/\r\n/g, '\n')
  const injectBlock = `  if (typeof ctx.inject === 'function') {
    ctx.inject(['connection', 'webServer'], (readyCtx) => {
      mountSubagentHideRpc(readyCtx || ctx)
    })
  } else {
    // 测试/非 cordis 宿主没有 inject：保持同步注册路径。
    mountSubagentHideRpc(ctx)
  }`
  assert.ok(source.includes(injectBlock), '测试自检：index.js 的延迟注册代码块必须存在，否则坏样本构造失效')
  const badSource = source
    .replaceAll("from './lib/", "from '../../lib/")
    .replace(injectBlock, '  mountSubagentHideRpc(ctx)')
  fs.writeFileSync(badFile, badSource, 'utf8')
  t.after(() => fs.rmSync(badDir, { recursive: true, force: true }))

  const badModule = await import(`${pathToFileURL(badFile).href}?t=${Date.now()}`)
  const world = makeWorld(t)
  const stateDir = makeTmp(t, 'dsh-compat-bad-rpc-')
  const channels = []
  const injectCalls = []
  world.ctx.inject = (names, callback) => {
    injectCalls.push({ names, callback })
  }
  overrideServices(world, { connection: makeConnection(channels) })

  badModule.apply(world.ctx, hideConfig(stateDir))

  // 旧行为：apply 时同步注册（在 webServer 尚未激活的 0.3 宿主上会抛 RPC channels require a WebServer）
  assert.equal(channels.length, 1, '坏样本自检：旧版会立即同步注册')
  assert.equal(injectCalls.length, 0, '坏样本自检：旧版不会等待 inject')
  assert.throws(
    () => assert.equal(channels.length, 0, '0.3 要求 webServer 就绪前 channels 为 0'),
    /0.3 要求 webServer 就绪前 channels 为 0/,
    '坏样本必须让延迟注册断言失败，证明该断言不是空转',
  )
})
