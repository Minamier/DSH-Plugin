/**
 * 任务合理率（metrics）GUI / 契约自动核对：
 *
 *   1) 客户端注册契约：conversation.session.panel.section 的 id / label / order，紧凑值 actions 的 key；
 *      以及 client.js 引用的 RPC 端点与 1500ms 刷新间隔。
 *   2) 文案口径：4 个串行工作包（各 60 分钟）→ 预估任务合理率 25.0%、空转比例 75.0% · 4 个工作包、实测待计算。
 *   3) formatReasonablePercent：数字 / 指标对象 / 旧流程只带 idleRatio 的回退（1 - idleRatio）/ 非法值 '—'。
 *   4) workflow/summary RPC 契约：顶层与 predicted / actual 字段齐全、百分比与比例一致、
 *      合理率 + 空转比例 = 1、未冻结 actual=null、冻结但无执行数据 available=false、无流程 hasFlow=false。
 *   5) locale 描述含「任务合理率 / 空转比例」；三份文档的关键章节与关键词存在。
 *   6) 故意违规样本（8 个）：合理率与空转比例不一致、缺字段、label 改错、文档缺端点、locale 缺合理率，
 *      断言检查确实失败并归档失败输出，随后用原始数据复检恢复通过。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

import {
  createPredictedMetrics,
  createActualMetrics,
  formatReasonablePercent,
} from '../lib/metrics.js'
import {
  WORKFLOW_SUMMARY_ENDPOINT,
  createWorkflowSummary,
  handleWorkflowRpc,
} from '../lib/workflow-rpc.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/* --------------------------------- 契约常量 --------------------------------- */

const SECTION_SLOT = 'conversation.session.panel.section'
const ACTIONS_SLOT = 'conversation.session.panel.section.actions'
const SECTION_ID = 'dsh-dev-workflow-metrics'
const SECTION_LABEL = '任务合理率'
const SECTION_ORDER = 150
const RPC_ENDPOINT = 'workflow/summary'
const REFRESH_MS = 1500

const SUMMARY_KEYS = [
  'hasFlow', 'sessionId', 'rootId', 'goal', 'status', 'revision',
  'itemStats', 'predicted', 'actual', 'updatedAt',
]
const ITEM_STATS_KEYS = ['total', 'completed', 'inProgress', 'pending']
const PREDICTED_KEYS = [
  'reasonableRatio', 'idleRatio', 'reasonablePercent', 'idlePercent',
  'agentCount', 'packageCount', 'makespanMinutes', 'busyMinutes', 'totalWindowMinutes',
]
const ACTUAL_KEYS = [
  'frozen', 'available', 'reasonableRatio', 'idleRatio', 'reasonablePercent', 'idlePercent',
  'agentCount', 'complete', 'reason',
]

const DOC_REQUIREMENTS = {
  'DESIGNER.md': [
    '## 功能', '任务合理率 = 100% - 空转比例', 'workflow/summary',
    'conversation.session.panel.section', 'label', '预估任务合理率', '实测任务合理率', '空转比例',
    'gui-07-task-reasonableness.png', 'gui-metrics-verify.test.mjs',
    '## 测试方法', '### 通过标准', '### 当前验证状态',
    'node --test test/*.test.mjs', 'test-run-full.txt',
  ],
  'README.md': [
    '任务合理率 = 100% - 空转比例', 'workflow/summary', '会话面板',
    '预估任务合理率', '实测任务合理率', '空转比例', 'gui-07-task-reasonableness.png',
  ],
  'docs/DETAIL.md': [
    '任务合理率 = 100% - 空转比例', 'workflow/summary', 'conversation.session.panel.section',
    'dsh-dev-workflow-metrics', '任务合理率', '预估任务合理率', '实测任务合理率', '空转比例',
    'gui-07-task-reasonableness.png', 'test-run-full.txt',
  ],
}

/* --------------------------------- 读取与加载 -------------------------------- */

function readFile(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8')
}

function readLocale() {
  return {
    zh: JSON.parse(readFile('locale/zh.json')),
    en: JSON.parse(readFile('locale/en.json')),
  }
}

/**
 * 用最小 React / ctx 桩加载 client.js 并捕获 apply() 期间的全部 slots.register 调用。
 * 不修改磁盘上的 client.js；传入 source 可注入故意违规的源码副本。
 */
function captureClientRegistrations(source) {
  const sandbox = { console }
  const win = {
    __ModuleLoader__: {
      load(entry) {
        sandbox.__entry = entry
      },
    },
  }
  sandbox.window = win
  sandbox.globalThis = sandbox
  vm.runInNewContext(source, sandbox, { filename: 'client.js', timeout: 5000 })
  const entry = sandbox.__entry
  assert.ok(entry && typeof entry.factory === 'function', 'client.js 未调用 window.__ModuleLoader__.load')
  assert.equal(entry.id, 'dsh-dev-workflow')

  const react = {
    Fragment: 'Fragment',
    createElement(type, props, ...children) {
      return { type, props: props || {}, children }
    },
    useState(initial) {
      return [typeof initial === 'function' ? initial() : initial, () => {}]
    },
    useEffect(fn) {
      const cleanup = fn()
      return typeof cleanup === 'function' ? cleanup : () => {}
    },
    useSyncExternalStore() {
      return null
    },
  }
  const mod = entry.factory((name) => (name === 'react' ? react : {}))
  assert.equal(typeof mod.apply, 'function', 'client.js 未导出 apply')

  const registrations = []
  const ctx = {
    get() {
      return undefined
    },
    effect(fn) {
      const cleanup = fn()
      return typeof cleanup === 'function' ? cleanup : () => {}
    },
    slots: {
      inject(name, cb) {
        return cb()
      },
      register(desc, component) {
        registrations.push({
          name: desc.name,
          id: desc.id ?? null,
          key: desc.key ?? null,
          order: desc.order ?? null,
          label: desc.label ?? null,
          component,
        })
        return () => {}
      },
    },
  }
  mod.apply(ctx, (name) => (name === 'react' ? react : {}), mod.__logic)
  return { registrations, logic: mod.__logic }
}

/* --------------------------------- 契约检查器 -------------------------------- */

const isRatio = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value)
const percentText = (ratio) => `${(ratio * 100).toFixed(1)}%`
const ratioClose = (a, b) => Math.abs(a - b) < 1e-9

/**
 * 检查单个指标对象（predicted / actual）的字段与格式规则。
 * 返回问题列表，空数组表示通过。
 */
export function verifyMetricsShape(prefix, metrics, keys) {
  const problems = []
  if (metrics === null || typeof metrics !== 'object' || Array.isArray(metrics)) {
    return [`${prefix} 不是对象`]
  }
  for (const key of keys) {
    if (!(key in metrics)) problems.push(`${prefix} 缺少字段 ${key}`)
  }
  for (const [ratioKey, percentKey] of [['reasonableRatio', 'reasonablePercent'], ['idleRatio', 'idlePercent']]) {
    if (!(ratioKey in metrics) || !(percentKey in metrics)) continue
    const ratio = metrics[ratioKey]
    const percent = metrics[percentKey]
    if (isRatio(ratio)) {
      const expected = percentText(ratio)
      if (percent !== expected) {
        problems.push(`${prefix}.${percentKey} 与 ${ratioKey} 不一致: ${JSON.stringify(percent)} !== ${JSON.stringify(expected)}`)
      }
    } else if (ratio !== null) {
      problems.push(`${prefix}.${ratioKey} 不是 0..1 的有限数字: ${JSON.stringify(ratio)}`)
    } else if (percent !== '—') {
      problems.push(`${prefix}.${percentKey} 在 ${ratioKey} 为 null 时应为 '—'，实际 ${JSON.stringify(percent)}`)
    }
  }
  if (isRatio(metrics.reasonableRatio) && isRatio(metrics.idleRatio)
    && !ratioClose(metrics.reasonableRatio + metrics.idleRatio, 1)) {
    problems.push(`${prefix} 合理率 + 空转比例 ≠ 1: ${metrics.reasonableRatio} + ${metrics.idleRatio}`)
  }
  return problems
}

/**
 * 检查 workflow/summary 摘要的完整契约：字段齐全、比例与百分比一致、合理率 + 空转比例 = 1、
 * 未冻结 actual=null、无流程 hasFlow=false 且 predicted/actual=null。返回问题列表。
 */
export function verifySummaryContract(summary) {
  const problems = []
  if (summary === null || typeof summary !== 'object' || Array.isArray(summary)) {
    return ['摘要不是对象']
  }
  for (const key of SUMMARY_KEYS) {
    if (!(key in summary)) problems.push(`缺少顶层字段 ${key}`)
  }
  if (typeof summary.hasFlow !== 'boolean') {
    problems.push(`hasFlow 不是布尔值: ${JSON.stringify(summary.hasFlow)}`)
  }

  if ('itemStats' in summary) {
    const stats = summary.itemStats
    if (stats === null || typeof stats !== 'object' || Array.isArray(stats)) {
      problems.push('itemStats 不是对象')
    } else {
      let ok = true
      for (const key of ITEM_STATS_KEYS) {
        if (!Number.isInteger(stats[key]) || stats[key] < 0) {
          problems.push(`itemStats.${key} 不是非负整数: ${JSON.stringify(stats[key])}`)
          ok = false
        }
      }
      if (ok && stats.total !== stats.completed + stats.inProgress + stats.pending) {
        problems.push(`itemStats.total(${stats.total}) ≠ completed+inProgress+pending(${stats.completed + stats.inProgress + stats.pending})`)
      }
    }
  }

  if ('predicted' in summary) {
    if (summary.predicted === null) {
      if (summary.hasFlow === true && typeof summary.goal === 'string' && summary.goal.length > 0) {
        // 有流程也可以没有合法预估数据；不视为违规。
      }
    } else {
      problems.push(...verifyMetricsShape('predicted', summary.predicted, PREDICTED_KEYS))
    }
  }

  if ('actual' in summary) {
    const actual = summary.actual
    if (actual !== null) {
      problems.push(...verifyMetricsShape('actual', actual, ACTUAL_KEYS))
      if (actual.frozen !== true) problems.push(`actual 存在但 frozen !== true: ${JSON.stringify(actual.frozen)}`)
      if (typeof actual.available !== 'boolean') {
        problems.push(`actual.available 不是布尔值: ${JSON.stringify(actual.available)}`)
      }
      if (actual.available === true) {
        if (!isRatio(actual.reasonableRatio) || !isRatio(actual.idleRatio)) {
          problems.push('actual.available=true 但 reasonableRatio/idleRatio 不是 0..1 数字')
        }
        if (actual.complete !== true) problems.push('actual.available=true 但 complete !== true')
      } else {
        if (typeof actual.reason !== 'string' || actual.reason.trim() === '') {
          problems.push('actual.available=false 但缺少非空 reason')
        }
        if (actual.reasonablePercent !== '—' && actual.reasonableRatio === null) {
          problems.push(`actual 不可用且无比例时 reasonablePercent 应为 '—': ${JSON.stringify(actual.reasonablePercent)}`)
        }
      }
    }
  }

  if (summary.hasFlow === false) {
    if (summary.predicted !== null) problems.push('无流程时 predicted 应为 null')
    if (summary.actual !== null) problems.push('无流程时 actual 应为 null')
    if (summary.itemStats && summary.itemStats.total !== 0) problems.push('无流程时 itemStats.total 应为 0')
  }
  if (summary.hasFlow === true && summary.predicted === null && summary.actual === null) {
    problems.push('有流程但 predicted 与 actual 同时为 null')
  }
  return problems
}

/**
 * 检查 client.js 的注册契约：区块 slot/id/label/order、紧凑值 actions key、RPC 端点与刷新间隔。
 * 返回问题列表。
 */
export function verifyClientRegistrations(registrations, options = {}) {
  const problems = []
  const source = options.source
  const section = registrations.find((reg) => reg.name === SECTION_SLOT && reg.id === SECTION_ID)
  if (!section) {
    problems.push(`未在 ${SECTION_SLOT} 注册 id=${SECTION_ID} 的任务合理率区块`)
  } else {
    if (section.label !== SECTION_LABEL) {
      problems.push(`区块 label 应为 '${SECTION_LABEL}'，实际 ${JSON.stringify(section.label)}`)
    }
    if (section.order !== SECTION_ORDER) {
      problems.push(`区块 order 应为 ${SECTION_ORDER}，实际 ${JSON.stringify(section.order)}`)
    }
    if (typeof section.component !== 'function') problems.push('区块未提供渲染组件')
  }
  const actions = registrations.find((reg) => reg.name === ACTIONS_SLOT && reg.key === SECTION_ID)
  if (!actions) {
    problems.push(`未在 ${ACTIONS_SLOT} 注册 key=${SECTION_ID} 的紧凑值`)
  } else if (typeof actions.component !== 'function') {
    problems.push('紧凑值未提供渲染组件')
  }
  if (typeof source === 'string') {
    if (!source.includes(`METRICS_RPC_ENDPOINT = '${RPC_ENDPOINT}'`)) {
      problems.push(`client.js 未把 RPC 端点定义为 '${RPC_ENDPOINT}'`)
    }
    if (!source.includes(`METRICS_REFRESH_MS = ${REFRESH_MS}`)) {
      problems.push(`client.js 刷新间隔不是 ${REFRESH_MS}ms`)
    }
    if (!source.includes(`METRICS_SECTION_ID = '${SECTION_ID}'`)) {
      problems.push(`client.js 未把区块 id 定义为 '${SECTION_ID}'`)
    }
    if (!source.includes(`label: '${SECTION_LABEL}'`)) {
      problems.push(`client.js 源码中未出现 label: '${SECTION_LABEL}'`)
    }
  }
  return problems
}

/** locale 描述须提到任务合理率与空转比例。返回问题列表。 */
export function verifyLocale(locale) {
  const problems = []
  const zhText = locale && locale.zh && locale.zh.meta ? locale.zh.meta.description : ''
  const enText = locale && locale.en && locale.en.meta ? locale.en.meta.description : ''
  if (typeof zhText !== 'string' || !zhText.includes('任务合理率')) {
    problems.push('locale/zh.json meta.description 未提到 任务合理率')
  }
  if (typeof zhText !== 'string' || !zhText.includes('空转比例')) {
    problems.push('locale/zh.json meta.description 未提到 空转比例')
  }
  if (typeof enText !== 'string' || !/reasonableness/i.test(enText)) {
    problems.push('locale/en.json meta.description 未提到 reasonableness')
  }
  if (typeof enText !== 'string' || !/idle ratio/i.test(enText)) {
    problems.push('locale/en.json meta.description 未提到 idle ratio')
  }
  return problems
}

/** 三份文档须包含关键章节与契约关键词。texts 为 { 相对路径: 内容 }。返回问题列表。 */
export function verifyDocs(texts) {
  const problems = []
  for (const [file, tokens] of Object.entries(DOC_REQUIREMENTS)) {
    const text = texts[file]
    if (typeof text !== 'string') {
      problems.push(`缺少文档 ${file}`)
      continue
    }
    for (const token of tokens) {
      if (!text.includes(token)) problems.push(`${file} 缺少关键内容: ${token}`)
    }
  }
  return problems
}

/* --------------------------------- 样本数据构造 ------------------------------- */

/** 4 个串行工作包（各 60 分钟）：makespan 240，busy 240，总窗口 960 → 空转 0.75、合理率 0.25。 */
function makeSerialItems() {
  return [
    { id: 'api', title: 'api', status: 'completed', estimatedMinutes: 60, dependsOn: [] },
    { id: 'ui', title: 'ui', status: 'completed', estimatedMinutes: 60, dependsOn: ['api'] },
    { id: 'tests', title: 'tests', status: 'in_progress', estimatedMinutes: 60, dependsOn: ['ui'] },
    { id: 'docs', title: 'docs', status: 'pending', estimatedMinutes: 60, dependsOn: ['tests'] },
  ]
}

function makeFlow(overrides = {}) {
  const items = makeSerialItems()
  return {
    rootId: 'sess-live',
    goal: '给 dsh-dev-workflow 增加任务合理率指标与面板区块',
    status: 'active',
    revision: 6,
    items,
    metrics: {
      predicted: createPredictedMetrics(items),
      actual: null,
      actualFrozen: false,
      updatedAt: 1760000000000,
    },
    updatedAt: '2026-12-17T00:00:00.000Z',
    ...overrides,
  }
}

function makeManager(flowsBySession) {
  return {
    store: {
      peek(sessionId) {
        // 真实 DevWorkflowStore.peek 返回 state = { rootId, flow, ... }，不是裸 flow。
        const state = flowsBySession[sessionId]
        return state && state.flow ? state : null
      },
    },
    resolveTreeRoot(sessionId) {
      return flowsBySession[`__root__:${sessionId}`] || sessionId
    },
  }
}

function summaryFor(flow, sessionId = 'sess-live') {
  const manager = makeManager({ [sessionId]: { rootId: flow.rootId, flow } })
  const result = handleWorkflowRpc(manager, RPC_ENDPOINT, { sessionId })
  assert.ok(result && result.ok === true, 'workflow/summary 应返回 ok:true')
  return result.value
}

/* --------------------------------- 1. 客户端注册 ------------------------------- */

test('契约：会话面板区块在 conversation.session.panel.section 注册（id / label / order / 紧凑值）', () => {
  const source = readFile('client.js')
  const { registrations } = captureClientRegistrations(source)
  const problems = verifyClientRegistrations(registrations, { source })
  assert.deepEqual(problems, [], `客户端注册契约不满足:\n- ${problems.join('\n- ')}`)

  const section = registrations.find((reg) => reg.name === SECTION_SLOT && reg.id === SECTION_ID)
  assert.equal(section.label, '任务合理率')
  assert.equal(section.order, 150)
  const actions = registrations.find((reg) => reg.name === ACTIONS_SLOT && reg.key === SECTION_ID)
  assert.ok(actions, '缺少同 id 的紧凑值 actions 注册')
  // 原有 subagents 槽位注册仍在（不能为新区块牺牲既有功能）。
  assert.ok(registrations.some((reg) => reg.name === ACTIONS_SLOT && reg.key === 'subagents'))
  assert.ok(registrations.some((reg) => reg.name === 'conversation.session.header.utilities' && reg.id === 'dsh-dev-workflow-hide-driver'))
})

/* --------------------------------- 2. 文案口径 -------------------------------- */

test('文案口径：4 个串行工作包 → 预估任务合理率 25.0%、空转比例 75.0% · 4 个工作包、实测待计算', () => {
  const source = readFile('client.js')
  const { logic } = captureClientRegistrations(source)
  const summary = summaryFor(makeFlow())
  assert.deepEqual(verifySummaryContract(summary), [])

  const rows = logic.formatMetricsRows(summary)
  assert.equal(rows.length, 2)
  // 对象来自 vm 沙箱（不同 realm 原型），转成普通对象再 deepEqual。
  const plain = (value) => JSON.parse(JSON.stringify(value))
  assert.deepEqual(plain(rows[0]), {
    key: 'predicted',
    content: '预估任务合理率 25.0%',
    detail: '空转比例 75.0% · 4 个工作包',
  })
  assert.deepEqual(plain(rows[1]), {
    key: 'actual',
    content: '实测任务合理率 待计算',
    detail: '待全部模块完成后计算',
  })
  assert.equal(logic.formatMetricsCompact(summary), '预估 25.0%')

  // 无流程 / predicted=null / 实测不可用 / 无执行数据 的口径。
  assert.equal(logic.formatMetricsRows({ hasFlow: false }), null)
  assert.equal(logic.formatMetricsCompact({ hasFlow: false }), null)
  const noPredicted = { ...summary, predicted: null }
  assert.deepEqual(plain(logic.formatMetricsRows(noPredicted)[0]), {
    key: 'predicted', content: '预估任务合理率 —', detail: '暂无可用预估数据',
  })
  const noRuns = {
    ...summary,
    actual: {
      frozen: true, available: false, reasonableRatio: null, idleRatio: null,
      reasonablePercent: '—', idlePercent: '—', agentCount: 0, complete: false,
      reason: '未观察到执行子agent',
    },
  }
  assert.deepEqual(plain(logic.formatMetricsRows(noRuns)[1]), {
    key: 'actual', content: '实测任务合理率 —', detail: '暂无可用数据（未观察到执行子agent）',
  })
  assert.equal(logic.formatMetricsCompact(noRuns), '预估 25.0%')
})

/* ------------------------- 3. formatReasonablePercent ------------------------ */

test('formatReasonablePercent：数字 / 指标对象 / 旧流程回退（1 - idleRatio）/ 非法值 —', () => {
  assert.equal(formatReasonablePercent(0.25), '25.0%')
  assert.equal(formatReasonablePercent(0.8766), '87.7%')
  assert.equal(formatReasonablePercent(0), '0.0%')
  assert.equal(formatReasonablePercent(1), '100.0%')
  assert.equal(formatReasonablePercent({ reasonableRatio: 0.25 }), '25.0%')
  assert.equal(formatReasonablePercent({ reasonableRatio: null, idleRatio: 0.75 }), '25.0%')
  // 旧流程持久化对象没有 reasonableRatio，只带 idleRatio → 按 1 - idleRatio 回退。
  assert.equal(formatReasonablePercent({ idleRatio: 0.75 }), '25.0%')
  assert.equal(formatReasonablePercent({ idleRatio: 0 }), '100.0%')
  assert.equal(formatReasonablePercent({ idleRatio: 1 }), '0.0%')
  // 同时存在非法 reasonableRatio 时仍可回退；两者都没有 / 非法 → '—'。
  assert.equal(formatReasonablePercent({ reasonableRatio: 'x', idleRatio: 0.75 }), '25.0%')
  assert.equal(formatReasonablePercent({ idleRatio: 1.2 }), '—')
  assert.equal(formatReasonablePercent({ reasonableRatio: 1.2 }), '—')
  assert.equal(formatReasonablePercent({}), '—')
  assert.equal(formatReasonablePercent(null), '—')
  assert.equal(formatReasonablePercent(undefined), '—')
  assert.equal(formatReasonablePercent(NaN), '—')
})

/* --------------------------------- 4. RPC 契约 -------------------------------- */

test('RPC workflow/summary：预估（含 25.0% / 75.0% / 4 个工作包）字段与格式规则', () => {
  const summary = summaryFor(makeFlow())
  assert.deepEqual(verifySummaryContract(summary), [])
  assert.equal(summary.hasFlow, true)
  assert.equal(summary.sessionId, 'sess-live')
  assert.equal(summary.rootId, 'sess-live')
  assert.equal(summary.status, 'active')
  assert.equal(summary.revision, 6)
  assert.deepEqual(summary.itemStats, { total: 4, completed: 2, inProgress: 1, pending: 1 })
  assert.deepEqual(summary.predicted, {
    reasonableRatio: 0.25,
    idleRatio: 0.75,
    reasonablePercent: '25.0%',
    idlePercent: '75.0%',
    agentCount: 4,
    packageCount: 4,
    makespanMinutes: 240,
    busyMinutes: 240,
    totalWindowMinutes: 960,
  })
  assert.equal(summary.actual, null, '实测未冻结时 actual 必须为 null')
  assert.equal(summary.updatedAt, 1760000000000)
  assert.equal(WORKFLOW_SUMMARY_ENDPOINT, 'workflow/summary')
})

test('RPC workflow/summary：旧流程 predicted 缺 reasonableRatio 时推导 1 - idleRatio', () => {
  const items = makeSerialItems()
  const legacyPredicted = createPredictedMetrics(items)
  delete legacyPredicted.reasonableRatio
  const flow = makeFlow()
  flow.metrics = { predicted: legacyPredicted, actual: null, actualFrozen: false, updatedAt: 1760000000000 }
  const summary = summaryFor(flow)
  assert.deepEqual(verifySummaryContract(summary), [])
  assert.equal(summary.predicted.reasonableRatio, 0.25)
  assert.equal(summary.predicted.reasonablePercent, '25.0%')
  assert.equal(summary.predicted.idlePercent, '75.0%')
})

test('RPC workflow/summary：实测未冻结=null；冻结无执行数据=available:false；冻结可用=实测比例', () => {
  const items = makeSerialItems()
  const predicted = createPredictedMetrics(items)

  // 未冻结 → actual null（界面显示「实测任务合理率 待计算」）。
  const unfrozen = makeFlow()
  unfrozen.metrics = { predicted, actual: null, actualFrozen: false, updatedAt: 1760000000000 }
  assert.equal(summaryFor(unfrozen).actual, null)

  // 冻结但未观察到执行子agent → available:false 的占位对象。
  const frozenEmpty = makeFlow()
  frozenEmpty.metrics = { predicted, actual: null, actualFrozen: true, updatedAt: 1760000000000 }
  const emptyActual = summaryFor(frozenEmpty).actual
  assert.deepEqual(verifySummaryContract(summaryFor(frozenEmpty)), [])
  assert.deepEqual(emptyActual, {
    frozen: true,
    available: false,
    reasonableRatio: null,
    idleRatio: null,
    reasonablePercent: '—',
    idlePercent: '—',
    agentCount: 0,
    complete: false,
    reason: '未观察到执行子agent',
  })

  // 冻结且有两次执行 run（a: 0..60s，b: 0..120s）→ makespan 120s、busy 180s、窗口 240s → 空转 0.25、合理率 0.75。
  const actualMetrics = createActualMetrics([
    { agentId: 'exec-a', startedAt: 0, endedAt: 60000 },
    { agentId: 'exec-b', startedAt: 0, endedAt: 120000 },
  ])
  assert.equal(actualMetrics.complete, true)
  assert.equal(actualMetrics.idleRatio, 0.25)
  const frozenReady = makeFlow()
  frozenReady.metrics = { predicted, actual: actualMetrics, actualFrozen: true, updatedAt: 1760000000000 }
  const ready = summaryFor(frozenReady)
  assert.deepEqual(verifySummaryContract(ready), [])
  assert.equal(ready.actual.frozen, true)
  assert.equal(ready.actual.available, true)
  assert.equal(ready.actual.complete, true)
  assert.equal(ready.actual.reasonableRatio, 0.75)
  assert.equal(ready.actual.idleRatio, 0.25)
  assert.equal(ready.actual.reasonablePercent, '75.0%')
  assert.equal(ready.actual.idlePercent, '25.0%')
  assert.equal(ready.actual.agentCount, 2)
})

test('RPC workflow/summary：无流程/未知会话 hasFlow=false；树根回退；非本端点返回 null', () => {
  // 未知会话 → hasFlow=false 空摘要。
  const unknown = handleWorkflowRpc(makeManager({}), RPC_ENDPOINT, { sessionId: 'sess-missing' })
  assert.ok(unknown && unknown.ok === true)
  assert.equal(unknown.value.hasFlow, false)
  assert.equal(unknown.value.sessionId, 'sess-missing')
  assert.deepEqual(unknown.value.itemStats, { total: 0, completed: 0, inProgress: 0, pending: 0 })
  assert.equal(unknown.value.predicted, null)
  assert.equal(unknown.value.actual, null)
  assert.deepEqual(verifySummaryContract(unknown.value), [])

  // 缺少 sessionId → hasFlow=false 空摘要（不报错）。
  const noSession = handleWorkflowRpc(makeManager({}), RPC_ENDPOINT, {})
  assert.equal(noSession.ok, true)
  assert.equal(noSession.value.hasFlow, false)
  assert.equal(noSession.value.sessionId, null)
  assert.deepEqual(verifySummaryContract(noSession.value), [])

  // payload.id 作为 sessionId 的兼容别名。
  const alias = handleWorkflowRpc(makeManager({}), RPC_ENDPOINT, { id: 'sess-alias' })
  assert.equal(alias.value.sessionId, 'sess-alias')

  // 子会话通过树根回退到根流程。
  const rootFlow = makeFlow({ rootId: 'sess-root' })
  const treeManager = {
    store: {
      peek(sessionId) {
        return sessionId === 'sess-root' ? { rootId: 'sess-root', flow: rootFlow } : null
      },
    },
    resolveTreeRoot(sessionId) {
      return sessionId === 'sess-child' ? 'sess-root' : sessionId
    },
  }
  const child = handleWorkflowRpc(treeManager, RPC_ENDPOINT, { sessionId: 'sess-child' })
  assert.equal(child.ok, true)
  assert.equal(child.value.hasFlow, true)
  assert.equal(child.value.sessionId, 'sess-child')
  assert.equal(child.value.rootId, 'sess-root')
  assert.equal(child.value.predicted.reasonablePercent, '25.0%')

  // 非 workflow/summary 端点返回 null，交给同一 channel 的其它处理器。
  assert.equal(handleWorkflowRpc(makeManager({}), 'subagent-hide/list', {}), null)
  assert.equal(handleWorkflowRpc(makeManager({}), 'workflow/summary-nope', {}), null)

  // 永不抛错：store.peek 抛异常时返回 hasFlow=false。
  const throwing = handleWorkflowRpc(
    { store: { peek() { throw new Error('boom') } }, resolveTreeRoot() { throw new Error('boom') } },
    RPC_ENDPOINT,
    { sessionId: 'sess-x' },
  )
  assert.equal(throwing.ok, true)
  assert.equal(throwing.value.hasFlow, false)
  assert.deepEqual(verifySummaryContract(throwing.value), [])
})

/* -------------------------- 5. locale 与文档契约 ----------------------------- */

test('locale/zh.json 与 locale/en.json 的描述含任务合理率 / 空转比例', () => {
  const locale = readLocale()
  const problems = verifyLocale(locale)
  assert.deepEqual(problems, [], `locale 契约不满足:\n- ${problems.join('\n- ')}`)
  assert.match(locale.zh.meta.description, /任务合理率/)
  assert.match(locale.zh.meta.description, /空转比例/)
  assert.equal(locale.zh.meta.detail, 'docs/DETAIL.md')
  assert.match(locale.en.meta.description, /reasonableness/i)
})

test('文档契约：DESIGNER.md / README.md / docs/DETAIL.md 含指标定义、RPC、面板与验证状态', () => {
  const texts = {
    'DESIGNER.md': readFile('DESIGNER.md'),
    'README.md': readFile('README.md'),
    'docs/DETAIL.md': readFile('docs/DETAIL.md'),
  }
  const problems = verifyDocs(texts)
  assert.deepEqual(problems, [], `文档契约不满足:\n- ${problems.join('\n- ')}`)
  assert.ok(texts['DESIGNER.md'].includes('gui-07-task-reasonableness.png'))
  assert.ok(texts['DESIGNER.md'].includes('gui-metrics-verify.test.mjs'))
})

/* --------------------------- 6. 故意违规样本自检 ----------------------------- */

test('故意违规样本：不一致比例 / 缺字段 / label 改错 / 文档缺端点 / locale 缺词 必须被检查拦截', () => {
  const record = (name, problems, token) => {
    assert.ok(problems.length > 0, `违规样本 [${name}] 未被检查拦截`)
    const joined = problems.join('; ')
    assert.ok(joined.includes(token), `违规样本 [${name}] 失败原因不含预期片段 ${JSON.stringify(token)}: ${joined}`)
    return { name, problems }
  }
  const badRecords = []

  // 基线：原始数据全部通过。
  const summary = summaryFor(makeFlow())
  assert.deepEqual(verifySummaryContract(summary), [])

  // 样本 1：predicted.reasonableRatio 与 1 - idleRatio 不一致（0.9 对 0.75，百分比各自自洽，仅破坏互补关系）。
  const inconsistent = structuredClone(summary)
  inconsistent.predicted.reasonableRatio = 0.9
  inconsistent.predicted.reasonablePercent = '90.0%'
  badRecords.push(record(
    'predicted 合理率与空转比例不一致（0.9 + 0.75 ≠ 1）',
    verifySummaryContract(inconsistent),
    '合理率 + 空转比例 ≠ 1',
  ))
  assert.deepEqual(verifySummaryContract(structuredClone(summary)), [], '恢复原始摘要后应重新通过')

  // 样本 2：缺字段（删除 predicted.packageCount 与 actual 字段）。
  const missingField = structuredClone(summary)
  delete missingField.predicted.packageCount
  badRecords.push(record(
    'predicted 缺少 packageCount 字段',
    verifySummaryContract(missingField),
    '缺少字段 packageCount',
  ))
  const missingTop = structuredClone(summary)
  delete missingTop.actual
  badRecords.push(record(
    '摘要缺少顶层 actual 字段',
    verifySummaryContract(missingTop),
    '缺少顶层字段 actual',
  ))
  assert.deepEqual(verifySummaryContract(structuredClone(summary)), [], '恢复原始摘要后应重新通过')

  // 样本 3：百分位格式错误（0.25 写成 '25%'）与 itemStats 不自洽。
  const badPercent = structuredClone(summary)
  badPercent.predicted.reasonablePercent = '25%'
  badRecords.push(record(
    'predicted.reasonablePercent 格式错误（25% 而非 25.0%）',
    verifySummaryContract(badPercent),
    '不一致',
  ))
  const badStats = structuredClone(summary)
  badStats.itemStats.total = 5
  badRecords.push(record(
    'itemStats.total 与分项之和不一致',
    verifySummaryContract(badStats),
    'itemStats.total(5)',
  ))

  // 样本 4：client.js 标签被改错（内存副本，不写磁盘）。
  const source = readFile('client.js')
  const badSource = source.replace(`label: '${SECTION_LABEL}'`, "label: '任务空转率'")
  assert.notEqual(badSource, source, 'label 替换未生效，坏样本构造失败')
  const badRegs = captureClientRegistrations(badSource).registrations
  badRecords.push(record(
    'client.js 区块 label 改为「任务空转率」',
    verifyClientRegistrations(badRegs, { source: badSource }),
    '区块 label 应为',
  ))
  // 恢复原始源码后复检通过。
  assert.deepEqual(
    verifyClientRegistrations(captureClientRegistrations(source).registrations, { source }),
    [],
    '恢复原始 client.js 后应重新通过',
  )

  // 样本 5：文档缺少 RPC 端点（内存副本）。
  const texts = {
    'DESIGNER.md': readFile('DESIGNER.md'),
    'README.md': readFile('README.md'),
    'docs/DETAIL.md': readFile('docs/DETAIL.md'),
  }
  const badTexts = { ...texts, 'docs/DETAIL.md': texts['docs/DETAIL.md'].replaceAll('workflow/summary', 'workflow/summar') }
  badRecords.push(record(
    'docs/DETAIL.md 缺少 workflow/summary 端点',
    verifyDocs(badTexts),
    'docs/DETAIL.md 缺少关键内容: workflow/summary',
  ))
  assert.deepEqual(verifyDocs(texts), [], '恢复原始文档后应重新通过')

  // 样本 6：locale 中文描述缺少「任务合理率」。
  const locale = readLocale()
  const badLocale = structuredClone(locale)
  badLocale.zh.meta.description = badLocale.zh.meta.description.replaceAll('任务合理率', '空转指标')
  badRecords.push(record(
    'locale/zh.json 描述缺少「任务合理率」',
    verifyLocale(badLocale),
    'locale/zh.json meta.description 未提到 任务合理率',
  ))
  assert.deepEqual(verifyLocale(locale), [], '恢复原始 locale 后应重新通过')

  // 归档坏样本失败输出（证明检查有效），每次运行覆盖。
  const lines = ['故意违规样本自检（检查必须失败 → 恢复后必须通过）', '']
  for (const item of badRecords) {
    lines.push(`[违规样本] ${item.name}`)
    lines.push(`  检查结果: 已拦截（失败，符合预期）`)
    for (const problem of item.problems) lines.push(`  失败输出: ${problem}`)
    lines.push('')
  }
  lines.push(`恢复后复检: 全部通过（${badRecords.length} 个违规样本均被拦截）`)
  const artifactPath = path.join(ROOT, 'test-artifacts', 'gui-metrics-badsamples.txt')
  fs.mkdirSync(path.dirname(artifactPath), { recursive: true })
  fs.writeFileSync(artifactPath, `${lines.join('\n')}\n`, 'utf8')
})
