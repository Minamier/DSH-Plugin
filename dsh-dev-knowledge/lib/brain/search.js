/**
 * 两级检索：第一层（Tier 1）关键词/分层筛选 + 词法预筛，第二层（Tier 2）BM25 精排 + 摘要。
 *
 * 目标（见 `kb-probe/lingshu-brain-design.md` §6.2、§7.3）：
 * - 两档：快档（热层 + 轻量词法，注入/界面即时用）与全库档（BM25 + 状态/时间加权）；
 * - `list` 是一等操作：无关键词也能枚举；
 * - 诚实返回：`completeness=false` 时不得断言「没有」；
 * - 纯本地、纯 Node，零第三方依赖。
 */

import { BM25Index, cleanKeyword, excerptOf, extractKeywords, tokenize, K1, B } from './bm25.js'
import { STATE_WEIGHT, HOT_WINDOW_MS, TYPE_LABELS, LAYER_LABELS, STATE_LABELS, buildKeywordLayers } from './taxonomy.js'

/** 第一层最多送进第二层的候选数。 */
export const TIER1_CANDIDATE_LIMIT = 80
/** 工具默认返回条数。 */
export const DEFAULT_LIMIT = 8
/** 单次最多返回条数。 */
export const MAX_LIMIT = 50

/** 节点元数据默认值（缺字段的老节点也能被检索与展示）。 */
export function nodeMeta(node, base) {
  const type = node.type || 'memory'
  const layer = node.layer || 'project'
  const state = node.state || 'unverified'
  const tags = Array.isArray(node.tags) ? node.tags : []
  const aliases = Array.isArray(node.aliases) ? node.aliases : []
  let keywordLayers = node.keywordLayers
  if (!keywordLayers || typeof keywordLayers !== 'object' || !keywordLayers.L1) {
    const built = buildKeywordLayers({
      type,
      layer,
      state,
      tags,
      aliases,
      title: node.title,
      body: node.body,
      source: node.source,
      path: node.sourcePath || node.path,
    }, extractKeywords)
    keywordLayers = built.layers
  }
  // keywords 只取显式记录的 keywords/aliases/tags；不再把 keywordLayers 平铺成关键词，
  // 避免分层元数据词（如类型名/层名/漂移的碎片）混进关键词筛选与展示。
  const keywords = Array.isArray(node.keywords) && node.keywords.length
    ? node.keywords
    : [...new Set([
      ...aliases,
      ...tags,
    ])]
  return {
    type,
    layer,
    state,
    tags,
    aliases,
    keywords,
    keywordLayers,
    inject: node.inject || 'on-demand',
    writeMode: node.writeMode || 'agent',
    source: node.source || '',
    hits: Number.isFinite(node.hits) ? node.hits : 0,
    lastHit: node.lastHit || null,
    createdAt: node.createdAt || node.at || '',
    updatedAt: node.updatedAt || node.at || '',
  }
}

/**
 * 清洗关键词列表：去掉 type/layer 元数据词（含 L1 类型词与切词碎片）、停用词、
 * Markdown/标点碎片与空值，并去重。用于所有参与匹配/计数的关键词字段。
 */
export function usableKeywords(values) {
  const out = []
  const seen = new Set()
  for (const raw of Array.isArray(values) ? values : []) {
    if (typeof raw !== 'string') continue
    const token = cleanKeyword(raw)
    if (!token || seen.has(token)) continue
    seen.add(token)
    out.push(token)
  }
  return out
}

/**
 * 逐层关键词展平：L1 是类型元数据（如「记忆·经验」），一律不参与检索匹配；
 * L2/L3 经 cleanKeyword 清洗后去重，过滤层名/类型词/碎片。
 */
export function flatKeywords(keywordLayers) {
  if (!keywordLayers || typeof keywordLayers !== 'object') return []
  const layerKeywords = (layer) => (Array.isArray(keywordLayers[layer]?.keywords) ? keywordLayers[layer].keywords : [])
  return usableKeywords([...layerKeywords('L2'), ...layerKeywords('L3')])
}

/** 把 base + 节点变成检索文档。跳过已移除节点。 */
export function docsOfBases(bases, options = {}) {
  const hitCounts = options.hitCounts || new Map()
  const docs = []
  for (const base of bases || []) {
    for (const node of base.nodes || []) {
      if (!node || node.change === 'removed') continue
      const meta = nodeMeta(node, base)
      const hits = Math.max(meta.hits, hitCounts.get(`${base.id}:${node.id}`) || 0)
      docs.push({
        id: `${base.id}:${node.id}`,
        baseId: base.id,
        baseName: base.name || base.id,
        nodeId: node.id,
        title: String(node.title || ''),
        body: String(node.body || ''),
        change: node.change || null,
        at: node.at || '',
        ...meta,
        hits,
        keywordFlat: flatKeywords(meta.keywordLayers),
      })
    }
  }
  return docs
}

/** 是否命中关键词筛选：任一关键词在节点的 L1/L2/L3/标签/别名/标题里命中即可。 */
export function matchesKeyword(doc, keyword) {
  const needle = String(keyword || '').trim().toLowerCase()
  if (!needle) return true
  const fields = [
    ...(doc.keywordFlat || []),
    ...usableKeywords(doc.keywords),
    ...(doc.tags || []),
    ...(doc.aliases || []),
    doc.title,
  ]
  return fields.some((field) => String(field || '').toLowerCase().includes(needle))
}

/**
 * 是否命中过滤条件。filters 全部提供时是 AND 关系。
 *
 * rejected 语义：否证层（layer === 'rejected'）默认**不**进入检索/枚举结果与计数；
 * 只有显式传入 options.includeRejected === true（或 filters.includeRejected === true），
 * 或者 filters.layer === 'rejected'（明确只看否证层）时才纳入。
 */
export function matchesFilters(doc, filters = {}, options = {}) {
  const includeRejected = resolveIncludeRejected(filters, options)
  if (!includeRejected && doc.layer === 'rejected') return false
  if (filters.base && doc.baseId !== filters.base) return false
  if (filters.layer && doc.layer !== filters.layer) return false
  if (filters.type && doc.type !== filters.type) return false
  if (filters.state && doc.state !== filters.state) return false
  if (filters.inject && doc.inject !== filters.inject) return false
  if (filters.writeMode && doc.writeMode !== filters.writeMode) return false
  if (filters.tag) {
    const tag = String(filters.tag).toLowerCase()
    if (!(doc.tags || []).some((item) => String(item).toLowerCase() === tag)) return false
  }
  if (filters.keyword) {
    const words = Array.isArray(filters.keyword) ? filters.keyword : [filters.keyword]
    for (const word of words) if (!matchesKeyword(doc, word)) return false
  }
  return true
}

/** 是否显式纳入否证层（默认排除）。 */
function resolveIncludeRejected(filters = {}, options = {}) {
  return options.includeRejected === true
    || filters.includeRejected === true
    || filters.layer === 'rejected'
}

/**
 * 第一层：软加权词法预筛（只过滤不丢弃）。
 *
 * 先用 filters 过滤，再给每个过滤后的文档打词法分：标题/关键词/标签/别名命中加分，
 * 标题/正文的子串或 token 命中也可进入候选（不再以 score>0 作硬门，避免关键词被污染
 * 或缺失时把正文命中的节点漏掉）。候选仍按分数 + 热层排序并受 TIER1_CANDIDATE_LIMIT 上限约束。
 * 返回的 `matched` 表示是否有任一候选出现标题/关键词/标签/别名或 token/正文命中。
 */
export function tier1Prefilter(docs, query, filters = {}, options = {}) {
  const started = Date.now()
  const filtered = docs.filter((doc) => matchesFilters(doc, filters, options))
  const q = String(query || '').trim()
  let candidates = filtered
  let matched = false
  if (q) {
    const qTokens = tokenize(q)
    const qLower = q.toLowerCase()
    const scored = []
    for (const doc of filtered) {
      const title = String(doc.title || '').toLowerCase()
      const body = String(doc.body || '').toLowerCase()
      const kw = usableKeywords([
        ...(doc.keywords || []),
        ...(doc.keywordFlat || []),
      ]).join(' ').toLowerCase()
      const meta = [
        ...(doc.tags || []),
        ...(doc.aliases || []),
        doc.type,
        doc.layer,
      ].join(' ').toLowerCase()
      let score = 0
      let hit = false
      // 强信号：整段查询在标题/关键词/元数据字段里出现。
      if (title.includes(qLower)) { score += 8; hit = true }
      else if (kw.includes(qLower)) { score += 6; hit = true }
      else if (meta.includes(qLower)) { score += 4; hit = true }
      for (const token of qTokens) {
        if (token.length >= 2) {
          if (title.includes(token)) { score += 3; hit = true }
          else if (kw.includes(token)) { score += 2.5; hit = true }
          else if (meta.includes(token)) { score += 1.5; hit = true }
          else if (body.includes(token)) { score += 1.5; hit = true }
        } else {
          // 单字命中只给很低的权重，避免分散单字压过完整短语。
          if (title.includes(token)) { score += 1; hit = true }
          else if (body.includes(token)) { score += 0.25; hit = true }
        }
      }
      // 正文包含整段查询：即使标题/关键词不命中，也可凭正文进入候选（软预筛的关键）。
      if (body.includes(qLower)) { score += 4; hit = true }
      // 软预筛：不再以「标题/关键词」为硬门，只要标题/正文/关键词/标签/别名任一词法命中
      // （含正文子串与 token 命中）就进入候选；分数叠加极小的 hotness 仅作同分参考。
      if (hit && score > 0) {
        scored.push({ doc, score: score + hotness(doc) * 0.01 })
        matched = true
      }
    }
    // 若没有任何词法命中，候选为空，searchDocs 会回退到全量过滤集做 BM25（保持诚实兜底）。
    scored.sort((a, b) => b.score - a.score || String(a.doc.id).localeCompare(String(b.doc.id)))
    candidates = scored.slice(0, TIER1_CANDIDATE_LIMIT).map((entry) => entry.doc)
  } else {
    // 无关键词：按热层（近 7 天或 hits 高）排在前面，方便注入/浏览。
    candidates = [...filtered].sort((a, b) => hotness(b) - hotness(a))
  }
  return {
    candidates,
    scanned: docs.length,
    filtered: filtered.length,
    matched,
    ms: Date.now() - started,
  }
}

/** 热层分数：近 7 天 + 命中次数 + 状态权重。 */
export function hotness(doc, now = Date.now()) {
  const when = Date.parse(doc.updatedAt || doc.at || '')
  const recent = Number.isFinite(when) && (now - when) <= HOT_WINDOW_MS ? 1 : 0
  const hits = Math.min(5, doc.hits || 0)
  return recent * 2 + hits * 0.5 + (STATE_WEIGHT[doc.state] || 0.5)
}

/** 状态 × 时间 的加权系数。 */
export function rankWeight(doc, now = Date.now()) {
  const stateWeight = STATE_WEIGHT[doc.state] || 0.5
  const when = Date.parse(doc.updatedAt || doc.at || '')
  let recency = 1
  if (Number.isFinite(when)) {
    const days = Math.max(0, (now - when) / 86_400_000)
    recency = 1 + 0.15 * Math.exp(-days / 14)
  }
  const hits = 1 + Math.min(0.3, (doc.hits || 0) * 0.05)
  return stateWeight * recency * hits
}

/** 汇总计数（按层/类型/状态/关键词），供 UI 筛选与工具展示。 */
export function countsOf(docs) {
  const byLayer = {}
  const byType = {}
  const byState = {}
  const keywords = new Map()
  for (const doc of docs) {
    byLayer[doc.layer] = (byLayer[doc.layer] || 0) + 1
    byType[doc.type] = (byType[doc.type] || 0) + 1
    byState[doc.state] = (byState[doc.state] || 0) + 1
    for (const word of new Set(doc.keywordFlat || [])) {
      keywords.set(word, (keywords.get(word) || 0) + 1)
    }
  }
  const keywordList = [...keywords.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 60)
    .map(([word, count]) => ({ word, count }))
  return { byLayer, byType, byState, keywords: keywordList }
}

/**
 * 主检索入口。
 *
 * @param docs 全部可检索文档（见 docsOfBases）
 * @param query 查询文本
 * @param options { filters, limit, offset, tier, includeBody }
 * @returns 检索信封
 */
export function searchDocs(docs, query, options = {}) {
  const startedAll = Date.now()
  const rawFilters = options.filters || {}
  const filters = options.includeRejected === true ? { ...rawFilters, includeRejected: true } : rawFilters
  const filterOptions = { includeRejected: resolveIncludeRejected(filters, options) }
  const q = String(query || '').trim()
  const limit = Math.max(1, Math.min(MAX_LIMIT, Number(options.limit) || DEFAULT_LIMIT))
  const offset = Math.max(0, Number(options.offset) || 0)

  const tier1 = tier1Prefilter(docs, q, filters, filterOptions)
  const tier1Ms = tier1.ms

  let ranked = []
  let tier2Ms = 0
  const qTokens = tokenize(q)
  if (qTokens.length > 0) {
    const t2Start = Date.now()
    // 第二层在全量过滤结果上做 BM25，但只对候选集输出（保持快路径收益）。
    // 若第一层候选为空，说明查询词只在正文出现：回退到全量过滤集做 BM25（诚实，不误报没有）。
    const indexPool = tier1.candidates.length > 0
      ? tier1.candidates
      : docs.filter((doc) => matchesFilters(doc, filters, filterOptions))
    const index = new BM25Index(indexPool.map((doc) => ({
      id: doc.id,
      title: doc.title,
      keywords: usableKeywords(doc.keywords),
      keywordLayers: usableKeywords(doc.keywordFlat),
      tags: doc.tags,
      aliases: doc.aliases,
      body: doc.body,
    })))
    const hits = index.search(qTokens, { limit: indexPool.length })
    const byId = new Map(indexPool.map((doc) => [doc.id, doc]))
    const qLower = q.toLowerCase()
    // 查询整体作为短语出现（标题/关键词/正文）时权重明显高于只在单字/token 上命中。
    const phraseQuery = /[\u3400-\u9fff]/.test(q) && qLower.length >= 2
    ranked = hits.map((hit) => {
      const doc = byId.get(hit.id)
      const weight = rankWeight(doc)
      const title = (doc.title || '').toLowerCase()
      const kw = usableKeywords([
        ...(doc.keywords || []),
        ...(doc.keywordFlat || []),
      ]).join(' ').toLowerCase()
      const body = (doc.body || '').toLowerCase()
      let score = hit.score * weight
      let phrase = false
      if (title.includes(qLower)) { score *= 1.6; phrase = true }
      else if (kw.includes(qLower)) { score *= 1.25; phrase = true }
      if (body.includes(qLower)) { score *= phrase ? 1.1 : 1.3; phrase = true }
      // 分散单字匹配：查询的短语没有整体出现，且命中 token 全是单字时降权，降低单字噪声。
      const onlySingleChar = hit.matched.length > 0 && hit.matched.every((token) => token.length <= 1)
      if (phraseQuery && !phrase && onlySingleChar) score *= 0.6
      return { doc, bm25: hit.score, matched: hit.matched, score, weight }
    })
    // 去重与多样性：标题归一化相同或正文高度重叠的候选只保留最高分一条，避免前列反复同一节点簇。
    ranked = dedupeRanked(ranked)
    ranked.sort((a, b) => b.score - a.score || a.doc.id.localeCompare(b.doc.id))
    tier2Ms = Date.now() - t2Start
  } else {
    // 无关键词：按热层/状态/时间排序，作为可浏览列表。
    ranked = [...tier1.candidates].map((doc) => ({
      doc,
      bm25: 0,
      matched: [],
      score: hotness(doc),
      weight: rankWeight(doc),
    }))
    ranked = dedupeRanked(ranked)
    ranked.sort((a, b) => b.score - a.score || a.doc.id.localeCompare(b.doc.id))
  }

  const total = ranked.length
  const page = ranked.slice(offset, offset + limit)
  const items = page.map((entry) => summarizeDoc(entry.doc, entry, q, options))
  const completeness = total <= offset + limit
  const truncated = !completeness

  const counts = countsOf(docs.filter((doc) => matchesFilters(doc, { ...filters, keyword: undefined }, filterOptions)))

  const result = {
    ok: true,
    query: q,
    filters: sanitizeFilters(filters),
    tier1: {
      stage: '关键词/分层筛选 + 词法预筛',
      scanned: tier1.scanned,
      matched: tier1.filtered,
      candidates: tier1.candidates.length,
      matchedTitleOrKeyword: tier1.matched,
      ms: tier1Ms,
    },
    tier2: {
      stage: qTokens.length > 0 ? 'BM25 精排（K1=' + K1 + ', B=' + B + '）' : '热层/状态排序（无关键词）',
      scored: ranked.length,
      ms: tier2Ms,
    },
    total,
    returned: items.length,
    offset,
    limit,
    completeness,
    truncated,
    items,
    counts,
    // 诚实提示：truncated 时不能断言「没有更多」。
    note: truncated
      ? `仅返回前 ${offset + limit} / ${total} 条（completeness=false）；如需更多请调整筛选或增加 limit，不要据此断言「没有」`
      : (total === 0 && q ? '已扫描全部可检索节点，确实没有匹配；可换关键词、放宽 layer/type/state 筛选或先让用户上传文档' : undefined),
    timings: { totalMs: Date.now() - startedAll },
  }
  return result
}

/** 归一化一段文本用于去重比较：小写、去空白与标点。 */
function normalizeForDedup(text) {
  return String(text || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

/** 两段归一化正文的 bigram 重叠系数（Dice），用于判断近似重复文本。 */
function textSimilarity(a, b) {
  if (!a || !b) return 0
  if (a === b) return 1
  const shorter = a.length < b.length ? a : b
  const longer = a.length < b.length ? b : a
  if (shorter.length >= 20 && longer.includes(shorter)) return 1
  const bigrams = (s) => {
    const set = new Set()
    for (let i = 0; i + 1 < s.length; i += 1) set.add(s.slice(i, i + 2))
    return set
  }
  const setA = bigrams(a)
  const setB = bigrams(b)
  if (setA.size === 0 || setB.size === 0) return 0
  let shared = 0
  for (const gram of setA) if (setB.has(gram)) shared += 1
  return (2 * shared) / (setA.size + setB.size)
}

/**
 * 去重：先按分数降序扫描，保留每个标题簇/正文近似簇里的最高分一条。
 * 标题归一化相同或正文高度重叠（近似重复文本）视为同一簇。
 */
function dedupeRanked(ranked) {
  const sorted = [...ranked].sort((a, b) => b.score - a.score || String(a.doc.id).localeCompare(String(b.doc.id)))
  const kept = []
  for (const entry of sorted) {
    const title = normalizeForDedup(entry.doc.title)
    const body = normalizeForDedup(entry.doc.body)
    const duplicate = kept.some((other) => {
      const otherTitle = normalizeForDedup(other.doc.title)
      if (title && otherTitle && title === otherTitle) return true
      const otherBody = normalizeForDedup(other.doc.body)
      return textSimilarity(body, otherBody) >= 0.75
    })
    if (!duplicate) kept.push(entry)
  }
  return kept
}

/** 清洗过滤器，去掉空值。 */
function sanitizeFilters(filters) {
  const out = {}
  for (const key of ['base', 'layer', 'type', 'state', 'keyword', 'tag', 'inject', 'writeMode', 'includeRejected']) {
    if (filters[key] !== undefined && filters[key] !== null && filters[key] !== '') out[key] = filters[key]
  }
  return out
}

/** 单条结果摘要（Tier 2 输出）。 */
export function summarizeDoc(doc, ranking = {}, query = '', options = {}) {
  const snippet = excerptOf(doc.body || '', query || doc.title, options.excerptLength || 180)
  return {
    baseId: doc.baseId,
    baseName: doc.baseName,
    nodeId: doc.nodeId,
    id: doc.id,
    title: doc.title,
    type: doc.type,
    typeLabel: TYPE_LABELS[doc.type] || doc.type,
    layer: doc.layer,
    layerLabel: LAYER_LABELS[doc.layer] || doc.layer,
    state: doc.state,
    stateLabel: STATE_LABELS[doc.state] || doc.state,
    keywords: doc.keywords,
    keywordLayers: doc.keywordLayers,
    tags: doc.tags,
    inject: doc.inject,
    writeMode: doc.writeMode,
    source: doc.source,
    hits: doc.hits,
    updatedAt: doc.updatedAt,
    changed: doc.change || null,
    score: Math.round((ranking.score || 0) * 1000) / 1000,
    bm25: Math.round((ranking.bm25 || 0) * 1000) / 1000,
    weight: Math.round((ranking.weight || 1) * 1000) / 1000,
    matched: ranking.matched || [],
    snippet,
    ...(options.includeBody ? { body: doc.body } : {}),
  }
}

/** list 枚举：无关键词，按层/类型/状态/关键词/标签过滤。 */
export function listDocs(docs, options = {}) {
  const rawFilters = options.filters || {}
  const filters = options.includeRejected === true ? { ...rawFilters, includeRejected: true } : rawFilters
  const filterOptions = { includeRejected: resolveIncludeRejected(filters, options) }
  const filtered = docs.filter((doc) => matchesFilters(doc, filters, filterOptions))
  const sort = options.sort || 'updated'
  const sorted = [...filtered].sort((a, b) => {
    if (sort === 'title') return a.title.localeCompare(b.title)
    if (sort === 'hits') return (b.hits || 0) - (a.hits || 0)
    if (sort === 'created') return String(b.createdAt).localeCompare(String(a.createdAt))
    return String(b.updatedAt || b.at || '').localeCompare(String(a.updatedAt || a.at || ''))
  })
  const limit = Math.max(1, Math.min(200, Number(options.limit) || 50))
  const offset = Math.max(0, Number(options.offset) || 0)
  const page = sorted.slice(offset, offset + limit)
  return {
    ok: true,
    total: sorted.length,
    returned: page.length,
    offset,
    limit,
    completeness: sorted.length <= offset + limit,
    counts: countsOf(filtered),
    items: page.map((doc) => summarizeDoc(doc, { score: 0, bm25: 0, weight: 1 }, '', { excerptLength: 140 })),
  }
}
