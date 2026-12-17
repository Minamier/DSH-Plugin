/**
 * 写入管线：校验 → 判重（内容指纹幂等）→ 判冲突 → 落盘 → 事件流 → 索引失效。
 *
 * 这是 dsh-dev-knowledge 的「大脑」核心，继承灵枢被验证过的写入逻辑、避开其实测反模式
 * （见 `kb-probe/lingshu-brain-design.md` §3、§7、§8）：
 *
 * - 默认放行、标 `state=unverified`，不设写闸默认拒绝；
 * - 重复内容返回既有节点（`deduped=true`），不新增；
 * - 同层/同类型下「相反结论」判冲突 → `defer` 进待复核队列，不覆盖既有节点；
 * - 错误带可执行修复步骤；
 * - 每次写入都追加到 `events.jsonl` 哈希链（单一真值），节点字段是投影。
 */

import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { readJson, serialize, writeJson } from '../fsjson.js'
import { appendEvents, hashOfNode } from './events.js'
import { extractKeywords, tokenize } from './bm25.js'
import {
  buildKeywordLayers,
  LAYER_LABELS,
  normalizeInject,
  normalizeLayer,
  normalizeState,
  normalizeStringList,
  normalizeType,
  normalizeWriteMode,
  STATE_LABELS,
  TYPE_LABELS,
} from './taxonomy.js'

export const PENDING_FILE = 'pending.json'

/** 判断是否子代理/委派会话：子会话不写库，避免调研/RAG 污染知识库。 */
export function isSubagentExec(exec) {
  const header = exec?.agent?.session?.header || exec?.session?.header || {}
  const depth = header.delegationDepth ?? header.delegation_depth ?? 0
  return Number(depth) > 0
}

/** 内容指纹：标题 + 正文归一化后 sha256。 */
export function contentHashOf(title, body) {
  const normalize = (value) => String(value || '').replace(/\r\n/g, '\n').trim()
  return createHash('sha256').update(JSON.stringify([normalize(title), normalize(body)])).digest('hex')
}

/** 简单中文 token 化，用于冲突判断的重叠度。 */
function words(text) {
  const tokens = extractKeywords(text, { limit: 20 })
  return new Set(tokens.map((word) => word.toLowerCase()))
}

/** 近似重复阈值：正文 token 集合（中文单字+bigram，英文整词）的 Jaccard 相似度。 */
export const NEAR_DUPLICATE_JACCARD = 0.85
/** 过短的泛化标题（如「测试」「根」）不作为重复依据。 */
export const NEAR_DUPLICATE_MIN_TITLE = 4
/** 正文 token 数过少（如一句占位「正文。」）时不做正文相似判断，避免误伤短正文。 */
export const NEAR_DUPLICATE_MIN_BODY_TOKENS = 8

/** 标题归一化：去掉空白、标点与符号并小写，只比较文字本身。 */
export function normalizeTitle(title) {
  return String(title || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

/** 正文 token 集合（复用 bm25.tokenize：中文单字+相邻 bigram，英文/数字整词小写）。 */
function bodyTokenSet(text) {
  return new Set(tokenize(text || ''))
}

/** 两个正文 token 集合的 Jaccard 相似度；任一方为空视为 0（避免两个空正文被判相似）。 */
export function bodyJaccard(a, b) {
  const setA = bodyTokenSet(a)
  const setB = bodyTokenSet(b)
  if (!setA.size || !setB.size) return 0
  let shared = 0
  for (const token of setA) if (setB.has(token)) shared += 1
  const union = setA.size + setB.size - shared
  return union > 0 ? shared / union : 0
}

/**
 * 判断新节点是否近似重复既有节点：同库（调用方限定同一 base）、同 type、同 layer，
 * 标题归一化相等，或正文 token 集合 Jaccard >= NEAR_DUPLICATE_JACCARD。
 * 命中返回原因字符串（'title' | 'body'），否则 null。已标记 removed 的节点不参与比较。
 */
export function nearDuplicateOf(newNode, existing) {
  if (!existing || existing.change === 'removed') return null
  if ((existing.type || 'memory') !== (newNode.type || 'memory')) return null
  if ((existing.layer || 'project') !== (newNode.layer || 'project')) return null
  const newTitle = normalizeTitle(newNode.title)
  const existingTitle = normalizeTitle(existing.title)
  if (newTitle.length >= NEAR_DUPLICATE_MIN_TITLE && newTitle === existingTitle) return 'title'
  const setA = bodyTokenSet(newNode.body)
  const setB = bodyTokenSet(existing.body)
  if (setA.size < NEAR_DUPLICATE_MIN_BODY_TOKENS || setB.size < NEAR_DUPLICATE_MIN_BODY_TOKENS) return null
  let shared = 0
  for (const token of setA) if (setB.has(token)) shared += 1
  const union = setA.size + setB.size - shared
  if (union > 0 && shared / union >= NEAR_DUPLICATE_JACCARD) return 'body'
  return null
}

/** 冲突/结论判断用的词表。纯代码、不调 LLM。 */
const NEGATIONS = ['不要', '禁止', '不能', '不得', '避免', '不要用', '勿用', 'never', 'do not', "don't", 'avoid', 'forbidden']
const AFFIRMATIONS = ['可以', '应该', '必须', '推荐', '建议', '优先', 'always', 'must', 'should', 'prefer', 'use ']
const CONFLICT_PAIRS = [
  [['不要', '禁止', '不能', '不得', '避免', '勿用', 'never', "don't", 'avoid'], ['应该', '必须', '推荐', '建议', '优先', 'always', 'must', 'should']],
  [['同步', 'sync'], ['异步', 'async']],
  [['开启', '启用', 'enable'], ['关闭', '禁用', 'disable']],
  [['删除', 'remove', 'delete'], ['保留', 'keep', 'preserve']],
  [['png'], ['jpeg', 'jpg']],
]

function hitsOf(text, list) {
  const lower = text.toLowerCase()
  return list.some((word) => lower.includes(word))
}

/** 判断新内容是否与既有节点冲突：同类型同层、关键词重叠高、出现相反断言。 */
export function conflictWith(newNode, existing) {
  if (!existing || existing.change === 'removed') return false
  if ((existing.type || 'memory') !== (newNode.type || 'memory')) return false
  if ((existing.layer || 'project') !== (newNode.layer || 'project')) return false
  const a = String(newNode.title || '') + '\n' + String(newNode.body || '')
  const b = String(existing.title || '') + '\n' + String(existing.body || '')
  const setA = words(a)
  const setB = words(b)
  if (!setA.size || !setB.size) return false
  let shared = 0
  for (const word of setA) if (setB.has(word)) shared += 1
  const overlap = shared / Math.min(setA.size, setB.size)
  if (overlap < 0.35) return false
  for (const [left, right] of CONFLICT_PAIRS) {
    const aLeft = hitsOf(a, left)
    const bRight = hitsOf(b, right)
    const aRight = hitsOf(a, right)
    const bLeft = hitsOf(b, left)
    if ((aLeft && bRight && !aRight && !bLeft) || (aRight && bLeft && !aLeft && !bRight)) return true
  }
  return false
}

/**
 * 在一个 base 里找与新内容冲突的既有节点（同层同类型、相反断言），排除自身。
 * 纯代码判据，不调 LLM；供写入管线做 DEFER 判断。
 */
export function findConflict(base, meta, title, body, excludeId = '') {
  const probe = { type: meta?.type || 'memory', layer: meta?.layer || 'project', title: title || '', body: body || '' }
  for (const entry of base?.nodes || []) {
    if (!entry || entry.change === 'removed') continue
    if (excludeId && entry.id === excludeId) continue
    if (conflictWith(probe, entry)) return entry
  }
  return null
}

/** 待复核队列文件路径。 */
export function pendingPath(cwd) {
  return join(cwd, '.dsh-dev-knowledge', PENDING_FILE)
}

/** 待复核队列：`<cwd>/.dsh-dev-knowledge/pending.json`。 */
export async function readPending(cwd) {
  const raw = await readJson(pendingPath(cwd))
  return Array.isArray(raw?.items) ? raw.items : []
}

/** 底层写盘：不自己加 serialize，供已持有 pending.json 事务的调用方使用。 */
async function writePendingFile(cwd, items) {
  // 原子写：临时文件 + rename，避免并发/中断留下半截 pending.json。
  await writeJson(pendingPath(cwd), { version: 1, items })
}

export async function writePending(cwd, items) {
  return serialize(pendingPath(cwd), () => writePendingFile(cwd, items))
}

/** 给写入错误加可执行修复步骤。 */
export function withFixSteps(error, steps) {
  const message = [error?.message || String(error), '修复步骤：', ...steps.map((step, index) => `${index + 1}. ${step}`)].join('\n')
  const wrapped = new Error(message)
  wrapped.cause = error
  return wrapped
}

/**
 * 从写入参数推导节点元数据。保留旧节点已有值，新值覆盖。
 *
 * @returns 规范化后的字段对象（type/layer/state/keywords/keywordLayers/关键词）
 */
export function buildNodeMeta(args, { existing = null, source = '', sourcePath = '', writeMode = 'agent', title = '', body = '' } = {}) {
  const type = normalizeType(args?.type ?? existing?.type, title, body)
  const layer = normalizeLayer(args?.layer ?? existing?.layer, title, body)
  const state = normalizeState(args?.state ?? existing?.state, existing?.state || 'unverified')
  const tags = normalizeStringList(args?.tags ?? existing?.tags, 12)
  const aliases = normalizeStringList(args?.aliases ?? existing?.aliases, 12)
  const inject = normalizeInject(args?.inject ?? existing?.inject)
  const mode = normalizeWriteMode(args?.writeMode ?? existing?.writeMode, normalizeWriteMode(writeMode, 'agent'))
  const built = buildKeywordLayers({
    type,
    layer,
    state,
    tags,
    aliases,
    title,
    body,
    source: source || existing?.source || '',
    path: sourcePath || existing?.sourcePath || '',
  }, extractKeywords)
  const keywords = normalizeStringList(args?.keywords ?? existing?.keywords, 16)
  const keywordLayers = args?.keywordLayers && typeof args.keywordLayers === 'object' ? args.keywordLayers : built.layers
  return {
    type,
    layer,
    state,
    tags,
    aliases,
    keywords,
    keywordLayers,
    inject,
    writeMode: mode,
    source,
    sourcePath,
    contentHash: contentHashOf(title, body),
  }
}

/**
 * 写入一个节点到 base（含去重/冲突/待复核/事件流）。
 *
 * @param options { base, baseId, args, existing, created, title, body, by, exec, source, sourcePath, writeMode, precheck }
 * @returns { action: 'added'|'updated'|'deduped'|'deferred'|'near-duplicate', node, base, pending?, similar? }
 */
export async function commitNode(cwd, options) {
  const {
    base,
    args = {},
    existing = null,
    title = '',
    body = '',
    by = '',
    exec = null,
    source = '',
    sourcePath = '',
    writeMode = 'agent',
    changed = {},
    conflictCheck = null,
  } = options
  const target = options.node || null

  // ① 校验：标题/正文长度、类型/层取值。
  if (!existing && (typeof title !== 'string' || !title.trim())) {
    throw withFixSteps(new Error('新节点需要一个标题（title）'), ['调用时传入 title', '如果是在更新已有节点，请传入 node id'])
  }
  if (body && body.length > 200000) {
    throw withFixSteps(new Error('正文超过 200000 字符，过大'), ['拆成多个节点并互相 link', '或把大文档作为附件上传后引用'])
  }
  if (Array.isArray(args.keywords) && args.keywords.some((word) => String(word).length > 60)) {
    throw withFixSteps(new Error('关键词过长（单个超过 60 字符）'), ['关键词应是短的领域/主题词，不要整句粘贴'])
  }

  const meta = buildNodeMeta(args, {
    existing,
    source,
    sourcePath,
    writeMode,
    title,
    body,
  })

  // ② 判重：content_hash 相同直接返回既有节点（幂等）。
  // 写入方通常已先把节点 upsert 进 base（以便复用 store 的校验与历史），所以这里必须排除本次目标节点自身。
  if (!existing) {
    const clash = (base.nodes || []).find((entry) => entry.change !== 'removed'
      && entry.id !== target?.id
      && (entry.contentHash || contentHashOf(entry.title, entry.body)) === meta.contentHash)
    if (clash) {
      // 本次新建但内容重复：从内存里撤回，调用方不会保存它。
      if (options.created === true && target) base.nodes = base.nodes.filter((entry) => entry !== target)
      return { action: 'deduped', node: clash, base, message: `内容与已有节点 ${clash.id} 完全一致，未新增（deduped=true）` }
    }
  }

  // ②b 近似重复：同库、同 type、同 layer 下，标题归一化相同或正文 token 集合 Jaccard 高度重叠。
  // 仅对新节点生效；命中时不落盘，返回既有节点与候选 id，需显式 onDuplicate/onConflict: 'override' 才写入。
  if (!existing && args.onDuplicate !== 'override' && args.onConflict !== 'override') {
    const matches = []
    for (const entry of base.nodes || []) {
      if (entry === target) continue
      const reason = nearDuplicateOf({ type: meta.type, layer: meta.layer, title, body }, entry)
      if (reason) matches.push({ entry, reason })
    }
    if (matches.length > 0) {
      // 本次新建但近似重复：从内存里撤回（与精确判重一致，调用方即使执行 saveBase 也不会把新节点落盘）。
      if (options.created === true && target) base.nodes = base.nodes.filter((entry) => entry !== target)
      const first = matches[0].entry
      const ids = matches.map((match) => match.entry.id)
      return {
        action: 'near-duplicate',
        node: first,
        similar: ids,
        matches: matches.map((match) => ({ id: match.entry.id, title: match.entry.title, reason: match.reason })),
        reason: matches[0].reason,
        base,
        message: `疑似重复：与已有节点 ${ids.join('、')} 标题或正文高度相似，未写入。请先 devkb_read 查看 ${first.id}，补充该节点；确认要新建时带 onDuplicate:"override"（或 onConflict:"override"）重写。`,
      }
    }
  }

  // ③ 判冲突：同层同类型、相反断言 → DEFER 入待复核，不覆盖既有节点。
  // 只有调用方显式声明 onConflict === 'override'（人工已确认旧结论作废）才跳过。
  if (typeof conflictCheck === 'function' && args.onConflict !== 'override') {
    const clash = conflictCheck(meta, title, body)
    if (clash) {
      // pending 的读—改—写整体放进同一 pending 文件的串行队列，避免并发 DEFER 丢项；
      // 事务内只调用底层 writePendingFile，不再调用 writePending（否则同 key 嵌套死锁）。
      // 同时 base 文件事务与 pending 事务嵌套：两者都是按路径排队，所有写入方顺序一致（base → pending）。
      const item = await serialize(pendingPath(cwd), async () => {
        const pending = await readPending(cwd)
        const entry = {
          id: 'p' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6),
          at: new Date().toISOString(),
          candidate: {
            node: target || undefined,
            title,
            body,
            ...meta,
            by,
          },
          conflictsWith: clash.id,
          reason: '同层同类型下出现相反结论，已暂缓，需复核',
        }
        pending.push(entry)
        await writePendingFile(cwd, pending)
        return entry
      })
      if (options.created === true && target) base.nodes = base.nodes.filter((entry) => entry !== target)
      const result = { action: 'deferred', node: clash, base, pending: item, message: `检测到与节点 ${clash.id} 可能冲突，已进入待复核队列（未写入既有节点）` }
      return result
    }
  }

  // ④ 落盘：复用 store 的 upsertNode 逻辑（由调用方传入 upsert 结果或在调用前完成）。这里只负责元数据与事件。
  const node = options.upsertedNode || existing
  if (!node) throw new Error('internal: commitNode 需要 upsertedNode 或 existing')
  Object.assign(node, {
    type: meta.type,
    layer: meta.layer,
    state: meta.state,
    tags: meta.tags,
    aliases: meta.aliases,
    keywords: meta.keywords,
    keywordLayers: meta.keywordLayers,
    inject: meta.inject,
    writeMode: meta.writeMode,
    source: meta.source || node.source || '',
    sourcePath: meta.sourcePath || node.sourcePath || '',
    contentHash: meta.contentHash,
    updatedAt: new Date().toISOString(),
  })
  if (!node.createdAt) node.createdAt = node.at || new Date().toISOString()

  // ⑤ 事件流追加（哈希链）。
  const baseId = options.baseId || base.id
  const events = []
  const eventBase = { baseId, node: node.id, actor: by || 'agent', ...(exec?.agent?.session?.header?.id ? { session: exec.agent.session.header.id } : {}) }
  if (changed.link !== undefined) events.push({ ...eventBase, type: 'link', payload: changed.link })
  if (changed.state && changed.state.from !== changed.state.to) {
    events.push({ ...eventBase, type: 'state', payload: changed.state })
  }
  if (changed.verify) events.push({ ...eventBase, type: 'verify', payload: changed.verify })
  events.push({
    ...eventBase,
    type: 'write',
    payload: {
      title: node.title,
      contentHash: meta.contentHash,
      layer: meta.layer,
      type: meta.type,
      state: meta.state,
      keywords: meta.keywords,
      nodeHash: hashOfNode(node),
      ...(options.created === false ? { previous: options.previousHash || null } : {}),
    },
  })
  // 事件流在数据目录里（`<cwd>/.dsh-dev-knowledge/events.jsonl`），不是工作区根目录。
  await appendEvents(join(cwd, '.dsh-dev-knowledge'), events)

  return { action: options.created === false ? 'updated' : 'added', node, base, meta }
}

/** 人类可读的状态/类型/层摘要，工具返回时用。 */
export function metaSummary(node) {
  const type = node.type || 'memory'
  const layer = node.layer || 'project'
  const state = node.state || 'unverified'
  const words = (node.keywords || []).slice(0, 8).join('、')
  return `${TYPE_LABELS[type] || type} · ${LAYER_LABELS[layer] || layer} · ${STATE_LABELS[state] || state}`
    + (words ? ` · 关键词：${words}` : '')
}
