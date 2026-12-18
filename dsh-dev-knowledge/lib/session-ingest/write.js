/**
 * 会话入库 · 写入管线。
 *
 * 把 refine.js 产出的候选项写入全局知识库（rules / solutions / apps 三个固定库），
 * 复用现有写入管线 lib/brain/service.js#saveNode：
 * - 判重（内容指纹相同 → deduped，不新增节点）；
 * - 冲突（同层同类型相反断言 → deferred，进 pending.json 待复核队列）；
 * - 事件流、索引失效等由 saveNode 内部完成，本文件不重复做。
 *
 * 导出接口：
 * - writeCandidates(cwd, candidates, options?)
 *     逐条写入候选项，返回可报告结构：
 *     { ok, total, written: [...], skipped: [...], errors: [...], results: [...], counts }
 *     - written: 新增/更新的节点记录 { index, category, title, baseId, parent, action, nodeId, message? }
 *     - skipped: 去重/冲突暂缓/近似重复的记录 { index, category, title, baseId, parent, action: 'deduped'|'deferred'|'near-duplicate', nodeId, message? }
 *     - errors:  单条失败记录 { index, category, title, message }（不影响其余候选）
 *     - results: 与输入候选项按下标对齐的全量结果（失败项 action 为 'error'）
 * - resolveBaseId(category) → 'rules' | 'solutions' | 'apps' | null
 * - resolveParent(base, category, candidate) → 最底层分类节点 id（永远不返回 null）：
 *   匹配不到子分类时自动新建分类节点；匹配到二级/根分类时下钻到其最底层子分类或新建；
 *   新建的分类会直接写入 base.nodes（调用方负责落盘）。
 * - FIXED_SUBCATEGORIES / BASE_LABELS
 *
 * 候选项形状（来自 refine.js）：
 *   { category: 'rules'|'solutions'|'apps', title, body, keywords?, subcategory? }
 *
 * 归类规则：
 * - 目标库 id 就是 category 同名（rules/solutions/apps）。
 * - 子分类按 lib/panel-config.json 的 fixedSubcategories[category] 给出固定节点 id 列表
 *   （rules → [r-agent, r-project, r-collab] 等）。候选项的 subcategory 可以是节点 id、
 *   节点标题，或标题片段；匹配不到时以节点标题/父子关系兜底。
 * - 知识节点必须落到最底层分类下：绝不把知识直接挂到顶层（与二级目录同级）或挂到
 *   还有下级分类的目录节点下；找不到合适分类时基于 subcategory 或 title 主题自动新建分类。
 *   注意实际数据里没有 id 为 'root' 的节点，顶层节点的 parent 就是 null。
 *
 * 目标库不存在时：自动用 store.newBase(id, 显示名) 建一个（带 n1 根节点）再写入；
 * 但若 base 文件已存在却读取/解析失败（例如损坏），不覆盖，直接记为该候选错误。
 */

import { existsSync, readFileSync } from 'node:fs'
import {
  createCategory,
  ensureBottomCategory,
  isBottomCategory,
  isCategoryNode,
  loadBase,
  newBase,
  pathFor,
  saveBase,
} from '../store.js'
import { saveNode } from '../brain/service.js'

/** 固定库 id：与 panel-config.json 的 homeCategories 一致。 */
export const BASE_IDS = ['rules', 'solutions', 'apps']

/** 固定库的显示名（仅在自动建库时用）。 */
export const BASE_LABELS = { rules: '规则', solutions: '方案', apps: '应用' }

/** 单数/别名 → 固定库 id。 */
const CATEGORY_ALIASES = {
  rules: 'rules', rule: 'rules', 规则: 'rules',
  solutions: 'solutions', solution: 'solutions', 方案: 'solutions',
  apps: 'apps', app: 'apps', 应用: 'apps',
}

const PANEL_CONFIG = JSON.parse(readFileSync(new URL('../panel-config.json', import.meta.url), 'utf8'))

/** 各固定大类下的二层子分类节点 id（按配置顺序）。 */
export const FIXED_SUBCATEGORIES = PANEL_CONFIG.fixedSubcategories || {}

/** 把候选项的 category 规范化成固定库 id；无法识别返回 null。 */
export function resolveBaseId(category) {
  const key = String(category ?? '').trim().toLowerCase()
  if (!key) return null
  return CATEGORY_ALIASES[key] || CATEGORY_ALIASES[String(category ?? '').trim()] || null
}

/** 候选项关键词规范成字符串数组（去空、去重、限制 16 个）。 */
function normalizeKeywords(value) {
  const list = Array.isArray(value) ? value : (typeof value === 'string' && value ? [value] : [])
  const out = []
  for (const item of list) {
    const word = String(item ?? '').trim()
    if (word && !out.includes(word)) out.push(word)
    if (out.length >= 16) break
  }
  return out
}

/**
 * 在 base 中找一个子分类节点作为 parent。
 *
 * @param base 目标库对象（含 nodes）
 * @param category 固定库 id
 * @param candidate { subcategory?, subCategory?, categoryId? }
 * @returns 节点 id 或 null
 */
export function resolveParent(base, category, candidate = {}) {
  const nodes = Array.isArray(base?.nodes) ? base.nodes.filter((node) => node && node.change !== 'removed') : []
  if (nodes.length === 0) return null
  const fixed = (FIXED_SUBCATEGORIES[category] || []).map((id) => String(id).toLowerCase())
  const wantedRaw = candidate?.subcategory ?? candidate?.subCategory ?? candidate?.categoryId ?? candidate?.sub_category ?? ''
  const wanted = String(wantedRaw ?? '').trim()
  if (!wanted) return null
  const lower = wanted.toLowerCase()

  // 1) 精确匹配节点 id（优先固定子分类 id）。
  const byId = nodes.find((node) => String(node.id).toLowerCase() === lower && fixed.includes(lower))
    || nodes.find((node) => String(node.id).toLowerCase() === lower)
  if (byId) return byId.id

  // 2) 精确匹配节点标题；3) 顶层节点标题包含 subcategory 片段。
  const byTitle = nodes.find((node) => String(node.title ?? '').trim().toLowerCase() === lower)
  if (byTitle) return byTitle.id
  const byTopContains = nodes.find((node) => node.parent == null && fixed.includes(String(node.id).toLowerCase())
    && String(node.title ?? '').trim().toLowerCase().includes(lower))
  if (byTopContains) return byTopContains.id
  const byAnyContains = nodes.find((node) => node.parent == null
    && String(node.title ?? '').trim().toLowerCase().includes(lower))
  if (byAnyContains) return byAnyContains.id

  return null
}

/** 存活的节点（忽略已删除标记）。 */
function liveNodes(base) {
  return (Array.isArray(base?.nodes) ? base.nodes : []).filter((node) => node && node.change !== 'removed')
}

/** 沿分类子节点递归找到 node 之下的最底层分类（没有分类子节点即自身）。 */
function descendBottomCategory(base, node) {
  const children = liveNodes(base).filter((entry) => entry.parent === node.id && isCategoryNode(base, entry))
  for (const child of children) {
    const bottom = descendBottomCategory(base, child)
    if (bottom) return bottom
  }
  return node
}

/** 取第一个可作为新分类父级的顶层分类（跳过 newBase 的根节点 n1）。 */
function topCategoryFor(base, category) {
  const live = liveNodes(base)
  const fixed = (FIXED_SUBCATEGORIES[category] || []).map((id) => String(id).toLowerCase())
  const tops = live.filter((node) => (node.parent === null || node.parent === undefined)
    && isCategoryNode(base, node) && node.id !== 'n1')
  const preferred = tops.find((node) => fixed.includes(String(node.id).toLowerCase()))
  return (preferred || tops[0])?.id ?? null
}

/**
 * 落实「最底层入库规则」并返回实际挂载的 parent id（可能为 null，仅限新库 legacy 行为）。
 *
 * - 匹配到最底层节点（叶子分类或知识节点）→ 直接用；
 * - 匹配到还有下级分类的目录 → 下钻到其最底层分类；
 * - 显式 subcategory 但未匹配 → 基于该名称在顶层分类下自动新建分类；
 * - 未指定 subcategory：已有层级的库自动归入最底层分类（必要时新建），
 *   只有单个根节点的新建库（newBase 刚创建）维持旧行为挂到顶层（parent null）。
 * 自动新建的分类直接写入 base.nodes；调用方对比节点数后落盘。
 */
function ensureParent(base, category, candidate, title) {
  const resolved = resolveParent(base, category, candidate)
  const live = liveNodes(base)
  if (resolved) {
    const node = live.find((entry) => entry.id === resolved)
    if (!node) return null
    if (!isCategoryNode(base, node)) return node.id
    if (isBottomCategory(base, node)) return node.id
    const bottom = descendBottomCategory(base, node)
    return bottom && bottom.id !== node.id ? bottom.id : node.id
  }
  const wanted = String(
    candidate?.subcategory ?? candidate?.subCategory ?? candidate?.categoryId ?? candidate?.sub_category ?? '',
  ).trim()
  if (wanted) {
    const made = createCategory(base, {
      title: wanted,
      parent: topCategoryFor(base, category),
      by: 'session-ingest',
    })
    return made.id
  }
  // 只有根节点的新建库：保持旧行为（顶层节点），兼容既有断言。
  if (live.length <= 1) return null
  const found = ensureBottomCategory(base, title, null)
  return found.node.id
}

/**
 * 取目标库；不存在时按需创建（newBase）。已存在但加载失败时抛错，不覆盖。
 * @param cache Map<baseId, base>，同一批次内复用
 */
async function ensureBase(cwd, baseId, cache, options) {
  if (cache.has(baseId)) return cache.get(baseId)
  let path
  try {
    path = pathFor(cwd, baseId)
  } catch (error) {
    throw error
  }
  if (existsSync(path)) {
    // 已存在：加载失败（损坏/无权限）就报错，避免覆盖用户数据。
    const { base } = await loadBase(cwd, baseId)
    cache.set(baseId, base)
    return base
  }
  if (options.ensureBase === false) {
    // 不自动建库：给出可读错误，由上层决定如何处理。
    throw new Error(`目标知识库 "${baseId}" 不存在（.dsh-dev-knowledge/${baseId}.json）`)
  }
  const base = newBase(baseId, BASE_LABELS[baseId] || baseId)
  await saveBase(path, base)
  cache.set(baseId, base)
  return base
}

/**
 * 写入一个候选项，返回 saveNode 结果。
 * 单独抛出，由 writeCandidates 捕获以隔离单条失败。
 */
async function writeOne(cwd, candidate, options, cache) {
  if (!candidate || typeof candidate !== 'object') throw new Error('候选项必须是一个对象')
  const category = resolveBaseId(candidate.category)
  if (!category) throw new Error(`未知的 category "${candidate?.category}"（只支持 rules/solutions/apps）`)
  const title = typeof candidate.title === 'string' ? candidate.title.trim() : ''
  if (!title) throw new Error('候选项缺少标题（title）')
  const body = typeof candidate.body === 'string' ? candidate.body : ''
  const base = await ensureBase(cwd, category, cache, options)
  const beforeCount = Array.isArray(base.nodes) ? base.nodes.length : 0
  const parent = ensureParent(base, category, candidate, title)
  // ensureParent 可能自动新建了分类节点（写入 base.nodes）；先落盘再走 saveNode，
  // 因为 saveNode 会重新 loadBase，不落盘的话新分类会丢失、parent 变成悬空引用。
  if (Array.isArray(base.nodes) && base.nodes.length > beforeCount) {
    await saveBase(pathFor(cwd, category), base)
  }
  const keywords = normalizeKeywords(candidate.keywords ?? options.keywords)
  const layer = candidate.layer === 'standard' || candidate.layer === 'global' ? candidate.layer : 'project'
  const result = await saveNode(cwd, {
    baseId: category,
    title,
    body,
    // 最底层入库规则：parent 为最底层分类/节点 id；只有新建库的首条写入（legacy）才为 null。
    parent: parent ?? undefined,
    // by 不能为 null/undefined，否则 saveNode 会把这次写入当成 user。
    by: options.by,
    writeMode: 'agent',
    args: {
      type: 'memory',
      layer,
      state: 'unverified',
      keywords,
      ...(Array.isArray(candidate.tags) ? { tags: candidate.tags } : {}),
    },
    source: options.source || 'session-ingest',
    sourcePath: options.sourcePath || '',
  })
  return { category, parent, result }
}

/**
 * 批量写入候选项。
 *
 * @param cwd 知识库根目录（通常是 knowledgeRoot()，即插件根；store 会在其下拼 .dsh-dev-knowledge/）
 * @param candidates 候选项数组 [{category, title, body, keywords?, subcategory?}]
 * @param options { by?, source?, sourcePath?, keywords?, ensureBase? }
 * @returns { ok, total, written, skipped, errors, results, counts }
 */
export async function writeCandidates(cwd, candidates, options = {}) {
  if (!Array.isArray(candidates)) throw new Error('writeCandidates(cwd, candidates, options) 需要 candidates 数组')
  const settings = {
    // 默认以 'session-ingest' 署名；空串/undefined 也回落到它，确保不被当成 user 写入。
    by: typeof options.by === 'string' && options.by.trim() ? options.by.trim() : 'session-ingest',
    source: options.source || 'session-ingest',
    sourcePath: options.sourcePath || '',
    keywords: options.keywords,
    ensureBase: options.ensureBase !== false,
  }
  const cache = new Map()
  const written = []
  const skipped = []
  const errors = []
  const results = []
  // counts 各项之和恒等于 total（每条候选项恰好落入其中一个桶）。
  const counts = { added: 0, updated: 0, deduped: 0, deferred: 0, nearDuplicate: 0, error: 0 }

  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index]
    const category = resolveBaseId(candidate?.category)
    const title = typeof candidate?.title === 'string' ? candidate.title.trim() : ''
    try {
      const { category: baseId, parent, result } = await writeOne(cwd, candidate, settings, cache)
      const action = result?.action || 'added'
      const nodeId = result?.node?.id ?? null
      const record = {
        index,
        category: baseId,
        title,
        baseId,
        parent,
        action,
        nodeId,
        ...(result?.message ? { message: result.message } : {}),
        ...(result?.pending ? { pending: result.pending } : {}),
      }
      if (action === 'added' || action === 'updated') {
        written.push(record)
        counts[action] += 1
      } else {
        skipped.push(record)
        if (action === 'deduped') counts.deduped += 1
        else if (action === 'deferred') counts.deferred += 1
        else if (action === 'near-duplicate') counts.nearDuplicate += 1
        else counts.error += 1 // 未知 action 也计入计数，保证 counts 合计与 total 一致
      }
      results.push(record)
    } catch (error) {
      const message = error?.message || String(error)
      const record = {
        index,
        category: category || String(candidate?.category ?? ''),
        title,
        action: 'error',
        message,
      }
      errors.push({ index, category: record.category, title, message })
      results.push(record)
      counts.error += 1
    }
  }

  const total = candidates.length
  return {
    ok: errors.length === 0,
    total,
    written,
    skipped,
    errors,
    results,
    counts,
  }
}

export default { writeCandidates, resolveBaseId, resolveParent, FIXED_SUBCATEGORIES, BASE_LABELS, BASE_IDS }
