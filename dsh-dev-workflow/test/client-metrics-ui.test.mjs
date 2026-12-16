/**
 * 客户端「任务合理率」区块测试（纯 Node，无 jsdom）：
 *   - __logic 纯函数 formatMetricsRows / formatMetricsCompact 的四种口径（预估、未冻结、冻结可用、冻结不可用、hasFlow=false、predicted=null）；
 *   - apply 注册 conversation.session.panel.section（id=dsh-dev-workflow-metrics，order=150，label=任务合理率）
 *     与同 id 紧凑 actions（key=dsh-dev-workflow-metrics）；
 *   - metrics store 的惰性 connection、workflow/summary RPC 调用、定时刷新、卸载清理、失败保留上次数据；
 *   - 组件渲染结构（会话面板行标记 data-session-panel-row / data-row-part）与无流程返回 null。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const CLIENT_JS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'client.js')

/* --------------------------------- 通用工具 --------------------------------- */

async function flush() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve()
  await new Promise((resolve) => setImmediate(resolve))
}

function createReactStub() {
  const cleanups = []
  const react = {
    Fragment: 'Fragment',
    cleanups,
    createElement(type, props, ...children) {
      return { type, props: props || {}, children }
    },
    useState(initial) {
      return [typeof initial === 'function' ? initial() : initial, () => {}]
    },
    useEffect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return cleanup
    },
  }
  return react
}

function loadClientModule(options = {}) {
  const sandbox = { console: options.console || console }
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
  vm.runInNewContext(options.source || fs.readFileSync(CLIENT_JS, 'utf8'), sandbox, {
    filename: 'client.js',
    timeout: 2000,
  })
  const entry = sandbox.__entry
  assert.ok(entry, 'client.js 未调用 window.__ModuleLoader__.load')
  assert.equal(entry.id, 'dsh-dev-workflow')
  const react = options.react || createReactStub()
  const mod = entry.factory((name) => (name === 'react' ? react : {}))
  return { entry, mod, logic: mod.__logic, react }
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

function makeFakeTimers() {
  const intervals = []
  const cleared = []
  return {
    intervals,
    cleared,
    setInterval(fn, ms) {
      const id = { fn, ms, cleared: false }
      intervals.push(id)
      return id
    },
    clearInterval(id) {
      id.cleared = true
      cleared.push(id)
    },
  }
}

function makeSummary(overrides = {}) {
  return {
    hasFlow: true,
    sessionId: 'root1',
    rootId: 'root1',
    goal: '目标',
    status: 'active',
    revision: 2,
    itemStats: { total: 3, completed: 1, inProgress: 1, pending: 1 },
    predicted: {
      reasonableRatio: 0.857,
      idleRatio: 0.143,
      reasonablePercent: '85.7%',
      idlePercent: '14.3%',
      agentCount: 3,
      packageCount: 3,
      makespanMinutes: 10,
      busyMinutes: 30,
      totalWindowMinutes: 40,
    },
    actual: null,
    updatedAt: 1,
    ...overrides,
  }
}

const rowsJson = (rows) => JSON.stringify(rows)

/* ------------------------------ 纯逻辑：两行文案 ------------------------------ */

test('formatMetricsRows: 预估 + 未冻结显示预估数值与「待计算」实测', () => {
  const { logic } = loadClientModule()
  const rows = logic.formatMetricsRows(makeSummary())
  assert.equal(
    rowsJson(rows),
    rowsJson([
      { key: 'predicted', content: '预估任务合理率 85.7%', detail: '空转比例 14.3% · 3 个工作包' },
      { key: 'actual', content: '实测任务合理率 待计算', detail: '待全部模块完成后计算' },
    ]),
  )
})

test('formatMetricsRows: 预估 + 实测冻结可用（75.0%）显示空转比例与执行 agent 数', () => {
  const { logic } = loadClientModule()
  const summary = makeSummary({
    actual: {
      frozen: true,
      available: true,
      reasonableRatio: 0.75,
      idleRatio: 0.25,
      reasonablePercent: '75.0%',
      idlePercent: '25.0%',
      agentCount: 2,
      complete: true,
      reason: null,
    },
  })
  const rows = logic.formatMetricsRows(summary)
  assert.equal(rows[0].content, '预估任务合理率 85.7%')
  assert.equal(rows[0].detail, '空转比例 14.3% · 3 个工作包')
  assert.equal(rows[1].content, '实测任务合理率 75.0%')
  assert.equal(rows[1].detail, '空转比例 25.0% · 2 个执行 agent')
})

test('formatMetricsRows: 冻结但 available=false 显示「暂无可用数据」（可带 reason）', () => {
  const { logic } = loadClientModule()
  const withReason = makeSummary({
    actual: {
      frozen: true,
      available: false,
      reasonableRatio: null,
      idleRatio: null,
      reasonablePercent: '—',
      idlePercent: '—',
      agentCount: 0,
      complete: false,
      reason: '未观察到执行子agent',
    },
  })
  let rows = logic.formatMetricsRows(withReason)
  assert.equal(rows[1].content, '实测任务合理率 —')
  assert.equal(rows[1].detail, '暂无可用数据（未观察到执行子agent）')

  const noReason = makeSummary({
    actual: {
      frozen: true,
      available: false,
      reasonableRatio: null,
      idleRatio: null,
      reasonablePercent: '—',
      idlePercent: '—',
      agentCount: 0,
      complete: false,
      reason: null,
    },
  })
  rows = logic.formatMetricsRows(noReason)
  assert.equal(rows[1].content, '实测任务合理率 —')
  assert.equal(rows[1].detail, '暂无可用数据')

  // available=false 但带数值时仍显示该数值（空/缺省回退 —）
  const partial = makeSummary({
    actual: { frozen: true, available: false, reasonablePercent: '60.0%', idlePercent: '40.0%', agentCount: 1, reason: '数据不完整' },
  })
  rows = logic.formatMetricsRows(partial)
  assert.equal(rows[1].content, '实测任务合理率 60.0%')
  assert.equal(rows[1].detail, '暂无可用数据（数据不完整）')
})

test('formatMetricsRows: hasFlow=false、空摘要与非法输入返回 null（slot 自动隐藏）', () => {
  const { logic } = loadClientModule()
  assert.equal(logic.formatMetricsRows(makeSummary({ hasFlow: false })), null)
  assert.equal(logic.formatMetricsRows(null), null)
  assert.equal(logic.formatMetricsRows(undefined), null)
  assert.equal(logic.formatMetricsRows({}), null)
  assert.equal(logic.formatMetricsRows('oops'), null)
})

test('formatMetricsRows: predicted=null 显示「预估任务合理率 —」与「暂无可用预估数据」', () => {
  const { logic } = loadClientModule()
  const rows = logic.formatMetricsRows(makeSummary({ predicted: null, actual: null }))
  assert.equal(
    rowsJson(rows),
    rowsJson([
      { key: 'predicted', content: '预估任务合理率 —', detail: '暂无可用预估数据' },
      { key: 'actual', content: '实测任务合理率 待计算', detail: '待全部模块完成后计算' },
    ]),
  )
  // itemStats 缺失时用 predicted.packageCount 兜底，再缺省为 0
  const fallback = logic.formatMetricsRows({
    hasFlow: true,
    itemStats: null,
    predicted: { reasonablePercent: '50.0%', idlePercent: '50.0%', packageCount: 4 },
    actual: null,
  })
  assert.equal(fallback[0].detail, '空转比例 50.0% · 4 个工作包')
  const noCount = logic.formatMetricsRows({
    hasFlow: true,
    predicted: { reasonablePercent: '50.0%', idlePercent: '50.0%' },
    actual: null,
  })
  assert.equal(noCount[0].detail, '空转比例 50.0% · 0 个工作包')
})

test('formatMetricsCompact: 紧凑值随预估/实测可用情况变化，无流程返回 null', () => {
  const { logic } = loadClientModule()
  assert.equal(logic.formatMetricsCompact(makeSummary()), '预估 85.7%')
  assert.equal(
    logic.formatMetricsCompact(
      makeSummary({
        predicted: null,
        actual: { frozen: true, available: true, reasonablePercent: '75.0%', idlePercent: '25.0%', agentCount: 2 },
      }),
    ),
    '实测 75.0%',
  )
  assert.equal(logic.formatMetricsCompact(makeSummary({ predicted: null, actual: null })), '预估 —')
  assert.equal(logic.formatMetricsCompact(makeSummary({ hasFlow: false })), null)
  assert.equal(logic.formatMetricsCompact(null), null)
})

/* ------------------------------ apply：slot 注册 ------------------------------ */

test('apply 注册 conversation.session.panel.section（id/order/label 正确）与同 id 紧凑 actions', () => {
  const { mod, react } = loadClientModule()
  const { ctx, record } = makeClientCtx()
  assert.doesNotThrow(() => mod.apply(ctx))

  assert.ok(record.injected.some((item) => item.name === 'conversation.session.panel.section'), '必须 inject 公开 slot conversation.session.panel.section')
  const section = record.slots.find((slot) => slot.options.name === 'conversation.session.panel.section')
  assert.ok(section, '应注册 conversation.session.panel.section 区块')
  assert.equal(section.options.id, 'dsh-dev-workflow-metrics')
  assert.equal(section.options.order, 150)
  assert.equal(section.options.label, '任务合理率')
  assert.equal(typeof section.component, 'function')
  assert.equal(section.component.length, 1, '组件应接收标准 props（含 sessionId）')

  const actions = record.slots.find(
    (slot) =>
      slot.options.name === 'conversation.session.panel.section.actions' &&
      slot.options.key === 'dsh-dev-workflow-metrics',
  )
  assert.ok(actions, '应注册同 id 的 section.actions 紧凑值')
  assert.equal(typeof actions.component, 'function')

  // 既有的三处扩展保持不变，新增只追加不自带 inject（使用标准 props.sessionId）
  assert.ok(record.slots.some((slot) => slot.options.key === 'subagents' && slot.options.priority === -10))
  assert.ok(record.slots.some((slot) => slot.options.id === 'dsh-dev-workflow-hide-driver'))
  // apply 阶段不得同步读取 connection
  assert.equal(record.gets.filter((name) => name === 'connection').length, 0)
  // 注册后的组件可直接构造（传入假 React）
  const Section = section.component
  assert.equal(typeof Section, 'function')
  assert.ok(react)
})

/* ------------------------------ metrics store ------------------------------ */

test('metrics store: 惰性 connection、定时刷新、失败保留上次数据、取消订阅清理 interval', async () => {
  const { logic } = loadClientModule()
  const timers = makeFakeTimers()
  const calls = []
  const summary1 = makeSummary()
  let mode = 'ok'
  let reads = 0
  const connection = {
    rpc: {
      call(channel, endpoint, payload) {
        calls.push({ channel, endpoint, payload })
        if (mode === 'throw') throw new Error('rpc closed')
        if (mode === 'reject') return Promise.reject(new Error('offline'))
        if (mode === 'error') return { ok: false, error: { code: 'x', message: 'nope' } }
        return { ok: true, value: summary1 }
      },
    },
  }
  const store = logic.createMetricsStore(
    () => {
      reads += 1
      if (reads === 1) throw new Error('connection not ready')
      return connection
    },
    { intervalMs: 1500, setInterval: timers.setInterval, clearInterval: timers.clearInterval },
  )
  assert.equal(reads, 0, '构造 store 时不得读取 connection')

  // 第一个订阅者：立即拉取（此时 connection 未就绪，抛错被吞掉）+ 1.5s 定时器
  const seen = []
  const unsub1 = store.subscribe('s1', (summary) => seen.push(summary))
  assert.equal(reads, 1)
  assert.equal(timers.intervals.length, 1)
  assert.equal(timers.intervals[0].ms, 1500)
  await flush()
  assert.equal(calls.length, 0, 'connection 未就绪时不发 RPC，也不抛错')
  assert.equal(store.get('s1'), null)

  // 定时器触发：connection 就绪后调用 workflow/summary，缓存并通知订阅者
  timers.intervals[0].fn()
  await flush()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].channel, '/dsh-dev-workflow')
  assert.equal(calls[0].endpoint, 'workflow/summary')
  assert.equal(JSON.stringify(calls[0].payload), JSON.stringify({ sessionId: 's1' }))
  assert.equal(store.get('s1').predicted.reasonablePercent, '85.7%')
  assert.equal(seen.length, 1)

  // 相同返回值不重复通知
  timers.intervals[0].fn()
  await flush()
  assert.equal(calls.length, 2)
  assert.equal(seen.length, 1)

  // RPC 抛错 / reject / ok:false：保留上次数据，不崩溃
  for (const failure of ['throw', 'reject', 'error']) {
    mode = failure
    timers.intervals[0].fn()
    await flush()
    assert.equal(store.get('s1').predicted.reasonablePercent, '85.7%', `${failure} 时应保留上次数据`)
    assert.equal(seen.length, 1, `${failure} 时不应通知`)
  }
  mode = 'ok'

  // 第二个订阅者复用同一 interval（不重复轮询）
  const seen2 = []
  const unsub2 = store.subscribe('s1', (summary) => seen2.push(summary))
  assert.equal(timers.intervals.length, 1, '同会话多订阅者只保留一个定时器')
  await flush()
  assert.equal(seen2.length, 0, '与缓存一致时不重复通知')

  // 取消一个订阅者：另一个仍在，定时器保留；全部取消后清理
  unsub1()
  assert.equal(timers.intervals[0].cleared, false)
  unsub2()
  assert.equal(timers.intervals[0].cleared, true)
  assert.deepEqual(timers.cleared, [timers.intervals[0]])

  // 重新订阅时重建定时器（立即拉取复用缓存）
  mode = 'ok'
  const unsub3 = store.subscribe('s1', () => {})
  assert.equal(timers.intervals.length, 2)
  await flush()
  unsub3()
  assert.equal(timers.intervals[1].cleared, true)

  // refresh 不启动定时器；无 sessionId 安全返回 null
  const refreshed = await store.refresh('s2')
  assert.equal(refreshed.hasFlow, true)
  assert.equal(timers.intervals.length, 2)
  assert.equal(await store.refresh(''), null)

  // 不同会话各自独立的定时器，dispose 清理全部
  const a = store.subscribe('s3', () => {})
  const b = store.subscribe('s4', () => {})
  assert.equal(timers.intervals.length, 4)
  store.dispose()
  assert.ok(timers.intervals.every((timer) => timer.cleared), 'dispose 应清理全部定时器')
  a()
  b()
  await flush()
})

test('metrics store: 无 connection / 同步抛错 / 无 rpc 时静默返回空，不反复报错', async () => {
  const errors = []
  const capturingConsole = { ...console, error: (...args) => errors.push(args), warn: (...args) => errors.push(args) }
  const { logic } = loadClientModule({ console: capturingConsole })
  const timers = makeFakeTimers()
  const store = logic.createMetricsStore(
    () => {
      throw new Error('cannot get property "connection"')
    },
    { intervalMs: 1500, setInterval: timers.setInterval, clearInterval: timers.clearInterval },
  )
  const unsub = store.subscribe('s1', () => {})
  timers.intervals[0].fn()
  await flush()
  assert.equal(store.get('s1'), null)
  assert.equal(errors.length, 0, `离线时不得 console 报错：${JSON.stringify(errors)}`)
  unsub()
  assert.equal(timers.intervals[0].cleared, true)

  for (const connection of [undefined, {}, { rpc: {} }, { rpc: { call: () => { throw new Error('sync') } } }]) {
    const s = logic.createMetricsStore(() => connection, {
      setInterval: timers.setInterval,
      clearInterval: timers.clearInterval,
    })
    assert.equal(await s.refresh('s1'), null)
    s.dispose()
  }
  assert.equal(errors.length, 0)
})

/* ------------------------------ 组件渲染与隐藏 ------------------------------ */

function collectText(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(collectText).join('')
  if (typeof node === 'object') return (node.children || []).map(collectText).join('')
  return ''
}

function findRows(node, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) findRows(child, out)
    return out
  }
  if (node.props && node.props['data-session-panel-row'] !== undefined) out.push(node)
  for (const child of node.children || []) findRows(child, out)
  return out
}

function findByPart(row, part) {
  const stack = [...(row.children || [])]
  while (stack.length > 0) {
    const node = stack.shift()
    if (!node || typeof node !== 'object') continue
    if (node.props && node.props['data-row-part'] === part) return node
    for (const child of node.children || []) stack.push(child)
  }
  return null
}

function makeComponentHarness(summary) {
  const { logic, react } = loadClientModule()
  const timers = makeFakeTimers()
  const summaryRef = { value: summary }
  const calls = []
  const connection = {
    rpc: {
      call(channel, endpoint, payload) {
        calls.push({ channel, endpoint, payload })
        return { ok: true, value: summaryRef.value }
      },
    },
  }
  const store = logic.createMetricsStore(() => connection, {
    intervalMs: 1500,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
  })
  return { logic, react, store, timers, calls, summaryRef }
}

test('MetricsSection 渲染会话面板行标记与预估/实测文案，无流程返回 null', async () => {
  const harness = makeComponentHarness(makeSummary({
    actual: {
      frozen: true,
      available: true,
      reasonableRatio: 0.75,
      idleRatio: 0.25,
      reasonablePercent: '75.0%',
      idlePercent: '25.0%',
      agentCount: 2,
      complete: true,
      reason: null,
    },
  }))
  const { logic, react, store, timers } = harness

  // 尚无数据：返回 null（空区块隐藏）
  const Section = logic.createMetricsSection(react, store)
  const props = { sessionId: 'root1', presentation: 'docked', dismissOverlay: () => {} }
  assert.equal(Section(props), null)
  await flush()
  // useEffect 已订阅并启动 1.5s 定时刷新
  assert.equal(timers.intervals.length, 1)
  assert.equal(timers.intervals[0].ms, 1500)
  assert.equal(react.cleanups.length, 1)
  // 卸载清理 interval
  react.cleanups[0]()
  assert.equal(timers.intervals[0].cleared, true)

  // 预取后重新挂载：useState 初始值直接读到缓存 → 渲染两行
  await store.refresh('root1')
  const Section2 = logic.createMetricsSection(react, store)
  const node = Section2(props)
  assert.ok(node, '有流程数据时应渲染区块')
  assert.equal(node.type, 'Fragment')
  const rows = findRows(node)
  assert.equal(rows.length, 2)
  for (const row of rows) {
    assert.ok(row.props['data-session-panel-row'] !== undefined)
    const body = findByPart(row, 'body')
    assert.ok(body, '行应有 data-row-part="body"')
    const lines = findByPart(row, 'lines')
    assert.ok(lines, 'body 内应有 data-row-part="lines"')
    assert.ok(findByPart(row, 'content'), '应有 data-row-part="content"')
    assert.ok(findByPart(row, 'detail'), '应有 data-row-part="detail"')
  }
  assert.equal(findByPart(rows[0], 'content').children[0], '预估任务合理率 85.7%')
  assert.equal(collectText(findByPart(rows[0], 'detail')), '空转比例 14.3% · 3 个工作包')
  assert.equal(findByPart(rows[1], 'content').children[0], '实测任务合理率 75.0%')
  assert.equal(collectText(findByPart(rows[1], 'detail')), '空转比例 25.0% · 2 个执行 agent')

  // 卸载（第二次挂载新增的 cleanup）清理定时器
  while (react.cleanups.length > 0) react.cleanups.pop()()
  assert.ok(timers.intervals.every((timer) => timer.cleared))
  store.dispose()
})

test('MetricsSection 对 hasFlow=false 返回 null（不显示空标题）', async () => {
  const harness = makeComponentHarness(makeSummary({ hasFlow: false, predicted: null, actual: null }))
  const { logic, react, store, timers } = harness
  await store.refresh('root1')
  const Section = logic.createMetricsSection(react, store)
  const node = Section({ sessionId: 'root1', presentation: 'overlay', dismissOverlay: () => {} })
  assert.equal(node, null)
  const cleanups = react.cleanups.splice(0)
  for (const cleanup of cleanups) cleanup()
  assert.ok(timers.intervals.every((timer) => timer.cleared))
  store.dispose()
})

test('MetricsSection 在 sessionId 缺失时不拉取、不渲染', async () => {
  const harness = makeComponentHarness(makeSummary())
  const { logic, react, store, timers, calls } = harness
  const Section = logic.createMetricsSection(react, store)
  assert.equal(Section({ presentation: 'docked', dismissOverlay: () => {} }), null)
  await flush()
  assert.equal(timers.intervals.length, 0)
  assert.equal(calls.length, 0)
  store.dispose()
})

test('MetricsSectionActions 复用同一 store 显示紧凑值且不重复轮询', async () => {
  const harness = makeComponentHarness(makeSummary())
  const { logic, react, store, timers } = harness
  await store.refresh('root1')
  const props = { sessionId: 'root1', presentation: 'docked', dismissOverlay: () => {} }

  const Section = logic.createMetricsSection(react, store)
  const Actions = logic.createMetricsSectionActions(react, store)
  const sectionNode = Section(props)
  const actionNode = Actions(props)
  assert.ok(sectionNode)
  assert.equal(actionNode.type, 'span')
  assert.equal(actionNode.props['data-dsh-dw-metrics-compact'], '')
  assert.equal(actionNode.props.title, '预估 85.7%')
  assert.equal(actionNode.children[0], '预估 85.7%')
  await flush()
  assert.equal(timers.intervals.length, 1, '区块与标题紧凑值共用同一 store，只启动一个定时器')
  // 清理挂载产生的订阅
  while (react.cleanups.length > 0) react.cleanups.pop()()
  assert.equal(timers.intervals[0].cleared, true)
  store.dispose()
})