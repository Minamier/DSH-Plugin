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
import { appendEvents, hashOfNode } from './events.js'
import { extractKeywords } from './bm25.js'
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

/** 待复核队列：`<cwd>/.dsh-dev-knowledge/pending.json`。 */
export async function readPending(cwd) {
  const { readFile } = await import('node:fs/promises')
  try {
    const raw = JSON.parse(await readFile(join(cwd, '.dsh-dev-knowledge', PENDING_FILE), 'utf8'))
    return Array.isArray(raw?.items) ? raw.items : []
  } catch {
    return []
  }
}

export async function writePending(cwd, items) {
  const { mkdir, writeFile } = await import('node:fs/promises')
  await mkdir(join(cwd, '.dsh-dev-knowledge'), { recursive: true })
  await writeFile(join(cwd, '.dsh-dev-knowledge', PENDING_FILE), JSON.stringify({ version: 1, items }, null, 2) + '\n', 'utf8')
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
  const finalKeywords = keywords.length
    ? keywords
    : [...new Set([...(keywordLayers.L1?.keywords || []), ...(keywordLayers.L2?.keywords || []), ...(keywordLayers.L3?.keywords || [])])]
  return {
    type,
    layer,
    state,
    tags,
    aliases,
    keywords: finalKeywords,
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
 * @returns { action: 'added'|'updated'|'deduped'|'deferred', node, base, pending? }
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

  // ③ 判冲突：同层同类型、相反断言 → DEFER 入待复核，不覆盖既有节点。
  // 只有调用方显式声明 onConflict === 'override'（人工已确认旧结论作废）才跳过。
  if (typeof conflictCheck === 'function' && args.onConflict !== 'override') {
    const clash = conflictCheck(meta, title, body)
    if (clash) {
      const pending = await readPending(cwd)
      const item = {
        id: 'p' + Date.now().toString(36),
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
      pending.push(item)
      await writePending(cwd, pending)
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
