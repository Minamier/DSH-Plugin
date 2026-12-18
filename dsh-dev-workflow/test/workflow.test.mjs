import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  DevWorkflowManager,
  detectStaleCode,
  collectPluginSourceEntries,
  updateReviewMemory,
  estimateScopeFileCount,
  evaluateQuickEligibility,
  QUICK_PUBLIC_ENTRIES,
} from '../lib/workflow.js'
import { normalizeFlowShape, normalizeKnownIssues, normalizeReviewMemory } from '../lib/state.js'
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
  // 既不存在也不在列表里的路径：忽略、不抛错（但没有任何变更，仍走「没有可应用的变更」）。
  await assert.rejects(
    () => manager.updatePlan(world.root, { screenshots: ['missing.png'] }),
    /没有可应用的变更/,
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

test('screenshot cleanup removes stale paths that no longer exist and ignores unknown missing paths', async (t) => {
  const world = makeWorld(t)
  const manager = makeManager(world, { team: false })
  await manager.createPlan(world.root, {
    goal: '页面',
    ui: true,
    items: [{ id: 'page', title: '页面', writeScopes: ['src/app.js'] }],
  })
  const stalePath = path.resolve(world.cwd, 'stale.png')
  const shotPath = path.resolve(world.cwd, 'shot.png')
  assert.deepEqual(fs.existsSync(stalePath), false)
  // 把已删除截图的残留路径直接写进 flow.screenshots 模拟流程状态
  const state = manager.store.load('root1')
  state.flow.screenshots = [stalePath]
  manager.store.save('root1', state)
  assert.deepEqual(manager.store.load('root1').flow.screenshots, [stalePath])

  await manager.updatePlan(world.root, { screenshots: ['stale.png'] })
  assert.deepEqual(manager.store.load('root1').flow.screenshots, [])

  // 既不存在也不在列表：忽略、不抛错、不加入
  fs.writeFileSync(shotPath, pngBytes)
  await manager.updatePlan(world.root, { screenshots: ['missing.png', 'shot.png'] })
  const flow = manager.store.load('root1').flow
  assert.deepEqual(flow.screenshots, [shotPath])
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

test('dev_status 最近审核区块展示 failureTag=review-execution-error 与 reason（含 401 无可用渠道）', async (t) => {
  const world = makeWorld(t)
  const manager = makeManager(world)
  await manager.createPlan(world.root, { goal: 'g', items: [{ id: 'core', title: '核心', writeScopes: ['src/core.js'] }] })
  const flow = manager.store.load('root1').flow
  world.team.completeBy(flow.items[0].teamTaskId)
  await manager.updatePlan(world.root, {
    items: [{ id: 'core', status: 'completed', tests: [{ command: 'npm test', result: 'pass' }] }],
  })
  // 模拟审核执行失败（401 无可用渠道）：startActivation 直接抛错 → onTurnStopping catch 写入 failureTag 与 reason
  const originalStartActivation = world.ctx.subagents.startActivation
  world.ctx.subagents.startActivation = async () => {
    throw new Error('spawn turn failed: 401 无可用渠道 (distributor)')
  }
  try {
  await manager.onTurnStopping({ agent: world.root })
  } finally {
    world.ctx.subagents.startActivation = originalStartActivation
  }
  let current = manager.store.load('root1').flow
  assert.notEqual(current.status, 'passed')
  assert.notEqual(current.review.verdict, 'pass')
  assert.equal(current.review.failureTag, 'review-execution-error')
  const status = await manager.status(world.root)
  assert.match(status, /审核执行失败（failureTag=review-execution-error）：/)
  assert.match(status, /401 无可用渠道/)
  assert.match(status, /结束状态：/)
  assert.doesNotMatch(status, /最近审核（第 1 轮，revision 2）：通过/)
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
  // 评估观测：来自 evaluation.planBalance（n=3，makespan=67，busy=117，parallelWidth=2）
  assert.match(result, /评估观测：预估合理率 58\.2% · 并行度 2 · 关键路径 big-a→util（67 分钟）/)
  assert.doesNotMatch(result, /旧评估无 planBalance/)
  assert.doesNotMatch(result, /预估合理率低于 50%/)
  const flow = manager.store.load('root1').flow
  assert.ok(flow.evaluation.planBalance)
  assert.ok(Math.abs(flow.evaluation.planBalance.reasonableRatio - 117 / 201) < 1e-12)
  assert.equal(flow.evaluation.planBalance.parallelWidth, 2)
  assert.deepEqual(flow.evaluation.planBalance.criticalPath, ['big-a', 'util'])
  assert.equal(flow.evaluation.planBalance.makespanMinutes, 67)
  assert.equal(flow.evaluation.planBalance.criticalPathMinutes, 67)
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
  assert.match(status, /- 评估观测：预估合理率 58\.2% · 并行度 2 · 关键路径 big-a→util（67 分钟）/)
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

test('summary、notes、测试摘要超长时截断（200/500 加省略号）而不抛错', async (t) => {
  const world = makeWorld(t)
  const manager = makeManager(world)
  await manager.createPlan(world.root, { goal: 'g', items: [{ id: 'core', title: '核心', writeScopes: ['src/core.js'] }] })
  const flow = manager.store.load('root1').flow
  world.team.completeBy(flow.items[0].teamTaskId)
  const longTestSummary = '测'.repeat(300)
  const longNotes = '注'.repeat(300)
  const longSummary = '说'.repeat(900)
  await manager.updatePlan(world.root, {
    items: [{
      id: 'core',
      status: 'completed',
      tests: [{ command: 'npm test', result: 'pass', summary: longTestSummary }],
      notes: longNotes,
    }],
    summary: longSummary,
  })
  const updated = manager.store.load('root1').flow
  // 测试摘要：前 200 字符 + …
  assert.equal(updated.items[0].tests[0].summary, `${'测'.repeat(200)}…`)
  assert.equal(updated.items[0].notes, `${'注'.repeat(200)}…`)
  assert.equal(updated.summary, `${'说'.repeat(500)}…`)
  // 200 以内不追加省略号
  await manager.updatePlan(world.root, { items: [{ id: 'core', notes: '短备注' }] })
  const short = manager.store.load('root1').flow
  assert.equal(short.items[0].notes, '短备注')
  const status = await manager.status(world.root)
  assert.match(status, /备注=短备注/)
})

test('reviewAgentPreset 仅在非空字符串且 provider 支持时透传给审核子agent', async (t) => {
  const world = makeWorld(t)
  world.provider.capabilities.agentPreset = true
  const manager = makeManager(world, { reviewAgentPreset: 'reviewer' })
  assert.equal(manager.config.reviewAgentPreset, 'reviewer')
  await manager.createPlan(world.root, { goal: 'g', items: [{ id: 'core', title: '核心', writeScopes: ['src/core.js'] }] })
  const flow = manager.store.load('root1').flow
  world.team.completeBy(flow.items[0].teamTaskId)
  await manager.updatePlan(world.root, {
    items: [{ id: 'core', status: 'completed', tests: [{ command: 'npm test', result: 'pass' }] }],
  })
  await manager.onTurnStopping({ agent: world.root })
  assert.equal(reviewActivations(world).length, 1)
  assert.equal(reviewActivations(world)[0].agentPreset, 'reviewer')

  // 非字符串/空白字符串视为未配置；provider 不支持 capability 时不透传
  for (const bad of [undefined, null, '', '   ', 123, {}]) {
    const other = makeWorld(t)
    const m = makeManager(other, { reviewAgentPreset: bad })
    assert.equal(m.config.reviewAgentPreset, undefined)
  }
  const world2 = makeWorld(t)
  const manager2 = makeManager(world2, { reviewAgentPreset: 'reviewer' })
  await manager2.createPlan(world2.root, { goal: 'g', items: [{ id: 'core', title: '核心', writeScopes: ['src/core.js'] }] })
  const flow2 = manager2.store.load('root1').flow
  world2.team.completeBy(flow2.items[0].teamTaskId)
  await manager2.updatePlan(world2.root, {
    items: [{ id: 'core', status: 'completed', tests: [{ command: 'npm test', result: 'pass' }] }],
  })
  await manager2.onTurnStopping({ agent: world2.root })
  assert.equal(reviewActivations(world2).length, 1)
  assert.equal('agentPreset' in reviewActivations(world2)[0], false)
})

test('evaluateAgentPreset 仅在非空字符串且 provider 支持时透传给评估子agent', async (t) => {
  const world = makeWorld(t)
  world.provider.capabilities.agentPreset = true
  const manager = makeManager(world, { evaluateAgentPreset: 'evaluator' })
  assert.equal(manager.config.evaluateAgentPreset, 'evaluator')
  await manager.createPlan(world.root, { goal: 'g', items: [{ id: 'core', title: '核心', writeScopes: ['src/core.js'] }] })
  assert.equal(evaluationActivations(world).length, 1)
  assert.equal(evaluationActivations(world)[0].agentPreset, 'evaluator')

  // trim 后生效
  const worldTrim = makeWorld(t)
  worldTrim.provider.capabilities.agentPreset = true
  const managerTrim = makeManager(worldTrim, { evaluateAgentPreset: '  evaluator  ' })
  assert.equal(managerTrim.config.evaluateAgentPreset, 'evaluator')

  // 非字符串/空白字符串视为未配置
  for (const bad of [undefined, null, '', '   ', 123, {}]) {
    const other = makeWorld(t)
    const m = makeManager(other, { evaluateAgentPreset: bad })
    assert.equal(m.config.evaluateAgentPreset, undefined)
  }

  // 未配置时不透传
  const world2 = makeWorld(t)
  world2.provider.capabilities.agentPreset = true
  const manager2 = makeManager(world2)
  await manager2.createPlan(world2.root, { goal: 'g', items: [{ id: 'core', title: '核心', writeScopes: ['src/core.js'] }] })
  assert.equal(evaluationActivations(world2).length, 1)
  assert.equal('agentPreset' in evaluationActivations(world2)[0], false)

  // provider 不支持 capability 时不透传
  const world3 = makeWorld(t)
  const manager3 = makeManager(world3, { evaluateAgentPreset: 'evaluator' })
  await manager3.createPlan(world3.root, { goal: 'g', items: [{ id: 'core', title: '核心', writeScopes: ['src/core.js'] }] })
  assert.equal(evaluationActivations(world3).length, 1)
  assert.equal('agentPreset' in evaluationActivations(world3)[0], false)
})

test('dev_status 展示子agent累计 token 用量与上次审核用量（含占位与容错）', async (t) => {
  const world = makeWorld(t)
  const manager = makeManager(world)
  // 无 token 守护：均显示暂无
  await manager.createPlan(world.root, { goal: 'g', items: [{ id: 'core', title: '核心', writeScopes: ['src/core.js'] }] })
  const noGuard = await manager.status(world.root)
  assert.match(noGuard, /最近审核：无/)
  assert.match(noGuard, /子agent累计 token 用量：/)
  assert.match(noGuard, /暂无（token 守护未启用）/)

  const totalsState = {
    sessions: 3, active: 1, completed: 2, tokens: 1000,
    last: { sessionId: 'sub1', tokens: 600, durationMs: 1200 },
  }
  let totalsReads = 0
  const fakeGuard = {
    totals() {
      totalsReads += 1
      // 审核前第一次读取为 1000，审核后读取为 2500，模拟审核消耗 1500 tokens
      return { ...totalsState, tokens: totalsReads === 1 ? totalsState.tokens : 2500 }
    },
  }
  assert.equal(manager.setTokenGuard(fakeGuard), true)
  assert.equal(manager.tokenGuard, fakeGuard)
  world.reviewState.result = passReview()
  const flow = manager.store.load('root1').flow
  world.team.completeBy(flow.items[0].teamTaskId)
  await manager.updatePlan(world.root, {
    items: [{ id: 'core', status: 'completed', tests: [{ command: 'npm test', result: 'pass' }] }],
  })
  await manager.onTurnStopping({ agent: world.root })
  const reviewed = manager.store.load('root1').flow
  assert.equal(reviewed.review.usage.tokens, 1500)
  assert.equal(typeof reviewed.review.usage.durationMs, 'number')
  assert.ok(reviewed.review.usage.durationMs >= 0)
  const status = await manager.status(world.root)
  assert.match(status, /子agent累计 token 用量：/)
  assert.match(status, /会话 3 个（活跃 1，已结束 2）；累计 2500 tokens；最近会话：sub1（600 tokens，用时 1\.2s）/)
  assert.match(status, /上次审核用量：1500 tokens，用时 /)

  // totals() 抛错时读取返回 null（不阻断）；{ guard: { totals } } 包装形态可解包；null 清空
  const throwingGuard = { totals() { throw new Error('boom') } }
  assert.equal(manager.setTokenGuard(throwingGuard), true)
  assert.equal(manager.tokenGuard, throwingGuard)
  assert.equal(manager.readTokenTotals(), null)
  const wrapped = { guard: { totals: () => totalsState } }
  assert.equal(manager.setTokenGuard(wrapped), true)
  assert.equal(manager.tokenGuard, wrapped.guard)
  assert.equal(manager.setTokenGuard(null), false)
  assert.equal(manager.tokenGuard, null)

  // 审核期间 totals() 抛错不阻断审核，usage.tokens 为 undefined
  const world2 = makeWorld(t)
  const manager2 = makeManager(world2)
  manager2.setTokenGuard({ totals() { throw new Error('totals boom') } })
  await manager2.createPlan(world2.root, { goal: 'g', items: [{ id: 'core', title: '核心', writeScopes: ['src/core.js'] }] })
  const flow2 = manager2.store.load('root1').flow
  world2.team.completeBy(flow2.items[0].teamTaskId)
  await manager2.updatePlan(world2.root, {
    items: [{ id: 'core', status: 'completed', tests: [{ command: 'npm test', result: 'pass' }] }],
  })
  await manager2.onTurnStopping({ agent: world2.root })
  const reviewed2 = manager2.store.load('root1').flow
  assert.equal(reviewed2.status, 'passed')
  assert.equal(reviewed2.review.usage.tokens, undefined)
  assert.equal(typeof reviewed2.review.usage.durationMs, 'number')
  const status2 = await manager2.status(world2.root)
  assert.match(status2, /上次审核用量：暂无，用时 /)
})

const stateFileFor = (world, id = 'root1') =>
  path.join(world.stateDir, `${Buffer.from(id, 'utf8').toString('base64url')}.json`)

test('evidence：真实存在的非空文件被保存并在 dev_update/dev_status 输出中显示（含反斜杠路径归一化）', async (t) => {
  const world = makeWorld(t)
  const manager = makeManager(world, { team: false })
  await manager.createPlan(world.root, { goal: 'g', items: [{ id: 'core', title: '核心', writeScopes: ['src/core.js'] }] })
  fs.mkdirSync(path.join(world.cwd, 'test-artifacts'), { recursive: true })
  fs.writeFileSync(path.join(world.cwd, 'test-artifacts', 'run.txt'), 'ok 3 passed\n', 'utf8')
  const updated = await manager.updatePlan(world.root, {
    items: [{
      id: 'core',
      status: 'completed',
      tests: [{ command: 'npm test', result: 'pass', summary: '3 passed', evidence: 'test-artifacts\\run.txt' }],
    }],
  })
  assert.match(updated, /证据=test-artifacts\/run\.txt/)
  const flow = manager.store.load('root1').flow
  assert.equal(flow.items[0].tests[0].evidence, 'test-artifacts/run.txt')
  const status = await manager.status(world.root)
  assert.match(status, /证据=test-artifacts\/run\.txt/)
  // 持久化往返：新 store 从文件读取后仍保留 evidence
  const reloaded = new DevWorkflowManager(world.ctx, { stateDir: world.stateDir, team: false }).store.load('root1').flow
  assert.equal(reloaded.items[0].tests[0].evidence, 'test-artifacts/run.txt')
})

test('evidence 坏样本：不存在、空文件、绝对路径、含 .. 越界、目录、非字符串均被拒绝且不改变状态', async (t) => {
  const world = makeWorld(t)
  const manager = makeManager(world, { team: false })
  await manager.createPlan(world.root, { goal: 'g', items: [{ id: 'core', title: '核心', writeScopes: ['src/core.js'] }] })
  fs.mkdirSync(path.join(world.cwd, 'test-artifacts', 'adir'), { recursive: true })
  fs.writeFileSync(path.join(world.cwd, 'test-artifacts', 'empty.txt'), '', 'utf8')
  fs.writeFileSync(path.join(world.cwd, 'test-artifacts', 'ok.txt'), 'content', 'utf8')
  fs.writeFileSync(path.join(world.cwd, 'outside.txt'), 'content', 'utf8')
  const attempts = [
    [{ evidence: 'test-artifacts/missing.txt' }, /证据文件不存在/],
    [{ evidence: 'test-artifacts/empty.txt' }, /为空文件/],
    [{ evidence: path.join(world.cwd, 'test-artifacts', 'ok.txt') }, /不能是绝对路径/],
    [{ evidence: 'C:/repo/test-artifacts/ok.txt' }, /不能是绝对路径/],
    [{ evidence: 'test-artifacts/../outside.txt' }, /不能包含 \.\./],
    [{ evidence: '../outside.txt' }, /不能包含 \.\./],
    [{ evidence: 'test-artifacts/adir' }, /不是普通文件/],
    [{ evidence: '   ' }, /必须是非空字符串路径/],
    [{ evidence: 123 }, /必须是非空字符串路径/],
  ]
  for (const [patch, pattern] of attempts) {
    await assert.rejects(
      () => manager.updatePlan(world.root, {
        items: [{ id: 'core', status: 'completed', tests: [{ command: 'npm test', result: 'pass', ...patch }] }],
      }),
      pattern,
    )
    const flow = manager.store.load('root1').flow
    assert.equal(flow.items[0].status, 'pending')
    assert.deepEqual(flow.items[0].tests, [])
    assert.equal(flow.revision, 1)
  }
  await manager.updatePlan(world.root, {
    items: [{ id: 'core', status: 'completed', tests: [{ command: 'npm test', result: 'pass', evidence: 'test-artifacts/ok.txt' }] }],
  })
  assert.equal(manager.store.load('root1').flow.items[0].status, 'completed')
})

test('quick 准入通过：不启动评估/不开启 Team/不建团队任务，保存 channel 与 eligibility 并输出通道信息', async (t) => {
  const world = makeWorld(t)
  const manager = makeManager(world)
  const result = await manager.createPlan(world.root, {
    channel: 'quick',
    goal: '小修文档逻辑',
    items: [{ id: 'doc', title: '修文档', writeScopes: ['docs/guide.md'], estimatedMinutes: 10 }],
  })
  assert.equal(world.activations.length, 0, 'quick 不应调用 startActivation（评估或审核）')
  assert.equal(world.team.enabled.get('root1'), undefined, 'quick 不应开启 Team')
  assert.equal(world.team.tasks.size, 0, 'quick 不应创建团队任务')
  assert.match(result, /通道：quick（轻量通道）/)
  assert.match(result, /准入：通过；阈值 quickMaxFiles=3、quickMaxMinutes=20；估算文件数=1、estimatedMinutes=10/)
  assert.match(result, /quick 通道已跳过独立评估子agent与 Team 创建/)
  assert.match(result, /quick 完成后不触发独立审核/)
  const flow = manager.store.load('root1').flow
  assert.equal(flow.channel, 'quick')
  assert.equal(flow.eligibility.allowed, true)
  assert.deepEqual(flow.eligibility.reasons, [])
  assert.deepEqual(flow.eligibility.thresholds, { quickMaxFiles: 3, quickMaxMinutes: 20 })
  assert.equal(flow.eligibility.estimatedFiles, 1)
  assert.equal(flow.eligibility.estimatedMinutes, 10)
  assert.equal(flow.evaluation, null)
  assert.equal(flow.metrics, null)
  assert.equal(flow.items[0].teamTaskId, null)
  const todoEvents = world.session.events.filter((event) => event.type === 'todo/write')
  assert.equal(todoEvents.length, 1)
  assert.deepEqual(todoEvents[0].data.todos, [{ content: 'doc · 修文档', status: 'pending' }])
  const status = await manager.status(world.root)
  assert.match(status, /通道：quick（轻量通道，未开启 Team、不触发独立审核）/)
  assert.match(status, /quick 准入：通过；阈值 quickMaxFiles=3、quickMaxMinutes=20；估算文件数=1、estimatedMinutes=10/)
  assert.match(status, /任务评估：\n- quick 通道跳过独立评估子agent（不拆分\/合并工作包）/)
})

test('quick 通道：updatePlan completed 不要求 teamTaskId，完成不触发 runReview，onTurnStopping 直接标记 passed 且不追加工作包', async (t) => {
  const world = makeWorld(t)
  const manager = makeManager(world)
  await manager.createPlan(world.root, {
    channel: 'quick',
    goal: 'quick 流程',
    items: [{ id: 'doc', title: '修文档', writeScopes: ['docs/guide.md'], estimatedMinutes: 10 }],
  })
  await assert.rejects(
    () => manager.updatePlan(world.root, {
      newItems: [{ id: 'extra', title: '增项', writeScopes: ['docs/extra.md'], estimatedMinutes: 5 }],
    }),
    /quick 通道不允许追加新工作包/,
  )
  const updated = await manager.updatePlan(world.root, {
    items: [{ id: 'doc', status: 'completed', tests: [{ command: 'node --test', result: 'pass', summary: '1 passed' }] }],
  })
  assert.match(updated, /通道：quick/)
  assert.match(updated, /进度：1\/1/)
  assert.match(updated, /全部模块已完成。quick 通道不触发独立审核：结束本轮后流程会直接标记为完成。/)
  assert.equal(world.team.tasks.size, 0)
  assert.equal(world.activations.length, 0)
  let flow = manager.store.load('root1').flow
  assert.equal(flow.status, 'active')
  assert.equal(flow.items[0].status, 'completed')
  assert.equal(flow.items[0].teamTaskId, null)

  await manager.onTurnStopping({ agent: world.root })
  flow = manager.store.load('root1').flow
  assert.equal(flow.status, 'passed')
  assert.equal(flow.round, 0)
  assert.equal(world.activations.length, 0, 'quick 完成不应触发任何子agent（评估/审核）')
  assert.match(steerText(world), /quick 通道：全部模块已完成且测试通过，流程已直接完成（不触发独立审核）/)
  const status = await manager.status(world.root)
  assert.match(status, /状态：passed；审核轮次：0\/3/)
  assert.match(status, /最近审核：无（quick 通道不触发独立审核，完成即通过）/)
  await assert.rejects(
    () => manager.updatePlan(world.root, { items: [{ id: 'doc', notes: 'again' }] }),
    /流程已结束/,
  )
})

test('quick 准入越界坏样本：多 items、ui、前端 scope、dependsOn、超文件数/工时阈值、缺 estimatedMinutes、公共入口均拒绝且不写状态', async (t) => {
  const base = { goal: 'quick 坏样本', channel: 'quick' }
  const cases = [
    ['多 items', { ...base, items: [
      { id: 'a', title: 'A', writeScopes: ['docs/a.md'], estimatedMinutes: 5 },
      { id: 'b', title: 'B', writeScopes: ['docs/b.md'], estimatedMinutes: 5 },
    ] }, /items 数量为 2，quick 要求恰好 1 个工作包/],
    ['ui=true', { ...base, ui: true, items: [{ id: 'a', title: 'A', writeScopes: ['src/a.js'], estimatedMinutes: 5 }] }, /ui=true：quick 不支持 UI 任务/],
    ['前端 scope', { ...base, items: [{ id: 'a', title: 'A', writeScopes: ['src/ui/App.tsx'], estimatedMinutes: 5 }] }, /命中前端\/UI 路径：src\/ui\/App\.tsx/],
    ['dependsOn', { ...base, items: [
      { id: 'a', title: 'A', writeScopes: ['docs/a.md'], estimatedMinutes: 5 },
      { id: 'b', title: 'B', writeScopes: ['docs/b.md'], dependsOn: ['a'], estimatedMinutes: 5 },
    ] }, /存在 dependsOn（a），quick 不允许模块依赖/],
    ['超 quickMaxFiles（glob 估算）', { ...base, items: [{ id: 'a', title: 'A', writeScopes: ['src/**/*.{js,ts}'], estimatedMinutes: 5 }] }, /估算文件数 4 超过 quickMaxFiles=3/],
    ['超 quickMaxFiles（字面路径数）', { ...base, items: [{ id: 'a', title: 'A', writeScopes: ['src/a.js', 'src/b.js', 'src/c.js', 'src/d.js'], estimatedMinutes: 5 }] }, /估算文件数 4 超过 quickMaxFiles=3/],
    ['超 quickMaxMinutes', { ...base, items: [{ id: 'a', title: 'A', writeScopes: ['src/a.js'], estimatedMinutes: 21 }] }, /estimatedMinutes=21 超过 quickMaxMinutes=20/],
    ['缺 estimatedMinutes', { ...base, items: [{ id: 'a', title: 'A', writeScopes: ['src/a.js'] }] }, /未提供 estimatedMinutes/],
    ['公共入口 package.json', { ...base, items: [{ id: 'a', title: 'A', writeScopes: ['package.json'], estimatedMinutes: 5 }] }, /公共入口\/依赖清单：package\.json/],
    ['公共入口 index.js（子目录也命中）', { ...base, items: [{ id: 'a', title: 'A', writeScopes: ['src/index.js'], estimatedMinutes: 5 }] }, /公共入口\/依赖清单：index\.js/],
    ['公共入口 cordis.patch.yml', { ...base, items: [{ id: 'a', title: 'A', writeScopes: ['cordis.patch.yml'], estimatedMinutes: 5 }] }, /公共入口\/依赖清单：cordis\.patch\.yml/],
    ['非法 channel', { ...base, channel: 'fast', items: [{ id: 'a', title: 'A', writeScopes: ['src/a.js'], estimatedMinutes: 5 }] }, /channel 必须是 "full"（默认）或 "quick"/],
  ]
  for (const [name, args, pattern] of cases) {
    const world = makeWorld(t)
    const manager = makeManager(world)
    await assert.rejects(
      () => manager.createPlan(world.root, args),
      (error) => {
        assert.match(error.message, /quick 通道准入未通过|channel 必须是/, `${name} 错误前缀`)
        assert.match(error.message, pattern, `${name} 具体原因`)
        return true
      },
      name,
    )
    assert.equal(fs.existsSync(stateFileFor(world)), false, `${name} 不应写状态文件`)
    assert.equal(manager.store.load('root1'), null, `${name} store 不应有状态`)
    assert.equal(world.team.enabled.get('root1'), undefined, `${name} 不应开启 Team`)
    assert.equal(world.team.tasks.size, 0, `${name} 不应创建团队任务`)
    assert.equal(world.activations.length, 0, `${name} 不应调用 startActivation`)
    assert.equal(world.session.events.filter((event) => event.type === 'todo/write').length, 0, `${name} 不应写任务栏`)
  }
})

test('quick 准入纯函数与文件数估算：阈值可配置、默认值与公开黑名单一致', () => {
  assert.equal(estimateScopeFileCount('src/a.js'), 1)
  assert.equal(estimateScopeFileCount('src/**/*.{js,ts}'), 4)
  assert.equal(estimateScopeFileCount('src/*.js'), 2)
  assert.ok(QUICK_PUBLIC_ENTRIES.includes('package.json'))
  assert.ok(QUICK_PUBLIC_ENTRIES.includes('index.js'))
  assert.ok(QUICK_PUBLIC_ENTRIES.includes('cordis.patch.yml'))
  const flow = {
    items: [{ id: 'a', title: 'A', writeScopes: ['src/a.js'], dependsOn: [], estimatedMinutes: 15 }],
    ui: false,
  }
  assert.equal(evaluateQuickEligibility(flow).allowed, true)
  const tight = evaluateQuickEligibility(flow, { quickMaxFiles: 1, quickMaxMinutes: 10 })
  assert.equal(tight.allowed, false)
  assert.equal(tight.thresholds.quickMaxFiles, 1)
  assert.ok(tight.reasons.some((reason) => /quickMaxMinutes=10/.test(reason)))
})

test('knownIssues / reviewMemory：旧流程缺字段加载后补默认值，持久化可往返', async (t) => {
  const world = makeWorld(t)
  const manager = makeManager(world, { team: false })
  const now = new Date().toISOString()
  const oldState = {
    version: 1,
    rootId: 'root1',
    flow: {
      goal: '旧流程缺字段',
      description: '',
      ui: false,
      requiresScreenshots: false,
      items: [{
        id: 'old', title: '旧模块', module: null, description: '', writeScopes: ['src/old.js'],
        dependsOn: [], status: 'pending', tests: [], notes: '', teamTaskId: null,
      }],
      screenshots: [], summary: '', status: 'active', revision: 2, round: 0,
      review: null, reviewForRevision: null, nudgedRevision: null, evidenceNudged: false,
      createdAt: now, updatedAt: now,
    },
  }
  fs.mkdirSync(world.stateDir, { recursive: true })
  fs.writeFileSync(stateFileFor(world), JSON.stringify(oldState), 'utf8')
  const loaded = manager.store.load('root1').flow
  assert.equal(loaded.channel, 'full')
  assert.deepEqual(loaded.knownIssues, [])
  assert.deepEqual(loaded.reviewMemory, { rounds: [], unresolved: [] })
  const status = await manager.status(world.root)
  assert.match(status, /通道：full（完整通道）/)
  assert.match(status, /已知问题：无/)
  assert.match(status, /审核轮次记忆：无/)

  loaded.knownIssues = [{ id: 'KI-1', title: '旧问题', detail: 'detail', status: 'unresolved', source: 'review', round: 1 }]
  loaded.reviewMemory = {
    rounds: [{ round: 1, revision: 2, verdict: 'fail', blockingIssues: [{ title: '旧问题', detail: 'detail' }] }],
    unresolved: ['KI-1'],
  }
  manager.store.save('root1', manager.store.load('root1'))
  const reloadedManager = new DevWorkflowManager(world.ctx, { stateDir: world.stateDir, team: false })
  const reloaded = reloadedManager.store.load('root1').flow
  assert.equal(reloaded.knownIssues.length, 1)
  assert.equal(reloaded.knownIssues[0].id, 'KI-1')
  assert.equal(reloaded.knownIssues[0].status, 'unresolved')
  assert.equal(reloaded.reviewMemory.rounds.length, 1)
  assert.equal(reloaded.reviewMemory.rounds[0].verdict, 'fail')
  assert.deepEqual(reloaded.reviewMemory.unresolved, ['KI-1'])
  const status2 = await reloadedManager.status(world.root)
  assert.match(status2, /已知问题：1 条（未解决 1 条）/)
  assert.match(status2, /\[unresolved\] KI-1 旧问题（第 1 轮）/)
  assert.match(status2, /审核轮次记忆：1 轮；未解决 1 项（KI-1）/)
  assert.match(status2, /第 1 轮（revision 2）：未通过，阻断 1 项/)
  const disk = JSON.parse(fs.readFileSync(stateFileFor(world), 'utf8'))
  assert.equal(disk.flow.knownIssues[0].id, 'KI-1')
  assert.equal(disk.flow.reviewMemory.unresolved[0], 'KI-1')
})

test('knownIssues/reviewMemory 归一化：非法类型回退默认值，按 id 去重，自动 id 不撞已有 KI-2', () => {
  assert.deepEqual(normalizeKnownIssues('bad'), [])
  assert.deepEqual(normalizeReviewMemory(null), { rounds: [], unresolved: [] })
  assert.deepEqual(normalizeKnownIssues([
    { id: 'KI-1', title: 'a', status: 'weird' },
    { id: 'ki-1', title: 'duplicate' },
    { title: '无 id' },
    null,
  ]), [
    { id: 'KI-1', title: 'a', detail: '', status: 'open', source: 'review', round: 0 },
    { id: 'KI-2', title: '无 id', detail: '', status: 'open', source: 'review', round: 0 },
  ])
  const flow = { knownIssues: [{ id: 'KI-2', title: '已有', status: 'unresolved' }] }
  updateReviewMemory(flow, { verdict: 'fail', blockingIssues: [{ title: '新发现', detail: 'd' }] }, 1, 2)
  const ids = flow.knownIssues.map((issue) => issue.id)
  assert.deepEqual(ids, ['KI-2', 'KI-3'])
  assert.equal(flow.knownIssues[1].status, 'unresolved')
  assert.deepEqual(flow.reviewMemory.unresolved, ['KI-2', 'KI-3'])
  updateReviewMemory(flow, { verdict: 'pass', blockingIssues: [] }, 2, 3)
  assert.ok(flow.knownIssues.every((issue) => issue.status === 'fixed'))
  assert.deepEqual(flow.reviewMemory.unresolved, [])
  assert.equal(flow.reviewMemory.rounds.length, 2)
  updateReviewMemory(flow, { verdict: 'fail', blockingIssues: [{ title: 'x', detail: 'y' }] }, 2, 3)
  assert.equal(flow.reviewMemory.rounds.length, 2)
  assert.equal(flow.reviewMemory.rounds[1].verdict, 'fail')
  const legacy = { goal: 'g' }
  assert.equal(normalizeFlowShape(legacy), legacy)
  assert.equal(legacy.channel, 'full')
  assert.deepEqual(legacy.knownIssues, [])
  assert.deepEqual(legacy.reviewMemory, { rounds: [], unresolved: [] })
})

test('审核落盘时更新 knownIssues 与 reviewMemory（fail→unresolved，修复通过→fixed）', async (t) => {
  const world = makeWorld(t)
  const manager = makeManager(world)
  await manager.createPlan(world.root, { goal: 'g', items: [{ id: 'core', title: '核心', writeScopes: ['src/core.js'] }] })
  const flow = manager.store.load('root1').flow
  world.team.completeBy(flow.items[0].teamTaskId)
  await manager.updatePlan(world.root, {
    items: [{ id: 'core', status: 'completed', tests: [{ command: 'npm test', result: 'pass' }] }],
  })
  world.reviewState.result = failReview('unit test broken')
  await manager.onTurnStopping({ agent: world.root })
  let current = manager.store.load('root1').flow
  assert.equal(current.round, 1)
  assert.equal(current.knownIssues.length, 1)
  assert.equal(current.knownIssues[0].id, 'KI-1')
  assert.equal(current.knownIssues[0].title, 'test')
  assert.equal(current.knownIssues[0].detail, 'unit test broken')
  assert.equal(current.knownIssues[0].status, 'unresolved')
  assert.equal(current.knownIssues[0].round, 1)
  assert.equal(current.reviewMemory.rounds.length, 1)
  assert.equal(current.reviewMemory.rounds[0].round, 1)
  assert.equal(current.reviewMemory.rounds[0].revision, 2)
  assert.equal(current.reviewMemory.rounds[0].verdict, 'fail')
  assert.deepEqual(current.reviewMemory.unresolved, ['KI-1'])
  let status = await manager.status(world.root)
  assert.match(status, /已知问题：1 条（未解决 1 条）/)
  assert.match(status, /\[unresolved\] KI-1 test（第 1 轮）/)
  assert.match(status, /审核轮次记忆：1 轮；未解决 1 项（KI-1）/)

  await manager.updatePlan(world.root, { items: [{ id: 'core', notes: 'fixed' }] })
  world.reviewState.result = passReview()
  await manager.onTurnStopping({ agent: world.root })
  current = manager.store.load('root1').flow
  assert.equal(current.status, 'passed')
  assert.equal(current.knownIssues.length, 1)
  assert.equal(current.knownIssues[0].status, 'fixed')
  assert.equal(current.reviewMemory.rounds.length, 2)
  assert.equal(current.reviewMemory.rounds[1].verdict, 'pass')
  assert.deepEqual(current.reviewMemory.unresolved, [])
  status = await manager.status(world.root)
  assert.match(status, /已知问题：1 条（未解决 0 条）/)
  assert.match(status, /\[fixed\] KI-1 test（第 1 轮）/)
  assert.match(status, /审核轮次记忆：2 轮；未解决 0 项/)
})

test('评估观测：低合理率（<0.5）回执与 dev_status 追加提示文案', async (t) => {
  const world = makeWorld(t)
  const manager = makeManager(world)
  const evaluation = splitMergeEvaluation()
  // big-b 依赖 big-a → 串行链 makespan=100、busy=117、n=3 → 合理率 0.39
  evaluation.packages[1].dependsOn = ['big-a']
  world.setEvaluation(evaluation)
  const result = await manager.createPlan(world.root, {
    goal: '低合理率计划',
    items: [
      { id: 'big', title: '大模块', writeScopes: ['src/core/a/**', 'src/core/b/**'] },
      { id: 'small1', title: '小工具 A', writeScopes: ['src/util/a.js'] },
      { id: 'small2', title: '小工具 B', writeScopes: ['src/util/b.js'] },
    ],
  })
  assert.match(result, /评估观测：预估合理率 39\.0% · 并行度 2 · 关键路径 big-a→big-b（100 分钟）/)
  assert.match(result, /；提示：预估合理率低于 50%，评估 reason 应说明关键路径与重排方案/)
  const flow = manager.store.load('root1').flow
  assert.equal(flow.evaluation.planBalance.reasonableRatio, 0.39)
  assert.deepEqual(flow.evaluation.planBalance.criticalPath, ['big-a', 'big-b'])
  const status = await manager.status(world.root)
  assert.match(status, /- 评估观测：预估合理率 39\.0% · 并行度 2 · 关键路径 big-a→big-b（100 分钟）；提示：预估合理率低于 50%，评估 reason 应说明关键路径与重排方案/)
})

test('评估观测旧状态回退：无 planBalance 时由 flow.metrics.predicted 推导并标注回退', async (t) => {
  const now = new Date().toISOString()
  const makeLegacyWorld = (t) => {
    const world = makeWorld(t)
    const oldState = {
      version: 1,
      rootId: 'root1',
      flow: {
        goal: '旧评估状态回退',
        description: '',
        ui: false,
        requiresScreenshots: false,
        items: [
          { id: 'a', title: 'A', module: null, description: '', writeScopes: ['src/a.js'], dependsOn: [], status: 'pending', tests: [], notes: '', teamTaskId: null, estimatedMinutes: 10, complexity: 1, originalIds: ['a'], recommendation: 'keep', reason: '保留' },
          { id: 'b', title: 'B', module: null, description: '', writeScopes: ['src/b.js'], dependsOn: ['a'], status: 'pending', tests: [], notes: '', teamTaskId: null, estimatedMinutes: 10, complexity: 1, originalIds: ['b'], recommendation: 'keep', reason: '保留' },
        ],
        screenshots: [], summary: '', status: 'active', revision: 1, round: 0,
        review: null, reviewForRevision: null, nudgedRevision: null, evidenceNudged: false,
        channel: 'full',
        evaluation: {
          projectComplexity: 1,
          thresholdReason: '旧阈值',
          thresholds: { splitMinutes: 60, mergeMinutes: 30, maxPackageMinutes: 45, complexitySplitAt: 4, complexityMergeAt: 2 },
          modules: [
            { id: 'a', complexity: 1, estimatedMinutes: 10, recommendation: 'keep', reason: '保留' },
            { id: 'b', complexity: 1, estimatedMinutes: 10, recommendation: 'keep', reason: '保留' },
          ],
        },
        metrics: {
          predicted: {
            kind: 'predicted', idleRatio: 0.5, reasonableRatio: 0.5, agentCount: 2,
            packageCount: 2, makespanMinutes: 20, busyMinutes: 20, totalWindowMinutes: 40, complete: true,
          },
          actual: null, actualFrozen: false, updatedAt: now,
        },
        subagentRuns: [],
        knownIssues: [], reviewMemory: { rounds: [], unresolved: [] },
        createdAt: now, updatedAt: now,
      },
    }
    fs.mkdirSync(world.stateDir, { recursive: true })
    fs.writeFileSync(stateFileFor(world), JSON.stringify(oldState), 'utf8')
    return world
  }

  const world = makeLegacyWorld(t)
  const manager = makeManager(world, { team: false })
  const legacyFlow = manager.store.load('root1').flow
  assert.equal(legacyFlow.evaluation.planBalance, undefined)
  const status = await manager.status(world.root)
  // 无 parallelWidth / criticalPath 时展示 makespan 时长并带旧评估回退说明
  assert.match(status, /- 评估观测：预估合理率 50\.0% · 关键路径 20 分钟（旧评估无 planBalance，由预估指标回退）/)
  assert.doesNotMatch(status, /并行度/)
  assert.doesNotMatch(status, /预估合理率低于 50%/)

  // 有 planBalance 时走 evaluation 来源，不标旧评估回退
  legacyFlow.evaluation.planBalance = {
    packageCount: 2, makespanMinutes: 20, busyMinutes: 20, totalWindowMinutes: 40,
    idleRatio: 0.5, reasonableRatio: 0.5, criticalPath: ['a', 'b'], criticalPathMinutes: 20, parallelWidth: 1,
  }
  const statusWithBalance = await manager.status(world.root)
  assert.match(statusWithBalance, /- 评估观测：预估合理率 50\.0% · 并行度 1 · 关键路径 a→b（20 分钟）/)
  assert.doesNotMatch(statusWithBalance, /旧评估无 planBalance/)

  // planBalance 带 error（异常/损坏）时同样回退到 predicted
  legacyFlow.evaluation.planBalance = { error: '损坏的 planBalance' }
  const statusBroken = await manager.status(world.root)
  assert.match(statusBroken, /- 评估观测：预估合理率 50\.0% · 关键路径 20 分钟（旧评估无 planBalance，由预估指标回退）/)

  // 既无 planBalance 又无 metrics.predicted 时不输出评估观测行
  const worldNoMetrics = makeWorld(t)
  const noMetricsState = JSON.parse(fs.readFileSync(stateFileFor(world), 'utf8'))
  delete noMetricsState.flow.metrics
  delete noMetricsState.flow.evaluation.planBalance
  fs.mkdirSync(worldNoMetrics.stateDir, { recursive: true })
  fs.writeFileSync(stateFileFor(worldNoMetrics), JSON.stringify(noMetricsState), 'utf8')
  const noMetricsStatus = await makeManager(worldNoMetrics, { team: false }).status(worldNoMetrics.root)
  assert.doesNotMatch(noMetricsStatus, /评估观测：/)
  assert.match(noMetricsStatus, /- 预估任务合理率：不可用（空转比例：不可用）；暂无空转指标（旧流程）/)
})

test('旧代码 mtime 检测：detectStaleCode 正反样本与 manager/status 集成', async (t) => {
  assert.deepEqual(detectStaleCode([{ path: 'lib/a.js', mtimeMs: 200 }, { path: 'index.js', mtimeMs: 50 }], 100), {
    stale: true,
    updatedFiles: ['lib/a.js'],
  })
  assert.deepEqual(detectStaleCode([{ path: 'lib/a.js', mtimeMs: 50 }, { path: 'index.js', mtimeMs: 100 }], 100), {
    stale: false,
    updatedFiles: [],
  })
  assert.deepEqual(detectStaleCode([], 100), { stale: false, updatedFiles: [] })
  assert.deepEqual(detectStaleCode(null, 100), { stale: false, updatedFiles: [] })
  assert.deepEqual(detectStaleCode([{ path: 'lib/a.js', mtimeMs: 200 }], Number.NaN), { stale: false, updatedFiles: [] })

  const entries = collectPluginSourceEntries()
  assert.ok(entries.some((entry) => entry.path === 'index.js'))
  assert.ok(entries.some((entry) => entry.path === 'lib/workflow.js'))
  assert.ok(entries.every((entry) => typeof entry.mtimeMs === 'number' && entry.mtimeMs > 0))

  const world = makeWorld(t)
  const manager = makeManager(world, { team: false })
  assert.equal(manager.detectStaleCode(), null)
  manager.processStartTime = 0
  assert.match(manager.detectStaleCode(), /检测到插件源码更新晚于当前进程启动，可能仍运行旧代码；请重载插件/)
  manager.processStartTime = Date.now() + 60 * 60 * 1000
  assert.equal(manager.detectStaleCode(), null)
  await manager.createPlan(world.root, { goal: 'g', items: [{ id: 'core', title: '核心', writeScopes: ['src/core.js'] }] })
  manager.processStartTime = 0
  const status = await manager.status(world.root)
  assert.match(status, /- 代码新鲜度：检测到插件源码更新晚于当前进程启动，可能仍运行旧代码；请重载插件（plugin_manager）后再验证/)
})

test('quick 默认值兼容：不传 channel 视为 full，旧状态无 channel 仍按 full 正常更新', async (t) => {
  const world = makeWorld(t)
  const manager = makeManager(world)
  const result = await manager.createPlan(world.root, {
    goal: '默认 full',
    items: [{ id: 'core', title: '核心', writeScopes: ['src/core.js'], estimatedMinutes: 10 }],
  })
  assert.match(result, /通道：full（完整通道）/)
  assert.equal(evaluationActivations(world).length, 1)
  assert.equal(world.team.enabled.get('root1'), true)
  assert.equal(world.team.tasks.size, 1)
  const flow = manager.store.load('root1').flow
  assert.equal(flow.channel, 'full')
  assert.equal(flow.eligibility, null)
  assert.ok(flow.evaluation)
  assert.ok(flow.metrics)
  const status = await manager.status(world.root)
  assert.match(status, /通道：full（完整通道）/)
  assert.doesNotMatch(status, /quick 准入/)
})

/* ---------- provider 能力失败提示 / failureTag / failureKind 展示 ---------- */

test('provider 不可用（outputSchema=false）：dev_plan fail-closed 且给出可操作建议', async (t) => {
  const world = makeWorld(t)
  const manager = makeManager(world)
  world.provider.capabilities.outputSchema = false
  await assert.rejects(
    () => manager.createPlan(world.root, { goal: 'g', items: [{ id: 'a', title: 'A', writeScopes: ['src/a.js'] }] }),
    (error) => {
      assert.match(error.message, /不支持结构化输出/)
      assert.match(error.message, /可操作建议/)
      assert.match(error.message, /channel="quick"/)
      return true
    },
  )
  assert.equal(world.activations.length, 0)
  assert.equal(world.team.tasks.size, 0)
  assert.equal(world.session.events.filter((event) => event.type === 'todo/write').length, 0)
  assert.equal(manager.store.load('root1'), null)
  assert.deepEqual(fs.readdirSync(world.stateDir), [])
})

test('provider 无可用渠道（401）：dev_plan 报错含修复建议且不写状态', async (t) => {
  const world = makeWorld(t)
  const manager = makeManager(world)
  world.setEvaluation(() => Promise.reject(new Error('spawn turn failed: 401 {"error":{"type":"invalid_request_error","message":"无可用渠道 (distributor)"}}')))
  await assert.rejects(
    () => manager.createPlan(world.root, { goal: 'g', items: [{ id: 'a', title: 'A', writeScopes: ['src/a.js'] }] }),
    (error) => {
      assert.match(error.message, /无可用渠道/)
      assert.match(error.message, /更换可用模型/)
      assert.match(error.message, /provider/)
      assert.match(error.message, /channel="quick"/)
      return true
    },
  )
  assert.equal(world.team.tasks.size, 0)
  assert.equal(world.session.events.filter((event) => event.type === 'todo/write').length, 0)
  assert.equal(manager.store.load('root1'), null)
  assert.deepEqual(fs.readdirSync(world.stateDir), [])
})

test('无 spawn provider：dev_plan 报错含 provider 不可用与修复建议且无副作用', async (t) => {
  const world = makeWorld(t)
  const manager = makeManager(world)
  world.ctx.subagents.getProvider = () => undefined
  await assert.rejects(
    () => manager.createPlan(world.root, { goal: 'g', items: [{ id: 'a', title: 'A', writeScopes: ['src/a.js'] }] }),
    (error) => {
      assert.match(error.message, /spawn 子agent provider 不可用/)
      assert.match(error.message, /no-spawn-provider/)
      assert.match(error.message, /可操作建议/)
      return true
    },
  )
  assert.equal(world.team.tasks.size, 0)
  assert.equal(manager.store.load('root1'), null)
  assert.deepEqual(fs.readdirSync(world.stateDir), [])
})

test('dev_status 展示最近审核执行失败的 failureTag 与 reason，且不伪造通过', async (t) => {
  const world = makeWorld(t)
  const manager = makeManager(world)
  await manager.createPlan(world.root, { goal: 'g', items: [{ id: 'core', title: '核心', writeScopes: ['src/core.js'] }] })
  const flow = manager.store.load('root1').flow
  world.team.completeBy(flow.items[0].teamTaskId)
  await manager.updatePlan(world.root, {
    items: [{ id: 'core', status: 'completed', tests: [{ command: 'npm test', result: 'pass' }] }],
  })
  const originalGetProvider = world.ctx.subagents.getProvider
  world.ctx.subagents.getProvider = () => undefined
  try {
    await manager.onTurnStopping({ agent: world.root })
  } finally {
    world.ctx.subagents.getProvider = originalGetProvider
  }
  const current = manager.store.load('root1').flow
  assert.equal(current.review.failureTag, 'review-execution-error')
  assert.notEqual(current.status, 'passed')
  assert.notEqual(current.review.verdict, 'pass')
  assert.equal(current.round, 1)
  assert.equal(current.status, 'active')
  const status = await manager.status(world.root)
  assert.match(status, /审核执行失败（failureTag=review-execution-error）：/)
  assert.match(status, /spawn 子agent provider 不可用/)
  assert.match(status, /独立审核执行失败 \[environment\]/)
})

test('审核执行失败（401 无可用渠道）：summary/blockingIssues 追加修复提示', async (t) => {
  const world = makeWorld(t)
  const manager = makeManager(world)
  await manager.createPlan(world.root, { goal: 'g', items: [{ id: 'core', title: '核心', writeScopes: ['src/core.js'] }] })
  const flow = manager.store.load('root1').flow
  world.team.completeBy(flow.items[0].teamTaskId)
  await manager.updatePlan(world.root, {
    items: [{ id: 'core', status: 'completed', tests: [{ command: 'npm test', result: 'pass' }] }],
  })
  world.ctx.subagents.startActivation = async () => {
    throw new Error('spawn turn failed: 401 无可用渠道 (distributor)')
  }
  await manager.onTurnStopping({ agent: world.root })
  const current = manager.store.load('root1').flow
  assert.equal(current.review.failureTag, 'review-execution-error')
  assert.match(current.review.summary, /401 无可用渠道/)
  assert.match(current.review.summary, /可操作建议/)
  assert.match(current.review.summary, /channel="quick"/)
  assert.equal(current.review.blockingIssues[0].failureKind, 'environment')
  assert.match(current.review.blockingIssues[0].detail, /更换可用模型/)
  assert.match(steerText(world), /更换可用模型/)
})

test('formatBlockingIssues 展示阻断项的 failureKind', async (t) => {
  const world = makeWorld(t)
  const manager = makeManager(world)
  await manager.createPlan(world.root, { goal: 'g', items: [{ id: 'core', title: '核心', writeScopes: ['src/core.js'] }] })
  const flow = manager.store.load('root1').flow
  world.team.completeBy(flow.items[0].teamTaskId)
  await manager.updatePlan(world.root, {
    items: [{ id: 'core', status: 'completed', tests: [{ command: 'npm test', result: 'pass' }] }],
  })
  world.reviewState.result = {
    stopReason: 'completed',
    structured: {
      verdict: 'fail',
      summary: '发现阻断问题',
      tests: '',
      screenshots: '',
      blockingIssues: [{ title: '环境受限', detail: '无法执行测试', failureKind: 'environment' }],
    },
  }
  await manager.onTurnStopping({ agent: world.root })
  const current = manager.store.load('root1').flow
  assert.equal(current.review.blockingIssues[0].failureKind, 'environment')
  assert.match(steerText(world), /1\. 环境受限 \[environment\]：无法执行测试/)
  const status = await manager.status(world.root)
  assert.match(status, /环境受限 \[environment\]/)
})

test('坏样本/防回归：评估缺失时不输出评估计数，旧流程状态仍可读', async (t) => {
  const world = makeWorld(t)
  const manager = makeManager(world)
  await manager.createPlan(world.root, { goal: 'g', items: [{ id: 'core', title: '核心', writeScopes: ['src/core.js'] }] })
  const state = manager.store.load('root1')
  state.flow.evaluation = null
  state.flow.metrics = null
  manager.store.save('root1', state)
  const status = await manager.status(world.root)
  assert.doesNotMatch(status, /原模块 \d+ 个 → 最终工作包 \d+ 个/)
  assert.match(status, /暂无评估数据/)
})
