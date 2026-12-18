import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'
import { createTokenGuard, normalizeTokenGuardConfig, registerTokenGuard } from '../lib/token-guard.js'
import { normalizeReviewResult, statusLabel } from '../lib/review.js'
import { makeWorld } from './helpers.mjs'

export const DEFAULT_COMPRESS_AT = 2000000
export const DEFAULT_KILL_AT = 3000000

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

test('达到 3M（killAt）时立即 interrupt 子agent一次，且 authority 为真实祖先 agent', async (t) => {
  const world = setup(t)
  emitSubagentStart(world, subagentRunInfo(SUB_SESSION_ID))
  // 窗口快照口径：2M 触发压缩（shadowed=0 未把窗口压下），窗口快照继续增长到 3M 才触发中断
  world.compaction.state.result = { compactionId: 'cmp-1', summary: 'ok', shadowedTokenCount: 0 }
  feedUsage(world, world.session, [usageOf(1000000, 1000000)])
  await flush()
  assert.equal(world.compaction.calls.length, 1)
  assert.equal(world.interrupts.length, 0)
  feedUsage(world, world.session, [usageOf(1500000, 1500000)])
  await flush()
  assert.equal(world.interrupts.length, 1)
  const call = world.interrupts[0]
  assert.equal(call.targetSessionId, SUB_SESSION_ID)
  // authority：{kind:'ancestor', agent: 真实祖先}，不能是子agent自身
  assert.equal(call.authority.kind, 'ancestor')
  assert.equal(call.authority.agent, world.root)
  assert.notEqual(call.authority.agent, world.ctx.agents.get(SUB_SESSION_ID))
  // 继续增长不重复中断
  feedUsage(world, world.session, [usageOf(3100000, 0)])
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
  feedUsage(world, world.session, [usageOf(1500000, 1500001)])
  await flush()
  assert.equal(world.interrupts.length, 1)
  assert.equal(world.interrupts[0].targetSessionId, 'sub-no-parent')
  assert.equal(world.interrupts[0].authority.kind, 'user')
  assert.equal(world.interrupts[0].authority.agent, undefined)
})

test('单次 usage 直接超过 3M 时直接中断（不先压缩）', async (t) => {
  const world = setup(t)
  emitSubagentStart(world, subagentRunInfo(SUB_SESSION_ID))
  // 2_000_000 + 1_000_001 = 3_000_001 >= killAt
  feedUsage(world, world.session, [usageOf(2000000, 1000001)])
  await flush()
  assert.equal(world.interrupts.length, 1)
  assert.equal(world.compaction.calls.length, 0)
})

test('跨事件窗口增长：多次 usage 快照逐次增大到阈值才触发压缩（不再按累计求和）', async (t) => {
  const world = setup(t)
  emitSubagentStart(world, subagentRunInfo(SUB_SESSION_ID))
  // usage.totalTokens 是当前窗口大小快照：500K -> 1M -> 1.5M 都未达阈值
  feedUsage(world, world.session, [
    usageOf(250000, 250000),
    usageOf(500000, 500000),
    usageOf(750000, 750000),
  ])
  await flush()
  assert.equal(world.compaction.calls.length, 0)
  // 第 4 个事件窗口快照增大到 2M -> 触发压缩
  feedUsage(world, world.session, [usageOf(1000000, 1000000)])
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
  // 窗口快照增长到 1.6M >= 1.5M（killAt）-> interrupt
  feedUsage(world, world.session, [usageOf(1600, 0)])
  await flush()
  assert.equal(world.interrupts.length, 1)
})

test('扁平配置 tokenCompressAt / tokenKillAt 兼容覆盖默认阈值', async (t) => {
  const world = setup(t, { tokenCompressAt: 1000, tokenKillAt: 1500 })
  emitSubagentStart(world, subagentRunInfo(SUB_SESSION_ID))
  feedUsage(world, world.session, [usageOf(1200, 0)])
  await flush()
  assert.equal(world.compaction.calls.length, 1)
  // 窗口快照增长到 1.6M >= 1.5M（killAt）-> interrupt
  feedUsage(world, world.session, [usageOf(1600, 0)])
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
      notifyAt: 1, // 默认 killAt - nearLimitMargin 恒为负，回退 defaultNotifyAt → 1
      killAt: 20,
      nearLimitMargin: 100000,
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

test('口径：2M 压缩按 shadowedTokenCount 扣减，窗口增长不触发 kill，到 3M 才 kill', async (t) => {
  const world = setup(t)
  world.compaction.state.result = { compactionId: 'cmp-1', summary: 'ok', shadowedTokenCount: 600000 }
  const guard = createTokenGuard({ ctx: world.ctx, config: {} })
  guard.onSubagentStart(subagentRunInfo(SUB_SESSION_ID))

  // 窗口快照 2M -> 压缩一次，窗口 2M - 0.6M = 1.4M
  guard.onSessionEvent(world.session, assistantMessageEvent(usageOf(1000000, 1000000)))
  await flush()
  assert.equal(world.compaction.calls.length, 1)
  assert.equal(world.interrupts.length, 0)
  assert.equal(guard.getState(SUB_SESSION_ID).tokens, 1400000)
  assert.equal(guard.getState(SUB_SESSION_ID).compressed, true)
  assert.equal(guard.getState(SUB_SESSION_ID).uncompressedTokens, 2000000)

  // 窗口快照增长到 2.5M：按快照更新窗口并再次压缩（2.5M - 0.6M = 1.9M），不触发 kill
  guard.onSessionEvent(world.session, assistantMessageEvent(usageOf(1250000, 1250000)))
  await flush()
  assert.equal(world.interrupts.length, 0)
  assert.equal(world.compaction.calls.length, 2)
  assert.equal(guard.getState(SUB_SESSION_ID).tokens, 1900000)

  // 窗口快照增长到 3M -> 触发 kill 一次
  guard.onSessionEvent(world.session, assistantMessageEvent(usageOf(1500000, 1500000)))
  await flush()
  assert.equal(world.interrupts.length, 1)
  assert.equal(world.interrupts[0].authority.kind, 'ancestor')
  assert.equal(world.interrupts[0].authority.agent, world.root)
  // 未压缩累计保持只增不减（2M + 2.5M + 3M = 7.5M）
  assert.equal(guard.getState(SUB_SESSION_ID).uncompressedTokens, 7500000)
})

test('回归：41 步 × 52K 窗口快照不累加，不触发压缩也不触发 kill（仅按窗口最大快照判定）', async (t) => {
  const world = setup(t)
  const guard = createTokenGuard({ ctx: world.ctx, config: {} })
  guard.onSubagentStart(subagentRunInfo(SUB_SESSION_ID))
  // 41 步每步 usage.totalTokens 都是 52K 的窗口快照：累计 2.132M（旧累加口径会超过 compressAt=2M），
  // 但窗口最大值始终只有 52K，不得触发压缩或 kill。
  for (let i = 0; i < 41; i += 1) {
    guard.onSessionEvent(world.session, assistantMessageEvent(usageOf(52000, 0)))
  }
  await flush()
  assert.equal(world.compaction.calls.length, 0)
  assert.equal(world.interrupts.length, 0)
  const state = guard.getState(SUB_SESSION_ID)
  assert.equal(state.tokens, 52000)
  assert.equal(state.uncompressedTokens, 41 * 52000)
  assert.equal(guard.totals().tokens, 41 * 52000)
})

test('回归：shadowedTokenCount=0 时不置 compressed，10 个事件内按重试上限/冷却收敛而非每事件压缩', async (t) => {
  const world = setup(t)
  world.compaction.state.result = { compactionId: 'cmp-zero', summary: 'ok', shadowedTokenCount: 0 }
  const guard = createTokenGuard({ ctx: world.ctx, config: {} })
  guard.onSubagentStart(subagentRunInfo(SUB_SESSION_ID))
  // 10 个事件窗口快照都停在 2.05M：首次压缩未回写窗口，只允许按 maxCompressRetries=1 再重试 1 次
  for (let i = 0; i < 10; i += 1) {
    guard.onSessionEvent(world.session, assistantMessageEvent(usageOf(2050000, 0)))
    await flush()
  }
  assert.equal(world.interrupts.length, 0)
  const state = guard.getState(SUB_SESSION_ID)
  assert.equal(state.compressed, false)
  assert.equal(state.compressRetries, 2) // 首次 + 1 次重试
  assert.equal(world.compaction.calls.length, 1 + guard.config.maxCompressRetries)
  assert.ok(world.compaction.calls.length < 10, `10 个事件不应触发 10 次压缩，实际 ${world.compaction.calls.length}`)
  assert.equal(state.tokens, 2050000)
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
  feedUsage(world, world.session, [usageOf(1500000, 1500001)])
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

test('回归：compaction 服务缺席（undefined/抛错）时达到 3M 仍 interrupt 终止（不再跳过 kill），并告警一次', async (t) => {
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

  // 服务缺席：累计到 3M 必须 interrupt 终止（不允许被「compaction 不可用」绕过）
  feedUsage(world, world.session, [usageOf(1500000, 1500000)])
  await flush()
  assert.equal(world.interrupts.length, 1)
  assert.equal(world.interrupts[0].targetSessionId, SUB_SESSION_ID)
  assert.equal(world.interrupts[0].authority.kind, 'ancestor')
  assert.equal(world.interrupts[0].authority.agent, world.root)
  assert.equal(world.compaction.calls.length, 0)
  // compaction 不可用时的告警只出现一次（不因继续累计而重复刷屏）
  const noCompactionWarnings = () => world.logs.filter((line) => /compaction 服务不可用，直接 interrupt 终止/.test(line))
  assert.equal(noCompactionWarnings().length, 1)
  // 继续累加不重复中断
  feedUsage(world, world.session, [usageOf(100000, 0)])
  await flush()
  assert.equal(world.interrupts.length, 1)
  assert.equal(noCompactionWarnings().length, 1)

  // 之后 compaction 服务就绪：新会话仍按既有语义，2M 压缩、3M 终止
  compactionAvailable = true
  emitSubagentStart(world, subagentRunInfo('sub2'))
  world.session.id = 'sub2'
  feedUsage(world, world.session, [usageOf(1000000, 1000000)])
  await flush()
  assert.equal(world.compaction.calls.length, 1)
  assert.equal(world.interrupts.length, 1)
})

test('回归：compaction 为 undefined（ctx.get 返回空）时 3M 仍 interrupt 终止（不再跳过 kill）', async (t) => {
  const world = makeWorld(t)
  const realGet = world.ctx.get
  world.ctx.get = (name) => (name === 'compaction' ? undefined : realGet(name))
  apply(world.ctx, {})
  emitSubagentStart(world, subagentRunInfo(SUB_SESSION_ID))
  // 先到 2M（压缩路径无法执行，不抛错）再到 3M（必须 kill）
  feedUsage(world, world.session, [usageOf(1000000, 1000000)])
  await flush()
  assert.equal(world.interrupts.length, 0)
  // 窗口快照增长到 3M -> 必须 kill
  feedUsage(world, world.session, [usageOf(1500000, 1500000)])
  await flush()
  assert.equal(world.interrupts.length, 1)
  assert.equal(world.interrupts[0].targetSessionId, SUB_SESSION_ID)
  assert.equal(world.logs.filter((line) => /compaction 服务不可用，直接 interrupt 终止/.test(line)).length, 1)
  // 继续累加不重复中断
  feedUsage(world, world.session, [usageOf(100000, 0)])
  await flush()
  assert.equal(world.interrupts.length, 1)
})

test('回归：compaction 对象存在但无 compactIfNeeded/compactNow 时 3M 仍 interrupt 终止（不再跳过 kill）', async (t) => {
  const world = makeWorld(t)
  const realGet = world.ctx.get
  world.ctx.get = (name) => {
    if (name === 'compaction') return { available: true }
    return realGet(name)
  }
  apply(world.ctx, {})
  emitSubagentStart(world, subagentRunInfo(SUB_SESSION_ID))
  feedUsage(world, world.session, [usageOf(1500000, 1500001)])
  await flush()
  assert.equal(world.interrupts.length, 1)
  assert.equal(world.interrupts[0].targetSessionId, SUB_SESSION_ID)
  assert.equal(world.interrupts[0].authority.kind, 'ancestor')
  assert.equal(world.interrupts[0].authority.agent, world.root)
  assert.equal(world.logs.filter((line) => /compaction 服务不可用，直接 interrupt 终止/.test(line)).length, 1)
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
  // 窗口快照增长到 3M：scoped compaction 可用，恢复正常 kill
  feedUsage(world, world.session, [usageOf(1500000, 1500000)])
  await flush()
  assert.equal(world.interrupts.length, 1)
  assert.equal(world.interrupts[0].targetSessionId, SUB_SESSION_ID)
  assert.equal(world.interrupts[0].authority.kind, 'ancestor')
  assert.equal(world.interrupts[0].authority.agent, world.root)
})

test('回归：host 无 compaction 且 agent 无 ctx 时 3M 仍 interrupt 终止，告警只出现一次', async (t) => {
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
  // 先到 2M（无法压缩，不抛错）再到 3M（必须 kill），告警仅 1 条
  feedUsage(world, world.session, [usageOf(1000000, 1000000)])
  await flush()
  assert.equal(world.interrupts.length, 0)
  // 窗口快照增长到 3M -> 必须 kill
  feedUsage(world, world.session, [usageOf(1500000, 1500000)])
  await flush()
  assert.equal(world.interrupts.length, 1)
  assert.equal(world.interrupts[0].targetSessionId, SUB_SESSION_ID)
  assert.equal(world.compaction.calls.length, 0)
  // 继续累加不重复中断，告警不重复
  feedUsage(world, world.session, [usageOf(100000, 0)])
  await flush()
  assert.equal(world.interrupts.length, 1)
  assert.equal(world.logs.filter((line) => /compaction 服务不可用，直接 interrupt 终止/.test(line)).length, 1)
})

test('审核/评估子agent通过 subagent/start 注册后计数，到 compressAt 压缩、到 killAt（3M+）触发 interrupt', async (t) => {
  const world = setup(t)
  const reviewId = 'review-sub'
  emitSubagentStart(world, subagentRunInfo(reviewId, { parentSessionId: 'root1' }))
  world.session.id = reviewId
  const reviewSession = { ...world.session, id: reviewId }

  // 未达阈值：不动作
  feedUsage(world, reviewSession, [usageOf(900000, 0)])
  await flush()
  assert.equal(world.compaction.calls.length, 0)
  assert.equal(world.interrupts.length, 0)

  // 窗口快照增长到 2M：触发压缩（窗口 2M，shadowed=0）
  world.compaction.state.result = { compactionId: 'cmp-review', summary: 'ok', shadowedTokenCount: 0 }
  feedUsage(world, reviewSession, [usageOf(2000000, 0)])
  await flush()
  assert.equal(world.compaction.calls.length, 1)
  assert.equal(world.compaction.calls[0].args[0].session.id, reviewId)
  assert.equal(world.interrupts.length, 0)

  // 窗口快照增长到 3.1M（> killAt）：触发 interrupt 终止，且不重复
  feedUsage(world, reviewSession, [usageOf(3100000, 0)])
  await flush()
  assert.equal(world.interrupts.length, 1)
  assert.equal(world.interrupts[0].targetSessionId, reviewId)
  assert.equal(world.interrupts[0].authority.kind, 'ancestor')
  assert.equal(world.interrupts[0].authority.agent, world.root)
  feedUsage(world, reviewSession, [usageOf(100000, 0)])
  await flush()
  assert.equal(world.interrupts.length, 1)
})

test('注册的审核子agent在 compaction 不可用时到 3.1M 仍强制 interrupt，kill-no-compaction 只告警一次', async (t) => {
  const world = makeWorld(t)
  const realGet = world.ctx.get
  world.ctx.get = (name) => (name === 'compaction' ? undefined : realGet(name))
  apply(world.ctx, {})
  const reviewId = 'review-no-compaction'
  emitSubagentStart(world, subagentRunInfo(reviewId, { parentSessionId: 'root1' }))
  const reviewSession = { ...world.session, id: reviewId }

  // 2.1M：压缩不可用，跳过压缩，不中断
  feedUsage(world, reviewSession, [usageOf(2100000, 0)])
  await flush()
  assert.equal(world.interrupts.length, 0)
  // 到 3.1M：必须强制 interrupt，且只告警一次
  feedUsage(world, reviewSession, [usageOf(3100000, 0)])
  await flush()
  assert.equal(world.interrupts.length, 1)
  assert.equal(world.interrupts[0].targetSessionId, reviewId)
  assert.equal(world.interrupts[0].authority.kind, 'ancestor')
  assert.equal(world.interrupts[0].authority.agent, world.root)
  const warnings = world.logs.filter((line) => /compaction 服务不可用，直接 interrupt 终止/.test(line))
  assert.equal(warnings.length, 1)
  // 继续累加不重复 interrupt、不重复告警
  feedUsage(world, reviewSession, [usageOf(100000, 0)])
  await flush()
  assert.equal(world.interrupts.length, 1)
  assert.equal(world.logs.filter((line) => /compaction 服务不可用，直接 interrupt 终止/.test(line)).length, 1)
})

test('threshold 配置解析：cordis.patch.yml 的 tokenGuard 与运行时默认一致', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const yml = fs.readFileSync(path.join(root, 'cordis.patch.yml'), 'utf8')
  const compressMatch = yml.match(/compressAt:\s*(\d+)/)
  const killMatch = yml.match(/killAt:\s*(\d+)/)
  assert.ok(compressMatch, 'cordis.patch.yml 应包含 compressAt')
  assert.ok(killMatch, 'cordis.patch.yml 应包含 killAt')
  assert.equal(Number(compressMatch[1]), DEFAULT_COMPRESS_AT)
  assert.equal(Number(killMatch[1]), DEFAULT_KILL_AT)
  // 解析结果恰好为 normalizeTokenGuardConfig 的固定字段集（9 个键），且与运行时默认一致
  const parsed = normalizeTokenGuardConfig({ tokenGuard: { compressAt: Number(compressMatch[1]), killAt: Number(killMatch[1]) } })
  assert.deepEqual(Object.keys(parsed).sort(), [
    'compactMinIntervalEvents',
    'compactionTrigger',
    'compressAt',
    'enabled',
    'killAt',
    'maxCompressRetries',
    'nearLimitMargin',
    'notifyAt',
    'trackRoot',
  ].sort())
  assert.deepEqual(parsed, normalizeTokenGuardConfig({}))
  // README 口径「8 个字段」：DEFAULT 是 7 个键，但不含已删除的 hardKillAt
  assert.equal('hardKillAt' in parsed, false)
})

test('threshold 配置解析：killAt <= compressAt 时回退到 max(compressAt+1, 3000000)；非法值回退默认', () => {
  // killAt <= compressAt 时回退到 max(compressAt+1, DEFAULT_KILL_AT)
  const a = normalizeTokenGuardConfig({ tokenGuard: { compressAt: 3000000, killAt: 3000000 } })
  assert.equal(a.compressAt, 3000000)
  assert.equal(a.killAt, 3000000 + 1) // max(3000001, 3000000)
  assert.ok(a.killAt > a.compressAt)

  // compressAt 小于默认时，killAt <= compressAt 回退到 3000000
  const b = normalizeTokenGuardConfig({ tokenGuard: { compressAt: 100, killAt: 50 } })
  assert.equal(b.compressAt, 100)
  assert.equal(b.killAt, DEFAULT_KILL_AT)
  assert.ok(b.killAt > b.compressAt)

  // 非正数 / 非数字 / 缺失回退默认值
  const c = normalizeTokenGuardConfig({ tokenGuard: { compressAt: 0, killAt: -5 } })
  assert.equal(c.compressAt, DEFAULT_COMPRESS_AT)
  assert.equal(c.killAt, DEFAULT_KILL_AT)
  const d = normalizeTokenGuardConfig({ tokenGuard: { compressAt: 'abc' } })
  assert.equal(d.compressAt, DEFAULT_COMPRESS_AT)
  assert.equal(d.killAt, DEFAULT_KILL_AT)

  // 小数被 floor；只给 compressAt 时 killAt 保持默认
  const e = normalizeTokenGuardConfig({ tokenGuard: { compressAt: 1500000.9 } })
  assert.equal(e.compressAt, 1500000)
  assert.equal(e.killAt, DEFAULT_KILL_AT)
  assert.equal(e.trackRoot, false)
  assert.equal(e.enabled, true)
  // hardKillAt 已删除：不在归一化结果中
  assert.equal('hardKillAt' in normalizeTokenGuardConfig({ tokenGuard: { hardKillAt: 2600000 } }), false)
  // 扁平键也走同一套回退
  const f = normalizeTokenGuardConfig({ tokenCompressAt: 10, tokenKillAt: 10 })
  assert.equal(f.compressAt, 10)
  assert.equal(f.killAt, DEFAULT_KILL_AT)
})

test('threshold 配置解析：compressAt 来自 config 且大于默认时 killAt 保持默认，非法 killAt 回退默认', () => {
  // 只调 compressAt 到默认 killAt 以下：killAt 仍为默认 3M
  const g = normalizeTokenGuardConfig({ tokenGuard: { compressAt: 1000000 } })
  assert.equal(g.compressAt, 1000000)
  assert.equal(g.killAt, DEFAULT_KILL_AT)
  // killAt 非法（非数字）时回退默认
  const h = normalizeTokenGuardConfig({ tokenGuard: { compressAt: 1000000, killAt: 'nan' } })
  assert.equal(h.compressAt, 1000000)
  assert.equal(h.killAt, DEFAULT_KILL_AT)
  // 扁平键 tokenKillAt 合法时覆盖默认
  const i = normalizeTokenGuardConfig({ tokenCompressAt: 1000, tokenKillAt: 1500 })
  assert.equal(i.compressAt, 1000)
  assert.equal(i.killAt, 1500)
})

/* ---------------------------- 累计（lifetime）统计 totals() ---------------------------- */

function fakeGuardCtx() {
  const listeners = []
  return {
    listeners,
    ctx: {
      get: () => undefined,
      on(event, fn) {
        listeners.push({ event, fn })
        return () => {}
      },
    },
    emit(event, ...args) {
      for (const listener of listeners) {
        if (listener.event === event) listener.fn(...args)
      }
    },
  }
}

test('totals()：初始为空，sessions/active/completed/tokens/last 均有默认值', () => {
  const guard = createTokenGuard({})
  assert.deepEqual(guard.totals(), { sessions: 0, active: 0, completed: 0, tokens: 0, last: null })
  assert.equal(typeof registerTokenGuard(fakeGuardCtx().ctx, {}).totals, 'function')
  assert.equal(typeof registerTokenGuard(fakeGuardCtx().ctx, {}).guard.totals, 'function')
})

test('totals()：记录子agent会话数、活跃/结束数、累计 token 与 last 摘要（含 provider/durationMs）', async () => {
  const guard = createTokenGuard({})
  guard.onSubagentStart({ id: 'sub1', runId: 'r1', parentSessionId: 'root1', provider: 'spawn' })
  guard.onSubagentStart({ id: 'sub2', runId: 'r2', parentSessionId: 'root1' })
  assert.equal(guard.totals().sessions, 2)
  assert.equal(guard.totals().active, 2)
  assert.equal(guard.totals().completed, 0)

  // 子agent sub1 累计 3 次 usage，共 300 + 400 + 500 = 1200
  guard.onSessionEvent({ id: 'sub1' }, assistantMessageEvent(usageOf(100, 200)))
  guard.onSessionEvent({ id: 'sub1' }, assistantMessageEvent(usageOf(100, 300)))
  guard.onSessionEvent({ id: 'sub1' }, assistantMessageEvent(usageOf(200, 300)))
  let totals = guard.totals()
  assert.equal(totals.tokens, 1200)
  // 未压缩累计与窗口快照分别保持：累计=快照之和(1200)，窗口=最大快照(500)
  assert.equal(guard.getState('sub1').uncompressedTokens, 1200)
  assert.equal(guard.getState('sub1').tokens, 500)
  assert.equal(totals.last.sessionId, 'sub2') // 最近创建的活跃会话
  assert.equal(totals.last.tokens, 0)
  assert.equal(typeof totals.last.durationMs, 'number')
  assert.ok(totals.last.durationMs >= 0)

  // 结束 sub1：last 变为 sub1 的结束摘要，带 provider；completed 增加，active 减少
  guard.onSubagentEnd({ id: 'sub1', runId: 'r1' })
  totals = guard.totals()
  assert.equal(totals.sessions, 2)
  assert.equal(totals.active, 1)
  assert.equal(totals.completed, 1)
  assert.equal(totals.tokens, 1200) // 累计 token 不因结束清零
  assert.equal(totals.last.sessionId, 'sub1')
  assert.equal(totals.last.tokens, 1200)
  assert.equal(totals.last.provider, 'spawn')
  assert.equal(typeof totals.last.durationMs, 'number')
  assert.ok(totals.last.durationMs >= 0)
  // 没有 provider 的会话不携带 provider 键
  guard.onSubagentEnd({ id: 'sub2', runId: 'r2' })
  totals = guard.totals()
  assert.equal(totals.active, 0)
  assert.equal(totals.completed, 2)
  assert.equal(totals.last.sessionId, 'sub2')
  assert.equal('provider' in totals.last, false)
})

test('totals()：压缩回写/中断不清零累计，addTokens 与 trackRoot 根会话计入累计', async (t) => {
  const world = setup(t, { tokenGuard: { trackRoot: true } })
  emitSubagentStart(world, subagentRunInfo(SUB_SESSION_ID))
  world.compaction.state.result = { compactionId: 'cmp-1', summary: 'ok', shadowedTokenCount: 600000 }
  // 子agent 累计到 2M，压缩回写窗口 1.4M
  feedUsage(world, world.session, [usageOf(1000000, 1000000)])
  await flush()
  assert.equal(world.compaction.calls.length, 1)
  // 根会话（trackRoot=true）也累计
  feedUsage(world, world.root.session, [usageOf(50000, 0)])
  await flush()
  // 子agent 窗口快照增长到 3M（1.4M → 3M）直到 killAt 终止
  feedUsage(world, world.session, [usageOf(1500000, 1500000)])
  await flush()
  assert.equal(world.interrupts.length, 1)

  // 直接从 index apply 内的 guard 拿不到，独立验证 createTokenGuard 累计口径
  const guard = createTokenGuard({ config: { tokenGuard: { trackRoot: true } } })
  guard.onSubagentStart({ id: 's', runId: 'r', parentSessionId: 'root1' })
  guard.addTokens('s', 1234)
  guard.addTokens('root1', 66) // trackRoot=true：根会话计入
  guard.onSessionEvent({ id: 's' }, assistantMessageEvent(usageOf(1000, 0)))
  assert.equal(guard.totals().tokens, 1234 + 66 + 1000)
  guard.dispose()
  assert.deepEqual(guard.totals(), { sessions: 0, active: 0, completed: 0, tokens: 0, last: null })
})

test('totals()：registerTokenGuard 返回对象暴露 totals()，事件流驱动计数', async () => {
  const fake = fakeGuardCtx()
  const registered = registerTokenGuard(fake.ctx, { tokenGuard: { compressAt: 1000, killAt: 2000 } })
  fake.emit('subagent/start', { id: 'sub1', runId: 'r1', parentSessionId: 'root1', provider: 'spawn' })
  fake.emit('session/event', { id: 'sub1' }, assistantMessageEvent(usageOf(400, 0)))
  fake.emit('session/event', { id: 'sub1' }, assistantMessageEvent(usageOf(600, 0)))
  assert.equal(typeof registered.totals, 'function')
  let totals = registered.totals()
  assert.equal(totals.sessions, 1)
  assert.equal(totals.active, 1)
  assert.equal(totals.completed, 0)
  assert.equal(totals.tokens, 1000)
  assert.equal(totals.last.sessionId, 'sub1')
  fake.emit('subagent/end', { id: 'sub1', runId: 'r1' })
  totals = registered.totals()
  assert.equal(totals.completed, 1)
  assert.equal(totals.active, 0)
  assert.equal(totals.tokens, 1000)
  assert.equal(totals.last.sessionId, 'sub1')
})

/* --------------------- near-limit 告知 / 结束状态分类 / review 状态带出 --------------------- */

/** 构造一个带 subagents.sendMessage/prompt 记录的假世界上下文：用于 near-limit 告知用例。 */
function notifyWorld(t) {
  const sent = []
  const listeners = []
  const agentsById = new Map()
  const steered = []
  const root = {
    id: 'root1', isRoot: true, session: { id: 'root1' },
    steer(msg) { steered.push({ agent: 'root1', msg }) },
  }
  const sub = {
    id: 'sub1', isRoot: false, session: { id: 'sub1' },
    steer(msg) { steered.push({ agent: 'sub1', msg }) },
  }
  agentsById.set('root1', root)
  agentsById.set('sub1', sub)
  const interrupts = []
  const logs = []
  const ctx = {
    on(event, fn) {
      listeners.push({ event, fn })
      return () => {}
    },
    get(name) {
      if (name === 'subagents') return ctx.subagents
      if (name === 'agents') return ctx.agents
      return undefined
    },
    logger() {
      return { warn: (m) => logs.push(m), info: (m) => logs.push(m) }
    },
    agents: {
      get(id) {
        return agentsById.get(id)
      },
    },
    subagents: {
      rootOf(agent) {
        return agent.isRoot ? agent : root
      },
      async startActivation() {
        throw new Error('not used')
      },
      interrupt(targetSessionId, authority) {
        interrupts.push({ targetSessionId, authority })
      },
      sendMessage(sender, target, content, opts) {
        sent.push({ kind: 'sendMessage', sender, target, content, opts })
      },
      prompt(request, signal) {
        sent.push({ kind: 'prompt', request, signal })
      },
    },
  }
  return {
    ctx,
    sent,
    steered,
    interrupts,
    logs,
    sub,
    root,
    emit(event, ...args) {
      for (const listener of listeners) {
        if (listener.event === event) listener.fn(...args)
      }
    },
  }
}

test('near-limit 告知：2.9M 触发一次性告知（文本含剩余 0.1M），同会话不重复', async (t) => {
  const w = notifyWorld(t)
  const guard = createTokenGuard({ ctx: w.ctx, config: { tokenGuard: { compressAt: 2000000, killAt: 3000000 } } })
  guard.onSubagentStart({ id: 'sub1', runId: 'r1', parentSessionId: 'root1' })
  const session = w.sub.session
  // 2.9M = notifyAt：1_000_000 + 1_900_000
  guard.onSessionEvent(session, assistantMessageEvent(usageOf(1000000, 1900000)))
  assert.equal(w.steered.length, 1)
  const first = w.steered[0]
  assert.equal(first.agent, 'sub1')
  const text = first.msg.content.map((b) => b.text || '').join('')
  assert.equal(text, '达到token上限，还剩0.1Mtoken，需立刻总结当前任务结果')
  // 继续累计到 2.95M：已告知过，不重复发送
  guard.onSessionEvent(session, assistantMessageEvent(usageOf(50000, 0)))
  assert.equal(w.steered.length, 1)
  assert.equal(w.sent.length, 0)
  assert.equal(w.interrupts.length, 0)
  assert.equal(guard.getState('sub1').notified, true)
})

test('near-limit 告知：2.9M 只告知不终止，3M 才走 killAt interrupt 终止且 classifyStopReason 为 tokenLimit', async (t) => {
  const w = notifyWorld(t)
  const guard = createTokenGuard({ ctx: w.ctx, config: { tokenGuard: { compressAt: 2000000, killAt: 3000000 } } })
  guard.onSubagentStart({ id: 'sub1', runId: 'r1', parentSessionId: 'root1' })
  const session = w.sub.session
  // 2.9M：只告知
  guard.onSessionEvent(session, assistantMessageEvent(usageOf(1000000, 1900000)))
  assert.equal(w.steered.length, 1)
  assert.equal(w.interrupts.length, 0)
  // 窗口快照增长到 3M：interrupt 终止
  guard.onSessionEvent(session, assistantMessageEvent(usageOf(3000000, 0)))
  await flush()
  assert.equal(w.interrupts.length, 1)
  assert.equal(w.interrupts[0].targetSessionId, 'sub1')
  assert.equal(w.interrupts[0].authority.kind, 'ancestor')
  // 结束：killedByTokenGuard → classifyStopReason 为 tokenLimit
  guard.onSubagentEnd({ id: 'sub1', runId: 'r1', stopReason: 'aborted' })
  assert.equal(guard.lastEnded().status, 'tokenLimit')
})

test('classifyStopReason 分类：normal / tokenLimit / error；中文标签 statusLabel', async () => {
  const { classifyStopReason } = await import('../lib/token-guard.js')
  assert.equal(classifyStopReason({ stopReason: 'completed' }, {}), 'normal')
  assert.equal(classifyStopReason({ stopReason: 'completed' }, { notified: false }), 'normal')
  // 已告知后正常结束（子agent按告知总结返回）也算 token 上限结束
  assert.equal(classifyStopReason({ stopReason: 'completed' }, { notified: true }), 'tokenLimit')
  // 被 token-guard 终止（不论 stopReason）→ tokenLimit
  assert.equal(classifyStopReason({ stopReason: 'aborted' }, { killedByTokenGuard: true }), 'tokenLimit')
  assert.equal(classifyStopReason({ stopReason: 'completed' }, { killedByTokenGuard: true }), 'tokenLimit')
  // stopReason 为 max-tokens / max_tokens 均 → tokenLimit
  assert.equal(classifyStopReason({ stopReason: 'max-tokens' }, {}), 'tokenLimit')
  assert.equal(classifyStopReason({ stopReason: 'max_tokens' }, {}), 'tokenLimit')
  // 其余 stopReason → error
  assert.equal(classifyStopReason({ stopReason: 'error' }, {}), 'error')
  assert.equal(classifyStopReason({ stopReason: 'aborted' }, {}), 'error')
  assert.equal(classifyStopReason({ stopReason: 'refusal' }, {}), 'error')
  assert.equal(classifyStopReason({}, {}), 'error')
  // 中文标签
  assert.equal(statusLabel('normal'), '正常结束')
  assert.equal(statusLabel('tokenLimit'), 'token上限结束')
  assert.equal(statusLabel('error'), '异常结束')
  assert.equal(statusLabel('somethingElse'), 'somethingElse')
  assert.equal(statusLabel(undefined), '未知')
})

test('normalizeReviewResult：无 structured_output 时按 guardStatus 带出 status/statusLabel（tokenLimit/error）', () => {
  // 被 token-guard 终止（stopReason aborted + guardStatus tokenLimit）
  const limited = normalizeReviewResult({ stopReason: 'aborted', output: null }, 'tokenLimit')
  assert.equal(limited.verdict, 'fail')
  assert.equal(limited.status, 'tokenLimit')
  assert.equal(limited.statusLabel, 'token上限结束')
  assert.match(limited.summary, /结束状态：token上限结束（tokenLimit）/)
  assert.match(limited.summary, /达到 token 上限被终止/)
  // 异常结束（stopReason error）
  const errored = normalizeReviewResult({ stopReason: 'error', output: null }, 'error')
  assert.equal(errored.status, 'error')
  assert.equal(errored.statusLabel, '异常结束')
  assert.match(errored.summary, /结束状态：异常结束（error）/)
  // 正常结束但无结构化结果（stopReason completed）
  const completed = normalizeReviewResult({ stopReason: 'completed', output: null }, 'normal')
  assert.equal(completed.status, 'normal')
  assert.equal(completed.statusLabel, '正常结束')
  assert.match(completed.summary, /结束状态：正常结束（normal）/)
  // guardStatus 缺省且 stopReason 非 completed 时，status 回退 error
  const fallback = normalizeReviewResult({ stopReason: 'aborted', output: null })
  assert.equal(fallback.status, 'error')
  assert.equal(fallback.statusLabel, '异常结束')
})

test('lastEnded/totals 状态：killedByTokenGuard → tokenLimit，completed 且未告知 → normal', async (t) => {
  const w = notifyWorld(t)
  const guard = createTokenGuard({ ctx: w.ctx, config: { tokenGuard: { compressAt: 2000000, killAt: 3000000 } } })
  guard.onSubagentStart({ id: 'sub1', runId: 'r1', parentSessionId: 'root1' })
  // 正常结束：completed 且未 notified
  guard.onSubagentEnd({ id: 'sub1', runId: 'r1', stopReason: 'completed' })
  assert.equal(guard.lastEnded().status, 'normal')
  assert.equal(guard.totals().last.status, 'normal')
  // 另一个会话：被 killAt 终止 → tokenLimit
  guard.onSubagentStart({ id: 'sub2', runId: 'r2', parentSessionId: 'root1' })
  guard.onSessionEvent({ id: 'sub2' }, assistantMessageEvent(usageOf(3000000, 0)))
  await flush()
  guard.onSubagentEnd({ id: 'sub2', runId: 'r2', stopReason: 'aborted' })
  assert.equal(guard.lastEnded().status, 'tokenLimit')
  assert.equal(guard.lastEnded().stopReason, 'aborted')
  assert.equal(guard.totals().last.status, 'tokenLimit')
  assert.equal(statusLabel(guard.totals().last.status), 'token上限结束')
})

test('dev_status 展示结束状态：最近结束 normal 与 tokenLimit（中文标签）', async (t) => {
  const world = setup(t)
  const { DevWorkflowManager } = await import('../lib/workflow.js')
  const manager = new DevWorkflowManager(world.ctx, { stateDir: world.stateDir, team: true })
  const registered = registerTokenGuard(world.ctx, { tokenGuard: { compressAt: 2000000, killAt: 3000000 } })
  manager.setTokenGuard(registered)
  await manager.createPlan(world.root, { goal: 'g', items: [{ id: 'core', title: '核心', writeScopes: ['src/core.js'] }] })
  // 模拟一个正常结束的子agent会话（completed 且未 notified）
  registered.guard.onSubagentStart({ id: 'runA', runId: 'ra', parentSessionId: 'root1' })
  registered.guard.onSubagentEnd({ id: 'runA', runId: 'ra', stopReason: 'completed' })
  const normalStatus = await manager.status(world.root)
  assert.match(normalStatus, /最近结束会话：runA，结束状态：正常结束（normal）/)
  // 再模拟一个被 killAt 终止的子agent（3M → interrupt → tokenLimit）
  registered.guard.onSubagentStart({ id: 'runB', runId: 'rb', parentSessionId: 'root1' })
  world.root.session = world.session
  registered.guard.onSessionEvent({ id: 'runB' }, assistantMessageEvent(usageOf(3000000, 0)))
  await flush()
  registered.guard.onSubagentEnd({ id: 'runB', runId: 'rb', stopReason: 'aborted' })
  const limitedStatus = await manager.status(world.root)
  assert.match(limitedStatus, /最近结束会话：runB，结束状态：token上限结束（tokenLimit）/)
  assert.match(limitedStatus, /最近会话：runB（3000000 tokens，用时 \d+ms，结束状态：token上限结束（tokenLimit））/)
})

/* --------------------- 压缩成功不误杀 / 非标准 thenable（disposed 回归） --------------------- */

test('回归：压缩成功回写窗口后，即便累计已超 killAt 也不误触发 kill；只有窗口再次达到 killAt 才 kill', async (t) => {
  const world = setup(t)
  world.compaction.state.result = { compactionId: 'cmp-ok', summary: 'ok', shadowedTokenCount: 2500000 }
  const guard = createTokenGuard({ ctx: world.ctx, config: {} })
  guard.onSubagentStart(subagentRunInfo(SUB_SESSION_ID))
  // 单次 usage 2.4M：>= compressAt 且 < killAt → 触发压缩，成功回写窗口 = max(0, 2.4M - 2.5M) = 0
  guard.onSessionEvent(world.session, assistantMessageEvent(usageOf(1400000, 1000000)))
  await flush()
  assert.equal(world.compaction.calls.length, 1)
  assert.equal(world.interrupts.length, 0)
  const state = guard.getState(SUB_SESSION_ID)
  assert.equal(state.tokens, 0)
  assert.equal(state.uncompressedTokens, 2400000)
  assert.equal(state.compressed, true)
  assert.equal(state.compressRetries, 0)
  // 坏样本（累计口径）：累计已 2.4M，若把累计当窗口会继续判定超 notifyAt/逼近 killAt；窗口口径下静默
  guard.onSessionEvent(world.session, assistantMessageEvent(usageOf(100000, 0)))
  await flush()
  assert.equal(world.interrupts.length, 0)
  assert.equal(world.compaction.calls.length, 1)
  // 窗口继续增长到 3M 才触发 kill
  guard.onSessionEvent(world.session, assistantMessageEvent(usageOf(1500000, 1500000)))
  await flush()
  assert.equal(world.interrupts.length, 1)
  // totals() 累计统计保持累计（不清零）
  assert.equal(guard.totals().tokens, 2400000 + 100000 + 3000000)
})

test('回归：压缩失败或结果未回写（shadowedTokenCount 缺失/0）时窗口不降、仍按窗口判定并在达到 killAt 时 kill', async (t) => {
  // 坏样本 A：压缩抛错，窗口不回写
  const world = setup(t)
  world.compaction.state.fail = new Error('boom')
  const guard = createTokenGuard({ ctx: world.ctx, config: {} })
  guard.onSubagentStart(subagentRunInfo(SUB_SESSION_ID))
  guard.onSessionEvent(world.session, assistantMessageEvent(usageOf(1000000, 1000000)))
  await flush()
  assert.equal(world.compaction.calls.length, 1)
  assert.equal(guard.getState(SUB_SESSION_ID).compressed, false)
  assert.equal(guard.getState(SUB_SESSION_ID).tokens, 2000000)
  // 窗口快照增长到 3M → 达到 killAt，必须中断
  guard.onSessionEvent(world.session, assistantMessageEvent(usageOf(1500000, 1500000)))
  await flush()
  assert.equal(world.interrupts.length, 1)

  // 坏样本 B：压缩 resolve 但结果未带 shadowedTokenCount（未回写），不置 compressed、窗口仍 2M，不误杀，窗口增长到 3M 才杀
  const world2 = setup(t)
  world2.compaction.state.result = { compactionId: 'cmp-no-shadow', summary: 'ok' }
  const guard2 = createTokenGuard({ ctx: world2.ctx, config: {} })
  guard2.onSubagentStart(subagentRunInfo(SUB_SESSION_ID))
  guard2.onSessionEvent(world2.session, assistantMessageEvent(usageOf(1000000, 1000000)))
  await flush()
  assert.equal(world2.compaction.calls.length, 1)
  assert.equal(guard2.getState(SUB_SESSION_ID).tokens, 2000000)
  // 新语义：未回写窗口不算压缩成功，不置 compressed，重试计数 +1
  assert.equal(guard2.getState(SUB_SESSION_ID).compressed, false)
  assert.equal(guard2.getState(SUB_SESSION_ID).compressRetries, 1)
  guard2.onSessionEvent(world2.session, assistantMessageEvent(usageOf(1500000, 1500000)))
  await flush()
  assert.equal(world2.interrupts.length, 1)
})

test('回归：subagents.sendMessage 返回值是“有 then 无 catch”的非标准 thenable（disposed 场景）时不抛 TypeError，且走失败回调', async (t) => {
  const logs = []
  const thenOnly = {
    // 模拟宿主 agent/disposed 后返回的惰性句柄：有 then、没有 catch
    then(onFulfilled, onRejected) {
      if (typeof onRejected === 'function') Promise.resolve().then(() => onRejected(new Error('disposed')))
      return undefined
    },
  }
  const ctx = {
    get(key) {
      if (key === 'compaction') return { compactIfNeeded: () => Promise.resolve({ shadowedTokenCount: 0 }) }
      if (key === 'subagents') {
        return {
          sendMessage() { return thenOnly },
          interrupt() {},
        }
      }
      return undefined
    },
    logger() {
      return { info() {}, warn(message) { logs.push(message) } }
    },
    on() { return () => {} },
  }
  const guard = createTokenGuard({ ctx, config: { tokenGuard: { compressAt: 2000000, killAt: 3000000 } } })
  guard.onSubagentStart({ id: 'sub1', runId: 'r1', parentSessionId: 'root1', parentAgent: { id: 'rootAgent' } })
  assert.doesNotThrow(() => {
    guard.onSessionEvent({ id: 'sub1' }, assistantMessageEvent(usageOf(1000000, 1900000)))
  })
  await flush()
  assert.equal(guard.getState('sub1').notified, true)
  assert.ok(logs.some((line) => /接近上限告知失败：disposed/.test(line)), `logs=${JSON.stringify(logs)}`)
})

test('回归：agent.steer 返回“有 then 无 catch”的 thenable 或抛错时不抛 TypeError（disposed 不炸事件循环）', async (t) => {
  const logs = []
  const thenOnly = { then() { return undefined } }
  const subAgent = {
    id: 'sub1',
    session: { id: 'sub1' },
    steer() { return thenOnly },
  }
  const ctx = {
    get(key) {
      if (key === 'compaction') return { compactIfNeeded: () => Promise.resolve({ shadowedTokenCount: 0 }) }
      return undefined
    },
    logger() {
      return { info() {}, warn(message) { logs.push(message) } }
    },
    on() { return () => {} },
  }
  const guard = createTokenGuard({ ctx, config: { tokenGuard: { compressAt: 2000000, killAt: 3000000 } } })
  guard.onSubagentStart({ id: 'sub1', runId: 'r1', parentSessionId: 'root1', agent: subAgent, parentAgent: { id: 'rootAgent' } })
  assert.doesNotThrow(() => {
    guard.onSessionEvent({ id: 'sub1', agent: subAgent }, assistantMessageEvent(usageOf(1000000, 1900000)))
  })
  await flush()
  assert.equal(guard.getState('sub1').notified, true)
})
