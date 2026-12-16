/**
 * 宿主侧 workflow 摘要 RPC（只读、纯查询）。
 *
 * 复用 Web 共享 API 通道：
 *   channel  = '/dsh-dev-workflow'（与 subagent-hide 共用，只注册一个 rpc.handle）
 *   endpoint = 'workflow/summary'
 *   payload  = { sessionId }（也接受 payload.sessionId / payload.id 中的字符串）
 *
 * 返回（外层 { ok: true, value } 由 channel handler 负责）：
 *   {
 *     hasFlow: boolean,
 *     sessionId: string | null,
 *     rootId: string | null,
 *     goal: string | null,
 *     status: string | null,
 *     revision: number | null,
 *     itemStats: { total, completed, inProgress, pending },
 *     predicted: null | {
 *       reasonableRatio, idleRatio, reasonablePercent, idlePercent,
 *       agentCount, packageCount, makespanMinutes, busyMinutes, totalWindowMinutes
 *     },
 *     actual: null | {
 *       frozen: true, available, reasonableRatio, idleRatio,
 *       reasonablePercent, idlePercent, agentCount, complete, reason
 *     },
 *     updatedAt: number | null,
 *   }
 *
 * 会话解析顺序（只读，不触发写盘）：
 *   1) manager.store.peek(sessionId) 命中 flow；
 *   2) 否则用 manager.resolveTreeRoot(sessionId) 回溯到树根后再 store.peek(rootId)；
 *   3) 仍未命中返回 hasFlow:false 的空摘要，不抛错。
 *
 * 不修改 lib/workflow.js；metrics 计算与百分比格式化复用 lib/metrics.js。
 */

import { formatIdlePercent, formatReasonablePercent } from './metrics.js'

export const WORKFLOW_SUMMARY_ENDPOINT = 'workflow/summary'
export const WORKFLOW_ENDPOINTS = Object.freeze([WORKFLOW_SUMMARY_ENDPOINT])

const NO_RUNS_ACTUAL_REASON = '未观察到执行子agent'

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

function clamp01(value) {
  if (value < 0) return 0
  if (value > 1) return 1
  return value
}

function textOrNull(value) {
  return typeof value === 'string' ? value : null
}

function emptyItemStats() {
  return { total: 0, completed: 0, inProgress: 0, pending: 0 }
}

/** 未知/无流程会话的标准空摘要。 */
function emptySummary(sessionId) {
  return {
    hasFlow: false,
    sessionId: sessionId ?? null,
    rootId: null,
    goal: null,
    status: null,
    revision: null,
    itemStats: emptyItemStats(),
    predicted: null,
    actual: null,
    updatedAt: null,
  }
}

function computeItemStats(flow) {
  const items = Array.isArray(flow.items) ? flow.items : []
  const stats = emptyItemStats()
  stats.total = items.length
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    if (item.status === 'completed') stats.completed += 1
    else if (item.status === 'in_progress') stats.inProgress += 1
    else if (item.status === 'pending') stats.pending += 1
  }
  return stats
}

/**
 * 规范预估指标：优先使用已保存的 reasonableRatio；旧流程缺失时用 1 - idleRatio 计算。
 * 缺失/非法字段输出 null 或 '—'，不伪造数值。
 */
function buildPredicted(metrics) {
  const predicted = metrics && typeof metrics === 'object' ? metrics.predicted : null
  if (!predicted || typeof predicted !== 'object') return null
  const idleRatio = isFiniteNumber(predicted.idleRatio) ? predicted.idleRatio : null
  let reasonableRatio = null
  if (isFiniteNumber(predicted.reasonableRatio)) reasonableRatio = predicted.reasonableRatio
  else if (idleRatio !== null) reasonableRatio = clamp01(1 - idleRatio)
  return {
    reasonableRatio,
    idleRatio,
    reasonablePercent: formatReasonablePercent(reasonableRatio),
    idlePercent: formatIdlePercent(idleRatio),
    agentCount: isFiniteNumber(predicted.agentCount) ? predicted.agentCount : null,
    packageCount: isFiniteNumber(predicted.packageCount) ? predicted.packageCount : null,
    makespanMinutes: isFiniteNumber(predicted.makespanMinutes) ? predicted.makespanMinutes : null,
    busyMinutes: isFiniteNumber(predicted.busyMinutes) ? predicted.busyMinutes : null,
    totalWindowMinutes: isFiniteNumber(predicted.totalWindowMinutes) ? predicted.totalWindowMinutes : null,
  }
}

/**
 * 规范实测指标：
 * - 未冻结（actualFrozen !== true）返回 null（UI 显示待计算）；
 * - 已冻结但 actual 为 null（未观察到执行子agent）返回 available:false 的占位对象；
 * - 已冻结且有 actual 时按实际数据输出，available 仅在 complete===true 且 idleRatio 为数字时为 true。
 */
function buildActual(metrics) {
  if (!metrics || typeof metrics !== 'object' || metrics.actualFrozen !== true) return null
  const actual = metrics.actual
  if (!actual || typeof actual !== 'object') {
    return {
      frozen: true,
      available: false,
      reasonableRatio: null,
      idleRatio: null,
      reasonablePercent: '—',
      idlePercent: '—',
      agentCount: 0,
      complete: false,
      reason: NO_RUNS_ACTUAL_REASON,
    }
  }
  const complete = actual.complete === true
  const idleRatio = isFiniteNumber(actual.idleRatio) ? actual.idleRatio : null
  let reasonableRatio = null
  if (isFiniteNumber(actual.reasonableRatio)) reasonableRatio = actual.reasonableRatio
  else if (idleRatio !== null) reasonableRatio = clamp01(1 - idleRatio)
  const available = complete && idleRatio !== null
  return {
    frozen: true,
    available,
    reasonableRatio,
    idleRatio,
    reasonablePercent: formatReasonablePercent(reasonableRatio),
    idlePercent: formatIdlePercent(idleRatio),
    agentCount: isFiniteNumber(actual.agentCount) ? actual.agentCount : 0,
    complete,
    reason: typeof actual.reason === 'string' ? actual.reason : null,
  }
}

function resolveUpdatedAt(flow) {
  if (flow.metrics && typeof flow.metrics === 'object' && isFiniteNumber(flow.metrics.updatedAt)) {
    return flow.metrics.updatedAt
  }
  if (typeof flow.updatedAt === 'string') {
    const parsed = Date.parse(flow.updatedAt)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

function safePeek(store, sessionId) {
  if (!store || typeof store.peek !== 'function' || !sessionId) return null
  try {
    return store.peek(sessionId)
  } catch {
    return null
  }
}

function safeResolveTreeRoot(manager, sessionId) {
  if (!manager || typeof manager.resolveTreeRoot !== 'function') return sessionId
  try {
    const root = manager.resolveTreeRoot(sessionId)
    return typeof root === 'string' && root ? root : sessionId
  } catch {
    return sessionId
  }
}

/**
 * 解析 sessionId 对应的流程 state（只读）。
 * @returns {{ state: object | null, rootId: string | null }}
 */
function resolveFlowState(manager, sessionId) {
  const store = manager && manager.store
  if (!sessionId) return { state: null, rootId: null }
  const direct = safePeek(store, sessionId)
  if (direct && direct.flow && typeof direct.flow === 'object') {
    const rootId = typeof direct.rootId === 'string' && direct.rootId
      ? direct.rootId
      : safeResolveTreeRoot(manager, sessionId)
    return { state: direct, rootId: rootId || sessionId }
  }
  const treeRoot = safeResolveTreeRoot(manager, sessionId)
  if (treeRoot && treeRoot !== sessionId) {
    const rootState = safePeek(store, treeRoot)
    if (rootState && rootState.flow && typeof rootState.flow === 'object') {
      const rootId = typeof rootState.rootId === 'string' && rootState.rootId ? rootState.rootId : treeRoot
      return { state: rootState, rootId }
    }
  }
  return { state: null, rootId: null }
}

/**
 * 读取某会话（含树根回退）的流程摘要。永不抛错：未知会话/无流程返回 hasFlow:false。
 * @param {object} manager DevWorkflowManager（需提供 .store.peek 与 .resolveTreeRoot）
 * @param {string | undefined | null} sessionId
 */
export function createWorkflowSummary(manager, sessionId) {
  const normalized = typeof sessionId === 'string' && sessionId.trim() !== '' ? sessionId.trim() : null
  if (!normalized) return emptySummary(null)
  let resolved
  try {
    resolved = resolveFlowState(manager, normalized)
  } catch {
    resolved = { state: null, rootId: null }
  }
  const flow = resolved.state && resolved.state.flow
  if (!flow || typeof flow !== 'object') return emptySummary(normalized)
  return {
    hasFlow: true,
    sessionId: normalized,
    rootId: resolved.rootId,
    goal: textOrNull(flow.goal),
    status: textOrNull(flow.status),
    revision: isFiniteNumber(flow.revision) ? flow.revision : null,
    itemStats: computeItemStats(flow),
    predicted: buildPredicted(flow.metrics),
    actual: buildActual(flow.metrics),
    updatedAt: resolveUpdatedAt(flow),
  }
}

/** 从 RPC payload 中提取 sessionId（兼容 payload.sessionId / payload.id）。 */
export function sessionIdFromPayload(payload) {
  if (!payload || typeof payload !== 'object') return undefined
  const raw = payload.sessionId ?? payload.id
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined
}

/**
 * 处理 workflow 端点；非 workflow 端点返回 null，交给同一 channel 的其它处理器继续路由。
 * 返回已包装的 { ok: true, value } 或 { ok: false, error }（与 subagent-hide RPC 结果格式一致）。
 * @returns {null | { ok: true, value: object } | { ok: false, error: { code: string, message: string, details: object } }}
 */
export function handleWorkflowRpc(manager, endpoint, payload) {
  if (endpoint !== WORKFLOW_SUMMARY_ENDPOINT) return null
  try {
    return { ok: true, value: createWorkflowSummary(manager, sessionIdFromPayload(payload)) }
  } catch (error) {
    return {
      ok: false,
      error: {
        code: 'invalid-request',
        message: error instanceof Error ? error.message : String(error),
        details: {},
      },
    }
  }
}