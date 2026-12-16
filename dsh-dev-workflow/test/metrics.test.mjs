import test from 'node:test'
import assert from 'node:assert/strict'
import {
  MetricsError,
  createPredictedMetrics,
  createActualMetrics,
  formatIdlePercent,
  formatReasonablePercent,
  describeMetrics,
} from '../lib/metrics.js'

/** 断言抛出 MetricsError 且错误信息匹配 pattern。 */
function assertMetricsError(fn, pattern) {
  let caught
  try {
    fn()
  } catch (error) {
    caught = error
  }
  assert.ok(caught instanceof MetricsError, `应抛出 MetricsError，实际抛出：${caught}`)
  assert.match(caught.message, pattern)
}

function assertClose(actual, expected, epsilon = 1e-12) {
  assert.equal(typeof actual, 'number', `期望数字，实际为 ${typeof actual}`)
  assert.ok(Math.abs(actual - expected) < epsilon, `期望约 ${expected}，实际 ${actual}`)
}

// ---------------------------------------------------------------------------
// 预估空转
// ---------------------------------------------------------------------------

test('预估：无依赖任务并行，空转比例 = (n*makespan - sum(est)) / (n*makespan)', () => {
  const metrics = createPredictedMetrics([
    { id: 'a', estimatedMinutes: 10 },
    { id: 'b', estimatedMinutes: 5 },
    { id: 'c', estimatedMinutes: 5, dependsOn: null },
  ])
  assert.equal(metrics.kind, 'predicted')
  assert.equal(metrics.complete, true)
  assert.equal(metrics.agentCount, 3)
  assert.equal(metrics.packageCount, 3)
  assert.equal(metrics.makespanMinutes, 10)
  assert.equal(metrics.busyMinutes, 20)
  assert.equal(metrics.totalWindowMinutes, 30)
  // (30 - 20) / 30 = 1/3
  assertClose(metrics.idleRatio, 1 / 3)
  assertClose(metrics.reasonableRatio, 2 / 3)
  assert.equal(formatIdlePercent(metrics), '33.3%')
  assert.equal(formatReasonablePercent(metrics), '66.7%')
})

test('预估：链式依赖按关键路径计算 makespan', () => {
  const metrics = createPredictedMetrics([
    { id: 'a', estimatedMinutes: 10 },
    { id: 'b', estimatedMinutes: 10, dependsOn: ['a'] },
  ])
  assert.equal(metrics.agentCount, 2)
  assert.equal(metrics.makespanMinutes, 20)
  assert.equal(metrics.busyMinutes, 20)
  assert.equal(metrics.totalWindowMinutes, 40)
  // (40 - 20) / 40 = 0.5
  assertClose(metrics.idleRatio, 0.5)
  assertClose(metrics.reasonableRatio, 0.5)
  assert.equal(formatIdlePercent(metrics), '50.0%')
  assert.equal(formatReasonablePercent(metrics), '50.0%')
})

test('预估：单任务没有空转', () => {
  const metrics = createPredictedMetrics([{ id: 'solo', estimatedMinutes: 10 }])
  assert.equal(metrics.kind, 'predicted')
  assert.equal(metrics.complete, true)
  assert.equal(metrics.agentCount, 1)
  assert.equal(metrics.makespanMinutes, 10)
  assert.equal(metrics.busyMinutes, 10)
  assert.equal(metrics.totalWindowMinutes, 10)
  assert.equal(metrics.idleRatio, 0)
  assert.equal(metrics.reasonableRatio, 1)
  assert.equal(formatIdlePercent(metrics), '0.0%')
  assert.equal(formatReasonablePercent(metrics), '100.0%')
})

test('预估：多路径 DAG 取最长路径，重复依赖自动去重', () => {
  // a(5) → b(10) → d(7)
  // a(5) → c(20) → d(7)  关键路径 = 5 + 20 + 7 = 32
  const metrics = createPredictedMetrics([
    { id: 'a', estimatedMinutes: 5 },
    { id: 'b', estimatedMinutes: 10, dependsOn: ['a'] },
    { id: 'c', estimatedMinutes: 20, dependsOn: ['a'] },
    { id: 'd', estimatedMinutes: 7, dependsOn: ['b', 'c', 'b'] },
  ])
  assert.equal(metrics.agentCount, 4)
  assert.equal(metrics.makespanMinutes, 32)
  assert.equal(metrics.busyMinutes, 42)
  assert.equal(metrics.totalWindowMinutes, 128)
  // (128 - 42) / 128 = 0.671875
  assertClose(metrics.idleRatio, 86 / 128)
  assertClose(metrics.reasonableRatio, 42 / 128)
  assert.equal(formatIdlePercent(metrics), '67.2%')
  assert.equal(formatReasonablePercent(metrics), '32.8%')
})

test('预估：空数组返回 null', () => {
  assert.equal(createPredictedMetrics([]), null)
})

test('预估：非法字段抛出清晰的 MetricsError', () => {
  assertMetricsError(() => createPredictedMetrics(null), /必须是任务包数组/)
  assertMetricsError(() => createPredictedMetrics({}), /必须是任务包数组/)
  assertMetricsError(() => createPredictedMetrics([null]), /不是对象/)
  assertMetricsError(() => createPredictedMetrics([{ estimatedMinutes: 5 }]), /缺少合法的 id/)
  assertMetricsError(
    () => createPredictedMetrics([{ id: 'a', estimatedMinutes: 5 }, { id: 'a', estimatedMinutes: 3 }]),
    /id 重复/,
  )
  assertMetricsError(() => createPredictedMetrics([{ id: 'a' }]), /estimatedMinutes/)
  assertMetricsError(() => createPredictedMetrics([{ id: 'a', estimatedMinutes: 0 }]), /estimatedMinutes/)
  assertMetricsError(() => createPredictedMetrics([{ id: 'a', estimatedMinutes: -1 }]), /estimatedMinutes/)
  assertMetricsError(() => createPredictedMetrics([{ id: 'a', estimatedMinutes: NaN }]), /estimatedMinutes/)
  assertMetricsError(() => createPredictedMetrics([{ id: 'a', estimatedMinutes: Infinity }]), /estimatedMinutes/)
  assertMetricsError(() => createPredictedMetrics([{ id: 'a', estimatedMinutes: '5' }]), /estimatedMinutes/)
  assertMetricsError(
    () => createPredictedMetrics([{ id: 'a', estimatedMinutes: 5, dependsOn: 'b' }]),
    /dependsOn 必须是数组/,
  )
  assertMetricsError(
    () => createPredictedMetrics([{ id: 'a', estimatedMinutes: 5, dependsOn: [123] }]),
    /非法依赖/,
  )
})

test('预估：未知依赖、自依赖与依赖环抛出清晰的 MetricsError', () => {
  assertMetricsError(
    () => createPredictedMetrics([{ id: 'a', estimatedMinutes: 5, dependsOn: ['x'] }]),
    /未知的任务包：x/,
  )
  assertMetricsError(
    () => createPredictedMetrics([{ id: 'a', estimatedMinutes: 5, dependsOn: ['a'] }]),
    /不能依赖自身/,
  )
  assertMetricsError(
    () => createPredictedMetrics([
      { id: 'a', estimatedMinutes: 5, dependsOn: ['b'] },
      { id: 'b', estimatedMinutes: 5, dependsOn: ['a'] },
    ]),
    /循环：a → b → a/,
  )
  assertMetricsError(
    () => createPredictedMetrics([
      { id: 'a', estimatedMinutes: 5, dependsOn: ['c'] },
      { id: 'b', estimatedMinutes: 5, dependsOn: ['a'] },
      { id: 'c', estimatedMinutes: 5, dependsOn: ['b'] },
    ]),
    /循环/,
  )
})

// ---------------------------------------------------------------------------
// 实测空转
// ---------------------------------------------------------------------------

test('实测：多 agent 并行按 distinct agentId 计 n 与空转比例', () => {
  const metrics = createActualMetrics([
    { agentId: 'a', startedAt: 0, endedAt: 1000, complete: true, runId: 'r1' },
    { agentId: 'b', startedAt: 500, endedAt: 1500, complete: true, runId: 'r2' },
  ])
  assert.equal(metrics.kind, 'actual')
  assert.equal(metrics.complete, true)
  assert.equal(metrics.agentCount, 2)
  assert.equal(metrics.runCount, 2)
  assert.equal(metrics.makespanMs, 1500)
  assert.equal(metrics.busyMs, 2000)
  assert.equal(metrics.totalWindowMs, 3000)
  // idle = 1 - 2000 / (2 * 1500) = 1/3
  assertClose(metrics.idleRatio, 1 / 3)
  assertClose(metrics.reasonableRatio, 2 / 3)
  assert.equal(metrics.missingCount, 0)
  assert.equal(metrics.invalidCount, 0)
  assert.equal(metrics.reason, null)
  assert.equal(formatIdlePercent(metrics), '33.3%')
  assert.equal(formatReasonablePercent(metrics), '66.7%')
})

test('实测：同一 agent 的多次 run 时长相加，中间空档计为空转', () => {
  const metrics = createActualMetrics([
    { agentId: 'a', startedAt: 0, endedAt: 100, runId: 'a-1' },
    { agentId: 'a', startedAt: 200, endedAt: 300, runId: 'a-2' },
    { agentId: 'b', startedAt: 0, endedAt: 300, runId: 'b-1' },
  ])
  assert.equal(metrics.complete, true)
  assert.equal(metrics.agentCount, 2)
  assert.equal(metrics.runCount, 3)
  assert.equal(metrics.makespanMs, 300)
  // a: 100 + 100 = 200；b: 300；合计 500
  assert.equal(metrics.busyMs, 500)
  assert.equal(metrics.totalWindowMs, 600)
  // idle = 1 - 500 / (2 * 300) = 1/6
  assertClose(metrics.idleRatio, 1 / 6)
  assertClose(metrics.reasonableRatio, 5 / 6)
  assert.equal(formatIdlePercent(metrics), '16.7%')
  assert.equal(formatReasonablePercent(metrics), '83.3%')

  // 单个 agent 多次 run：中间空档同样体现为空转
  const single = createActualMetrics([
    { agentId: 'a', startedAt: 0, endedAt: 100 },
    { agentId: 'a', startedAt: 200, endedAt: 300 },
  ])
  assert.equal(single.agentCount, 1)
  assert.equal(single.makespanMs, 300)
  assert.equal(single.busyMs, 200)
  assertClose(single.idleRatio, 1 / 3)
  assertClose(single.reasonableRatio, 2 / 3)
})

test('实测：单 agent 单 run 满窗口空转为 0', () => {
  const metrics = createActualMetrics([{ agentId: 'a', startedAt: 1000, endedAt: 2000 }])
  assert.equal(metrics.complete, true)
  assert.equal(metrics.agentCount, 1)
  assert.equal(metrics.runCount, 1)
  assert.equal(metrics.makespanMs, 1000)
  assert.equal(metrics.busyMs, 1000)
  assert.equal(metrics.totalWindowMs, 1000)
  assert.equal(metrics.idleRatio, 0)
  assert.equal(metrics.reasonableRatio, 1)
  assert.equal(formatIdlePercent(metrics), '0.0%')
  assert.equal(formatReasonablePercent(metrics), '100.0%')
})

test('实测：缺失事件或标记未完成时 complete:false 且不给出误导数值', () => {
  const metrics = createActualMetrics([
    { agentId: 'a', startedAt: 0, endedAt: 1000 },
    { agentId: 'b', startedAt: 0 },
    { agentId: 'c', startedAt: 0, endedAt: 500, complete: false },
  ])
  assert.equal(metrics.kind, 'actual')
  assert.equal(metrics.complete, false)
  assert.equal(metrics.idleRatio, null)
  assert.equal(metrics.reasonableRatio, null)
  assert.equal(metrics.makespanMs, null)
  assert.equal(metrics.busyMs, null)
  assert.equal(metrics.totalWindowMs, null)
  assert.equal(metrics.agentCount, 3)
  assert.equal(metrics.runCount, 3)
  assert.equal(metrics.missingCount, 2)
  assert.equal(metrics.invalidCount, 0)
  assert.match(metrics.reason, /数据不完整/)
  assert.match(metrics.reason, /缺少 endedAt/)
  assert.match(metrics.reason, /未完成/)
  assert.equal(formatIdlePercent(metrics), '—')
  assert.equal(formatReasonablePercent(metrics), '—')

  const text = describeMetrics(metrics)
  assert.match(text, /实测空转不可用/)
  assert.match(text, /agent 3 个/)
  assert.match(text, /run 3 条/)
  assert.match(text, /缺失 2 条/)
  assert.match(text, /非法 0 条/)
  assert.match(text, /数据完整：否/)

  const noAgent = createActualMetrics([{ startedAt: 0, endedAt: 10 }])
  assert.equal(noAgent.complete, false)
  assert.equal(noAgent.agentCount, 0)
  assert.equal(noAgent.missingCount, 1)
  assert.match(noAgent.reason, /缺少 agentId/)

  const nullStart = createActualMetrics([{ agentId: 'a', startedAt: null, endedAt: 10 }])
  assert.equal(nullStart.complete, false)
  assert.equal(nullStart.missingCount, 1)
  assert.match(nullStart.reason, /缺少 startedAt/)
})

test('实测：非数字/负数/end 早于 start 的 run 记为非法且不给出数值', () => {
  const cases = [
    [{ agentId: 'a', startedAt: '0', endedAt: 1000 }, /不是有限数字/],
    [{ agentId: 'a', startedAt: 0, endedAt: NaN }, /不是有限数字/],
    [{ agentId: 'a', startedAt: 0, endedAt: Infinity }, /不是有限数字/],
    [{ agentId: 'a', startedAt: -10, endedAt: 1000 }, /负数/],
    [{ agentId: 'a', startedAt: 0, endedAt: -1 }, /负数/],
    [{ agentId: 'a', startedAt: 1000, endedAt: 500 }, /endedAt 早于 startedAt/],
    [null, /不是对象/],
  ]
  for (const [run, pattern] of cases) {
    const metrics = createActualMetrics([run])
    assert.equal(metrics.complete, false)
    assert.equal(metrics.idleRatio, null)
    assert.equal(metrics.reasonableRatio, null)
    assert.equal(metrics.makespanMs, null)
    assert.equal(metrics.busyMs, null)
    assert.equal(metrics.totalWindowMs, null)
    assert.equal(metrics.invalidCount, 1)
    assert.equal(metrics.missingCount, 0)
    assert.match(metrics.reason, pattern)
  }

  // 合法 + 非法混合：整体仍是不完整，不能拿部分数据算出误导数值
  const mixed = createActualMetrics([
    { agentId: 'a', startedAt: 0, endedAt: 1000 },
    { agentId: 'b', startedAt: 1000, endedAt: 500 },
  ])
  assert.equal(mixed.complete, false)
  assert.equal(mixed.idleRatio, null)
  assert.equal(mixed.reasonableRatio, null)
  assert.equal(mixed.agentCount, 2)
  assert.equal(mixed.invalidCount, 1)
  assert.equal(mixed.missingCount, 0)

  assertMetricsError(() => createActualMetrics(null), /必须是执行 runs 数组/)
  assertMetricsError(() => createActualMetrics('nope'), /必须是执行 runs 数组/)
})

test('实测：makespan 为 0 时 idleRatio 为 null 并带说明', () => {
  const metrics = createActualMetrics([{ agentId: 'a', startedAt: 100, endedAt: 100 }])
  assert.equal(metrics.complete, true)
  assert.equal(metrics.idleRatio, null)
  assert.equal(metrics.reasonableRatio, null)
  assert.equal(metrics.agentCount, 1)
  assert.equal(metrics.makespanMs, 0)
  assert.equal(metrics.busyMs, 0)
  assert.equal(metrics.totalWindowMs, 0)
  assert.equal(metrics.missingCount, 0)
  assert.equal(metrics.invalidCount, 0)
  assert.match(metrics.reason, /时间窗口为 0/)
  assert.equal(formatIdlePercent(metrics), '—')
  assert.equal(formatReasonablePercent(metrics), '—')

  const text = describeMetrics(metrics)
  assert.match(text, /实测空转不可用/)
  assert.match(text, /makespan 0 ms/)
  assert.match(text, /数据完整：是/)

  const multi = createActualMetrics([
    { agentId: 'a', startedAt: 100, endedAt: 100 },
    { agentId: 'b', startedAt: 100, endedAt: 100 },
  ])
  assert.equal(multi.complete, true)
  assert.equal(multi.idleRatio, null)
  assert.equal(multi.reasonableRatio, null)
  assert.equal(multi.makespanMs, 0)
  assert.equal(multi.agentCount, 2)
})

// ---------------------------------------------------------------------------
// 空输入与展示辅助
// ---------------------------------------------------------------------------

test('空输入返回 null，展示辅助能安全处理', () => {
  assert.equal(createPredictedMetrics([]), null)
  assert.equal(createActualMetrics([]), null)
  assert.equal(describeMetrics(null), '暂无指标数据')
  assert.equal(describeMetrics(undefined), '暂无指标数据')
  assert.equal(describeMetrics('nope'), '指标数据格式无法识别')
  assert.equal(describeMetrics({ kind: 'other' }), '指标数据格式无法识别')
  assert.equal(formatIdlePercent(null), '—')
})

test('百分比格式化：保留一位小数并处理非法值', () => {
  assert.equal(formatIdlePercent(0.123456), '12.3%')
  assert.equal(formatIdlePercent(0.1239), '12.4%')
  assert.equal(formatIdlePercent(0.3333333333), '33.3%')
  assert.equal(formatIdlePercent(0.5), '50.0%')
  assert.equal(formatIdlePercent(0), '0.0%')
  assert.equal(formatIdlePercent(1), '100.0%')
  assert.equal(formatIdlePercent({ idleRatio: 0.1234 }), '12.3%')
  assert.equal(formatIdlePercent({ idleRatio: null }), '—')
  assert.equal(formatIdlePercent(undefined), '—')
  assert.equal(formatIdlePercent(NaN), '—')
  assert.equal(formatIdlePercent(Infinity), '—')
  assert.equal(formatIdlePercent(-0.1), '—')
  assert.equal(formatIdlePercent(1.1), '—')
  assert.equal(formatIdlePercent('0.5'), '—')
})

test('任务合理率：idleRatio=0.1234 时 reasonableRatio=0.8766，展示 87.7%（空转 12.3%）', () => {
  // 预估：n=2，makespan=5000，busy=8766，total=10000 → idle = 1234/10000 = 0.1234
  const predicted = createPredictedMetrics([
    { id: 'a', estimatedMinutes: 5000 },
    { id: 'b', estimatedMinutes: 3766 },
  ])
  assertClose(predicted.idleRatio, 0.1234)
  assertClose(predicted.reasonableRatio, 0.8766)
  assert.equal(formatIdlePercent(predicted), '12.3%')
  assert.equal(formatReasonablePercent(predicted), '87.7%')

  // 实测：a busy 1000，b busy 753.2，makespan 1000，totalWindow 2000 → idle = 0.1234
  const actual = createActualMetrics([
    { agentId: 'a', startedAt: 0, endedAt: 1000 },
    { agentId: 'b', startedAt: 100, endedAt: 853.2 },
  ])
  assertClose(actual.idleRatio, 0.1234, 1e-9)
  assertClose(actual.reasonableRatio, 0.8766, 1e-9)
  assert.equal(formatIdlePercent(actual), '12.3%')
  assert.equal(formatReasonablePercent(actual), '87.7%')
})

test('任务合理率格式化：数字入参为合理率本身，对象读取 reasonableRatio，非法值返回 —', () => {
  assert.equal(formatReasonablePercent(0.8766), '87.7%')
  assert.equal(formatReasonablePercent(0.876), '87.6%')
  assert.equal(formatReasonablePercent(0.1234), '12.3%')
  assert.equal(formatReasonablePercent(0.5), '50.0%')
  assert.equal(formatReasonablePercent(0), '0.0%')
  assert.equal(formatReasonablePercent(1), '100.0%')
  assert.equal(formatReasonablePercent({ reasonableRatio: 0.8766 }), '87.7%')
  assert.equal(formatReasonablePercent({ reasonableRatio: 0.876 }), '87.6%')
  assert.equal(formatReasonablePercent({ reasonableRatio: 0 }), '0.0%')
  assert.equal(formatReasonablePercent({ reasonableRatio: null }), '—')
  // 旧指标对象（升级前持久化）缺 reasonableRatio：由 idleRatio 推导 1 - 0.1234 = 0.8766 → 87.7%
  assert.equal(formatReasonablePercent({ idleRatio: 0.1234 }), '87.7%')
  assert.equal(formatReasonablePercent({ idleRatio: 0.1234, reasonableRatio: null }), '87.7%')
  assert.equal(formatReasonablePercent({ idleRatio: 0.1234, reasonableRatio: 'bad' }), '87.7%')
  assert.equal(formatReasonablePercent({ idleRatio: 0.1234, reasonableRatio: 2 }), '87.7%')
  // 合法的 reasonableRatio 优先于 idleRatio（即使二者矛盾）
  assert.equal(formatReasonablePercent({ reasonableRatio: 0.5, idleRatio: 0.1234 }), '50.0%')
  assert.equal(formatReasonablePercent({ reasonableRatio: 1, idleRatio: 0.5 }), '100.0%')
  // 旧对象同时缺两个字段或 idleRatio 非法/越界 → 不可用
  assert.equal(formatReasonablePercent({}), '—')
  assert.equal(formatReasonablePercent({ idleRatio: null }), '—')
  assert.equal(formatReasonablePercent({ idleRatio: NaN }), '—')
  assert.equal(formatReasonablePercent({ idleRatio: -0.1 }), '—')
  assert.equal(formatReasonablePercent({ idleRatio: 1.1 }), '—')
  assert.equal(formatReasonablePercent({ idleRatio: '0.1234' }), '—')
  assert.equal(formatReasonablePercent(null), '—')
  assert.equal(formatReasonablePercent(undefined), '—')
  assert.equal(formatReasonablePercent(NaN), '—')
  assert.equal(formatReasonablePercent(Infinity), '—')
  assert.equal(formatReasonablePercent(-0.1), '—')
  assert.equal(formatReasonablePercent(1.1), '—')
  assert.equal(formatReasonablePercent('0.8'), '—')
})

test('describeMetrics：预估与实测摘要包含 agent 数、makespan、busy 与完整标记', () => {
  const predicted = createPredictedMetrics([
    { id: 'a', estimatedMinutes: 10 },
    { id: 'b', estimatedMinutes: 5 },
    { id: 'c', estimatedMinutes: 5 },
  ])
  const predictedText = describeMetrics(predicted)
  assert.match(predictedText, /^预估空转 33\.3%/)
  assert.match(predictedText, /agent\/任务包 3 个/)
  assert.match(predictedText, /makespan 10 分钟/)
  assert.match(predictedText, /busy 20 分钟/)
  assert.match(predictedText, /窗口合计 30 分钟/)
  assert.match(predictedText, /数据完整：是/)

  const actual = createActualMetrics([
    { agentId: 'a', startedAt: 0, endedAt: 1000 },
    { agentId: 'b', startedAt: 500, endedAt: 1500 },
  ])
  const actualText = describeMetrics(actual)
  assert.match(actualText, /^实测空转 33\.3%/)
  assert.match(actualText, /agent 2 个/)
  assert.match(actualText, /makespan 1500 ms/)
  assert.match(actualText, /busy 2000 ms/)
  assert.match(actualText, /窗口合计 3000 ms/)
  assert.match(actualText, /数据完整：是/)

  // 没有 kind 的已序列化对象也能按字段兜底识别
  const withoutKind = { ...predicted }
  delete withoutKind.kind
  assert.equal(describeMetrics(withoutKind), predictedText)
})
