/**
 * dsh-dev-workflow 空转比例（idle ratio）指标模块
 *
 * 设计约束：
 * - 纯函数、只用标准库：不访问 ctx、不读写文件、不依赖时间或环境（不调用 Date.now）。
 * - 预估（predicted）与实测（actual）两类指标字段清晰、可直接 JSON 序列化。
 * - 本模块只计算传入的数据；执行子agent（含评估/审核子agent）的排除由集成层在采集
 *   runs 时完成，这里不猜测哪些 run 属于审核。
 *
 * 两类指标的约定（集成层请按此接入）：
 *
 * 1) 预估空转 createPredictedMetrics(items)
 *    - items：最终任务包数组，每项 { id, estimatedMinutes, dependsOn? }。
 *      * id：非空字符串且唯一；dependsOn 引用其他任务包的 id（可省略/为 null/空数组）。
 *      * estimatedMinutes：必须是大于 0 的有限数字（分钟）。
 *      * 重复依赖自动去重（不报错）；未知依赖、自依赖、依赖环、非法工时抛 MetricsError。
 *    - n = 任务包数量（同时作为 agentCount 返回，表示可并行的执行者数量）。
 *    - makespanMinutes = 依赖 DAG 的关键路径工时（含路径上所有任务包的 estimatedMinutes 之和）；
 *      无依赖时即 max(estimatedMinutes)。
 *    - busyMinutes = sum(estimatedMinutes)。
 *    - totalWindowMinutes = n * makespanMinutes。
 *    - idleRatio = (n * makespan - sum(est)) / (n * makespan) = 1 - sum(est) / (n * makespan)，
 *      取值夹在 0..1（无依赖并行 10/5/5 → 1/3；链式 10→10 → 1/2）。
 *    - reasonableRatio（任务合理率）= 1 - idleRatio，取值夹在 0..1。
 *    - 空数组（没有任何任务包）返回 null；非数组抛 MetricsError。
 *
 * 2) 实测空转 createActualMetrics(runs)
 *    - runs：执行子agent 的运行记录数组，每项
 *      { agentId, startedAt, endedAt, complete?, runId? }，时间单位为毫秒时间戳（数字）。
 *      * agentId：非空字符串；n = distinct agentId 数量。条目的 runId 不参与计数。
 *      * startedAt / endedAt：必须同时是有限、非负的数字，且 endedAt >= startedAt。
 *      * complete === false 表示该 run 未正常结束（缺失结束事件），按缺失处理。
 *      * 同一个 agentId 的多次 run 时长相加计入 busyMs（中间空档算空闲）。
 *    - makespanMs = max(endedAt) - min(startedAt)。
 *    - busyMs = 所有 run 的 (endedAt - startedAt) 之和（即每个 agentId 的 busy 总和）。
 *    - totalWindowMs = n * makespanMs。
 *    - idleRatio = 1 - busyMs / (n * makespanMs)，取值夹在 0..1。
 *    - reasonableRatio（任务合理率）= 1 - idleRatio，取值夹在 0..1；idleRatio 为 null 时也为 null。
 *      （注意：同一 agent 若传入重叠的 run，busy 会重复相加；调用方需保证同一 agent 的
 *       run 在时间上不重叠。）
 *    - 空数组返回 null；非数组抛 MetricsError。
 *    - 任意 run 缺失 agentId/开始/结束时间、标记 complete === false，或时间非法
 *      （非数字/NaN/Infinity/负数/end < start）时：
 *      返回 complete:false、idleRatio:null、makespanMs:null、busyMs:null、totalWindowMs:null，
 *      reasonableRatio:null，
 *      并带 agentCount（能识别出的 distinct agentId 数）、runCount、missingCount（缺失/未完成
 *      条数）、invalidCount（时间非法条数）与中文 reason，绝不给出误导性的空转数值。
 *    - 所有 run 合法但 makespanMs === 0（所有 run 起止时间相同）时：返回 complete:true、
 *      idleRatio:null、reasonableRatio:null、makespanMs:0、busyMs:0、totalWindowMs:0 与中文 reason（空转比例无定义）。
 *
 * 3) 展示辅助
 *    - formatIdlePercent(value)：value 可为 0..1 的比例数字或指标对象（读取其 idleRatio）；
 *      固定保留一位小数，如 0.1234 → "12.3%"；null/非数字/超出 0..1 返回 "—"。
 *    - formatReasonablePercent(value)：value 可为 0..1 的任务合理率数字或指标对象；对象优先
 *      读取合法的 reasonableRatio，缺失/非法时若 idleRatio 是 0..1 的有限数字则按 1 - idleRatio
 *      推导（兼容升级前持久化的旧指标对象）。固定保留一位小数，如 0.8766 → "87.7%"；
 *      null/非数字/超出 0..1 返回 "—"。
 *    - describeMetrics(metrics)：返回中文摘要（含 agent 数、makespan、busy、是否完整），
 *      预估/实测与 null 均可格式化，供 dev_status 展示。
 */

/** 指标计算/校验错误（错误信息为中文，集成层可直接展示或记录）。 */
export class MetricsError extends Error {
  constructor(message) {
    super(message)
    this.name = 'MetricsError'
  }
}

/** 把比例夹在 0..1 之间，避免浮点误差产生 -1e-16 或 1.0000000000000002。 */
function clampRatio(value) {
  if (!Number.isFinite(value)) return 0
  if (value < 0) return 0
  if (value > 1) return 1
  return value === 0 ? 0 : value
}

/** 判断是否为非空字符串（仅用于 id / agentId 合法性校验）。 */
function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

/** 任务合理率 = 1 - 空转比例（夹在 0..1）；空转比例缺失/非数字时返回 null。 */
function reasonableRatioFromIdle(idleRatio) {
  if (typeof idleRatio !== 'number' || !Number.isFinite(idleRatio)) return null
  return clampRatio(1 - idleRatio)
}

// ---------------------------------------------------------------------------
// 预估空转（predicted）
// ---------------------------------------------------------------------------

/**
 * 校验并规范化预估空转的输入任务包。
 * @param {unknown} items
 * @returns {Array<{ id: string, estimatedMinutes: number, dependsOn: string[] }>}
 */
function normalizePredictedItems(items) {
  if (!Array.isArray(items)) {
    throw new MetricsError('预估空转输入必须是任务包数组（items）')
  }
  const byId = new Map()
  const nodes = []
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]
    const label = `第 ${index + 1} 个任务包`
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new MetricsError(`${label}不是对象`)
    }
    const id = item.id
    if (!isNonEmptyString(id)) {
      throw new MetricsError(`${label}缺少合法的 id（必须为非空字符串）`)
    }
    if (byId.has(id)) {
      throw new MetricsError(`任务包 id 重复：${id}`)
    }
    const estimatedMinutes = item.estimatedMinutes
    if (typeof estimatedMinutes !== 'number' || !Number.isFinite(estimatedMinutes) || estimatedMinutes <= 0) {
      throw new MetricsError(`任务包「${id}」的 estimatedMinutes 必须是大于 0 的有限数字，实际为：${String(estimatedMinutes)}`)
    }
    const rawDeps = item.dependsOn
    const dependsOn = []
    if (rawDeps !== undefined && rawDeps !== null) {
      if (!Array.isArray(rawDeps)) {
        throw new MetricsError(`任务包「${id}」的 dependsOn 必须是数组`)
      }
      const seen = new Set()
      for (const dep of rawDeps) {
        if (!isNonEmptyString(dep)) {
          throw new MetricsError(`任务包「${id}」的 dependsOn 包含非法依赖：${String(dep)}`)
        }
        if (dep === id) {
          throw new MetricsError(`任务包「${id}」不能依赖自身`)
        }
        // 重复依赖直接去重，不视为错误
        if (!seen.has(dep)) {
          seen.add(dep)
          dependsOn.push(dep)
        }
      }
    }
    const node = { id, estimatedMinutes, dependsOn }
    byId.set(id, node)
    nodes.push(node)
  }
  // 所有 id 收集完成后再检查未知依赖（允许 dependsOn 引用数组中靠后的任务包）
  for (const node of nodes) {
    for (const dep of node.dependsOn) {
      if (!byId.has(dep)) {
        throw new MetricsError(`任务包「${node.id}」依赖了未知的任务包：${dep}`)
      }
    }
  }
  return nodes
}

/**
 * 在依赖 DAG 上计算关键路径工时（节点权重为 estimatedMinutes），并检测依赖环。
 * 采用三色 DFS（0 未访问 / 1 访问中 / 2 已完成）+ 记忆化：
 *   finish(id) = estimatedMinutes(id) + max(finish(dep))，无依赖时为 estimatedMinutes。
 * @param {Array<{ id: string, estimatedMinutes: number, dependsOn: string[] }>} nodes
 * @returns {number} makespanMinutes
 */
function computeCriticalPath(nodes) {
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const state = new Map()
  const finish = new Map()
  const stack = []

  const visit = (id) => {
    const current = state.get(id)
    if (current === 1) {
      const cycleStart = stack.indexOf(id)
      const cyclePath = [...stack.slice(cycleStart), id].join(' → ')
      throw new MetricsError(`任务包依赖存在循环：${cyclePath}`)
    }
    if (current === 2) return finish.get(id)

    state.set(id, 1)
    stack.push(id)
    const node = byId.get(id)
    let depsMax = 0
    for (const dep of node.dependsOn) {
      depsMax = Math.max(depsMax, visit(dep))
    }
    stack.pop()
    state.set(id, 2)
    const total = node.estimatedMinutes + depsMax
    finish.set(id, total)
    return total
  }

  let makespanMinutes = 0
  for (const node of nodes) {
    makespanMinutes = Math.max(makespanMinutes, visit(node.id))
  }
  return makespanMinutes
}

/**
 * 计算预估空转指标。
 *
 * @param {Array<{ id: string, estimatedMinutes: number, dependsOn?: string[] }>} items
 *   最终任务包数组；estimatedMinutes 必须 > 0，dependsOn 为依赖的任务包 id 数组。
 * @returns {null | {
 *   kind: 'predicted',
 *   idleRatio: number,
 *   reasonableRatio: number,
 *   agentCount: number,
 *   packageCount: number,
 *   makespanMinutes: number,
 *   busyMinutes: number,
 *   totalWindowMinutes: number,
 *   complete: true,
 * }} 空数组返回 null；非法输入抛 MetricsError。
 */
export function createPredictedMetrics(items) {
  if (!Array.isArray(items)) {
    throw new MetricsError('预估空转输入必须是任务包数组（items）')
  }
  if (items.length === 0) return null
  const nodes = normalizePredictedItems(items)
  const makespanMinutes = computeCriticalPath(nodes)
  const agentCount = nodes.length
  const busyMinutes = nodes.reduce((sum, node) => sum + node.estimatedMinutes, 0)
  const totalWindowMinutes = agentCount * makespanMinutes
  // 公式：idle = (n*makespan - sum(est)) / (n*makespan)
  const idleRatio = clampRatio((totalWindowMinutes - busyMinutes) / totalWindowMinutes)
  return {
    kind: 'predicted',
    idleRatio,
    reasonableRatio: reasonableRatioFromIdle(idleRatio),
    agentCount,
    packageCount: agentCount,
    makespanMinutes,
    busyMinutes,
    totalWindowMinutes,
    complete: true,
  }
}

// ---------------------------------------------------------------------------
// 实测空转（actual）
// ---------------------------------------------------------------------------

/**
 * 计算实测空转指标。
 *
 * @param {Array<{ agentId: string, startedAt: number, endedAt: number, complete?: boolean, runId?: string }>} runs
 *   执行子agent 的运行记录（毫秒时间戳）；评估/审核子agent 应由调用方在采集时排除。
 * @returns {null | {
 *   kind: 'actual',
 *   idleRatio: number | null,
 *   reasonableRatio: number | null,
 *   agentCount: number,
 *   runCount: number,
 *   makespanMs: number | null,
 *   busyMs: number | null,
 *   totalWindowMs: number | null,
 *   complete: boolean,
 *   missingCount: number,
 *   invalidCount: number,
 *   reason: string | null,
 * }} 空数组返回 null；非数组抛 MetricsError；数据缺失/非法返回 complete:false 且数值为 null。
 */
export function createActualMetrics(runs) {
  if (!Array.isArray(runs)) {
    throw new MetricsError('实测空转输入必须是执行 runs 数组')
  }
  if (runs.length === 0) return null

  const agentIds = new Set()
  const validRuns = []
  const problems = []
  let missingCount = 0
  let invalidCount = 0

  for (let index = 0; index < runs.length; index += 1) {
    const run = runs[index]
    const label = `第 ${index + 1} 条 run`
    if (!run || typeof run !== 'object' || Array.isArray(run)) {
      invalidCount += 1
      problems.push(`${label}不是对象`)
      continue
    }

    const hasAgentId = isNonEmptyString(run.agentId)
    if (hasAgentId) agentIds.add(run.agentId)
    if (!hasAgentId) {
      missingCount += 1
      problems.push(`${label}缺少 agentId`)
      continue
    }
    const agentLabel = `${label}（agent ${run.agentId}）`

    // 显式标记未完成（缺失结束事件）的 run 按缺失处理
    if (run.complete === false) {
      missingCount += 1
      problems.push(`${agentLabel}标记为未完成（complete=false）`)
      continue
    }

    const startedAt = run.startedAt
    const endedAt = run.endedAt
    const startMissing = startedAt === undefined || startedAt === null
    const endMissing = endedAt === undefined || endedAt === null
    if (startMissing || endMissing) {
      missingCount += 1
      const fields = []
      if (startMissing) fields.push('startedAt')
      if (endMissing) fields.push('endedAt')
      problems.push(`${agentLabel}缺少 ${fields.join('、')}`)
      continue
    }

    if (
      typeof startedAt !== 'number' || !Number.isFinite(startedAt)
      || typeof endedAt !== 'number' || !Number.isFinite(endedAt)
    ) {
      invalidCount += 1
      problems.push(`${agentLabel}的时间不是有限数字`)
      continue
    }
    if (startedAt < 0 || endedAt < 0) {
      invalidCount += 1
      problems.push(`${agentLabel}的时间为负数`)
      continue
    }
    if (endedAt < startedAt) {
      invalidCount += 1
      problems.push(`${agentLabel}的 endedAt 早于 startedAt`)
      continue
    }

    validRuns.push({ agentId: run.agentId, startedAt, endedAt })
  }

  // 只要存在缺失或非法记录，就不输出可能误导的数值
  if (missingCount > 0 || invalidCount > 0) {
    const shown = problems.slice(0, 3).join('；')
    const suffix = problems.length > 3 ? `；等共 ${problems.length} 处问题` : ''
    return {
      kind: 'actual',
      idleRatio: null,
      reasonableRatio: null,
      agentCount: agentIds.size,
      runCount: runs.length,
      makespanMs: null,
      busyMs: null,
      totalWindowMs: null,
      complete: false,
      missingCount,
      invalidCount,
      reason: `数据不完整：${shown}${suffix}`,
    }
  }

  const agentCount = agentIds.size
  let minStart = Infinity
  let maxEnd = -Infinity
  let busyMs = 0
  for (const run of validRuns) {
    if (run.startedAt < minStart) minStart = run.startedAt
    if (run.endedAt > maxEnd) maxEnd = run.endedAt
    // 同一 agent 的多次 run 时长直接相加；中间空档不计入 busy，自然体现为空转
    busyMs += run.endedAt - run.startedAt
  }

  // makespan = max(end) - min(start)
  const makespanMs = maxEnd - minStart
  if (makespanMs <= 0) {
    return {
      kind: 'actual',
      idleRatio: null,
      reasonableRatio: null,
      agentCount,
      runCount: runs.length,
      makespanMs: 0,
      busyMs: 0,
      totalWindowMs: 0,
      complete: true,
      missingCount: 0,
      invalidCount: 0,
      reason: '实测时间窗口为 0（所有 run 的开始与结束时间相同），空转比例无定义',
    }
  }

  const totalWindowMs = agentCount * makespanMs
  // 公式：idle = 1 - sum(busy) / (n * makespan)
  const idleRatio = clampRatio(1 - busyMs / totalWindowMs)
  return {
    kind: 'actual',
    idleRatio,
    reasonableRatio: reasonableRatioFromIdle(idleRatio),
    agentCount,
    runCount: runs.length,
    makespanMs,
    busyMs,
    totalWindowMs,
    complete: true,
    missingCount: 0,
    invalidCount: 0,
    reason: null,
  }
}

// ---------------------------------------------------------------------------
// 展示辅助（dev_status / 摘要）
// ---------------------------------------------------------------------------

/**
 * 格式化空转比例：固定一位小数，如 0.1234 → "12.3%"。
 * 接受 0..1 的数字，或带 idleRatio 字段的指标对象；null/非法返回 "—"。
 * @param {number | { idleRatio?: number | null } | null | undefined} value
 * @returns {string}
 */
export function formatIdlePercent(value) {
  const ratio = value !== null && typeof value === 'object' ? value.idleRatio : value
  if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio < 0 || ratio > 1) {
    return '—'
  }
  return `${(ratio * 100).toFixed(1)}%`
}

/**
 * 格式化任务合理率：固定一位小数，如 0.8766 → "87.7%"。
 * 数字入参即合理率本身（0..1）。对象入参优先取合法的 reasonableRatio；若 reasonableRatio
 * 缺失或非法，但 idleRatio 是 0..1 的有限数字，则按 1 - idleRatio 推导（与 reasonableRatioFromIdle
 * 一致，兼容升级前持久化的旧指标对象，如 { idleRatio: 0.1234 } → "87.7%"）。
 * null/非数字/超出 0..1（且无法推导）返回 "—"。
 * @param {number | { reasonableRatio?: number | null, idleRatio?: number | null } | null | undefined} value
 * @returns {string}
 */
export function formatReasonablePercent(value) {
  let ratio = value !== null && typeof value === 'object' ? value.reasonableRatio : value
  const isValidRatio = (candidate) =>
    typeof candidate === 'number' && Number.isFinite(candidate) && candidate >= 0 && candidate <= 1
  if (!isValidRatio(ratio) && value !== null && typeof value === 'object') {
    // 兼容升级前持久化的旧指标对象：没有 reasonableRatio，但保留了 idleRatio。
    if (isValidRatio(value.idleRatio)) {
      ratio = reasonableRatioFromIdle(value.idleRatio)
    }
  }
  if (!isValidRatio(ratio)) return '—'
  return `${(ratio * 100).toFixed(1)}%`
}

/** 数值展示：最多保留 3 位小数并去掉多余的 0；非法值返回 "—"。 */
function formatAmount(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  const rounded = Math.round(value * 1000) / 1000
  return String(rounded === 0 ? 0 : rounded)
}

/** 预估指标的中文摘要。 */
function describePredicted(metrics) {
  const complete = metrics.complete === false ? '否' : '是'
  return `预估空转 ${formatIdlePercent(metrics.idleRatio)}：agent/任务包 ${formatAmount(metrics.agentCount)} 个，`
    + `makespan ${formatAmount(metrics.makespanMinutes)} 分钟，busy ${formatAmount(metrics.busyMinutes)} 分钟，`
    + `窗口合计 ${formatAmount(metrics.totalWindowMinutes)} 分钟，数据完整：${complete}`
}

/** 实测指标的中文摘要。 */
function describeActual(metrics) {
  if (metrics.complete !== true) {
    const reason = metrics.reason ? `（${metrics.reason}）` : ''
    return `实测空转不可用：agent ${formatAmount(metrics.agentCount)} 个，run ${formatAmount(metrics.runCount)} 条，`
      + `缺失 ${formatAmount(metrics.missingCount)} 条，非法 ${formatAmount(metrics.invalidCount)} 条，`
      + `数据完整：否${reason}`
  }
  if (metrics.idleRatio === null || metrics.idleRatio === undefined) {
    const reason = metrics.reason ? `（${metrics.reason}）` : ''
    return `实测空转不可用：agent ${formatAmount(metrics.agentCount)} 个，`
      + `makespan ${formatAmount(metrics.makespanMs)} ms，busy ${formatAmount(metrics.busyMs)} ms，`
      + `数据完整：是${reason}`
  }
  return `实测空转 ${formatIdlePercent(metrics.idleRatio)}：agent ${formatAmount(metrics.agentCount)} 个，`
    + `makespan ${formatAmount(metrics.makespanMs)} ms，busy ${formatAmount(metrics.busyMs)} ms，`
    + `窗口合计 ${formatAmount(metrics.totalWindowMs)} ms，数据完整：是`
}

/**
 * 生成供 dev_status 展示的中文摘要，包含 agent 数、makespan、busy 与是否完整。
 * @param {null | undefined | object} metrics createPredictedMetrics / createActualMetrics 的返回对象
 * @returns {string}
 */
export function describeMetrics(metrics) {
  if (metrics === null || metrics === undefined) return '暂无指标数据'
  if (typeof metrics !== 'object') return '指标数据格式无法识别'
  if (metrics.kind === 'predicted') return describePredicted(metrics)
  if (metrics.kind === 'actual') return describeActual(metrics)
  // 偏宽松的兜底：兼容没有携带 kind 的已序列化对象
  if (metrics.kind === undefined) {
    if ('makespanMinutes' in metrics || 'busyMinutes' in metrics) return describePredicted(metrics)
    if ('makespanMs' in metrics || 'busyMs' in metrics) return describeActual(metrics)
  }
  return '指标数据格式无法识别'
}
