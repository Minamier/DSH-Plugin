/**
 * 本地 BM25 检索内核（纯 Node，无第三方依赖）。
 *
 * 设计参考 `kb-probe/lingshu-brain-design.md` §6：
 * - 中文连续段产出「单字 + 相邻 bigram」；英文/数字整词并小写。
 * - BM25 参数 K1 = 1.2，B = 0.75。
 * - 不依赖外部模型或向量库；查询与文档共用同一 tokenizer。
 *
 * 一旦被 Node 模块或浏览器复用，会保留所有排序/深度的字段，便于后续接 RRF。
 */
import { LAYER_LABELS, LAYERS, TYPE_LABELS, TYPES } from './taxonomy.js'

/** BM25 词频饱和参数。 */
export const K1 = 1.2
/** BM25 文档长度归一化参数。 */
export const B = 0.75

/** 规范化一段文本：小写、折叠空白。 */
function normalize(text) {
  return String(text == null ? '' : text).toLowerCase().replace(/\s+/g, ' ').trim()
}

/** 是否 CJK 字符（用于决定产单字 + bigram）。 */
function isCJK(code) {
  return (code >= 0x3400 && code <= 0x4dbf)
    || (code >= 0x4e00 && code <= 0x9fff)
    || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0x3040 && code <= 0x30ff)
    || (code >= 0xac00 && code <= 0xd7af)
}

/**
 * 切词：中文段 → 单字 + 相邻 bigram；英文/数字词整词。
 * 返回可能含重复的 token 数组，调用方自行计频。
 */
export function tokenize(text) {
  const out = []
  const s = normalize(text)
  if (!s) return out
  let index = 0
  while (index < s.length) {
    const code = s.codePointAt(index)
    if (isCJK(code)) {
      // 连续的 CJK 段：产出单字与相邻 bigram。
      let end = index
      while (end < s.length && isCJK(s.codePointAt(end))) end += 1
      const segment = s.slice(index, end)
      for (let i = 0; i < segment.length; i += 1) out.push(segment[i])
      for (let i = 0; i + 1 < segment.length; i += 1) out.push(segment.slice(i, i + 2))
      index = end
      continue
    }
    if (/\s/.test(s[index])) { index += 1; continue }
    // 英文/数字连续段：直到遇到空白或 CJK。
    let end = index
    while (end < s.length && !/\s/.test(s[end]) && !isCJK(s.codePointAt(end))) end += 1
    const word = s.slice(index, end)
    if (word) out.push(word)
    index = end
  }
  return out
}

/** 统计 token 频率。 */
export function termFreq(tokens) {
  const freq = new Map()
  for (const token of tokens) freq.set(token, (freq.get(token) || 0) + 1)
  return freq
}

/** 文档字段权重：标题/关键词比正文更能代表主题。 */
export const FIELD_WEIGHTS = {
  title: 3,
  keywords: 3,
  // 逐层关键词展平后的列表（search.js 传 `keywordLayers: doc.keywordFlat`）；权重低于 keywords 避免重复计分过高。
  keywordLayers: 2,
  tags: 2,
  aliases: 2,
  body: 1,
}

/** 关键词类字段：写入索引前先清洗，避免 type/layer 元数据词、Markdown/标点碎片参与匹配。 */
const KEYWORD_FIELDS = new Set(['keywords', 'keywordLayers'])

/** 收集一份文档的全部 token（带权重）。 */
export function documentTokens(doc) {
  const tokens = []
  for (const field of Object.keys(FIELD_WEIGHTS)) {
    const weight = FIELD_WEIGHTS[field]
    const value = doc ? doc[field] : ''
    if (Array.isArray(value)) {
      const items = KEYWORD_FIELDS.has(field)
        ? value.map((item) => (typeof item === 'string' ? cleanKeyword(item) : '')).filter(Boolean)
        : value
      for (const item of items) {
        for (let i = 0; i < weight; i += 1) tokens.push(...tokenize(item))
      }
    } else if (typeof value === 'string' && value) {
      const base = tokenize(value)
      for (let i = 0; i < weight; i += 1) tokens.push(...base)
    }
  }
  return tokens
}

/**
 * 从一组文本中提取高频中文词（用于逐层关键词的自动生成）。
 * 做法：标题/关键词切词后取长度 >= 2 的中文 token（优先 bigram）以及英文/数字词，
 * 去掉停用词、type/layer 固定元数据词与 Markdown/标点碎片，按频次与首次出现顺序取前 n 个。
 */
const STOPWORDS = new Set([
  '什么', '怎么', '时候', '可以', '需要', '使用', '一个', '这个', '那个', '我们', '你们', '他们',
  '以及', '或者', '如果', '因为', '所以', '但是', '而且', '进行', '通过', '关于', '对于', '没有',
  '不是', '就是', '还是', '已经', '正在',
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'are', 'was', 'were', 'be', 'been', 'to', 'of',
  'in', 'on', 'a', 'an', 'is', 'as', 'by', 'or', 'at', 'it', 'its', 'if', 'not', 'but', 'than', 'then',
  'there', 'their', 'they', 'you', 'your', 'we', 'our', 'can', 'will', 'must', 'should', 'could', 'may',
  'might', 'do', 'does', 'did', 'have', 'has', 'had', 'into', 'over', 'under', 'about', 'after', 'before',
  'between', 'through', 'during', 'without', 'within', 'also', 'more', 'most', 'some', 'any', 'all',
  'each', 'every', 'no', 'yes',
])

/**
 * type/layer 的固定元数据词：中英文名称本身，以及它们的切词碎片
 * （例如「规则·规范」→「规则」「规范」，「项目层」→「项目」「目层」）。
 * 这些词已经由 type/layer 字段表达，不应再进关键词。
 */
const METADATA_WORDS = (() => {
  const out = new Set()
  const add = (value) => {
    const text = normalize(value)
    if (!text) return
    out.add(text)
    for (const token of tokenize(text)) out.add(token)
  }
  for (const value of [...TYPES, ...LAYERS, ...Object.values(TYPE_LABELS), ...Object.values(LAYER_LABELS)]) add(value)
  return out
})()

/** 去掉首尾标点/符号（Markdown 标记、句读、列表符等）。 */
const EDGE_PUNCT = /^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu
/** 清洗后的关键词只允许字母、数字、CJK、下划线与少量代码/路径连接符。 */
const KEYWORD_BODY = /^[\p{L}\p{N}][\p{L}\p{N} _\-./+]*$/u

/** 是否是 type/layer 固定元数据词（含切词碎片，如「记忆」「规范」「项目层」）。 */
export function isMetadataKeyword(raw) {
  const token = normalize(raw).replace(EDGE_PUNCT, '')
  return Boolean(token) && METADATA_WORDS.has(token)
}

/** 清洗单个候选关键词；不合格返回空串（纯标点、Markdown 碎片、单字、停用词、元数据词）。 */
export function cleanKeyword(raw) {
  const token = normalize(raw).replace(EDGE_PUNCT, '')
  if (!token || token.length < 2) return ''
  if (!KEYWORD_BODY.test(token)) return ''
  if (STOPWORDS.has(token)) return ''
  if (METADATA_WORDS.has(token)) return ''
  return token
}

export function extractKeywords(text, options = {}) {
  const { limit = 8, extra = [] } = options
  const freq = new Map()
  const seenOrder = []
  const bump = (token) => {
    if (!token) return
    if (!freq.has(token)) { freq.set(token, 0); seenOrder.push(token) }
    freq.set(token, freq.get(token) + 1)
  }
  for (const raw of tokenize(text)) {
    const token = cleanKeyword(raw)
    if (token) bump(token)
  }
  for (const item of extra) {
    const token = cleanKeyword(item)
    if (token) bump(token)
  }
  seenOrder.sort((a, b) => (freq.get(b) - freq.get(a)) || (seenOrder.indexOf(a) - seenOrder.indexOf(b)))
  return seenOrder.slice(0, limit)
}

/** 构建一个内存 BM25 索引。 */
export class BM25Index {
  constructor(docs = []) {
    this.docs = new Map()
    this.docFreq = new Map()
    this.totalLength = 0
    this.docCount = 0
    this.avgLength = 0
    this.postings = new Map() // token -> Map(docId -> tf)
    for (const doc of docs) this.add(doc)
  }

  add(doc) {
    if (!doc || !doc.id) throw new Error('BM25Index.add needs a document with an id')
    this.remove(doc.id)
    const tokens = documentTokens(doc)
    const tf = termFreq(tokens)
    this.docs.set(doc.id, { length: tokens.length, tf })
    this.totalLength += tokens.length
    this.docCount = this.docs.size
    this.avgLength = this.docCount > 0 ? this.totalLength / this.docCount : 0
    for (const [token, count] of tf) {
      if (!this.postings.has(token)) this.postings.set(token, new Map())
      this.postings.get(token).set(doc.id, count)
    }
    for (const token of tf.keys()) {
      this.docFreq.set(token, (this.docFreq.get(token) || 0) + 1)
    }
  }

  remove(id) {
    const existing = this.docs.get(id)
    if (!existing) return
    this.totalLength -= existing.length
    for (const token of existing.tf.keys()) {
      const posting = this.postings.get(token)
      if (posting) {
        posting.delete(id)
        if (posting.size === 0) this.postings.delete(token)
      }
      const next = (this.docFreq.get(token) || 0) - 1
      if (next <= 0) this.docFreq.delete(token)
      else this.docFreq.set(token, next)
    }
    this.docs.delete(id)
    this.docCount = this.docs.size
    this.avgLength = this.docCount > 0 ? this.totalLength / this.docCount : 0
  }

  /** 单文档某个 token 的 BM25 得分。 */
  idf(token) {
    const df = this.docFreq.get(token) || 0
    if (df === 0) return 0
    // Lucene 风格平滑，避免负 IDF。
    return Math.log(1 + (this.docCount - df + 0.5) / (df + 0.5))
  }

  /** 文档在某批查询 token 上的得分；返回 { score, matched }。 */
  scoreDoc(id, queryTokens) {
    const entry = this.docs.get(id)
    if (!entry) return { score: 0, matched: [] }
    let score = 0
    const matched = []
    const seen = new Set()
    for (const token of queryTokens) {
      if (seen.has(token)) continue
      seen.add(token)
      const f = entry.tf.get(token) || 0
      if (f === 0) continue
      const idf = this.idf(token)
      const denom = f + K1 * (1 - B + B * (entry.length / (this.avgLength || 1)))
      score += idf * ((f * (K1 + 1)) / denom)
      matched.push(token)
    }
    return { score, matched }
  }

  /**
   * 搜索：返回按分数降序的 { id, score, matched }。
   * @param query 文本或 token 数组
   * @param options { limit, candidateIds? }
   */
  search(query, options = {}) {
    const queryTokens = Array.isArray(query) ? query : tokenize(query)
    if (queryTokens.length === 0) return []
    const candidates = options.candidateIds
      ? new Set(options.candidateIds)
      : null
    const scored = []
    for (const id of this.docs.keys()) {
      if (candidates && !candidates.has(id)) continue
      const entry = this.docs.get(id)
      // 先用 postings 过滤出至少命中一个 token 的文档，避免全量扫描的常数。
      let hit = false
      for (const token of queryTokens) {
        if (this.postings.get(token)?.has(id)) { hit = true; break }
      }
      if (!hit) continue
      const { score, matched } = this.scoreDoc(id, queryTokens)
      if (score > 0) scored.push({ id, score, matched, length: entry.length })
    }
    scored.sort((a, b) => b.score - a.score || String(a.id).localeCompare(String(b.id)))
    return typeof options.limit === 'number' ? scored.slice(0, options.limit) : scored
  }
}

/**
 * 生成一段查询的摘要片段（Tier-2 展示用）：围绕第一个命中 token 取窗口。
 */
export function excerptOf(text, query, maxLength = 160) {
  const raw = String(text == null ? '' : text).replace(/\r\n/g, '\n').trim()
  if (!raw) return ''
  if (raw.length <= maxLength) return raw
  const queryTokens = Array.isArray(query) ? query : tokenize(query)
  const lowered = raw.toLowerCase()
  let bestAt = -1
  for (const token of queryTokens) {
    if (!token) continue
    const at = lowered.indexOf(token.toLowerCase())
    if (at >= 0 && (bestAt === -1 || at < bestAt)) bestAt = at
  }
  let start = bestAt > maxLength / 3 ? bestAt - Math.floor(maxLength / 3) : 0
  if (start + maxLength > raw.length) start = Math.max(0, raw.length - maxLength)
  const slice = raw.slice(start, start + maxLength)
  const prefix = start > 0 ? '…' : ''
  const suffix = start + maxLength < raw.length ? '…' : ''
  return (prefix + slice + suffix).replace(/\s+/g, ' ').trim()
}
