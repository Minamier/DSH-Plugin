import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { DevWorkflowManager } from '../lib/workflow.js'
import { makeWorld, passReview, failReview, steerText } from './helpers.mjs'

const evaluationActivations = (world) => world.activations.filter((spec) => spec.label === '任务评估')
const reviewActivations = (world) => world.activations.filter((spec) => spec.label !== '任务评估')

function makeManager(world, extra = {}) {
  return new DevWorkflowManager(world.ctx, {
    stateDir: world.stateDir,
    team: true,
    maxReviewRounds: 3,
    reviewTimeoutMs: 60000,
    ...extra,
  })
}

const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])

test('createPlan enables Team, creates dependent tasks and syncs the task bar', async (t) => {
  const world = makeWorld(t)
  const manager = makeManager(world)
  const result = await manager.createPlan(world.root, {
    goal: '实现登录',
    items: [
      { id: 'api', title: 'API', writeScopes: ['src/api/**'] },
      { id: 'page', title: '页面', writeScopes: ['src/ui/Login.tsx'], dependsOn: ['api'] },
    ],
  })
  assert.match(result, /开发流程已创建/)
  assert.equal(world.team.enabled.get('root1'), true)
  assert.equal(world.team.tasks.size, 2)
  assert.equal(evaluationActivations(world).length, 1)
  assert.equal(evaluationActivations(world)[0].delivery, 'caller')
  assert.equal(world.disposed.length, 1)
  const tasks = [...world.team.tasks.values()]
  const apiTask = tasks.find((task) => task.subject.includes('[api]'))
  const pageTask = tasks.find((task) => task.subject.includes('[page]'))
  assert.deepEqual(pageTask.blockedBy, [apiTask.id])
  const todoEvents = world.session.events.filter((event) => event.type === 'todo/write')
  assert.equal(todoEvents.length, 1)
  assert.deepEqual(todoEvents[0].data.todos, [
    { content: 'api · API', status: 'pending' },
    { content: 'page · 页面', status: 'pending' },
  ])
  const flow = manager.store.load('root1').flow
  assert.equal(flow.items.length, 2)
  assert.equal(flow.requiresScreenshots, true)
  await assert.rejects(
    () => manager.createPlan(world.root, { goal: 'again', items: [{ id: 'x', title: 'X', writeScopes: ['src/x.js'] }] }),
    /已存在进行中的开发流程/,
  )
})

test('rejects invalid plans', async (t) => {
  const world = makeWorld(t)
  const manager = makeManager(world)
  await assert.rejects(
    () => manager.createPlan(world.root, { goal: 'g', items: [] }),
    /至少包含一个任务模块/,
  )
  await assert.rejects(
    () => manager.createPlan(world.root, { goal: 'g', items: [{ id: 'a', title: 'A', writeScopes: ['../x.js'] }] }),
    /不能包含 \.\./,
  )
  await assert.rejects(
    () => manager.createPlan(world.root, {
      goal: 'g',
      items: [
        { id: 'a', title: 'A', writeScopes: ['src/a.js'], dependsOn: ['b'] },
        { id: 'b', title: 'B', writeScopes: ['src/b.js'], dependsOn: ['a'] },
      ],
    }),
    /依赖存在循环/,
  )
  assert.equal(world.team.tasks.size, 0)
})

test('refuses to start development in a C-drive workspace', async (t) => {
  const world = makeWorld(t)
  const originalCwd = world.session.header.cwd
  world.session.header.cwd = 'C:/repo'
  const manager = makeManager(world)
  await assert.rejects(
    () => manager.createPlan(world.root, { goal: 'g', items: [{ id: 'a', title: 'A', writeScopes: ['src/a.js'] }] }),
    /禁止在 C 盘/,
  )
  assert.equal(world.team.tasks.size, 0)
  world.session.header.cwd = originalCwd
})

test('updatePlan requires tests and a subagent-owned completed team task', async (t) => {
  const world = makeWorld(t)
  const manager = makeManager(world)
  await manager.createPlan(world.root, { goal: 'g', items: [{ id: 'core', title: '核心', writeScopes: ['src/core.js'] }] })
  const flow = manager.store.load('root1').flow
  const taskId = flow.items[0].teamTaskId

  await assert.rejects(
    () => manager.updatePlan(world.root, { items: [{ id: 'core', status: 'completed' }] }),
    /至少一条测试记录/,
  )
  await assert.rejects(
    () => manager.updatePlan(world.root, {
      items: [{ id: 'core', status: 'completed', tests: [{ command: 'npm test', result: 'pass' }] }],
    }),
    /尚未在 Team 任务板上完成/,
  )
  world.team.completeBy(taskId, 'root1')
  await assert.rejects(
    () => manager.updatePlan(world.root, {
      items: [{ id: 'core', status: 'completed', tests: [{ command: 'npm test', result: 'pass' }] }],
    }),
    /必须由子agent（非 lead）认领并完成/,
  )
  world.team.completeBy(taskId)
  const result = await manager.updatePlan(world.root, {
    items: [{ id: 'core', status: 'completed', tests: [{ command: 'npm test', result: 'pass', summary: '5 passed' }] }],
    summary: 'done',
  })
  assert.match(result, /进度：1\/1/)
  const updated = manager.store.load('root1').flow
  assert.equal(updated.revision, 2)
  assert.equal(updated.items[0].status, 'completed')
  assert.equal(world.session.events.filter((event) => event.type === 'todo/write').at(-1).data.todos[0].status, 'completed')
})

test('updatePlan appends new items and creates their team tasks', async (t) => {
  const world = makeWorld(t)
  const manager = makeManager(world)
  await manager.createPlan(world.root, { goal: 'g', items: [{ id: 'a', title: 'A', writeScopes: ['src/a.js'] }] })
  const firstTaskId = manager.store.load('root1').flow.items[0].teamTaskId
  const result = await manager.updatePlan(world.root, {
    newItems: [{ id: 'b', title: 'B', writeScopes: ['src/b.js'], dependsOn: ['a'] }],
  })
  assert.match(result, /进度：0\/2/)
  const flow = manager.store.load('root1').flow
  assert.equal(flow.items.length, 2)
  const b = flow.items.find((item) => item.id === 'b')
  assert.ok(b.teamTaskId)
  const bobTask = [...world.team.tasks.values()].find((task) => task.id === b.teamTaskId)
  assert.deepEqual(bobTask.blockedBy, [firstTaskId])
})

test('requires screenshots for UI work and nudges only once before failing', async (t) => {
  const world = makeWorld(t)
  const manager = makeManager(world)
  await manager.createPlan(world.root, {
    goal: '页面',
    ui: true,
    items: [{ id: 'page', title: '页面', writeScopes: ['src/app.js'] }],
  })
  const flow = manager.store.load('root1').flow
  world.team.completeBy(flow.items[0].teamTaskId)
  await manager.updatePlan(world.root, {
    items: [{ id: 'page', status: 'completed', tests: [{ command: 'npm test', result: 'pass' }] }],
  })
  await manager.onTurnStopping({ agent: world.root })
  let current = manager.store.load('root1').flow
  assert.equal(current.status, 'active')
  assert.equal(current.round, 0)
  assert.equal(reviewActivations(world).length, 0)
  assert.match(steerText(world), /缺少完成证据/)
  await manager.onTurnStopping({ agent: world.root })
  current = manager.store.load('root1').flow
  assert.equal(current.status, 'exhausted')
  assert.match(steerText(world), /流程已结束/)
})

test('accepts a real screenshot, runs review once and marks the flow passed', async (t) => {
  const world = makeWorld(t)
  const manager = makeManager(world)
  await manager.createPlan(world.root, {
    goal: '页面',
    ui: true,
    items: [{ id: 'page', title: '页面', writeScopes: ['src/app.js'] }],
  })
  const flow = manager.store.load('root1').flow
  world.team.completeBy(flow.items[0].teamTaskId)
  await manager.updatePlan(world.root, {
    items: [{ id: 'page', status: 'completed', tests: [{ command: 'npm test', result: 'pass' }] }],
  })
  fs.writeFileSync(path.join(world.cwd, 'shot.png'), pngBytes)
  await assert.rejects(
    () => manager.updatePlan(world.root, { screenshots: ['missing.png'] }),
    /截图文件不存在/,
  )
  fs.writeFileSync(path.join(world.cwd, 'fake.png'), 'not an image')
  await assert.rejects(
    () => manager.updatePlan(world.root, { screenshots: ['fake.png'] }),
    /不是有效图片/,
  )
  await manager.updatePlan(world.root, { screenshots: ['shot.png'] })
  world.reviewState.result = passReview()
  await manager.onTurnStopping({ agent: world.root })
  const updated = manager.store.load('root1').flow
  assert.equal(updated.status, 'passed')
  assert.equal(updated.round, 1)
  assert.equal(reviewActivations(world).length, 1)
  const review = reviewActivations(world)[0]
  assert.equal(review.provider, 'spawn')
  assert.equal(review.delivery, 'caller')
  assert.equal(review.parent, world.root)
  assert.ok(review.outputSchema)
  assert.equal(world.disposed.length, 2)
  assert.equal(world.disposed.at(-1).name, review.name)
  assert.match(steerText(world), /审核通过/)
})

test('failed reviews steer fixes and exhaust after three rounds', async (t) => {
  const world = makeWorld(t)
  const manager = makeManager(world)
  await manager.createPlan(world.root, { goal: 'g', items: [{ id: 'core', title: '核心', writeScopes: ['src/core.js'] }] })
  const flow = manager.store.load('root1').flow
  world.team.completeBy(flow.items[0].teamTaskId)
  await manager.updatePlan(world.root, {
    items: [{ id: 'core', status: 'completed', tests: [{ command: 'npm test', result: 'pass' }] }],
  })
  world.reviewState.result = failReview()

  await manager.onTurnStopping({ agent: world.root })
  let current = manager.store.load('root1').flow
  assert.equal(current.status, 'active')
  assert.equal(current.round, 1)
  assert.match(steerText(world), /第 1\/3 轮独立测试审核未通过/)
  assert.match(steerText(world), /unit test broken/)

  await manager.updatePlan(world.root, { items: [{ id: 'core', notes: 'fix 1' }] })
  await manager.onTurnStopping({ agent: world.root })
  current = manager.store.load('root1').flow
  assert.equal(current.round, 2)
  assert.equal(current.status, 'active')

  await manager.updatePlan(world.root, { items: [{ id: 'core', notes: 'fix 2' }] })
  await manager.onTurnStopping({ agent: world.root })
  current = manager.store.load('root1').flow
  assert.equal(current.round, 3)
  assert.equal(current.status, 'exhausted')
  assert.match(steerText(world), /已达到最多 3 轮上限/)
  await assert.rejects(
    () => manager.updatePlan(world.root, { items: [{ id: 'core', notes: 'fix 3' }] }),
    /流程已结束/,
  )
})

test('stops an unproductive fail loop when the revision does not change', async (t) => {
  const world = makeWorld(t)
  const manager = makeManager(world)
  await manager.createPlan(world.root, { goal: 'g', items: [{ id: 'core', title: '核心', writeScopes: ['src/core.js'] }] })
  const flow = manager.store.load('root1').flow
  world.team.completeBy(flow.items[0].teamTaskId)
  await manager.updatePlan(world.root, {
    items: [{ id: 'core', status: 'completed', tests: [{ command: 'npm test', result: 'pass' }] }],
  })
  world.reviewState.result = failReview()
  await manager.onTurnStopping({ agent: world.root })
  await manager.onTurnStopping({ agent: world.root })
  const current = manager.store.load('root1').flow
  assert.equal(current.status, 'exhausted')
  assert.match(current.review.summary, /未修改任务证据/)
  assert.equal(reviewActivations(world).length, 1)
})

test('treats a failed review subagent as a failed round', async (t) => {
  const world = makeWorld(t)
  const manager = makeManager(world)
  await manager.createPlan(world.root, { goal: 'g', items: [{ id: 'core', title: '核心', writeScopes: ['src/core.js'] }] })
  const flow = manager.store.load('root1').flow
  world.team.completeBy(flow.items[0].teamTaskId)
  await manager.updatePlan(world.root, {
    items: [{ id: 'core', status: 'completed', tests: [{ command: 'npm test', result: 'pass' }] }],
  })
  world.reviewState.result = { stopReason: 'error', diagnostic: 'boom', structured: null, output: [] }
  await manager.onTurnStopping({ agent: world.root })
  const current = manager.store.load('root1').flow
  assert.equal(current.round, 1)
  assert.equal(current.status, 'active')
  assert.match(current.review.summary, /stopReason=error/)
  assert.match(steerText(world), /第 1\/3 轮独立测试审核未通过/)
})

function splitMergeEvaluation() {
  return {
    projectComplexity: 4,
    thresholdReason: '测试阈值：大模块按范围拆分，无冲突小模块合并',
    thresholds: {
      splitMinutes: 120,
      mergeMinutes: 20,
      maxPackageMinutes: 60,
      complexitySplitAt: 4,
      complexityMergeAt: 2,
    },
    modules: [
      { id: 'big', complexity: 4, estimatedMinutes: 100, recommendation: 'split', reason: '复杂度过高，需要按范围拆分' },
      { id: 'small1', complexity: 2, estimatedMinutes: 8, recommendation: 'merge', reason: '小模块可与无冲突模块合并' },
      { id: 'small2', complexity: 2, estimatedMinutes: 9, recommendation: 'merge', reason: '小模块可与无冲突模块合并' },
    ],
    packages: [
      {
        id: 'big-a',
        title: '大模块 A',
        module: 'core',
        description: '大模块前半部分',
        writeScopes: ['src/core/a/**'],
        dependsOn: [],
        originalIds: ['big'],
        estimatedMinutes: 50,
        complexity: 2,
        recommendation: 'split',
        reason: '按目录范围拆分大模块',
      },
      {
        id: 'big-b',
        title: '大模块 B',
        module: 'core',
        description: '大模块后半部分',
        writeScopes: ['src/core/b/**'],
        dependsOn: [],
        originalIds: ['big'],
        estimatedMinutes: 50,
        complexity: 2,
        recommendation: 'split',
        reason: '按目录范围拆分大模块',
      },
      {
        id: 'util',
        title: '工具合并包',
        module: 'util',
        description: '合并两个小工具模块',
        writeScopes: ['src/util/a.js', 'src/util/b.js'],
        dependsOn: ['big-a'],
        originalIds: ['small1', 'small2'],
        estimatedMinutes: 17,
        complexity: 2,
        recommendation: 'merge',
        reason: '无冲突小模块合并为一个团队任务',
      },
    ],
  }
}

test('createPlan uses evaluation packages for flow items, team tasks, todo and summary', async (t) => {
  const world = makeWorld(t)
  const manager = makeManager(world)
  world.setEvaluation(splitMergeEvaluation())
  const result = await manager.createPlan(world.root, {
    goal: '大改造',
    items: [
      { id: 'big', title: '大模块', writeScopes: ['src/core/a/**', 'src/core/b/**'] },
      { id: 'small1', title: '小工具 A', writeScopes: ['src/util/a.js'] },
      { id: 'small2', title: '小工具 B', writeScopes: ['src/util/b.js'] },
    ],
  })
  assert.match(result, /原模块 3 个 → 最终工作包 3 个/)
  assert.match(result, /项目复杂度 4\/5/)
  assert.match(result, /评估阈值：/)
  assert.match(result, /阈值理由：测试阈值/)
  assert.match(result, /拆分：原模块 big/)
  assert.match(result, /合并：原模块 small1 \+ small2 合并为工作包 util/)
  assert.match(result, /动作=拆分/)
  assert.match(result, /动作=合并/)
  assert.match(result, /预估任务合理率 58\.2%（空转比例 41\.8%）/)
  const flow = manager.store.load('root1').flow
  assert.deepEqual(flow.items.map((item) => item.id), ['big-a', 'big-b', 'util'])
  const util = flow.items.find((item) => item.id === 'util')
  assert.deepEqual(util.originalIds, ['small1', 'small2'])
  assert.equal(util.estimatedMinutes, 17)
  assert.equal(util.complexity, 2)
  assert.equal(util.recommendation, 'merge')
  assert.match(util.reason, /无冲突小模块合并/)
  const bigA = flow.items.find((item) => item.id === 'big-a')
  assert.deepEqual(bigA.originalIds, ['big'])
  assert.equal(bigA.estimatedMinutes, 50)
  assert.equal(bigA.recommendation, 'split')
  assert.equal(flow.evaluation.projectComplexity, 4)
  assert.deepEqual(flow.evaluation.thresholds, splitMergeEvaluation().thresholds)
  assert.equal(flow.evaluation.modules.length, 3)
  assert.equal(flow.evaluation.thresholdReason, '测试阈值：大模块按范围拆分，无冲突小模块合并')
  assert.ok(flow.metrics.predicted)
  // makespan=67，n=3，busy=117，total=201 → idle=84/201，合理率=117/201
  assert.ok(Math.abs(flow.metrics.predicted.idleRatio - 84 / 201) < 1e-12)
  assert.ok(Math.abs(flow.metrics.predicted.reasonableRatio - 117 / 201) < 1e-12)
  assert.equal(flow.metrics.actual, null)
  assert.equal(flow.metrics.actualFrozen, false)
  assert.deepEqual(flow.subagentRuns, [])
  assert.equal(world.team.tasks.size, 3)
  const subjects = [...world.team.tasks.values()].map((task) => task.subject)
  assert.ok(subjects.some((subject) => subject.includes('[big-a]')))
  assert.ok(subjects.some((subject) => subject.includes('[big-b]')))
  assert.ok(subjects.some((subject) => subject.includes('[util]')))
  const todo = world.session.events.filter((event) => event.type === 'todo/write').at(-1).data.todos
  assert.deepEqual(todo.map((entry) => entry.content), ['big-a · 大模块 A', 'big-b · 大模块 B', 'util · 工具合并包'])
  const utilTask = [...world.team.tasks.values()].find((task) => task.subject.includes('[util]'))
  const bigATask = [...world.team.tasks.values()].find((task) => task.subject.includes('[big-a]'))
  assert.deepEqual(utilTask.blockedBy, [bigATask.id])
  assert.ok(flow.items.every((item) => item.teamTaskId))
})

test('dev_status shows evaluation summary and predicted/actual idle metric states', async (t) => {
  const world = makeWorld(t)
  const manager = makeManager(world)
  world.setEvaluation(splitMergeEvaluation())
  await manager.createPlan(world.root, {
    goal: '大改造',
    items: [
      { id: 'big', title: '大模块', writeScopes: ['src/core/a/**', 'src/core/b/**'] },
      { id: 'small1', title: '小工具 A', writeScopes: ['src/util/a.js'] },
      { id: 'small2', title: '小工具 B', writeScopes: ['src/util/b.js'] },
    ],
  })
  let status = await manager.status(world.root)
  assert.match(status, /任务评估：/)
  assert.match(status, /原模块 3 个 → 最终工作包 3 个/)
  assert.match(status, /阈值理由：测试阈值/)
  assert.match(status, /拆分：原模块 big/)
  assert.match(status, /合并：原模块 small1 \+ small2 合并为工作包 util/)
  assert.match(status, /big-a：预计 50 分钟，复杂度 2\/5，动作=拆分，originalIds=big；理由：.*；依赖=无/)
  assert.match(status, /util：预计 17 分钟，复杂度 2\/5，动作=合并，originalIds=small1, small2/)
  assert.match(status, /任务合理率与空转比例：/)
  assert.match(status, /预估任务合理率 58\.2%（空转比例 41\.8%）/)
  assert.match(status, /实测空转：待全部模块完成后计算/)
  assert.match(status, /实测任务合理率：待全部模块完成后计算（空转比例：待全部模块完成后计算）/)
  const flow = manager.store.load('root1').flow
  for (const item of flow.items) world.team.completeBy(item.teamTaskId)
  await manager.updatePlan(world.root, {
    items: flow.items.map((item) => ({ id: item.id, status: 'completed', tests: [{ command: 'node test', result: 'pass' }] })),
  })
  status = await manager.status(world.root)
  assert.match(status, /实测空转：暂无可用数据（未观察到执行子agent）/)
  assert.doesNotMatch(status, /实测空转：待全部模块完成后计算/)
})

test('evaluation failures are fail-closed: no state, no team tasks, no todo writes', async (t) => {
  const assertNoSideEffects = (world, manager) => {
    assert.equal(world.team.tasks.size, 0)
    assert.equal(world.session.events.filter((event) => event.type === 'todo/write').length, 0)
    assert.equal(manager.store.load('root1'), null)
    assert.deepEqual(fs.readdirSync(world.stateDir), [])
  }
  const args = { goal: 'g', items: [{ id: 'a', title: 'A', writeScopes: ['src/a.js'] }] }

  {
    const world = makeWorld(t)
    const manager = makeManager(world)
    world.provider.capabilities.outputSchema = false
    await assert.rejects(() => manager.createPlan(world.root, args), /不支持结构化输出/)
    assertNoSideEffects(world, manager)
    assert.equal(world.activations.length, 0)
    assert.equal(world.disposed.length, 0)
  }
  {
    const world = makeWorld(t)
    const manager = makeManager(world)
    world.setEvaluation({ stopReason: 'completed', structured: null, output: 'not json at all' })
    await assert.rejects(() => manager.createPlan(world.root, args), /没有返回结构化评估结果/)
    assertNoSideEffects(world, manager)
    assert.equal(world.disposed.length, 1)
  }
  {
    const world = makeWorld(t)
    const manager = makeManager(world)
    world.setEvaluation({ stopReason: 'error', diagnostic: 'boom', structured: null, output: [] })
    await assert.rejects(() => manager.createPlan(world.root, args), /未正常结束/)
    assertNoSideEffects(world, manager)
    assert.equal(world.disposed.length, 1)
  }
  {
    const world = makeWorld(t)
    const manager = makeManager(world)
    world.setEvaluation({ projectComplexity: 2, thresholdReason: '有理由但没有阈值' })
    await assert.rejects(() => manager.createPlan(world.root, args), /thresholds|阈值/)
    assertNoSideEffects(world, manager)
    assert.equal(world.disposed.length, 1)
  }
  {
    const world = makeWorld(t)
    const manager = makeManager(world)
    world.setEvaluation(() => Promise.reject(new Error('eval crashed')))
    await assert.rejects(() => manager.createPlan(world.root, args), /独立任务评估子agent执行失败：eval crashed/)
    assertNoSideEffects(world, manager)
    assert.equal(world.disposed.length, 1)
  }
  {
    const world = makeWorld(t)
    const manager = makeManager(world, { evalTimeoutMs: 40 })
    world.setEvaluation(() => new Promise(() => {}))
    await assert.rejects(() => manager.createPlan(world.root, args), /任务评估超时（40ms）/)
    assertNoSideEffects(world, manager)
    assert.equal(world.disposed.length, 1)
  }
})

test('subagent runs are attributed through parent chains and freeze actual metrics on completion', async (t) => {
  const world = makeWorld(t)
  const manager = makeManager(world)
  let now = 1000000
  const originalNow = Date.now
  Date.now = () => now
  t.after(() => {
    Date.now = originalNow
  })
  await manager.createPlan(world.root, {
    goal: 'g',
    items: [
      { id: 'a', title: 'A', writeScopes: ['src/a.js'] },
      { id: 'b', title: 'B', writeScopes: ['src/b.js'] },
    ],
  })
  let flow = manager.store.load('root1').flow
  assert.deepEqual(flow.subagentRuns, [])

  manager.onSubagentStart({ runId: 'run-a', provider: 'spawn', parentSessionId: 'root1', id: 'sub-a', local: true })
  now += 100
  manager.onSubagentStart({ runId: 'run-b', provider: 'spawn', parentSessionId: 'sub-a', id: 'sub-b', local: true })
  now += 300
  manager.onSubagentEnd({ runId: 'run-a', provider: 'spawn', parentSessionId: 'root1', id: 'sub-a', local: true, stopReason: 'completed' })
  now += 200
  manager.onSubagentEnd({ runId: 'run-b', provider: 'spawn', parentSessionId: 'sub-a', id: 'sub-b', local: true, stopReason: 'completed' })

  flow = manager.store.load('root1').flow
  assert.equal(flow.subagentRuns.length, 2)
  assert.deepEqual(flow.subagentRuns.map((run) => ({ runId: run.runId, agentId: run.agentId, parentSessionId: run.parentSessionId })), [
    { runId: 'run-a', agentId: 'sub-a', parentSessionId: 'root1' },
    { runId: 'run-b', agentId: 'sub-b', parentSessionId: 'sub-a' },
  ])
  assert.ok(flow.subagentRuns.every((run) => run.endedAt !== null && run.complete === true))
  assert.equal(flow.metrics.actualFrozen, false)
  assert.equal(flow.metrics.actual, null)
  assert.equal(flow.revision, 1)

  world.team.completeBy(flow.items.find((item) => item.id === 'a').teamTaskId)
  await manager.updatePlan(world.root, {
    items: [{ id: 'a', status: 'completed', tests: [{ command: 'node test', result: 'pass' }] }],
  })
  flow = manager.store.load('root1').flow
  assert.equal(flow.metrics.actualFrozen, false)
  assert.equal(flow.metrics.actual, null)

  world.team.completeBy(flow.items.find((item) => item.id === 'b').teamTaskId)
  await manager.updatePlan(world.root, {
    items: [{ id: 'b', status: 'completed', tests: [{ command: 'node test', result: 'pass' }] }],
  })
  flow = manager.store.load('root1').flow
  assert.equal(flow.metrics.actualFrozen, true)
  assert.equal(flow.metrics.actual.complete, true)
  assert.equal(flow.metrics.actual.agentCount, 2)
  assert.equal(flow.metrics.actual.runCount, 2)
  assert.equal(flow.metrics.actual.makespanMs, 600)
  assert.equal(flow.metrics.actual.busyMs, 900)
  assert.equal(flow.metrics.actual.totalWindowMs, 1200)
  assert.equal(flow.metrics.actual.idleRatio, 0.25)
  assert.equal(flow.metrics.actual.reasonableRatio, 0.75)
  const frozen = structuredClone(flow.metrics.actual)

  // 冻结后启动的审核子agent（以及其嵌套子agent）不改变实测指标与 runs
  now += 1000
  manager.onSubagentStart({ runId: 'run-review', provider: 'spawn', parentSessionId: 'root1', id: 'sub-review', local: true })
  manager.onSubagentStart({ runId: 'run-review-child', provider: 'spawn', parentSessionId: 'sub-review', id: 'sub-review-child', local: true })
  now += 500
  manager.onSubagentEnd({ runId: 'run-review-child', provider: 'spawn', parentSessionId: 'sub-review', id: 'sub-review-child', local: true, stopReason: 'completed' })
  manager.onSubagentEnd({ runId: 'run-review', provider: 'spawn', parentSessionId: 'root1', id: 'sub-review', local: true, stopReason: 'completed' })
  flow = manager.store.load('root1').flow
  assert.deepEqual(flow.metrics.actual, frozen)
  assert.equal(flow.subagentRuns.length, 2)

  world.reviewState.result = passReview()
  await manager.onTurnStopping({ agent: world.root })
  const afterReview = manager.store.load('root1').flow
  assert.equal(afterReview.status, 'passed')
  assert.deepEqual(afterReview.metrics.actual, frozen)
  const status = await manager.status(world.root)
  assert.match(status, /实测任务合理率 75\.0%（空转比例 25\.0%）/)
  assert.match(status, /实测空转 25\.0%/)
})

test('missing subagent end or no observed runs never fabricates an actual idle ratio', async (t) => {
  {
    const world = makeWorld(t)
    const manager = makeManager(world)
    await manager.createPlan(world.root, { goal: 'g', items: [{ id: 'a', title: 'A', writeScopes: ['src/a.js'] }] })
    let flow = manager.store.load('root1').flow
    manager.onSubagentStart({ runId: 'run-open', provider: 'spawn', parentSessionId: 'root1', id: 'sub-a', local: true })
    flow = manager.store.load('root1').flow
    assert.equal(flow.subagentRuns.length, 1)
    assert.equal(flow.subagentRuns[0].endedAt, null)
    assert.equal(flow.subagentRuns[0].complete, false)
    world.team.completeBy(flow.items[0].teamTaskId)
    await manager.updatePlan(world.root, {
      items: [{ id: 'a', status: 'completed', tests: [{ command: 'node test', result: 'pass' }] }],
    })
    flow = manager.store.load('root1').flow
    assert.equal(flow.metrics.actualFrozen, true)
    assert.equal(flow.metrics.actual.complete, false)
    assert.equal(flow.metrics.actual.idleRatio, null)
    assert.equal(flow.metrics.actual.reasonableRatio, null)
    assert.equal(flow.metrics.actual.missingCount, 1)
    const status = await manager.status(world.root)
    assert.match(status, /实测空转不可用/)
    assert.match(status, /实测任务合理率 —（空转比例 —）/)
    assert.match(status, /缺失 1 条/)
    assert.doesNotMatch(status, /实测空转比例：0\.0%/)
    assert.doesNotMatch(status, /实测任务合理率 100\.0%/)
  }
  {
    const world = makeWorld(t)
    const manager = makeManager(world)
    await manager.createPlan(world.root, { goal: 'g', items: [{ id: 'a', title: 'A', writeScopes: ['src/a.js'] }] })
    const flow = manager.store.load('root1').flow
    world.team.completeBy(flow.items[0].teamTaskId)
    await manager.updatePlan(world.root, {
      items: [{ id: 'a', status: 'completed', tests: [{ command: 'node test', result: 'pass' }] }],
    })
    const updated = manager.store.load('root1').flow
    assert.equal(updated.metrics.actualFrozen, true)
    assert.equal(updated.metrics.actual, null)
    const status = await manager.status(world.root)
    assert.match(status, /实测空转：暂无可用数据（未观察到执行子agent）/)
  }
})

test('old flow without evaluation/metrics still updates and reports status', async (t) => {
  const world = makeWorld(t)
  const manager = makeManager(world, { team: false })
  const now = new Date().toISOString()
  const oldState = {
    version: 1,
    rootId: 'root1',
    flow: {
      goal: '旧流程',
      description: '',
      ui: false,
      requiresScreenshots: false,
      items: [
        {
          id: 'old',
          title: '旧模块',
          module: null,
          description: '',
          writeScopes: ['src/old.js'],
          dependsOn: [],
          status: 'in_progress',
          tests: [],
          notes: '',
          teamTaskId: null,
        },
      ],
      screenshots: [],
      summary: '',
      status: 'active',
      revision: 3,
      round: 0,
      review: null,
      reviewForRevision: null,
      nudgedRevision: null,
      evidenceNudged: false,
      createdAt: now,
      updatedAt: now,
    },
  }
  fs.mkdirSync(world.stateDir, { recursive: true })
  const stateFile = path.join(world.stateDir, `${Buffer.from('root1', 'utf8').toString('base64url')}.json`)
  fs.writeFileSync(stateFile, JSON.stringify(oldState), 'utf8')

  let status = await manager.status(world.root)
  assert.match(status, /任务评估：\n- 暂无评估数据（旧流程）/)
  assert.match(status, /暂无空转指标（旧流程）/)
  assert.match(status, /实测空转：暂无空转指标（旧流程）/)
  assert.match(status, /预估任务合理率：不可用（空转比例：不可用）；暂无空转指标（旧流程）/)
  assert.match(status, /实测任务合理率：不可用（空转比例：不可用）；实测空转：暂无空转指标（旧流程）/)

  const updated = await manager.updatePlan(world.root, {
    newItems: [{ id: 'extra', title: '增项', writeScopes: ['src/extra.js'] }],
  })
  assert.match(updated, /进度：0\/2/)
  let flow = manager.store.load('root1').flow
  assert.equal(flow.items.length, 2)
  assert.equal(flow.metrics, undefined)

  await manager.updatePlan(world.root, {
    items: [
      { id: 'old', status: 'completed', tests: [{ command: 'node test', result: 'pass' }] },
      { id: 'extra', status: 'completed', tests: [{ command: 'node test', result: 'pass' }] },
    ],
  })
  flow = manager.store.load('root1').flow
  assert.equal(flow.metrics.actualFrozen, true)
  assert.equal(flow.metrics.predicted, null)
  assert.equal(flow.metrics.actual, null)
  status = await manager.status(world.root)
  assert.match(status, /暂无评估数据（旧流程）/)
  assert.match(status, /预估空转：暂无可用数据（缺少合法 estimatedMinutes 或依赖）/)
  assert.match(status, /实测空转：暂无可用数据（未观察到执行子agent）/)
  assert.match(status, /预估任务合理率：不可用（空转比例：不可用）；预估空转：暂无可用数据（缺少合法 estimatedMinutes 或依赖）/)
  assert.match(status, /实测任务合理率：不可用（空转比例：不可用）；实测空转：暂无可用数据（未观察到执行子agent）/)
})

test('updatePlan recomputes predicted metrics only when every item has valid estimatedMinutes', async (t) => {
  const world = makeWorld(t)
  const manager = makeManager(world)
  await manager.createPlan(world.root, {
    goal: 'g',
    items: [
      { id: 'a', title: 'A', writeScopes: ['src/a.js'] },
      { id: 'b', title: 'B', writeScopes: ['src/b.js'] },
    ],
  })
  const before = manager.store.load('root1').flow.metrics.predicted
  assert.ok(before)
  await manager.updatePlan(world.root, {
    newItems: [{ id: 'c', title: 'C', writeScopes: ['src/c.js'], dependsOn: ['a'], estimatedMinutes: 30 }],
  })
  let flow = manager.store.load('root1').flow
  assert.equal(flow.metrics.predicted.agentCount, 3)
  assert.equal(flow.metrics.predicted.busyMinutes, 50)
  const afterValid = structuredClone(flow.metrics.predicted)

  await manager.updatePlan(world.root, {
    newItems: [{ id: 'd', title: 'D', writeScopes: ['src/d.js'] }],
  })
  flow = manager.store.load('root1').flow
  assert.deepEqual(flow.metrics.predicted, afterValid)
})

test('dev_update freeze text and dev_status show reasonable ratio 87.7% (idle 12.3%)', async (t) => {
  const world = makeWorld(t)
  const manager = makeManager(world)
  let now = 1000000
  const originalNow = Date.now
  Date.now = () => now
  t.after(() => {
    Date.now = originalNow
  })
  const planText = await manager.createPlan(world.root, {
    goal: 'g',
    items: [
      { id: 'a', title: 'A', writeScopes: ['src/a.js'] },
      { id: 'b', title: 'B', writeScopes: ['src/b.js'] },
    ],
  })
  assert.match(planText, /预估任务合理率 100\.0%（空转比例 0\.0%）/)

  manager.onSubagentStart({ runId: 'run-a', provider: 'spawn', parentSessionId: 'root1', id: 'sub-a', local: true })
  now += 100
  manager.onSubagentStart({ runId: 'run-b', provider: 'spawn', parentSessionId: 'root1', id: 'sub-b', local: true })
  now += 753.2
  manager.onSubagentEnd({ runId: 'run-b', provider: 'spawn', parentSessionId: 'root1', id: 'sub-b', local: true, stopReason: 'completed' })
  now += 146.8
  manager.onSubagentEnd({ runId: 'run-a', provider: 'spawn', parentSessionId: 'root1', id: 'sub-a', local: true, stopReason: 'completed' })

  let flow = manager.store.load('root1').flow
  for (const item of flow.items) world.team.completeBy(item.teamTaskId)
  const updateText = await manager.updatePlan(world.root, {
    items: flow.items.map((item) => ({ id: item.id, status: 'completed', tests: [{ command: 'node test', result: 'pass' }] })),
  })
  // 实测：makespan 1000，a busy 1000，b busy 753.2，totalWindow 2000 → idle 0.1234，合理率 0.8766
  assert.match(updateText, /空转指标已冻结：预估任务合理率 100\.0%（空转比例 0\.0%）/)
  assert.match(updateText, /实测任务合理率 87\.7%（空转比例 12\.3%）/)
  flow = manager.store.load('root1').flow
  assert.ok(Math.abs(flow.metrics.actual.idleRatio - 0.1234) < 1e-9)
  assert.ok(Math.abs(flow.metrics.actual.reasonableRatio - 0.8766) < 1e-9)
  const status = await manager.status(world.root)
  assert.match(status, /实测任务合理率 87\.7%（空转比例 12\.3%）/)
  assert.match(status, /实测空转 12\.3%/)
})

test('legacy persisted metrics without reasonableRatio derive from idleRatio in dev_status and dev_update', async (t) => {
  const world = makeWorld(t)
  const manager = makeManager(world, { team: false })
  const now = new Date().toISOString()
  // 升级前持久化的指标对象：只有 idleRatio，没有 reasonableRatio。
  const legacyPredicted = {
    kind: 'predicted',
    idleRatio: 0.1234,
    agentCount: 2,
    packageCount: 2,
    makespanMinutes: 5000,
    busyMinutes: 8766,
    totalWindowMinutes: 10000,
    complete: true,
  }
  const legacyActual = {
    kind: 'actual',
    idleRatio: 0.1234,
    agentCount: 2,
    runCount: 2,
    makespanMs: 1000,
    busyMs: 1753.2,
    totalWindowMs: 2000,
    complete: true,
    missingCount: 0,
    invalidCount: 0,
  }
  assert.equal('reasonableRatio' in legacyPredicted, false)
  assert.equal('reasonableRatio' in legacyActual, false)
  const oldState = {
    version: 1,
    rootId: 'root1',
    flow: {
      goal: '升级前旧流程',
      description: '',
      ui: false,
      requiresScreenshots: false,
      items: [
        {
          id: 'a', title: '旧模块A', module: null, description: '',
          writeScopes: ['src/a.js'], dependsOn: [], status: 'in_progress',
          tests: [], notes: '', teamTaskId: null, estimatedMinutes: 5000,
        },
        {
          id: 'b', title: '旧模块B', module: null, description: '',
          writeScopes: ['src/b.js'], dependsOn: [], status: 'in_progress',
          tests: [], notes: '', teamTaskId: null, estimatedMinutes: 3766,
        },
      ],
      screenshots: [],
      summary: '',
      status: 'active',
      revision: 3,
      round: 0,
      review: null,
      reviewForRevision: null,
      nudgedRevision: null,
      evidenceNudged: false,
      metrics: { predicted: legacyPredicted, actual: legacyActual, actualFrozen: true, updatedAt: now },
      subagentRuns: [],
      createdAt: now,
      updatedAt: now,
    },
  }
  fs.mkdirSync(world.stateDir, { recursive: true })
  const stateFile = path.join(world.stateDir, `${Buffer.from('root1', 'utf8').toString('base64url')}.json`)
  fs.writeFileSync(stateFile, JSON.stringify(oldState), 'utf8')

  const status = await manager.status(world.root)
  assert.match(status, /预估任务合理率 87\.7%（空转比例 12\.3%）/)
  assert.match(status, /实测任务合理率 87\.7%（空转比例 12\.3%）/)
  assert.doesNotMatch(status, /预估任务合理率 —/)
  assert.doesNotMatch(status, /实测任务合理率 —/)

  // dev_update 未新增模块，不重算 predicted；直接格式化旧对象验证推导。
  const updated = await manager.updatePlan(world.root, {
    items: [{ id: 'a', notes: '旧流程备注' }],
  })
  assert.match(updated, /空转指标已冻结：预估任务合理率 87\.7%（空转比例 12\.3%）；预估空转 12\.3%/)
  assert.match(updated, /实测任务合理率 87\.7%（空转比例 12\.3%）；实测空转 12\.3%/)
  const flow = manager.store.load('root1').flow
  assert.equal('reasonableRatio' in flow.metrics.predicted, false)
  assert.equal('reasonableRatio' in flow.metrics.actual, false)
})
