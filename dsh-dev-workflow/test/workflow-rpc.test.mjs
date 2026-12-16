import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { DevWorkflowManager } from '../lib/workflow.js'
import { createActualMetrics } from '../lib/metrics.js'
import {
  WORKFLOW_SUMMARY_ENDPOINT,
  createWorkflowSummary,
  handleWorkflowRpc,
  sessionIdFromPayload,
} from '../lib/workflow-rpc.js'
import { createSubagentHideStore } from '../lib/subagent-hide-store.js'
import { registerSubagentHideRpc } from '../lib/subagent-hide-rpc.js'
import { makeTmp } from './helpers.mjs'

const EMPTY_SUMMARY = (sessionId) => ({
  hasFlow: false,
  sessionId,
  rootId: null,
  goal: null,
  status: null,
  revision: null,
  itemStats: { total: 0, completed: 0, inProgress: 0, pending: 0 },
  predicted: null,
  actual: null,
  updatedAt: null,
})

function makeManager(t) {
  const dir = makeTmp(t, 'dsh-workflow-rpc-')
  const logs = []
  const ctx = {
    logger() {
      return {
        warn: (message) => logs.push(message),
        info: (message) => logs.push(message),
      }
    },
  }
  const manager = new DevWorkflowManager(ctx, {
    stateDir: dir,
    subagentHide: { stateDir: dir },
    team: false,
  })
  return { manager, dir, logs }
}

function makeItems() {
  return [
    {
      id: 'api',
      title: 'API',
      module: 'api',
      description: '',
      writeScopes: ['src/api/**'],
      dependsOn: [],
      status: 'completed',
      tests: [{ command: 'node --test', result: 'pass', summary: 'ok' }],
      notes: '',
      teamTaskId: null,
      estimatedMinutes: 10,
    },
    {
      id: 'ui',
      title: 'UI',
      module: 'ui',
      description: '',
      writeScopes: ['src/ui/**'],
      dependsOn: [],
      status: 'in_progress',
      tests: [],
      notes: '',
      teamTaskId: null,
      estimatedMinutes: 5,
    },
    {
      id: 'docs',
      title: '文档',
      module: 'docs',
      description: '',
      writeScopes: ['docs/**'],
      dependsOn: ['api'],
      status: 'pending',
      tests: [],
      notes: '',
      teamTaskId: null,
      estimatedMinutes: 5,
    },
  ]
}

function makeFlow(overrides = {}) {
  return {
    goal: '实现登录',
    status: 'active',
    revision: 3,
    items: makeItems(),
    metrics: {
      predicted: {
        kind: 'predicted',
        idleRatio: 0.1234,
        reasonableRatio: 0.8766,
        agentCount: 2,
        packageCount: 2,
        makespanMinutes: 10,
        busyMinutes: 15,
        totalWindowMinutes: 20,
        complete: true,
      },
      actual: null,
      actualFrozen: false,
      updatedAt: 1700000000123,
    },
    updatedAt: '2026-12-16T08:00:00.000Z',
    ...overrides,
  }
}

function saveFlow(manager, rootId, flowOverrides = {}, stateOverrides = {}) {
  const state = {
    version: 1,
    rootId,
    flow: makeFlow(flowOverrides),
    ...stateOverrides,
  }
  manager.store.save(rootId, state)
  return state
}

/* ------------------------------ 有流程摘要 ------------------------------ */

test('workflow/summary: predicted ratios/percents, itemStats and updatedAt', (t) => {
  const { manager } = makeManager(t)
  saveFlow(manager, 'root1')

  const summary = createWorkflowSummary(manager, 'root1')
  assert.equal(summary.hasFlow, true)
  assert.equal(summary.sessionId, 'root1')
  assert.equal(summary.rootId, 'root1')
  assert.equal(summary.goal, '实现登录')
  assert.equal(summary.status, 'active')
  assert.equal(summary.revision, 3)
  assert.deepEqual(summary.itemStats, { total: 3, completed: 1, inProgress: 1, pending: 1 })
  assert.deepEqual(summary.predicted, {
    reasonableRatio: 0.8766,
    idleRatio: 0.1234,
    reasonablePercent: '87.7%',
    idlePercent: '12.3%',
    agentCount: 2,
    packageCount: 2,
    makespanMinutes: 10,
    busyMinutes: 15,
    totalWindowMinutes: 20,
  })
  // 未冻结：UI 显示待计算
  assert.equal(summary.actual, null)
  assert.equal(summary.updatedAt, 1700000000123)
})

test('workflow/summary: legacy predicted without reasonableRatio derives it from idleRatio', (t) => {
  const { manager } = makeManager(t)
  saveFlow(manager, 'root1', {
    metrics: {
      predicted: { kind: 'predicted', idleRatio: 0.25, agentCount: 2, packageCount: 2 },
      actual: null,
      actualFrozen: false,
    },
  })

  const summary = createWorkflowSummary(manager, 'root1')
  assert.equal(summary.predicted.reasonableRatio, 0.75)
  assert.equal(summary.predicted.idleRatio, 0.25)
  assert.equal(summary.predicted.reasonablePercent, '75.0%')
  assert.equal(summary.predicted.idlePercent, '25.0%')
  assert.equal(summary.predicted.agentCount, 2)
  assert.equal(summary.predicted.packageCount, 2)
  assert.equal(summary.predicted.makespanMinutes, null)
  assert.equal(summary.predicted.busyMinutes, null)
  assert.equal(summary.predicted.totalWindowMinutes, null)
  // metrics 无 updatedAt 时回退到 flow.updatedAt（ISO 字符串）解析为毫秒时间戳
  assert.equal(summary.updatedAt, Date.parse('2026-12-16T08:00:00.000Z'))
})

test('workflow/summary: flow without metrics or predicted returns nulls and "—"', (t) => {
  const { manager } = makeManager(t)
  saveFlow(manager, 'root1', { metrics: undefined, updatedAt: undefined })

  const summary = createWorkflowSummary(manager, 'root1')
  assert.equal(summary.hasFlow, true)
  assert.equal(summary.predicted, null)
  assert.equal(summary.actual, null)
  assert.equal(summary.updatedAt, null)

  saveFlow(manager, 'root2', { metrics: { predicted: { idleRatio: 'bad', reasonableRatio: 2 } } })
  const weird = createWorkflowSummary(manager, 'root2')
  assert.equal(weird.predicted.reasonableRatio, 2)
  assert.equal(weird.predicted.reasonablePercent, '—')
  assert.equal(weird.predicted.idleRatio, null)
  assert.equal(weird.predicted.idlePercent, '—')
  assert.equal(weird.actual, null)
})

/* ------------------------------ 实测（actual） ------------------------------ */

test('workflow/summary: actual frozen with observed runs reports reasonable 0.75 / "75.0%"', (t) => {
  const { manager } = makeManager(t)
  const actual = createActualMetrics([
    { agentId: 'a1', startedAt: 0, endedAt: 1000 },
    { agentId: 'a2', startedAt: 0, endedAt: 500 },
  ])
  // 2 个 agent，makespan 1000，busy 1500 → idle 0.25，reasonable 0.75
  assert.equal(actual.idleRatio, 0.25)
  assert.equal(actual.reasonableRatio, 0.75)
  saveFlow(manager, 'root1', {
    metrics: {
      predicted: { kind: 'predicted', idleRatio: 0.1234, reasonableRatio: 0.8766 },
      actual,
      actualFrozen: true,
      updatedAt: 1700000000999,
    },
  })

  const summary = createWorkflowSummary(manager, 'root1')
  assert.deepEqual(summary.actual, {
    frozen: true,
    available: true,
    reasonableRatio: 0.75,
    idleRatio: 0.25,
    reasonablePercent: '75.0%',
    idlePercent: '25.0%',
    agentCount: 2,
    complete: true,
    reason: null,
  })
  assert.equal(summary.updatedAt, 1700000000999)
})

test('workflow/summary: actual frozen but no observed runs returns unavailable placeholder', (t) => {
  const { manager } = makeManager(t)
  saveFlow(manager, 'root1', {
    metrics: { predicted: null, actual: null, actualFrozen: true, updatedAt: 1 },
  })

  const summary = createWorkflowSummary(manager, 'root1')
  assert.deepEqual(summary.actual, {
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
})

test('workflow/summary: actual frozen with incomplete data is unavailable with reason', (t) => {
  const { manager } = makeManager(t)
  const actual = createActualMetrics([{ agentId: 'a1', startedAt: 0, endedAt: null }])
  assert.equal(actual.complete, false)
  saveFlow(manager, 'root1', {
    metrics: { predicted: null, actual, actualFrozen: true },
  })

  const summary = createWorkflowSummary(manager, 'root1')
  assert.equal(summary.actual.frozen, true)
  assert.equal(summary.actual.available, false)
  assert.equal(summary.actual.complete, false)
  assert.equal(summary.actual.idleRatio, null)
  assert.equal(summary.actual.reasonableRatio, null)
  assert.equal(summary.actual.reasonablePercent, '—')
  assert.equal(summary.actual.idlePercent, '—')
  assert.equal(summary.actual.agentCount, 1)
  assert.match(summary.actual.reason, /数据不完整/)
  assert.match(summary.actual.reason, /缺少 endedAt/)
})

test('workflow/summary: actual is null when not frozen even if stale actual data exists', (t) => {
  const { manager } = makeManager(t)
  saveFlow(manager, 'root1', {
    metrics: {
      predicted: null,
      actual: createActualMetrics([{ agentId: 'a1', startedAt: 0, endedAt: 1000 }]),
      actualFrozen: false,
    },
  })

  const summary = createWorkflowSummary(manager, 'root1')
  assert.equal(summary.actual, null)
})

/* ------------------------------ 无流程 / 未知会话 ------------------------------ */

test('workflow/summary: unknown session and no-flow state return hasFlow:false without throwing', (t) => {
  const { manager, dir } = makeManager(t)
  const filesBefore = fs.readdirSync(dir)

  assert.deepEqual(createWorkflowSummary(manager, 'ghost'), EMPTY_SUMMARY('ghost'))
  // 未知会话查询是只读的：不会创建任何 state 文件
  assert.deepEqual(fs.readdirSync(dir), filesBefore)

  // state 存在但 flow 为 null
  manager.store.save('root-null', { version: 1, rootId: 'root-null', flow: null })
  assert.deepEqual(createWorkflowSummary(manager, 'root-null'), EMPTY_SUMMARY('root-null'))

  // 缺失/非法 sessionId 不抛错
  assert.deepEqual(createWorkflowSummary(manager, undefined), EMPTY_SUMMARY(null))
  assert.deepEqual(createWorkflowSummary(manager, null), EMPTY_SUMMARY(null))
  assert.deepEqual(createWorkflowSummary(manager, 42), EMPTY_SUMMARY(null))
  assert.deepEqual(createWorkflowSummary(manager, '   '), EMPTY_SUMMARY(null))
})

/* ------------------------------ 子会话回退树根 ------------------------------ */

test('workflow/summary: child session falls back to tree root flow via parentById', (t) => {
  const { manager } = makeManager(t)
  saveFlow(manager, 'root1')
  manager.parentById.set('child1', 'root1')
  manager.parentById.set('grand1', 'child1')

  const child = createWorkflowSummary(manager, 'child1')
  assert.equal(child.hasFlow, true)
  assert.equal(child.sessionId, 'child1')
  assert.equal(child.rootId, 'root1')
  assert.equal(child.goal, '实现登录')

  const grand = createWorkflowSummary(manager, 'grand1')
  assert.equal(grand.hasFlow, true)
  assert.equal(grand.sessionId, 'grand1')
  assert.equal(grand.rootId, 'root1')

  // 直接命中子会话自身的 flow 时优先使用自身 state
  saveFlow(manager, 'child1', { goal: '子会话自己的流程' }, { rootId: 'child1' })
  const direct = createWorkflowSummary(manager, 'child1')
  assert.equal(direct.hasFlow, true)
  assert.equal(direct.rootId, 'child1')
  assert.equal(direct.goal, '子会话自己的流程')

  // state.rootId 缺失时回退到解析出的树根
  saveFlow(manager, 'treeRoot', { goal: '树根流程' }, { rootId: undefined })
  manager.parentById.set('leaf2', 'treeRoot')
  const leaf = createWorkflowSummary(manager, 'leaf2')
  assert.equal(leaf.hasFlow, true)
  assert.equal(leaf.sessionId, 'leaf2')
  assert.equal(leaf.rootId, 'treeRoot')
  assert.equal(leaf.goal, '树根流程')
})

/* ------------------------------ RPC 分发与注册 ------------------------------ */

test('handleWorkflowRpc: wraps summary results and returns null for other endpoints', (t) => {
  const { manager } = makeManager(t)
  saveFlow(manager, 'root1')

  assert.equal(handleWorkflowRpc(manager, 'subagent-hide/list', { parentId: 'p1' }), null)
  assert.equal(handleWorkflowRpc(manager, 'nope', {}), null)

  const viaSessionId = handleWorkflowRpc(manager, WORKFLOW_SUMMARY_ENDPOINT, { sessionId: 'root1' })
  assert.equal(viaSessionId.ok, true)
  assert.equal(viaSessionId.value.hasFlow, true)
  assert.equal(viaSessionId.value.sessionId, 'root1')

  // 兼容 payload.id
  const viaId = handleWorkflowRpc(manager, 'workflow/summary', { id: 'root1' })
  assert.equal(viaId.ok, true)
  assert.equal(viaId.value.goal, '实现登录')
  assert.equal(sessionIdFromPayload({ id: 'root1' }), 'root1')
  assert.equal(sessionIdFromPayload({ sessionId: 'root1', id: 'other' }), 'root1')
  assert.equal(sessionIdFromPayload({}), undefined)
  assert.equal(sessionIdFromPayload(null), undefined)

  // 无流程/未知会话仍是成功结果（hasFlow:false），不抛错
  const unknown = handleWorkflowRpc(manager, 'workflow/summary', { sessionId: 'ghost' })
  assert.deepEqual(unknown, { ok: true, value: EMPTY_SUMMARY('ghost') })
  const missing = handleWorkflowRpc(manager, 'workflow/summary', {})
  assert.deepEqual(missing, { ok: true, value: EMPTY_SUMMARY(null) })
})

test('registerSubagentHideRpc: workflow/summary and subagent-hide/* share one channel handler', async (t) => {
  const { manager, dir } = makeManager(t)
  saveFlow(manager, 'root1')
  const store = createSubagentHideStore({ stateDir: dir, file: 'subagent-hide.json' })

  const calls = []
  let handler
  const ctx = {
    get(name) {
      if (name !== 'connection') return undefined
      return {
        rpc: {
          handle(channel, fn) {
            calls.push(channel)
            handler = fn
            return async () => {
              calls.push('disposed')
            }
          },
        },
      }
    },
  }
  const reg = registerSubagentHideRpc(ctx, store, {
    enabled: true,
    workflowHandler: (endpoint, payload) => handleWorkflowRpc(manager, endpoint, payload),
  })
  assert.ok(reg)
  assert.equal(reg.channel, '/dsh-dev-workflow')
  // 同一个 channel 只注册一次
  assert.deepEqual(calls, ['/dsh-dev-workflow'])
  assert.ok(reg.endpoints.includes('workflow/summary'))
  assert.ok(reg.endpoints.includes('subagent-hide/list'))
  assert.ok(reg.endpoints.includes('subagent-hide/hide'))
  assert.equal(typeof handler, 'function')

  // workflow 端点
  const summaryResult = await handler('workflow/summary', { sessionId: 'root1' })
  assert.equal(summaryResult.ok, true)
  assert.equal(summaryResult.value.hasFlow, true)
  assert.equal(summaryResult.value.predicted.reasonablePercent, '87.7%')
  const byIdResult = await handler('workflow/summary', { id: 'root1' })
  assert.equal(byIdResult.ok, true)
  assert.equal(byIdResult.value.sessionId, 'root1')

  // 原有 subagent-hide 端点行为不变
  assert.deepEqual(await handler('subagent-hide/list', { parentId: 'p1' }), {
    ok: true,
    value: { parentId: 'p1', hidden: [] },
  })
  assert.deepEqual(await handler('subagent-hide/hide', { parentId: 'p1', childId: 'c1' }), {
    ok: true,
    value: { parentId: 'p1', hidden: ['c1'] },
  })
  assert.deepEqual(await handler('subagent-hide/unhide', { parentId: 'p1', childId: 'c1' }), {
    ok: true,
    value: { parentId: 'p1', hidden: [] },
  })
  assert.deepEqual(await handler('set', { parentId: 'p1', childIds: ['c2'] }), {
    ok: true,
    value: { parentId: 'p1', hidden: ['c2'] },
  })

  // 未知端点仍返回 not-found
  for (const endpoint of ['nope', 'workflow/unknown']) {
    const result = await handler(endpoint, { parentId: 'p1', sessionId: 'root1' })
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'not-found')
  }

  await reg.dispose()
  assert.deepEqual(calls, ['/dsh-dev-workflow', 'disposed'])

  // 无 connection：即使提供 workflowHandler 也静默返回 null
  const workflowHandler = (endpoint, payload) => handleWorkflowRpc(manager, endpoint, payload)
  assert.equal(registerSubagentHideRpc({}, store, { enabled: true, workflowHandler }), null)
  assert.equal(registerSubagentHideRpc({ get: () => undefined }, store, { enabled: true, workflowHandler }), null)
  assert.equal(registerSubagentHideRpc({ connection: { rpc: { handle() {} } } }, store, { enabled: false, workflowHandler }), null)

  // 未传 workflowHandler 时 workflow/summary 不会命中，落回 subagent-hide 的 not-found
  const plain = registerSubagentHideRpc(ctx, store, { enabled: true })
  assert.ok(plain)
  assert.ok(plain.endpoints.includes('workflow/summary'))
  const plainResult = await handler('workflow/summary', { sessionId: 'root1' })
  assert.equal(plainResult.ok, false)
  assert.equal(plainResult.error.code, 'not-found')
})