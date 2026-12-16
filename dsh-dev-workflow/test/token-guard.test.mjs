import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'
import { createTokenGuard, normalizeTokenGuardConfig } from '../lib/token-guard.js'
import { makeWorld } from './helpers.mjs'

export const DEFAULT_COMPRESS_AT = 2000000
export const DEFAULT_KILL_AT = 2500000

/** 被测子agent的 session id（与 subagent/start 的 info.id 一致）。 */
export const SUB_SESSION_ID = 'sub1'

/** 构造 usage：一步 assistant/message 的 input + output token。 */
export function usageOf(inputTokens, outputTokens, extra = {}) {
  return { inputTokens, outputTokens, ...extra }
}

/** 构造一个 assistant/message 的 Session 事件。 */
export function assistantMessageEvent(usage) {
  return {
    type: 'assistant/message',
    seq: 1,
    time: 0,
    data: {
      turn: 1,
      step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
      stream: [],
      ...(usage ? { usage } : {}),
    },
  }
}

/** 模拟一次 session/event 派发：(session, event) 两个参数（DSH 实际签名），复用 helpers 的变参 emit。 */
export function emitSessionEvent(world, session, event) {
  world.emit('session/event', session, event)
}

/** 模拟 subagent/start 派发，info: SubagentRunInfo。 */
export function emitSubagentStart(world, info) {
  world.emit('subagent/start', info)
}

/** 模拟 subagent/end 派发，info: SubagentRunEndInfo。 */
export function emitSubagentEnd(world, info) {
  world.emit('subagent/end', info)
}

/** subagent/start 的 SubagentRunInfo。 */
export function subagentRunInfo(id, extra = {}) {
  return { id, runId: `run-${id}`, parentSessionId: 'root1', provider: 'spawn', ...extra }
}

/** 让 token 守护的异步压缩/中断路径落地（实现返回 Promise）。 */
export async function flush() {
  for (let i = 0; i < 5; i += 1) await Promise.resolve()
  await new Promise((resolve) => setImmediate(resolve))
}

/** 启动插件并准备好假世界（含 compaction / subagents.interrupt 记录）。 */
export function setup(t, config = {}) {
  const world = makeWorld(t)
  apply(world.ctx, config)
  return world
}

/** 让 session 累计若干次 assistant/message usage（input+output 累加）。 */
export function feedUsage(world, session, usages) {
  for (const usage of usages) {
    emitSessionEvent(world, session, assistantMessageEvent(usage))
  }
}

/** 构造一个带完整真实 Agent 形状的桩（session/options/runMaintenance）。 */
function makeAgentStub(id, session, isRoot = false) {
  return {
    id,
    isRoot,
    session,
    options: {},
    async runMaintenance(task) {
      return await task(new AbortController().signal)
    },
  }
}

test('根会话未被 subagent/start 注册时默认不跟踪（trackRoot=false）', async (t) => {
  const world = setup(t)
  // 未注册任何子agent，直接给根会话喂 3M：不压缩也不中断
  feedUsage(world, world.session, [usageOf(1500000, 1500000)])
  await flush()
  assert.equal(world.compaction.calls.length, 0)
  assert.equal(world.interrupts.length, 0)
})

test('未达压缩阈值（< 2M）时既不压缩也不中断', async (t) => {
  const world = setup(t)
  emitSubagentStart(world, subagentRunInfo(SUB_SESSION_ID))
  // 1999999 未达阈值：1_000_000 + 999_999 = 1_999_999
  feedUsage(world, world.session, [usageOf(1000000, 999999)])
  await flush()
  assert.equal(world.compaction.calls.length, 0)
  assert.equal(world.interrupts.length, 0)
})

test('恰好达到 2M（compressAt）时调用 compactIfNeeded(agent, trigger, signal)，真实参数形状', async (t) => {
  const world = setup(t)
  emitSubagentStart(world, subagentRunInfo(SUB_SESSION_ID))
  // 1_000_000 + 1_000_000 = 2_000_000 恰好等于阈值
  feedUsage(world, world.session, [usageOf(1000000, 1000000)])
  await flush()
  assert.equal(world.compaction.calls.length, 1)
  assert.equal(world.interrupts.length, 0)
  const call = world.compaction.calls[0]
  assert.equal(call.method, 'compactIfNeeded')
  const [agent, trigger, signal] = call.args
  // agent：真实 CompactionAgentContext 形状（session/options/runMaintenance 齐全）
  assert.equal(typeof agent, 'object')
  assert.equal(agent.session.id, SUB_SESSION_ID)
  assert.equal(typeof agent.options, 'object')
  assert.equal(typeof agent.runMaintenance, 'function')
  // trigger：默认 'pressure'
  assert.equal(trigger, 'pressure')
  // signal：每次压缩新建的 AbortSignal（带 aborted 布尔属性）
  assert.ok(signal && typeof signal.aborted === 'boolean', 'signal 必须是 AbortSignal')
  assert.equal(signal.aborted, false)
})

test('达到 2M 后继续累计 0.1M 不重复压缩（shadowed 未把窗口压到阈值以下时才重新触发）', async (t) => {
  const world = setup(t)
  // 真实场景：压缩会把窗口压到阈值以下（2.1M 压缩 shadowed=1.1M → 窗口 1.0M）；
  // 后续 0.1M 累计到 1.1M、仍 < 2M，因此不会重复压缩。
  world.compaction.state.result = { compactionId: 'cmp-1', summary: 'ok', shadowedTokenCount: 1100000 }
  emitSubagentStart(world, subagentRunInfo(SUB_SESSION_ID))
  // 第一次累积到 2.1M -> 压缩一次
  feedUsage(world, world.session, [usageOf(1050000, 1050000)])
  await flush()
  assert.equal(world.compaction.calls.length, 1)
  // 再追加一次 usage 0.1M（窗口 1.1M）-> 不再压缩
  feedUsage(world, world.session, [usageOf(100000, 0)])
  await flush()
  assert.equal(world.compaction.calls.length, 1)
  assert.equal(world.interrupts.length, 0)
})

test('达到 2.5M（killAt）时立即 interrupt 子agent一次，且 authority 为真实祖先 agent', async (t) => {
  const world = setup(t)
  emitSubagentStart(world, subagentRunInfo(SUB_SESSION_ID))
  // 跨事件累计：2M 触发压缩（shadowed=0），再到 2.5M 触发中断（2_000_000 + 250_000 + 250_000 = 2_500_000）
  world.compaction.state.result = { compactionId: 'cmp-1', summary: 'ok', shadowedTokenCount: 0 }
  feedUsage(world, world.session, [usageOf(1000000, 1000000), usageOf(250000, 250000)])
  await flush()
  assert.equal(world.compaction.calls.length, 1)
  assert.equal(world.interrupts.length, 1)
  const call = world.interrupts[0]
  assert.equal(call.targetSessionId, SUB_SESSION_ID)
  // authority：{kind:'ancestor', agent: 真实祖先}，不能是子agent自身
  assert.equal(call.authority.kind, 'ancestor')
  assert.equal(call.authority.agent, world.root)
  assert.notEqual(call.authority.agent, world.ctx.agents.get(SUB_SESSION_ID))
  // 继续累加不重复中断
  feedUsage(world, world.session, [usageOf(100000, 0)])
  await flush()
  assert.equal(world.interrupts.length, 1)
})

test('拿不到安全祖先时 interrupt authority 回退为 {kind:"user"}', async (t) => {
  const world = setup(t)
  // 删掉 ctx.agents 里的子agent 记录，并去掉 rootOf 的兜底，且不给 parentAgent/rootAgent → 无法解析祖先
  world.agentsById.delete('sub1')
  world.ctx.subagents.rootOf = () => undefined
  emitSubagentStart(world, { id: 'sub-no-parent', runId: 'run-np', parentSessionId: 'missing' })
  world.session.id = 'sub-no-parent'
  feedUsage(world, world.session, [usageOf(1500000, 1000001)])
  await flush()
  assert.equal(world.interrupts.length, 1)
  assert.equal(world.interrupts[0].targetSessionId, 'sub-no-parent')
  assert.equal(world.interrupts[0].authority.kind, 'user')
  assert.equal(world.interrupts[0].authority.agent, undefined)
})

test('单次 usage 直接超过 2.5M 时直接中断（不先压缩）', async (t) => {
  const world = setup(t)
  emitSubagentStart(world, subagentRunInfo(SUB_SESSION_ID))
  // 1_500_000 + 1_000_001 = 2_500_001 >= killAt
  feedUsage(world, world.session, [usageOf(1500000, 1000001)])
  await flush()
  assert.equal(world.interrupts.length, 1)
  assert.equal(world.compaction.calls.length, 0)
})

test('跨事件累计：多次 usage 求和后才触发阈值', async (t) => {
  const world = setup(t)
  emitSubagentStart(world, subagentRunInfo(SUB_SESSION_ID))
  // 每次 500K，3 次合计 1.5M -> 未达阈值
  feedUsage(world, world.session, [
    usageOf(500000, 0),
    usageOf(500000, 0),
    usageOf(500000, 0),
  ])
  await flush()
  assert.equal(world.compaction.calls.length, 0)
  // 第 4 次累计 2M -> 触发压缩
  feedUsage(world, world.session, [usageOf(500000, 0)])
  await flush()
  assert.equal(world.compaction.calls.length, 1)
})

test('subagent/end 清理计数，重启后重新从 0 累计', async (t) => {
  const world = setup(t)
  // 子agent开始
  emitSubagentStart(world, subagentRunInfo(SUB_SESSION_ID))
  // 累计到 2M -> 压缩一次
  feedUsage(world, world.session, [usageOf(1000000, 1000000)])
  await flush()
  assert.equal(world.compaction.calls.length, 1)
  // 子agent结束：清理该 session 的计数与已压缩标记
  emitSubagentEnd(world, { id: SUB_SESSION_ID, runId: 'run-sub1' })
  await flush()
  // 重启后再次累计到 2M，应重新触发压缩
  emitSubagentStart(world, subagentRunInfo(SUB_SESSION_ID))
  feedUsage(world, world.session, [usageOf(1000000, 1000000)])
  await flush()
  assert.equal(world.compaction.calls.length, 2)
})

test('enabled=false 时任何阈值都不动作', async (t) => {
  const world = setup(t, { tokenGuard: { enabled: false } })
  emitSubagentStart(world, subagentRunInfo(SUB_SESSION_ID))
  feedUsage(world, world.session, [usageOf(1500000, 1500000)])
  await flush()
  assert.equal(world.compaction.calls.length, 0)
  assert.equal(world.interrupts.length, 0)
})

test('config.tokenGuard 覆盖默认阈值', async (t) => {
  const world = setup(t, { tokenGuard: { compressAt: 1000, killAt: 1500 } })
  emitSubagentStart(world, subagentRunInfo(SUB_SESSION_ID))
  feedUsage(world, world.session, [usageOf(1200, 0)])
  await flush()
  assert.equal(world.compaction.calls.length, 1)
  assert.equal(world.interrupts.length, 0)
  feedUsage(world, world.session, [usageOf(400, 0)])
  await flush()
  assert.equal(world.interrupts.length, 1)
})

test('扁平配置 tokenCompressAt / tokenKillAt 兼容覆盖默认阈值', async (t) => {
  const world = setup(t, { tokenCompressAt: 1000, tokenKillAt: 1500 })
  emitSubagentStart(world, subagentRunInfo(SUB_SESSION_ID))
  feedUsage(world, world.session, [usageOf(1200, 0)])
  await flush()
  assert.equal(world.compaction.calls.length, 1)
  feedUsage(world, world.session, [usageOf(400, 0)])
  await flush()
  assert.equal(world.interrupts.length, 1)
})

test('非 assistant/message 与无 usage 的事件不累计 token', async (t) => {
  const world = setup(t)
  emitSubagentStart(world, subagentRunInfo(SUB_SESSION_ID))
  emitSessionEvent(world, world.session, { type: 'turn/start', data: { turn: 1 } })
  emitSessionEvent(world, world.session, { type: 'tool/call', data: { callId: 'c1', name: 'x', arguments: '{}' } })
  emitSessionEvent(world, world.session, assistantMessageEvent(undefined))
  await flush()
  assert.equal(world.compaction.calls.length, 0)
  assert.equal(world.interrupts.length, 0)
})

test('默认阈值与配置归一化的纯函数单元测试', async () => {
  const defaults = normalizeTokenGuardConfig({})
  assert.equal(defaults.enabled, true)
  assert.equal(defaults.compressAt, DEFAULT_COMPRESS_AT)
  assert.equal(defaults.killAt, DEFAULT_KILL_AT)
  assert.equal(defaults.maxCompressRetries, 1)
  assert.equal(defaults.compactMinIntervalEvents, 1)
  // 嵌套覆盖
  assert.deepEqual(
    normalizeTokenGuardConfig({ tokenGuard: { compressAt: 10, killAt: 20 } }),
    {
      enabled: true,
      compressAt: 10,
      killAt: 20,
      trackRoot: false,
      compactionTrigger: 'pressure',
      maxCompressRetries: 1,
      compactMinIntervalEvents: 1,
    },
  )
  // 扁平键兼容
  const flat = normalizeTokenGuardConfig({ tokenCompressAt: 11, tokenKillAt: 22, tokenGuardEnabled: false })
  assert.equal(flat.compressAt, 11)
  assert.equal(flat.killAt, 22)
  assert.equal(flat.enabled, false)
  // 新增配置键覆盖
  const tuned = normalizeTokenGuardConfig({
    tokenGuard: { maxCompressRetries: 0, compactMinIntervalEvents: 3 },
  })
  assert.equal(tuned.maxCompressRetries, 0)
  assert.equal(tuned.compactMinIntervalEvents, 3)
  assert.equal(
    normalizeTokenGuardConfig({ tokenGuardMaxCompressRetries: 4, tokenGuardCompactMinIntervalEvents: 0 }).maxCompressRetries,
    4,
  )

  // 纯单元：killAt 不大于 compressAt 时被抬到 compressAt+1
  const guard = createTokenGuard({ config: { tokenGuard: { compressAt: 100, killAt: 50 } } })
  assert.equal(guard.config.compressAt, 100)
  assert.ok(guard.config.killAt > 100)

  // addTokens 路径也能触发阈值（无需 session 事件）
  const compactionCalls = []
  const ctx = {
    get(key) {
      if (key === 'compaction') {
        return {
          compactIfNeeded: async (compactCtx, trigger) => {
            compactionCalls.push({ compactCtx, trigger })
            return { compactionId: 'cmp-add', summary: 'ok', shadowedTokenCount: 60 }
          },
        }
      }
      return undefined
    },
  }
  const direct = createTokenGuard({ ctx, config: { tokenGuard: { compressAt: 100, killAt: 200 } } })
  direct.addTokens('s', 50)
  assert.equal(compactionCalls.length, 0)
  direct.addTokens('s', 60)
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(compactionCalls.length, 1)
  // shadowedTokenCount=60 回写窗口：110 - 60 = 50
  assert.equal(direct.getState('s').tokens, 50)
  // 已压缩后继续累加（50+10=60 < 100）不重复压缩
  direct.addTokens('s', 10)
  await Promise.resolve()
  assert.equal(compactionCalls.length, 1)
})

test('tokenMeter.measure 给出的更大读数也会参与累计', () => {
  const compactionCalls = []
  const ctx = {
    get(key) {
      if (key === 'compaction') {
        return { compactIfNeeded: () => compactionCalls.push(1) }
      }
      return undefined
    },
    tokenMeter: { measure: () => ({ totalTokens: 2000000 }) },
  }
  const guard = createTokenGuard({ ctx })
  guard.onSubagentStart({ id: 's1', runId: 'r1', parentSessionId: 'root1' })
  guard.onSessionEvent({ id: 's1' }, assistantMessageEvent(usageOf(100, 0)))
  assert.equal(compactionCalls.length, 1)
  assert.equal(guard.getState('s1').tokens, 2000000)
})

test('口径：2M 压缩按 shadowedTokenCount 扣减，再累计 0.5M 不 kill，到 2.5M 才 kill', async (t) => {
  const world = setup(t)
  world.compaction.state.result = { compactionId: 'cmp-1', summary: 'ok', shadowedTokenCount: 600000 }
  emitSubagentStart(world, subagentRunInfo(SUB_SESSION_ID))

  // 累计到 2M -> 压缩一次，窗口 2M - 0.6M = 1.4M
  feedUsage(world, world.session, [usageOf(1000000, 1000000)])
  await flush()
  assert.equal(world.compaction.calls.length, 1)
  assert.equal(world.interrupts.length, 0)

  // 继续累计 0.5M -> 窗口 1.9M，不触发 kill（关键口径：2.5M 用当前累计窗口判断）
  feedUsage(world, world.session, [usageOf(250000, 250000)])
  await flush()
  assert.equal(world.interrupts.length, 0)
  assert.equal(world.compaction.calls.length, 1)

  // 再累计 0.6M -> 窗口 2.5M，触发 kill 一次
  feedUsage(world, world.session, [usageOf(300000, 300000)])
  await flush()
  assert.equal(world.interrupts.length, 1)
  assert.equal(world.interrupts[0].authority.kind, 'ancestor')
  assert.equal(world.interrupts[0].authority.agent, world.root)
})

test('口径：压缩失败（服务抛错）不置 compressed，后续事件按去抖重试', async (t) => {
  const world = setup(t)
  world.compaction.state.fail = new Error('compaction failed: provider down')
  emitSubagentStart(world, subagentRunInfo(SUB_SESSION_ID))

  // 第 1 次到 2M -> 压缩失败（不置 compressed）
  feedUsage(world, world.session, [usageOf(1000000, 1000000)])
  await flush()
  assert.equal(world.compaction.calls.length, 1)
  assert.equal(world.interrupts.length, 0)

  // 第 2 个事件（间隔 1 >= compactMinIntervalEvents=1）重试一次（maxCompressRetries=1）
  feedUsage(world, world.session, [usageOf(0, 1)])
  await flush()
  assert.equal(world.compaction.calls.length, 2)

  // 达到重试上限后不再重试
  feedUsage(world, world.session, [usageOf(0, 1)])
  await flush()
  assert.equal(world.compaction.calls.length, 2)
  // 未超过 killAt：不 kill
  assert.equal(world.interrupts.length, 0)

  // 服务恢复后，新事件仍可成功压缩（成功后 compressed=true）
  world.compaction.state.fail = null
  world.compaction.state.result = { compactionId: 'cmp-2', summary: 'ok', shadowedTokenCount: 0 }
  // 当前失败重试次数已到上限；重置由 subagent/end -> start 完成
  emitSubagentEnd(world, { id: SUB_SESSION_ID, runId: 'run-sub1' })
  emitSubagentStart(world, subagentRunInfo(SUB_SESSION_ID))
  feedUsage(world, world.session, [usageOf(1000000, 1000000)])
  await flush()
  assert.equal(world.compaction.calls.length, 3)
})

test('口径：去抖间隔 compactMinIntervalEvents=3 时失败后需隔 3 个事件才重试', async (t) => {
  const world = setup(t, { tokenGuard: { compactMinIntervalEvents: 3, maxCompressRetries: 2 } })
  world.compaction.state.fail = new Error('boom')
  emitSubagentStart(world, subagentRunInfo(SUB_SESSION_ID))

  // 第 1 次到 2M -> 失败（事件计数 1）
  feedUsage(world, world.session, [usageOf(1000000, 1000000)])
  await flush()
  assert.equal(world.compaction.calls.length, 1)

  // 事件 2（间隔 1 < 3）：不重试
  feedUsage(world, world.session, [usageOf(0, 1)])
  await flush()
  assert.equal(world.compaction.calls.length, 1)

  // 事件 3（间隔 2 < 3）：不重试
  feedUsage(world, world.session, [usageOf(0, 1)])
  await flush()
  assert.equal(world.compaction.calls.length, 1)

  // 事件 4（间隔 3 >= 3）：重试一次
  feedUsage(world, world.session, [usageOf(0, 1)])
  await flush()
  assert.equal(world.compaction.calls.length, 2)
})

test('没有 compactIfNeeded 时回退 compactNow(agent, signal)，agent 带 runMaintenance', async (t) => {
  const world = makeWorld(t)
  const nowCalls = []
  const realGet = world.ctx.get
  world.ctx.get = (name) => {
    if (name === 'compaction') {
      return {
        compactNow(agent, signal) {
          nowCalls.push({ agent, signal })
          return Promise.resolve({ compactionId: 'cmp-now', summary: 'ok', shadowedTokenCount: 0 })
        },
      }
    }
    return realGet(name)
  }
  apply(world.ctx, {})
  emitSubagentStart(world, subagentRunInfo(SUB_SESSION_ID))
  feedUsage(world, world.session, [usageOf(1000000, 1000000)])
  await flush()
  assert.equal(nowCalls.length, 1)
  const { agent, signal } = nowCalls[0]
  assert.equal(typeof agent.runMaintenance, 'function', 'compactNow 的 agent 必须带 runMaintenance')
  assert.equal(agent.session.id, SUB_SESSION_ID)
  assert.equal(typeof agent.options, 'object')
  assert.ok(signal && typeof signal.aborted === 'boolean')
})

test('interrupt 同时把 authority 记录为真实祖先 agent（rootOf 路径）', async (t) => {
  const world = setup(t)
  // 不提供 parentAgent，但 ctx.agents.get(sub1) 能取到子agent，subagents.rootOf(子agent) 得到根 agent
  emitSubagentStart(world, { id: SUB_SESSION_ID, runId: 'run-x', parentSessionId: 'root1' })
  feedUsage(world, world.session, [usageOf(1500000, 1000001)])
  await flush()
  assert.equal(world.interrupts.length, 1)
  const { authority } = world.interrupts[0]
  assert.equal(authority.kind, 'ancestor')
  assert.equal(authority.agent, world.root)
  assert.equal(typeof authority.agent.runMaintenance, 'function')
})

test('makeAgentStub 形状与 helpers 的 root/sub agent 一致（guard 测试自检）', () => {
  const stub = makeAgentStub('x', { id: 'x' })
  assert.equal(typeof stub.runMaintenance, 'function')
  assert.equal(typeof stub.options, 'object')
  assert.equal(stub.session.id, 'x')
})

test('回归：compaction 服务缺席（undefined/抛错）时达到 2.5M 不 kill，仅告警一次；服务就绪后恢复 kill', async (t) => {
  const world = makeWorld(t)
  // 模拟真实 cordis：未 inject compaction 时 ctx.get('compaction') 抛错（或返回 undefined）
  let compactionAvailable = false
  const realGet = world.ctx.get
  world.ctx.get = (name) => {
    if (name === 'compaction') {
      if (!compactionAvailable) throw new Error('cannot get property "compaction" without inject')
      return world.compaction
    }
    return realGet(name)
  }
  apply(world.ctx, {})
  emitSubagentStart(world, subagentRunInfo(SUB_SESSION_ID))

  // 服务缺席：累计到 2.5M 不 interrupt，也不应把会话标记 killed
  feedUsage(world, world.session, [usageOf(1500000, 1500000)])
  await flush()
  assert.equal(world.interrupts.length, 0)
  assert.equal(world.compaction.calls.length, 0)
  // 跳过 kill 的告警只出现一次（尽管一次 usage 已越过 2.5M，继续累计也不重复刷屏）
  const skipWarnings = () => world.logs.filter((line) => /跳过本次 interrupt 终止/.test(line))
  assert.equal(skipWarnings().length, 1)
  feedUsage(world, world.session, [usageOf(100000, 0)])
  await flush()
  assert.equal(world.interrupts.length, 0)
  assert.equal(skipWarnings().length, 1)

  // 之后 compaction 服务就绪：下一次事件按需重新解析到服务，窗口 >= killAt 时恢复正常 interrupt
  compactionAvailable = true
  feedUsage(world, world.session, [usageOf(1, 0)])
  await flush()
  assert.equal(world.interrupts.length, 1)
  assert.equal(world.interrupts[0].targetSessionId, SUB_SESSION_ID)
  assert.equal(world.interrupts[0].authority.kind, 'ancestor')
  assert.equal(world.interrupts[0].authority.agent, world.root)
})

test('回归：compaction 为 undefined（ctx.get 返回空）时 2.5M 不 kill，仅告警一次', async (t) => {
  const world = makeWorld(t)
  const realGet = world.ctx.get
  world.ctx.get = (name) => (name === 'compaction' ? undefined : realGet(name))
  apply(world.ctx, {})
  emitSubagentStart(world, subagentRunInfo(SUB_SESSION_ID))
  // 先到 2M（压缩路径也无法执行，不抛错）再到 2.5M（跳过 kill）
  feedUsage(world, world.session, [usageOf(1000000, 1000000)])
  await flush()
  feedUsage(world, world.session, [usageOf(250000, 250000)])
  await flush()
  feedUsage(world, world.session, [usageOf(100000, 0)])
  await flush()
  assert.equal(world.interrupts.length, 0)
  assert.equal(world.logs.filter((line) => /跳过本次 interrupt 终止/.test(line)).length, 1)
})

test('回归：compaction 对象存在但无 compactIfNeeded/compactNow 时 2.5M 不 kill', async (t) => {
  const world = makeWorld(t)
  const realGet = world.ctx.get
  world.ctx.get = (name) => {
    if (name === 'compaction') return { available: true }
    return realGet(name)
  }
  apply(world.ctx, {})
  emitSubagentStart(world, subagentRunInfo(SUB_SESSION_ID))
  feedUsage(world, world.session, [usageOf(1500000, 1000001)])
  await flush()
  assert.equal(world.interrupts.length, 0)
  assert.equal(world.logs.filter((line) => /跳过本次 interrupt 终止/.test(line)).length, 1)
})

test('回归：host 平面取不到 compaction 时从目标 agent 的 scoped ctx（agent.ctx）解析并触发 2M 压缩', async (t) => {
  const world = makeWorld(t)
  const realGet = world.ctx.get
  // host 平面模拟真实宿主：没有 compaction provider（ctx.get 返回 undefined）
  world.ctx.get = (name) => (name === 'compaction' ? undefined : realGet(name))
  // 目标 agent 的 scoped ctx 上挂 compaction-basic（agent preset 平面）
  const scopedCalls = []
  const fakeCompaction = {
    async compactIfNeeded(agent, trigger, signal) {
      scopedCalls.push({ agent, trigger, signal })
      return { compactionId: 'cmp-scoped', summary: 'ok', shadowedTokenCount: 0 }
    },
  }
  world.sub.ctx = {
    get(name) {
      return name === 'compaction' ? fakeCompaction : undefined
    },
  }
  apply(world.ctx, {})
  emitSubagentStart(world, subagentRunInfo(SUB_SESSION_ID))
  // 达到 2M：应调用 agent.ctx 上的 fakeCompaction.compactIfNeeded，而不是跳过
  feedUsage(world, world.session, [usageOf(1000000, 1000000)])
  await flush()
  assert.equal(scopedCalls.length, 1)
  assert.equal(scopedCalls[0].trigger, 'pressure')
  const { agent, trigger, signal } = scopedCalls[0]
  assert.equal(trigger, 'pressure')
  assert.equal(agent.session.id, SUB_SESSION_ID)
  assert.equal(typeof agent.runMaintenance, 'function')
  assert.ok(signal && typeof signal.aborted === 'boolean')
  // host 平面 stub 的 world.compaction 未被调用，也不会因为 host 无 compaction 而 kill
  assert.equal(world.compaction.calls.length, 0)
  assert.equal(world.interrupts.length, 0)
  // 继续累计到 2.5M：scoped compaction 可用，恢复正常 kill
  feedUsage(world, world.session, [usageOf(250000, 250000)])
  await flush()
  assert.equal(world.interrupts.length, 1)
  assert.equal(world.interrupts[0].targetSessionId, SUB_SESSION_ID)
  assert.equal(world.interrupts[0].authority.kind, 'ancestor')
  assert.equal(world.interrupts[0].authority.agent, world.root)
})

test('回归：host 无 compaction 且 agent 无 ctx 时 2.5M 不 kill，跳过告警只出现一次', async (t) => {
  const world = makeWorld(t)
  const realGet = world.ctx.get
  world.ctx.get = (name) => {
    if (name === 'compaction') throw new Error('cannot get property "compaction" without inject')
    return realGet(name)
  }
  // 目标 agent（helpers 的 world.sub）没有 scoped ctx
  assert.equal(world.sub.ctx, undefined)
  apply(world.ctx, {})
  emitSubagentStart(world, subagentRunInfo(SUB_SESSION_ID))
  // 先到 2M、再到 2.5M、继续累加：始终不 interrupt，跳过告警仅 1 条
  feedUsage(world, world.session, [usageOf(1000000, 1000000)])
  await flush()
  assert.equal(world.interrupts.length, 0)
  feedUsage(world, world.session, [usageOf(250000, 250000)])
  await flush()
  assert.equal(world.interrupts.length, 0)
  feedUsage(world, world.session, [usageOf(100000, 0)])
  await flush()
  assert.equal(world.interrupts.length, 0)
  assert.equal(world.compaction.calls.length, 0)
  assert.equal(world.logs.filter((line) => /跳过本次 interrupt 终止/.test(line)).length, 1)
})
