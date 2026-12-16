/**
 * 「隐藏已结束子智能体」的纯前端视图过滤逻辑（无副作用、无 DSH 依赖，可单测）。
 *
 * 约定：
 * - 隐藏集合按「父会话」维度存储：Map<parentSessionId, Set<childId>>，或单会话的 id 数组。
 * - 过滤只决定「展示哪些行」，不删除日志、不改动 subagentCatalog。
 * - running 状态的行永远不可隐藏、也永远不会被过滤掉（即使 id 被误写进隐藏集合）。
 * - 隐藏集合里不存在于当前 items 的 id 直接忽略（不报错）。
 *
 * 可隐藏状态：ended = 非 running 的状态（done / failed / canceled / inactive / 其它未知值）。
 */

/** 不可隐藏的状态集合。 */
export const SUBAGENT_RUNNING_STATUSES = Object.freeze(['running', 'starting', 'pending'])

/** 会被视为「已结束」的状态集合（显式白名单之外的值，只要不是 running 也视为已结束）。 */
export const SUBAGENT_ENDED_STATUSES = Object.freeze(['done', 'failed', 'canceled', 'cancelled', 'inactive', 'completed', 'error'])

/** 子智能体行是否处于运行中（运行中的行不可隐藏）。 */
export function isSubagentRunning(item) {
  const status = item && typeof item === 'object' ? item.status : item
  return typeof status === 'string' && SUBAGENT_RUNNING_STATUSES.includes(status)
}

/** 子智能体行是否可隐藏：非运行中即为已结束。 */
export function isSubagentItemHideable(item) {
  return !isSubagentRunning(item)
}

/** 行的唯一 id（兼容 id / itemId）。 */
export function itemIdOf(item) {
  if (!item || typeof item !== 'object') return undefined
  const id = item.id ?? item.itemId ?? item.key
  return typeof id === 'string' && id.length > 0 ? id : undefined
}

/**
 * 过滤要展示的行：
 *   - 隐藏 id 集合中的、且已结束（非 running）的行被移除；
 *   - running 行一律保留；
 *   - 隐藏集合里不存在的 id 忽略；
 *   - 不修改入参（返回新数组），并保留原顺序。
 *
 * @param {readonly object[]} items 活动项列表（每项至少有 id，可选 status）
 * @param {Iterable<string> | Set<string> | string[] | null | undefined} hiddenIds 隐藏 id 集合
 * @returns {object[]} 过滤后的新数组
 */
export function filterHiddenSubagents(items, hiddenIds) {
  const list = Array.isArray(items) ? items : []
  const hidden = toHiddenSet(hiddenIds)
  if (hidden.size === 0) return list.slice()
  const out = []
  for (const item of list) {
    const id = itemIdOf(item)
    if (id && hidden.has(id) && isSubagentItemHideable(item)) continue
    out.push(item)
  }
  return out
}

/** 归一化隐藏集合：接受 Set / 数组 / 可迭代对象 / 普通对象（取值为真的键）。返回新的 Set<string>。 */
export function toHiddenSet(hiddenIds) {
  const set = new Set()
  if (!hiddenIds) return set
  if (hiddenIds instanceof Set) {
    for (const id of hiddenIds) addId(set, id)
    return set
  }
  if (Array.isArray(hiddenIds)) {
    for (const id of hiddenIds) addId(set, id)
    return set
  }
  if (typeof hiddenIds[Symbol.iterator] === 'function' && typeof hiddenIds !== 'string') {
    for (const id of hiddenIds) addId(set, id)
    return set
  }
  if (typeof hiddenIds === 'object') {
    for (const [id, on] of Object.entries(hiddenIds)) if (on) addId(set, id)
  }
  return set
}

function addId(set, id) {
  if (typeof id === 'string' && id.length > 0) set.add(id)
}

/** 统计当前 items 中可隐藏且已被隐藏的项数（用于「显示已隐藏 (n)」）。 */
export function countHiddenSubagents(items, hiddenIds) {
  const list = Array.isArray(items) ? items : []
  const hidden = toHiddenSet(hiddenIds)
  if (hidden.size === 0) return 0
  let n = 0
  for (const item of list) {
    const id = itemIdOf(item)
    if (id && hidden.has(id) && isSubagentItemHideable(item)) n += 1
  }
  return n
}

/**
 * 从活动项列表中把「已结束且已隐藏」的行删掉，返回 { items, hidden }。
 * 不修改原数组；hidden 为与当前 items 对应的隐藏 id 集合（仅保留已结束的项）。
 */
export function splitHiddenSubagents(items, hiddenIds) {
  const list = Array.isArray(items) ? items : []
  const hidden = toHiddenSet(hiddenIds)
  const kept = []
  const hiddenNow = []
  for (const item of list) {
    const id = itemIdOf(item)
    if (id && hidden.has(id) && isSubagentItemHideable(item)) {
      hiddenNow.push(id)
      continue
    }
    kept.push(item)
  }
  return { items: kept, hidden: hiddenNow }
}

/** 把一条隐藏请求规范化成 { parentId, childId }（parentId 必填，childId 必填）。 */
export function normalizeHideRequest(parentId, childId) {
  const parent = typeof parentId === 'string' ? parentId.trim() : ''
  const child = typeof childId === 'string' ? childId.trim() : ''
  return { parentId: parent, childId: child }
}

/** 客户端 localStorage 缓存键（按父会话隔离；与宿主文件存储的语义保持一致）。 */
export function hiddenStorageKey(parentId) {
  return `dsh-dev-workflow:subagent-hide:${parentId || 'unknown'}`
}

/** 校验隐藏 id 字符串（与宿主 side 相同的严格模式，避免把垃圾写进去）。 */
export function isValidSubagentId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(id) && id.length <= 128
}
