/**
 * 大脑服务层：把写入管线、文档入库、两级检索、验证态复核与事件校验收成一组高层入口。
 *
 * 工具（lib/tools.js）与面板路由（lib/routes.js）都只调这里，不各自拼 store/brain 细节，
 * 这样「去重、冲突 DEFER、事件流、索引失效」只有一套实现。
 */

import { join } from 'node:path'
import {
  DIRNAME,
  assertId,
  loadBase,
  pathFor,
  upsertNode,
  writeBaseFile,
  createCategory as createCategoryInBase,
} from '../store.js'
import { serialize } from '../fsjson.js'
import {
  basesInOrder,
  readDiary,
  diaryBaseFor,
  isDiaryBase,
  readSelection,
} from '../state.js'
import { invalidate } from '../outline.js'
import {
  commitNode,
  contentHashOf,
  findConflict,
  isSubagentExec,
  readPending,
} from './write.js'
import {
  extractDocument,
  saveDocumentBytes,
  titleFromFileName,
} from './ingest.js'
import { docsOfBases, searchDocs, listDocs } from './search.js'
import { appendEvents, hashOfNode, readEvents, verifyEvents } from './events.js'

/** 数据目录（workspace/.dsh-dev-knowledge）。 */
function dataDir(cwd) {
  return join(cwd, DIRNAME)
}

/**
 * 收集本次可检索的文档。
 *
 * @param options { sessionId?, onlyEnabled?, hideOtherDiaries?, includeRejected?, filters? }
 * - 工具侧：onlyEnabled=true，模型看不到被关掉的库；
 * - 面板侧：hideOtherDiaries=true，列出全部可见库（含被关掉的，用户仍可浏览/搜索）。
 * - rejected 语义：否证层节点默认排除；只有显式 includeRejected === true 或
 *   filters.layer === 'rejected'（明确只看否证层）时才纳入。
 */
export async function gatherDocs(cwd, options = {}) {
  const all = await basesInOrder(cwd)
  const sessionId = options.sessionId
  let bases = all
  // 别人会话的日记对本会话不存在（与大纲/面板/devkb_read 同一规则）；自己的日记（如果开着）可见。
  if (sessionId) {
    const ownDiary = (await readDiary(cwd, sessionId)) ? diaryBaseFor(sessionId) : null
    bases = bases.filter((base) => !isDiaryBase(base.id) || base.id === ownDiary)
  }
  if (options.onlyEnabled) {
    const selection = await readSelection(cwd, sessionId)
    if (selection !== null) bases = bases.filter((base) => selection.has(base.id))
  }
  const includeRejected = options.includeRejected === true || options.filters?.layer === 'rejected'
  const docs = docsOfBases(bases).filter((doc) => includeRejected || doc.layer !== 'rejected')
  return { bases, docs }
}

/** 两级检索（Tier1 关键词/筛选预筛 → Tier2 BM25 精排）。 */
export async function searchKnowledge(cwd, query, options = {}) {
  const { bases, docs } = await gatherDocs(cwd, {
    sessionId: options.sessionId,
    onlyEnabled: options.onlyEnabled,
    hideOtherDiaries: options.hideOtherDiaries,
    includeRejected: options.includeRejected === true,
    filters: options.filters || {},
  })
  const result = searchDocs(docs, query, {
    filters: options.filters || {},
    limit: options.limit,
    offset: options.offset,
    includeBody: options.includeBody,
    includeRejected: options.includeRejected === true,
  })
  return { ...result, searchedBases: bases.map((base) => base.id) }
}

/** 无关键词枚举（list 是一等操作）。 */
export async function listKnowledge(cwd, options = {}) {
  const { bases, docs } = await gatherDocs(cwd, {
    sessionId: options.sessionId,
    onlyEnabled: options.onlyEnabled,
    hideOtherDiaries: options.hideOtherDiaries,
    includeRejected: options.includeRejected === true,
    filters: options.filters || {},
  })
  const result = listDocs(docs, options)
  return { ...result, searchedBases: bases.map((base) => base.id) }
}

/**
 * 写入一个节点：upsert（保留 store 的校验/历史）→ commitNode（判重/冲突/元数据/事件）→ 落盘。
 *
 * @returns commitNode 的结果：{ action: 'added'|'updated'|'deduped'|'deferred', node, base, meta, pending? }
 */
export async function saveNode(cwd, options = {}) {
  if (isSubagentExec(options.exec)) {
    throw new Error('子代理/委派会话不写知识库；请由主会话合并结论后再写，避免调研/RAG 污染')
  }
  const baseId = assertId(String(options.baseId ?? options.base ?? '').trim(), 'base id')
  const path = pathFor(cwd, baseId)
  // 整个 loadBase → upsertNode → commitNode → 落盘 事务按 base 文件路径串行：
  // 并发写入各自排队，后一个读到的是前一个落盘后的快照，不会再丢节点。
  return serialize(path, async () => {
    const { base } = await loadBase(cwd, baseId)
    const nodeId = typeof options.node === 'string' && options.node.trim() ? options.node.trim() : undefined
    const before = nodeId ? base.nodes.find((entry) => entry.id === nodeId) : null
    if (nodeId && !before) throw new Error(`node "${nodeId}" is not in this base`)
    // upsertNode 会原地改原节点；先留一份旧值给 buildNodeMeta / 判重 / 冲突判断用。
    const existing = before ? { ...before } : null
    const upserted = upsertNode(base, {
      node: nodeId,
      title: options.title,
      body: options.body,
      parent: options.parent,
      reviewed: options.reviewed,
      by: options.by,
      kind: options.kind,
      autoParent: options.autoParent,
    })
    const eventBy = options.eventBy !== undefined
      ? options.eventBy
      : (options.by === null || options.by === undefined ? 'user' : options.by)
    const result = await commitNode(cwd, {
      base,
      baseId: base.id,
      node: upserted.node,
      upsertedNode: upserted.node,
      existing,
      created: upserted.created,
      args: options.args || {},
      title: upserted.node.title,
      body: upserted.node.body,
      by: eventBy,
      exec: options.exec || null,
      source: options.source || existing?.source || '',
      sourcePath: options.sourcePath || existing?.sourcePath || '',
      writeMode: options.writeMode || 'agent',
      conflictCheck: (meta, title, body) => findConflict(base, meta, title, body, upserted.node.id),
      previousHash: existing ? (existing.contentHash || contentHashOf(existing.title, existing.body)) : undefined,
    })
    if (result.action === 'deduped' || result.action === 'deferred' || result.action === 'near-duplicate') {
      // 新的内存节点已由 commitNode 撤回（near-duplicate 同样未写入）；不落盘。
      // 自动新建的分类同样还在内存里，未落盘前从 base 中撤回，保证返回的 base 与磁盘一致。
      if (upserted.autoCategory) base.nodes = base.nodes.filter((entry) => entry !== upserted.autoCategory)
      return { ...result, base, created: false }
    }
    await writeBaseFile(path, base)
    invalidate(cwd)
    return {
      ...result,
      base,
      created: upserted.created,
      ...(upserted.autoCategory ? { autoCategory: upserted.autoCategory } : {}),
    }
  })
}

/**
 * 新建分类节点：首页（顶层）、类目页、子分类页、最底层均可创建自己的分类。
 * parent 为空/null 表示顶层分类；parent 指向已有节点时挂在其下。
 * 分类节点保持 kind:'category'，不经过知识节点的元数据/判重管线，避免分类被当成知识条目。
 *
 * @param options { baseId|base, title, body?, parent?, by?, eventBy?, exec? }
 * @returns { action:'added', node, base, created:true, meta:null }
 */
export async function createCategory(cwd, options = {}) {
  if (isSubagentExec(options.exec)) {
    throw new Error('子代理/委派会话不写知识库；请由主会话合并结论后再写，避免调研/RAG 污染')
  }
  const baseId = assertId(String(options.baseId ?? options.base ?? '').trim(), 'base id')
  const title = typeof options.title === 'string' ? options.title.trim() : ''
  if (!title) throw new Error('新建分类需要一个标题（title）')
  const parent = options.parent === undefined || options.parent === null || options.parent === ''
    ? null
    : String(options.parent)
  const body = typeof options.body === 'string' ? options.body : ''
  const by = options.by === undefined ? null : options.by
  const path = pathFor(cwd, baseId)
  return serialize(path, async () => {
    const { base } = await loadBase(cwd, baseId)
    const created = createCategoryInBase(base, { title, body, parent, by })
    await writeBaseFile(path, base)
    invalidate(cwd)
    const actor = options.eventBy !== undefined
      ? options.eventBy
      : (options.by === null || options.by === undefined ? 'user' : options.by)
    await appendEvents(dataDir(cwd), [{
      baseId: base.id,
      node: created.id,
      actor: actor || 'user',
      type: 'write',
      payload: {
        title: created.title,
        contentHash: contentHashOf(created.title, created.body),
        kind: 'category',
        nodeHash: hashOfNode(created),
      },
    }])
    return { action: 'added', node: created, base, created: true, meta: null }
  })
}

/**
 * 新建知识节点：强制走最底层入库规则（store.upsertNode kind:'knowledge'）。
 * - parent 是已有最底层分类/知识节点 → 直接挂入；
 * - parent 为目录/顶层或留空 → 自动归到最底层分类，必要时自动新建分类节点；
 * - autoParent:false 时非法层级直接抛错，不自动归类。
 *
 * @param options { baseId|base, title, body?, parent?, autoParent?, by?, exec?, args?, source?, sourcePath?, writeMode?, eventBy? }
 * @returns saveNode 结果 + { category, autoCategory }
 */
export async function createNode(cwd, options = {}) {
  const result = await saveNode(cwd, {
    ...options,
    kind: 'knowledge',
    autoParent: options.autoParent === false ? false : true,
  })
  const baseNodes = (result.base && result.base.nodes) || []
  const parentId = result.node && typeof result.node.parent === 'string' ? result.node.parent : ''
  const category = parentId ? baseNodes.find((entry) => entry.id === parentId) || null : null
  return { ...result, category, autoCategory: result.autoCategory || null }
}

/**
 * 文档入库：提取文本 → 保存原文件为附件（assets/）→ 写入一个 doc-rag 节点（走完整写入管线）。
 *
 * 一个文档对应一个节点（不分块）；正文超过 MAX_BODY_CHARS 截断，完整原文在附件里。
 */
export async function ingestDocument(cwd, options = {}) {
  if (isSubagentExec(options.exec)) {
    throw new Error('子代理/委派会话不导入文档；请由主会话处理')
  }
  const baseId = assertId(String(options.baseId ?? options.base ?? '').trim(), 'base id')
  const doc = await extractDocument({
    name: options.name,
    bytes: options.bytes,
    base64: options.base64,
    text: options.text,
  })
  let rawBytes
  if (Buffer.isBuffer(options.bytes)) rawBytes = options.bytes
  else if (typeof options.base64 === 'string' && options.base64) rawBytes = Buffer.from(options.base64, 'base64')
  else if (typeof options.text === 'string') rawBytes = Buffer.from(options.text, 'utf8')
  else rawBytes = Buffer.from(doc.text || '', 'utf8')
  let rel = ''
  if (rawBytes.length > 0) rel = await saveDocumentBytes(dataDir(cwd), rawBytes, doc.assetExt)
  const imageAsset = /^\.(png|jpe?g|gif|webp|svg)$/i.test(doc.assetExt)
  const refLine = rel ? (imageAsset ? `![](${rel})` : `附件：${rel}`) : ''
  const body = doc.text && doc.text.trim()
    ? doc.text.trim() + (refLine ? '\n\n' + refLine : '')
    : [doc.warning || `（${doc.name} 没有可用文本）`, refLine].filter(Boolean).join('\n\n')
  const title = typeof options.title === 'string' && options.title.trim()
    ? options.title.trim()
    : (doc.title || titleFromFileName(options.name))
  const writeMode = options.writeMode || 'human'
  const outcome = await saveNode(cwd, {
    baseId,
    title,
    body,
    parent: options.parent !== undefined ? options.parent : null,
    by: options.by === undefined ? null : options.by,
    exec: options.exec || null,
    writeMode,
    args: {
      type: options.type || 'doc-rag',
      layer: options.layer,
      state: options.state,
      tags: options.tags,
      aliases: options.aliases,
      keywords: options.keywords,
      inject: options.inject,
      onConflict: options.onConflict,
    },
    source: options.source || doc.name,
    sourcePath: options.sourcePath || doc.name,
  })
  return {
    ...outcome,
    doc: {
      name: doc.name,
      ext: doc.ext,
      kind: doc.kind,
      bytes: doc.bytes,
      digest: doc.digest,
      warning: doc.warning,
      attachment: rel,
    },
  }
}

/**
 * 记录一次复核 / 验证态迁移：同一次提交里追加 `reviews` 并更新 `state`，另写一条 review 事件。
 *
 * @param options { base, node, verdict?: 'verified'|'doubted'|'expired', by, evidence?, state? }
 */
export async function reviewNode(cwd, options = {}) {
  const baseId = assertId(String(options.baseId ?? options.base ?? '').trim(), 'base id')
  const nodeId = String(options.node ?? '').trim()
  if (!nodeId) throw new Error('复核需要一个 node id')
  const by = String(options.by ?? '').trim()
  if (!by) {
    throw new Error('复核需要 `by`（谁复核的：会话/子代理标识）。修复步骤：1. 传入 by: "<session-id>"；2. 如由另一会话复核，在 by 里写清来源')
  }
  const raw = String(options.verdict ?? options.state ?? 'verified').trim().toLowerCase()
  const verdict = ['verified', 'doubted', 'expired', 'reject', 'rejected', 'refuted'].includes(raw) ? raw : 'verified'
  const state = ['doubted', 'reject', 'rejected', 'refuted'].includes(verdict)
    ? 'doubted'
    : (verdict === 'expired' ? 'expired' : 'verified')
  const path = pathFor(cwd, baseId)
  return serialize(path, async () => {
    const { base } = await loadBase(cwd, baseId)
    const node = base.nodes.find((entry) => entry.id === nodeId)
    if (!node) throw new Error(`node "${nodeId}" is not in base "${baseId}"`)
    const at = new Date().toISOString()
    const hash = contentHashOf(node.title, node.body)
    const previousState = node.state || 'unverified'
    const review = {
      by,
      verdict,
      state,
      at,
      hash,
      ...(typeof options.evidence === 'string' && options.evidence.trim() ? { evidence: options.evidence.trim() } : {}),
    }
    node.reviews = [...(Array.isArray(node.reviews) ? node.reviews : []), review]
    node.state = state
    node.updatedAt = at
    await writeBaseFile(path, base)
    invalidate(cwd)
    await appendEvents(dataDir(cwd), [{
      baseId,
      node: node.id,
      actor: by,
      type: 'review',
      payload: { verdict, from: previousState, to: state, hash, evidence: review.evidence || '' },
    }])
    return { ok: true, baseId, node, base, review, previousState }
  })
}

/** 校验事件哈希链，并返回事件统计与待复核队列。 */
export async function verifyKnowledge(cwd) {
  const dir = dataDir(cwd)
  const chain = await verifyEvents(dir)
  const events = await readEvents(dir)
  const byType = {}
  for (const event of events) {
    if (event && !event.__bad && event.type) byType[event.type] = (byType[event.type] || 0) + 1
  }
  const pending = await readPending(cwd)
  return {
    ok: chain.ok,
    chain,
    events: events.length,
    byType,
    pending,
    pendingCount: pending.length,
  }
}
