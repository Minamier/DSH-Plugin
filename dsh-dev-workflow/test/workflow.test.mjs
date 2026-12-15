import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { DevWorkflowManager } from '../lib/workflow.js'
import { makeWorld, passReview, failReview, steerText } from './helpers.mjs'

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
  assert.equal(world.activations.length, 0)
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
  assert.equal(world.activations.length, 1)
  assert.equal(world.activations[0].provider, 'spawn')
  assert.equal(world.activations[0].delivery, 'caller')
  assert.equal(world.activations[0].parent, world.root)
  assert.ok(world.activations[0].outputSchema)
  assert.equal(world.disposed.length, 1)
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
  assert.equal(world.activations.length, 1)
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
