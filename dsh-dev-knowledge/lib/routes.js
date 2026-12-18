import { readDiaryReplies, submitDiaryReply } from './diary-replies.js'
/**
 * The panel's write path.
 *
 * Until this existed the panel was a viewer: the client read the knowledge files through the
 * workspace-files remote, and that remote has no write method — neither the client stub nor
 * the host service behind it. So everything the user did in the panel (edit a node, draw a
 * link, drag a box, flip a switch) lived in browser memory and died on reload.
 *
 * `ctx.webServer.register` is the hand-written route API, so this needs no generated client.
 * Three decisions shape the surface:
 *
 * - **The client never sends a path.** 知识库数据属于「中枢苏达」插件自身，是全局共享的一份数据：
 *   路由只读写 `knowledgeRoot()` 算出的插件根（`<plugin>/.dsh-dev-knowledge`，
 *   测试可用 `DSH_DEV_KNOWLEDGE_ROOT` 覆盖）。请求里的 `workspace`/`session` 不再用来解析目录，
 *   也不能让浏览器指定路径，否则这里就成了任意文件写入端点。
 * - **Writes require a JSON content type.** A cross-site `fetch` with that header triggers a
 *   CORS preflight, which this route never answers, so a page in another tab cannot write
 *   here. Form-encoded posts stay rejected.
 * - **The operations are separate from the HTTP layer**, so they can be exercised against a
 *   temporary directory without starting a server.
 */

import { readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import {
  addLink, assertId, DIRNAME, listBases, loadBase, purgeNode, removeBase, removeLink, setLinkNote, removeNode, renameBase, saveBase,
  revertNode, revertUnreviewed, upsertNode, setNodeVisibility,
  mimeOfAny, putAssetBytes, readWorkspaceSettings,
} from './store.js'
import { resolveScope, assertWorkspacePath } from './workspace-scope.js'
import { createGitSync } from './git-sync.js'
import { parseActivity } from './tools.js'
import {
  readAttachmentMode, writeAttachmentMode, basesInOrder, readColors, readInject, readNodeInject, writeNodeInject, pruneNodeInject, readLayout, readLive, readNames, readShapes, readSizes, readSelection, readCollapsed, writeCollapsed, pruneCollapsed,
  readWidths, writeInject, writeLive, readDiary, writeDiary, diaryBaseFor, isDiaryBase,
  writeBaseWidth, writeColors, writeLayout, writeShape, writeName, writeNodeBox, writeNodeWidth, writeOrder,
  writeSelection, readSessionSelection } from './state.js'
import { invalidate, refreshPolicies } from './outline.js'
import { knowledgeRoot } from './home.js'
import { DEFAULT_COLLAPSED, LINGSHU_BASE_ID, readLingshuBase } from './lingshu.js'
import { renderPanelHtml } from './panel.js'
import {
  ingestState as readIngestState,
  ingestRun as startIngestRun,
  ingestModelGet as readIngestModel,
  ingestModelSet as saveIngestModel,
} from './session-ingest/routes.js'
import {
  createCategory,
  createNode,
  ingestDocument,
  listKnowledge,
  reviewNode,
  saveNode,
  searchKnowledge,
  verifyKnowledge,
} from './brain/service.js'

let sharedGitSync = null

/** 进程内共享的同步引擎（路由动作与 index.js 生命周期共用同一实例）。 */
export function getSharedGitSync() {
  if (!sharedGitSync) sharedGitSync = createGitSync({ root: () => knowledgeRoot(), onStatus: () => {} })
  return sharedGitSync
}

/** 测试注入替代引擎。 */
export function setSharedGitSyncForTests(engine) {
  sharedGitSync = engine
}

/** 写入知识库后触发同步通知：仅公有且已配置仓库的工作区生效，失败不影响写入。 */
async function notifyWorkspaceWrite(cwd) {
  try {
    const settings = await readWorkspaceSettings(knowledgeRoot())
    const scope = resolveScope(settings, cwd)
    if (!scope.isPublic || !scope.syncable) return
    getSharedGitSync().notifyWrite(cwd)
  } catch { /* 同步失败不影响写入 */ }
}

/** Presentation writes for the lingshu projection are local, but knowledge edits are refused. */
function assertWritable(id) {
  if (id === LINGSHU_BASE_ID) {
    throw new Error('灵枢知识是只读投影；请用灵枢的 cg 工具写入或修改')
  }
}

/** Everything this plugin serves lives under one prefix, so one route registration covers it. */
export const PREFIX = '/dsh-dev-knowledge'

/** A panel payload is a handful of node edits; anything larger is a mistake or an attack. */
const MAX_BODY = 512 * 1024
/** 文档上传走 base64，8MB 文件编码后约 11MB，单独给上限（服务层仍按 8MB 校验原始字节）。 */
const MAX_UPLOAD_BODY = 12 * 1024 * 1024

/** Switch bases on or off. Only the enabled ones reach the prompt. */
export async function setSelection(cwd, enabled, sessionId, scope) {
  if (!Array.isArray(enabled)) throw new Error('"enabled" must be an array of base ids')
  const bases = await listBases(cwd)
  const known = new Set(bases.map((base) => base.id))
  known.add(LINGSHU_BASE_ID)
  const wanted = []
  for (const raw of enabled) {
    const id = assertId(String(raw), 'base id')
    if (!known.has(id)) throw new Error(`no knowledge base "${id}" in ${DIRNAME}/`)
    if (!wanted.includes(id)) wanted.push(id)
  }
  // A session id on its own means "this session"; `scope: 'workspace'`（旧字段名，兼容客户端）means
  // the global default every session inherits, which is what the settings page edits.
  const saved = await writeSelection(cwd, wanted, scope === 'workspace' ? undefined : sessionId)
  invalidate(cwd)
  return { enabled: saved }
}

/**
 * Save the order the user dragged the bases into.
 *
 * Ids that no longer exist are dropped rather than rejected: a drag can land while a model write is
 * removing a base, and losing the whole ordering to that race would be worse than losing one entry.
 * Ids the user has not placed keep their default position.
 */
export async function setOrder(cwd, order) {
  if (!Array.isArray(order)) throw new Error('"order" must be an array of base ids')
  const bases = await listBases(cwd)
  const known = new Set(bases.map((base) => base.id))
  known.add(LINGSHU_BASE_ID)
  const wanted = []
  for (const raw of order) {
    let id
    try {
      id = assertId(String(raw), 'base id')
    } catch {
      continue
    }
    if (known.has(id) && !wanted.includes(id)) wanted.push(id)
  }
  const saved = await writeOrder(cwd, wanted)
  invalidate(cwd)
  return { order: saved }
}

/** Remember where the user dragged one base's boxes. */
export async function setLayout(cwd, baseId, positions) {
  const id = assertId(String(baseId ?? ''), 'base id')
  const bases = await listBases(cwd)
  if (!bases.some((base) => base.id === id) && id !== LINGSHU_BASE_ID) throw new Error(`no knowledge base "${id}" in ${DIRNAME}/`)
  const saved = await writeLayout(cwd, id, positions)
  return { base: id, positions: saved }
}

/**
 * Create a node from the panel.
 *
 * Separate from the edit path, which requires an existing node id. The new node is marked as an
 * addition, exactly as a model write is, so the user reviews their own writing through the same
 * channel — and it comes back with its id so the editor can open on it.
 */
/**
 * Create a node from the panel, optionally beneath an existing one.
 *
 * `parent` is the only structural relationship this can establish, and deliberately: a parent node is born as a
 * top-level one from the canvas menu. Inserting a new node *above* an existing one would have to either give the
 * target two parents — impossible with one `parent` field — or quietly reroute it out of its branch. Moving a node
 * within the tree is `setParent`, and it is a deliberate act.
 */
export async function createNodeFromPanel(cwd, baseId, { title, body, parent, type, layer, state, tags, aliases, keywords, inject, onConflict } = {}) {
  const id = assertId(String(baseId ?? ''), 'base id')
  assertWritable(id)
  const bases = await listBases(cwd)
  if (!bases.some((base) => base.id === id)) throw new Error(`no knowledge base "${id}" in ${DIRNAME}/`)
  const { base } = await loadBase(cwd, id)
  await pruneNodeInject(cwd, id, base.nodes.map((entry) => entry.id))
  await pruneCollapsed(cwd, id, base.nodes.map((entry) => entry.id))
  // 面板创建也走 commitNode：事件流、逐层关键词、五类分类、验证态与冲突检查一套不落。
  const result = await saveNode(cwd, {
    baseId: id,
    title: typeof title === 'string' ? title : '',
    body: typeof body === 'string' ? body : '',
    parent: parent == null || parent === '' ? undefined : String(parent),
    // A node made from the panel is the user's, not the session's.
    by: null,
    eventBy: 'user',
    writeMode: 'human',
    args: { type, layer, state, tags, aliases, keywords, inject, onConflict },
  })
  if (result.action === 'deduped' || result.action === 'deferred') {
    return { base: id, node: result.node.id, action: result.action, pending: result.pending, message: result.message }
  }
  return { base: id, node: result.node.id, action: result.action, type: result.meta?.type, layer: result.meta?.layer, state: result.meta?.state }
}

/**
 * Remove a node from the file for good.
 *
 * The second half of delete. Soft first is what makes a deletion reviewable and reversible; this is
 * what stops an unwanted node from sitting in the canvas forever. The store requires the soft step to
 * have happened, so a live node cannot be purged and its children cannot be orphaned by mistake.
 */
export async function purgeNodeFromPanel(cwd, baseId, nodeId) {
  const id = assertId(String(baseId ?? ''), 'base id')
  assertWritable(id)
  const loaded = await loadBase(cwd, id)
  const node = purgeNode(loaded.base, String(nodeId ?? ''))
  await saveBase(loaded.path, loaded.base)
  await pruneNodeInject(cwd, id, loaded.base.nodes.map((entry) => entry.id))
  await pruneCollapsed(cwd, id, loaded.base.nodes.map((entry) => entry.id))
  invalidate(cwd)
  return { base: id, node: node.id }
}

/**
 * Mark one node removed, from the panel.
 *
 * Soft, and the button says so. The node keeps its place in the file, greyed and struck through, and
 * stops being injected into the prompt — which is the point, because a stale node is worse than no
 * node. Its children move up, so the branch is not lost.
 */
export async function removeNodeFromPanel(cwd, baseId, nodeId) {
  const id = assertId(String(baseId ?? ''), 'base id')
  assertWritable(id)
  const loaded = await loadBase(cwd, id)
  const node = removeNode(loaded.base, String(nodeId ?? ''))
  await saveBase(loaded.path, loaded.base)
  invalidate(cwd)
  return { base: id, node: node.id }
}

/**
 * Set a node box's width, either for one node or for a whole base.
 *
 * `node` decides which: present means that node alone, absent means every node in the base that has not
 * been given its own. Width is what the layout uses for the horizontal gap between siblings, so it is
 * range-checked in the store rather than trusted from the browser.
 */
export async function setWidth(cwd, baseId, { node, width, height } = {}) {
  const id = assertId(String(baseId ?? ''), 'base id')
  const bases = await listBases(cwd)
  if (!bases.some((base) => base.id === id) && id !== LINGSHU_BASE_ID) throw new Error(`no knowledge base "${id}" in ${DIRNAME}/`)
  if (node) {
    // A node's box can carry a width, a height, or both — the edge drag sends one, the corner sends two.
    const sizes = await writeNodeBox(cwd, id, String(node), { w: width, h: height })
    return { base: id, sizes }
  }
  return { base: id, widths: await writeBaseWidth(cwd, id, width) }
}

/** Choose how a base is arranged. */
export async function setShape(cwd, baseId, shape) {
  const id = assertId(String(baseId ?? ''), 'base id')
  const bases = await listBases(cwd)
  if (!bases.some((base) => base.id === id) && id !== LINGSHU_BASE_ID) throw new Error(`no knowledge base "${id}" in ${DIRNAME}/`)
  const shapes = await writeShape(cwd, id, String(shape ?? ''))
  return { base: id, shapes }
}

/** Change presentation only, without invalidating knowledge outlines or touching node files. */
export async function setCollapsed(cwd, baseId, operation) {
  const id = assertId(String(baseId ?? ''), 'base id')
  // Presentation only, so the lingshu projection accepts it without a file to load.
  const { base } = id === LINGSHU_BASE_ID ? await readLingshuBase() : await loadBase(cwd, id)
  const nodes = new Map((base.nodes || []).map((node) => [node.id, node]))
  const op = operation || {}
  const count = Number(op.expandAll === true) + Number(op.reveal !== undefined) + Number(op.node !== undefined)
  if (count !== 1) throw new Error('choose one collapse operation')
  let change
  if (op.expandAll === true) change = { clear: true }
  else if (op.reveal !== undefined) {
    const target = assertId(String(op.reveal), 'node id')
    if (!nodes.has(target)) throw new Error(`no node "${target}" in ${id}`)
    const seen = new Set([target]), remove = []
    let parent = nodes.get(target).parent
    while (nodes.has(parent) && !seen.has(parent)) {
      seen.add(parent); remove.push(parent); parent = nodes.get(parent).parent
    }
    change = { remove }
  } else {
    const node = assertId(String(op.node), 'node id')
    if (!nodes.has(node)) throw new Error(`no node "${node}" in ${id}`)
    if (typeof op.collapsed !== 'boolean') throw new Error('collapsed must be boolean')
    if (op.collapsed && !(base.nodes || []).some((entry) => entry.parent === node && entry.id !== node)) {
      throw new Error('only a node with children can be collapsed')
    }
    change = op.collapsed ? { add: [node] } : { remove: [node] }
  }
  return { base: id, collapsed: await writeCollapsed(cwd, id, change) }
}

/** Remember the colour the user gave one node. */
export async function setColor(cwd, baseId, nodeId, color) {
  const id = assertId(String(baseId ?? ''), 'base id')
  // loadBase hands back { path, base }; reading .nodes off the wrapper finds nothing, which is how
  // this shipped — the colour test caught it rather than a user losing their colours.
  const { base } = id === LINGSHU_BASE_ID ? await readLingshuBase() : await loadBase(cwd, id)
  const node = (base.nodes || []).find((entry) => entry.id === nodeId)
  if (!node) throw new Error(`no node "${nodeId}" in ${id}`)
  const colors = await readColors(cwd)
  const forBase = Object.assign({}, colors[id] || {})
  if (color === null || color === '') delete forBase[nodeId]
  else forBase[nodeId] = color
  const saved = await writeColors(cwd, id, forBase)
  return { base: id, colors: saved }
}

/** Change a base's display name. The id, and therefore the file name, stays put. */
export async function renameBaseFromPanel(cwd, baseId, name) {
  const id = assertId(String(baseId ?? ''), 'base id')
  assertWritable(id)
  const saved = await renameBase(cwd, id, name)
  invalidate(cwd)
  return { base: id, name: saved }
}

/**
 * Remove a whole base, and stop the selection from naming it.
 *
 * The same two steps the `devkb_remove_base` tool performs, so the panel and the model
 * cannot end up with different ideas of what removing a base means.
 */
export async function removeBaseFromPanel(cwd, baseId) {
  const id = assertId(String(baseId ?? ''), 'base id')
  assertWritable(id)
  const parked = await removeBase(cwd, id)
  await pruneNodeInject(cwd, id, [])
  await pruneCollapsed(cwd, id, [])
  const selection = await readSelection(cwd)
  let dropped = false
  if (selection !== null && selection.has(id)) {
    selection.delete(id)
    await writeSelection(cwd, [...selection])
    dropped = true
  }
  invalidate(cwd)
  return { base: id, parked, droppedFromSelection: dropped }
}

/**
 * Apply the panel's pending changes for one base: node edits, hand-drawn links, deletions of
 * those links, and bare reviews.
 *
 * A user edit clears that node's review marker, because editing it is the act of looking at
 * it; `review` clears it without touching the text. Link creation and removal are both
 * idempotent — a retried request reports the state it found instead of failing — so a flaky
 * connection can neither lose a change nor double it.
 */
/**
 * Write the note on one link, from the panel.
 *
 * The model is required to write a note when it links two nodes — the note is what other sessions see in
 * their outline, and a line with nothing on it cannot be acted on. The user is not required to: they are the
 * only reader of their own panel. But they have to be able to, and this is that path — including the empty
 * case, which clears the note rather than storing a blank one.
 */
async function setLinkNoteFromPanel(cwd, payload) {
  const baseId = assertId(String(payload.base ?? ''), 'base id')
  assertWritable(baseId)
  const from = assertId(String(payload.from ?? ''), 'node id')
  const to = assertId(String(payload.to ?? ''), 'node id')
  const { base, path } = await loadBase(cwd, baseId)
  const link = setLinkNote(base, { from, to, note: payload.note })
  await saveBase(path, base)
  invalidate(cwd)
  return { link: { from: link.from, to: link.to, note: link.note || '' } }
}

/**
 * Move a node in the tree: give it a new parent, or lift it back to the top level.
 *
 * The panel could draw an association by hand but had no way to build structure — `parent` was reachable only from
 * the model's tool or from editing the JSON. So a base the user built alone stayed flat while the same base grown
 * by the model became a tree, and "这两条是父子关系" was a thing only one of the two writers could say.
 *
 * `upsertNode` owns the validation (existence, self-parenting, and loops), so this route adds none of its own —
 * two places checking the same invariant is how they drift apart.
 */
export async function setParent(cwd, baseId, { node, parent } = {}) {
  const id = assertId(String(baseId ?? ''), 'base id')
  assertWritable(id)
  const { base, path } = await loadBase(cwd, id)
  const target = String(node ?? '').trim()
  if (!target) throw new Error('setParent needs a node id')
  const parentId = parent === null || parent === undefined || String(parent).trim() === ''
    ? null
    : String(parent).trim()
  const updated = upsertNode(base, { node: target, parent: parentId })
  await saveBase(path, base)
  // The outline is a rendering of the tree, so structure moving makes it stale in a way a body edit does not.
  invalidate(cwd)
  return { base: id, node: updated.node.id, parent: parentId }
}

/**
 * The most recent knowledge-base calls, newest last.
 *
 * Read-only and cheap: the panel asks for this while a base is open so the reader can see that the model has been
 * in here — which until now was only visible by opening `activity.log` after the fact. The log is append-only and
 * one line per call, so tailing it costs one read and no writes.
 *
 * `session` narrows to one conversation. Without it every session's calls come back, which is what the
 * global knowledge view wants.
 */
export async function readActivity(cwd, { session, limit } = {}) {
  const file = join(cwd, DIRNAME, 'activity.log')
  let text = ''
  try {
    text = await readFile(file, 'utf8')
  } catch {
    // No log yet is not a failure: the global knowledge base has never had a knowledge-base call.
    return { entries: [] }
  }
  const want = typeof session === 'string' && session ? session : null
  const all = parseActivity(text)
  const entries = want ? all.filter((entry) => entry.session === want) : all
  const count = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 100) : 20
  // The switch comes back with the entries: the panel decides whether to show the live line at all, and a second round
  // trip that could disagree with this one is a race for nothing.
  // The diary switch rides along: both are per-session flags the header renders, and one poll for two flags beats two
  // polls that can disagree.
  // `diaryBase` is this conversation's own diary name. The panel builds its list from the files on disk, so
  // without it the panel can only show or hide "the base called diary", which is no longer what it is called.
  return {
    // This conversation's own diary, by name: the panel builds its list from the files on disk.
    diaryBase: diaryBaseFor(want),
    live: await readLive(cwd),
    diary: await readDiary(cwd, want),
    entries: entries.slice(-count),
  }
}

export async function applyChanges(cwd, baseId, { edits, links, removeLinks, review }) {
  const id = assertId(String(baseId ?? ''), 'base id')
  assertWritable(id)
  const { base, path } = await loadBase(cwd, id)
  const result = {
    base: id, edited: [], reviewed: [], linksAdded: [], linksAlreadyPresent: [], linksRemoved: [],
  }

  for (const edit of Array.isArray(edits) ? edits : []) {
    if (!edit || typeof edit !== 'object') continue
    const node = String(edit.node ?? '').trim()
    if (!node) throw new Error('every edit needs a node id')
    if (typeof edit.title !== 'string' && typeof edit.body !== 'string') continue
    upsertNode(base, {
      node,
      title: typeof edit.title === 'string' ? edit.title : undefined,
      body: typeof edit.body === 'string' ? edit.body : undefined,
      reviewed: true,
      // The panel is the user, and an explicit null clears whatever a model had put here. Omitting it would
      // leave the previous session's name on a node the user has just rewritten.
      by: null,
    })
    result.edited.push(node)
  }

  // Accepting a change without changing it. Without this the only way to clear a marker would
  // be to make a pointless edit, which trains the user to touch text just to nod at it.
  for (const raw of Array.isArray(review) ? review : []) {
    const node = String(raw ?? '').trim()
    if (!node) continue
    upsertNode(base, { node, reviewed: true })
    result.reviewed.push(node)
  }

  for (const link of Array.isArray(links) ? links : []) {
    if (!link || typeof link !== 'object') continue
    const from = String(link.from ?? '').trim()
    const to = String(link.to ?? '').trim()
    const note = typeof link.note === 'string' && link.note.trim() ? link.note.trim() : undefined
    try {
      addLink(base, { from, to, note })
      result.linksAdded.push({ from, to })
    } catch (error) {
      const message = (error && error.message) || ''
      if (/already/i.test(message)) result.linksAlreadyPresent.push({ from, to })
      else throw error
    }
  }

  for (const link of Array.isArray(removeLinks) ? removeLinks : []) {
    if (!link || typeof link !== 'object') continue
    const from = String(link.from ?? '').trim()
    const to = String(link.to ?? '').trim()
    try {
      removeLink(base, { from, to })
      result.linksRemoved.push({ from, to })
    } catch (error) {
      // Undo of something already gone is not a failure: the desired end state holds.
      const message = (error && error.message) || ''
      if (!/not linked/.test(message)) throw error
    }
  }

  if (result.edited.length || result.reviewed.length
    || result.linksAdded.length || result.linksRemoved.length) {
    await saveBase(path, base)
    invalidate(cwd)
  }
  return result
}

/** Read back everything the panel needs to render its controls. */
export async function readPanelState(cwd, sessionId) {
  const allBases = await basesInOrder(cwd)
  // The diary is one conversation's, not the shared knowledge base's. A session that is not keeping one should not even see it in
  // the list — the prompt filter stops it being read, and this stops it being offered.
  const ownDiary = (await readDiary(cwd, sessionId)) ? diaryBaseFor(sessionId) : null
  const bases = allBases.filter((base) => !isDiaryBase(base.id) || base.id === ownDiary)
  const selection = await readSelection(cwd)
  // The lingshu projection is read-only and has no file on disk; it rides along separately so the
  // outline and the model's tools never mistake it for a global base they may write.
  const lingshu = await readLingshuBase().catch(() => null)
  // 只有真的读到灵枢记忆时才挂虚拟库；根目录不存在时 `readLingshuBase` 返回 `{ base: null, error }`，
  // 不能因此把空壳 `ls-lingshu` 塞进列表（否则 bases 数量随机器环境变化）。
  const panelIds = lingshu && lingshu.base
    ? bases.map((base) => base.id).concat([LINGSHU_BASE_ID])
    : bases.map((base) => base.id)
  return {
    bases: panelIds,
    // No file yet means every base is on, which is what the outline module assumes too.
    enabled: selection === null ? panelIds : [...selection],
    // The settings page renders one global recorder switch, so the flag comes back with the state.
    live: await readLive(cwd).catch(() => false),
      attachmentMode: await readAttachmentMode(cwd),
    inject: await readInject(cwd),
    nodeInject: await readNodeInject(cwd),
    positions: await readLayout(cwd),
    collapsed: await readCollapsed(cwd),
    colors: await readColors(cwd),
    // `shapes`, not `modes`: how a base is drawn. The injection switch is `inject` in selection.json, and
    // naming this one `modes` invited exactly the confusion a test session ran into.
    shapes: await readShapes(cwd),
    widths: await readWidths(cwd),
    sizes: await readSizes(cwd),
    lingshu: lingshu ? lingshu.base : null,
    lingshuCollapsed: lingshu ? lingshu.collapsed : DEFAULT_COLLAPSED,
  }
}

function send(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    // No permissive CORS on purpose: writes must stay same-origin.
    'cache-control': 'no-store',
  })
  res.end(body)
}

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('request body is too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/**
 * The one global knowledge entry the settings page shows.
 *
 * 知识库数据属于「中枢苏达」插件自身：只有一份全局知识库，不再按工作区列出多个。
 * 仍返回数组（单一元素）并保留旧字段，客户端可平缓过渡；`global`/`scope`/`dataDir`
 * 明确标记它是全局条目。
 *
 * `ctx` 与 `home` 仅为兼容旧签名保留，不再参与目录解析。
 */
export async function listWorkspaces(ctx, currentSessionId, home = process.env.DSH_HOME) {
  const cwd = knowledgeRoot()
  let bases = []
  try {
    // 日记是按会话隔离的，不出现在全局设置页的库列表里。
    bases = (await listBases(cwd)).filter((base) => !isDiaryBase(base.id))
  } catch {
    bases = []
  }
  let enabled = null
  try {
    const selection = await readSelection(cwd)
    enabled = selection === null ? null : [...selection]
  } catch {
    enabled = null
  }
  let inject = {}
  try {
    inject = await readInject(cwd)
  } catch {
    inject = {}
  }
  // 当前会话 id 只用于旧客户端的会话开关语义；数据目录永远是全局根。
  const sessionId = typeof currentSessionId === 'string' && currentSessionId.length > 0 ? currentSessionId : null
  // 工作区可见性/同步字段来自全局 workspaces 配置；未配置时按最保守的 private 处理。
  // 保留原有字段（name 仍是「全局知识库」）以兼容旧客户端与既有测试，另外提供真实的目录名 workspaceName
  // 供宿主侧栏工作区行胶囊（client.js installWorkspaceVisibilityPills）按目录名匹配。
  let settings = { version: 1, workspaces: {} }
  try {
    settings = await readWorkspaceSettings(cwd)
  } catch {
    settings = { version: 1, workspaces: {} }
  }
  const scope = resolveScope(settings, cwd)
  const isPublic = scope.isPublic === true
  const git = scope.git && typeof scope.git === 'object' ? scope.git : {}
  return [{
    global: true,
    scope: 'global',
    sessionId,
    name: '全局知识库',
    workspaceName: basename(cwd) || cwd,
    cwd,
    dataDir: cwd,
    visibility: isPublic ? 'public' : 'private',
    isPublic,
    syncable: scope.syncable === true,
    git: {
      url: isPublic && typeof git.url === 'string' ? git.url : '',
      branch: typeof git.branch === 'string' && git.branch.trim() ? git.branch.trim() : 'main',
      enabled: git.enabled !== false,
      remote: typeof git.remote === 'string' && git.remote.trim() ? git.remote.trim() : 'origin',
    },
    // 'full' injects the bodies, 'index' only the summary. Absence means index, which is what every
    // base did before this existed.
    bases: bases.map((base) => ({ id: base.id, name: base.name, mode: inject[base.id] || 'index' })),
    // null means "every base", which is what a global selection file with no list means.
    enabled,
    live: await readLive(cwd).catch(() => false),
    attachmentMode: await readAttachmentMode(cwd),
  }]
}

/**
 * The knowledge root a write applies to.
 *
 * 所有面板写入都落在插件全局知识根；请求里的 `workspace`/`session` 字段不再解析目录，
 * 浏览器也无法借此写到别处。
 */
function rootForWrite() {
  return knowledgeRoot()
}


/**
 * Build the route handler. Kept as a factory so `index.js` owns registration and disposal.
 * @param ctx - the plugin context, for diary reply delivery (`sessionController`).
 * @returns an HTTP handler owning the full response lifecycle.
 */
export function createHandler(ctx) {
  return async function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (!url.pathname.startsWith(PREFIX)) {
      send(res, 404, { ok: false, error: 'not found' })
      return
    }
    const action = url.pathname.slice(PREFIX.length).replace(/^\/+|\/+$/g, '')

    try {
      // Its own branch, above the state branch: nesting it inside that one made it require
      // action === 'state' as well, which no /workspaces request can satisfy.
      if (req.method === 'GET' && action === 'workspaces') {
        const cwd = knowledgeRoot()
        // 各工作区（workspaces.json 的 key=cwd）的可见性映射，供侧栏工作区行胶囊显示状态；
        // 只暴露非敏感字段，既有 workspaces 数组/global 条目形状保持不变。
        const workspaceStates = {}
        try {
          const settings = await readWorkspaceSettings(cwd)
          const entries = settings && typeof settings.workspaces === 'object' && settings.workspaces ? settings.workspaces : {}
          for (const key of Object.keys(entries)) {
            if (!key) continue
            const scope = resolveScope(settings, key)
            workspaceStates[key] = {
              name: basename(key) || key,
              visibility: scope.isPublic ? 'public' : 'private',
              isPublic: scope.isPublic === true,
              syncable: scope.syncable === true,
            }
          }
        } catch { /* 读不到配置时返回空映射，客户端按默认 private 处理 */ }
        send(res, 200, {
          ok: true,
          workspaces: await listWorkspaces(ctx, url.searchParams.get('session')),
          workspaceStates,
          dataDir: cwd,
        })
        return
      }

      if (req.method === 'GET' && action === 'state') {
        // 知识库与工作区无关：session 只保留日记/会话开关语义，缺省也返回同一份全局面板状态。
        const session = url.searchParams.get('session')
        const cwd = knowledgeRoot()
        send(res, 200, { ok: true, ...(await readPanelState(cwd, session)) })
        return
      }

      // 主面板：固定返回注入了全局知识库数据的 demo.html（同源 iframe 加载）。
      // `session` 查询参数仅供该会话的日记/会话开关使用，不参与数据目录解析。
      if (req.method === 'GET' && action === 'panel') {
        const cwd = knowledgeRoot()
        const html = await renderPanelHtml(cwd)
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end(html)
        return
      }

      // 会话入库：状态/三色查询与「知识库 Agent 模型」配置回显。
      // 任何内部异常都在 handler 内降级为已存状态或空列表，这里不向 500/404 抛出。
      if (req.method === 'GET' && action === 'ingestState') {
        const cwd = knowledgeRoot()
        send(res, 200, await readIngestState(ctx, cwd, {
          session: url.searchParams.get('session') || '',
        }))
        return
      }

      if (req.method === 'GET' && action === 'ingestModel') {
        const cwd = knowledgeRoot()
        send(res, 200, await readIngestModel(ctx, cwd))
        return
      }

      // 同步状态查询：workspace 缺省为全局知识根；C 盘路径被拒绝。
      if (req.method === 'GET' && action === 'syncStatus') {
        const ws = url.searchParams.get('workspace') || knowledgeRoot()
        assertWorkspacePath(ws)
        const status = await getSharedGitSync().status(ws)
        const settings = await readWorkspaceSettings(knowledgeRoot())
        send(res, 200, { ok: true, status, workspace: resolveScope(settings, ws) })
        return
      }

      // 节点附件属于全局知识库：路径走白名单（没有 ".." 可滤），直接从全局根读取，无需 session/workspace。
      // 图片白名单形状之外的路径一律拒绝。
  if (action === 'asset') {
    const rel = String(url.searchParams.get('path') || '')
    if (!/^assets\/[a-f0-9]{16}\.[a-z0-9]{1,12}$/.test(rel)) {
      send(res, 400, { ok: false, error: 'not an asset path' })
      return
    }
    try {
      const bytes = await readFile(join(knowledgeRoot(), '.dsh-dev-knowledge', rel))
      res.writeHead(200, { 'content-type': mimeOfAny(rel), 'cache-control': 'public, max-age=31536000, immutable' })
      res.end(bytes)
    } catch {
      send(res, 404, { ok: false, error: 'no such image' })
    }
    return
  }

      if (req.method !== 'PUT' && req.method !== 'POST') {
        send(res, 405, { ok: false, error: 'use GET /state or PUT an action' })
        return
      }

      // A JSON content type is what makes a cross-site write fail its preflight.
      const type = String(req.headers['content-type'] ?? '')
      if (!type.toLowerCase().includes('application/json')) {
        send(res, 415, { ok: false, error: 'content-type must be application/json' })
        return
      }

      const raw = await readBody(req, action === 'ingest' ? MAX_UPLOAD_BODY : MAX_BODY)
      let payload
      try {
        payload = raw ? JSON.parse(raw) : {}
      } catch {
        send(res, 400, { ok: false, error: 'body is not valid JSON' })
        return
      }
      if (!payload || typeof payload !== 'object') {
        send(res, 400, { ok: false, error: 'body must be a JSON object' })
        return
      }

      if (action === 'diaryreplies' || action === 'diaryreply') {
        if (payload.workspace !== undefined) throw new Error('日记回复只能发送到当前会话，不能指定其他工作区')
        const session = payload.session
        const cwd = knowledgeRoot()
        if (action === 'diaryreplies') {
          const replies = await readDiaryReplies(cwd, session, payload.base, payload.node)
          send(res, 200, { ok: true, replies })
        } else {
          const result = await submitDiaryReply(ctx, cwd, session, payload)
          send(res, 200, { ok: true, ...result })
        }
        return
      }

      // 所有写入与读取都落在插件全局知识根；请求里的 workspace/session 不再解析目录。
      const cwd = rootForWrite()

      // 会话入库：异步触发某个会话的入库任务，立刻返回 {started, reused}；状态见 GET /ingestState。
      if (action === 'ingestRun') {
        send(res, 200, await startIngestRun(ctx, cwd, payload))
        return
      }

      // 保存「知识库 Agent 模型」全局配置（请求体只接受 provider/model/reasoningEffort）。
      if (action === 'ingestModel') {
        send(res, 200, await saveIngestModel(cwd, payload))
        return
      }

      if (action === 'search') {
        // 面板搜索：与 devkb_search 同一套两层检索；面板看得到被关掉的库（用户仍可浏览/检索），
        // 但别人的日记仍然不可见（session 过滤与大纲/面板一致）。
        const result = await searchKnowledge(cwd, typeof payload.query === 'string' ? payload.query : '', {
          filters: {
            base: payload.base,
            layer: payload.layer,
            type: payload.type,
            state: payload.state,
            tag: payload.tag,
            keyword: payload.keyword,
          },
          limit: payload.limit,
          offset: payload.offset,
          includeBody: payload.include_body === true,
          onlyEnabled: false,
          sessionId: typeof payload.session === 'string' ? payload.session : undefined,
        })
        send(res, 200, { ok: true, ...result })
        return
      }
      if (action === 'list') {
        const result = await listKnowledge(cwd, {
          filters: {
            base: payload.base,
            layer: payload.layer,
            type: payload.type,
            state: payload.state,
            tag: payload.tag,
            keyword: payload.keyword,
          },
          sort: payload.sort,
          limit: payload.limit,
          offset: payload.offset,
          onlyEnabled: false,
          sessionId: typeof payload.session === 'string' ? payload.session : undefined,
        })
        send(res, 200, { ok: true, ...result })
        return
      }
      if (action === 'ingest') {
        const baseId = String(payload.base ?? '')
        assertWritable(baseId)
        const result = await ingestDocument(cwd, {
          baseId,
          name: payload.name,
          base64: payload.base64,
          text: payload.text,
          title: payload.title,
          layer: payload.layer,
          tags: payload.tags,
          aliases: payload.aliases,
          keywords: payload.keywords,
          inject: payload.inject,
          parent: payload.parent,
          onConflict: payload.onConflict,
          by: null,
          eventBy: 'user',
          writeMode: 'human',
          sourcePath: typeof payload.name === 'string' ? payload.name : '',
        })
        send(res, 200, { ok: true, ...result })
        return
      }
      if (action === 'verify') {
        if (typeof payload.node === 'string' && payload.node.trim()) {
          const baseId = String(payload.base ?? '')
          assertWritable(baseId)
          const result = await reviewNode(cwd, {
            baseId,
            node: payload.node,
            verdict: payload.verdict,
            by: payload.by || payload.session || 'user',
            evidence: payload.evidence,
          })
          send(res, 200, { ok: true, ...result })
          return
        }
        send(res, 200, { ok: true, ...(await verifyKnowledge(cwd)) })
        return
      }

      if (action === 'attachmentMode') {
        const attachmentMode = await writeAttachmentMode(cwd, payload.mode)
        send(res, 200, { ok: true, attachmentMode })
        return
      }
      if (action === 'selection') {
        // The settings page flips the recorder through this same PUT: `live` is a global flag now.
        // `scope: 'workspace'` 是旧字段名，现在表示全局默认选择；会话级选择仍按 payload.session 写入。
        if (typeof payload.live === 'boolean') await writeLive(cwd, payload.live);
        send(res, 200, { ok: true, ...(await setSelection(cwd, payload.enabled, payload.session, payload.scope)),
          // Without this the panel has no way to learn the new state, so its copy of the flag never changes.
          live: await readLive(cwd) })
        return
      }
      // A picture pasted or dropped into the editor. The bytes come in base64 because that is what a FileReader gives us; the
  // size cap is checked before decoding so a big paste fails fast rather than after allocating it.
  // One asset as base64, for the panel: it cannot read the file itself, and a node handed to the conversation should carry its
  // pictures and documents instead of a line of markdown pointing at them.
  if (action === 'assetBytes') {
    const rel = String(payload.path || '')
    if (!/^assets\/[a-f0-9]{16}\.[a-z0-9]{1,12}$/.test(rel)) {
      send(res, 400, { ok: false, error: 'not an asset path' })
      return
    }
    try {
      const bytes = await readFile(join(cwd, '.dsh-dev-knowledge', rel))
      if (bytes.length > 8 * 1024 * 1024) {
        send(res, 400, { ok: false, error: 'asset is larger than 8 MB' })
        return
      }
      send(res, 200, {
        ok: true,
        name: rel.split('/').pop(),
        mime: mimeOfAny(rel),
        base64: Buffer.from(bytes).toString('base64'),
      })
    } catch {
      send(res, 404, { ok: false, error: 'no such asset' })
    }
    return
  }
  if (action === 'putAsset') {
    const ext = String(payload.ext || '').toLowerCase()
    const base64 = String(payload.base64 || '')
    if (!base64) {
      send(res, 400, { ok: false, error: 'no image data' })
      return
    }
    const bytes = Buffer.from(base64, 'base64')
    if (bytes.length > 8 * 1024 * 1024) {
      send(res, 400, { ok: false, error: 'image is larger than 8 MB' })
      return
    }
    const saved = await putAssetBytes(cwd, bytes, '.' + ext)
    send(res, 200, { ok: true, rel: saved.rel, bytes: saved.bytes })
    return
  }
  if (action === 'createNode') {
    const result = await createNode(cwd, {
      baseId: payload.base,
      title: payload.title,
      body: payload.body,
      parent: payload.parent,
      autoParent: payload.autoParent,
      by: payload.by === undefined ? null : payload.by,
      eventBy: 'user',
      writeMode: 'human',
      exec: payload.exec,
      args: {
        type: payload.type,
        layer: payload.layer,
        state: payload.state,
        tags: payload.tags,
        aliases: payload.aliases,
        keywords: payload.keywords,
        inject: payload.inject,
        onConflict: payload.onConflict,
      },
    })
    void notifyWorkspaceWrite(cwd)
    send(res, 200, { ok: true, ...result })
    return
  }
  if (action === 'createCategory') {
    const result = await createCategory(cwd, {
      baseId: payload.base,
      title: payload.title,
      body: payload.body,
      parent: payload.parent ?? null,
      by: payload.by === undefined ? null : payload.by,
      eventBy: 'user',
      exec: payload.exec,
    })
    void notifyWorkspaceWrite(cwd)
    send(res, 200, { ok: true, ...result })
    return
  }
  // 逐知识点公有/私有：只改节点自身 visibility 字段，不影响工作区级配置。
  if (action === 'setNodeVisibility') {
    if (payload.visibility !== 'public' && payload.visibility !== 'private') {
      send(res, 400, { ok: false, error: 'visibility must be public or private' })
      return
    }
    const baseId = String(payload.base ?? payload.baseId ?? '').trim()
    const nodeId = String(payload.node ?? payload.nodeId ?? '').trim()
    try {
      assertWritable(baseId)
      const result = await setNodeVisibility(cwd, baseId, nodeId, payload.visibility)
      invalidate(cwd)
      void notifyWorkspaceWrite(cwd)
      send(res, 200, { ok: true, base: result.base, node: result.node })
    } catch {
      send(res, 404, { ok: false, error: 'node not found' })
    }
    return
  }
  if (action === 'setWorkspaceVisibility') {
    if (payload.visibility !== 'public' && payload.visibility !== 'private') {
      send(res, 400, { ok: false, error: 'visibility must be public or private' })
      return
    }
    const ws = String(payload.workspace || knowledgeRoot())
    assertWorkspacePath(ws)
    const engine = getSharedGitSync()
    await engine.setVisibility(ws, payload.visibility)
    if (payload.visibility === 'private') { try { await engine.stopInterval(ws) } catch {} }
    const settings = await readWorkspaceSettings(knowledgeRoot())
    send(res, 200, { ok: true, workspace: resolveScope(settings, ws), status: await engine.status(ws) })
    return
  }
  if (action === 'setWorkspaceGit') {
    const ws = String(payload.workspace || knowledgeRoot())
    assertWorkspacePath(ws)
    const engine = getSharedGitSync()
    let settings = await readWorkspaceSettings(knowledgeRoot())
    if (resolveScope(settings, ws).visibility !== 'public') await engine.setVisibility(ws, 'public')
    await engine.configure(ws, { url: payload.url, branch: payload.branch, remote: payload.remote, enabled: payload.enabled !== false }, 'public')
    settings = await readWorkspaceSettings(knowledgeRoot())
    const scope = resolveScope(settings, ws)
    if (scope.isPublic && scope.syncable) { try { await engine.startInterval(ws) } catch {} }
    send(res, 200, { ok: true, workspace: scope, status: await engine.status(ws) })
    return
  }
  if (action === 'syncNow') {
    const ws = String(payload.workspace || knowledgeRoot())
    assertWorkspacePath(ws)
    const engine = getSharedGitSync()
    const result = await engine.sync(ws, { message: payload.message, pull: payload.pull, push: payload.push })
    const settings = await readWorkspaceSettings(knowledgeRoot())
    send(res, 200, {
      ok: result.ok !== false,
      ...(result.ok === false ? { error: result.message || result.error || '同步失败' } : {}),
      sync: result,
      status: await engine.status(ws),
      workspace: resolveScope(settings, ws),
    })
    return
  }
      if (action === 'purgeNode') {
        send(res, 200, { ok: true, ...(await purgeNodeFromPanel(cwd, payload.base, payload.node)) })
        return
      }
      if (action === 'removeNode') {
        send(res, 200, { ok: true, ...(await removeNodeFromPanel(cwd, payload.base, payload.node)) })
        return
      }
      if (action === 'live') {
        // A boolean writes; its absence reads. One action for both, so the panel cannot ask for one and get the other.
        const live = typeof payload.on === 'boolean'
          ? await writeLive(cwd, payload.on)
          : await readLive(cwd);
        send(res, 200, { ok: true, live });
        return
      }
      if (action === 'diary') {
        // Per session: `on` writes this session's answer, and its absence reads the effective one.
        const session = payload.session
        const diary = typeof payload.on === 'boolean'
          ? await writeDiary(cwd, payload.on, session)
          : await readDiary(cwd, session);
        send(res, 200, { ok: true, diary });
        return
      }
      if (action === 'diary-get') {
        // The panel cannot read this one off disk: it is sealed. Only the conversation that keeps it may ask for the plain
        // text, and only by the name it is already allowed to see.
        const own = diaryBaseFor(payload.session)
        const wanted = String(payload.id || '')
        if (!own || wanted !== own || !(await readDiary(cwd, payload.session))) {
          send(res, 404, { ok: false, error: 'there is no knowledge base "' + wanted + '" in the global knowledge base' })
          return
        }
        try {
          const { base } = await loadBase(cwd, wanted)
          send(res, 200, { ok: true, base })
        } catch (error) {
          send(res, 404, { ok: false, error: String((error && error.message) || error) })
        }
        return
      }
      if (action === 'revert') {
        // Undo every unreviewed change in one base. The button lives next to the read counters, because 'unreviewed' is the
        // same set those counters describe.
        // A node id makes it precise: undo that one node's change and nothing else.
        if (payload.base === LINGSHU_BASE_ID) throw new Error('灵枢知识是只读投影；请用灵枢的 cg 工具写入或修改')
  if (typeof payload.node === 'string' && payload.node.trim()) {
    const id = assertId(String(payload.base || ''), 'base id')
    const { base, path: file } = await loadBase(cwd, id)
    const what = revertNode(base, assertId(payload.node.trim(), 'node id'))
    if (what) {
      await saveBase(file, base)
      await pruneNodeInject(cwd, id, base.nodes.map((entry) => entry.id))
      await pruneCollapsed(cwd, id, base.nodes.map((entry) => entry.id))
      invalidate(cwd)
    }
    send(res, 200, { ok: true, reverted: what || 'nothing' })
    return
  }
  // No base named means every base: the header button is "undo everything I have not looked at yet".
        const wanted = typeof payload.base === 'string' && payload.base.trim()
          ? [assertId(payload.base.trim(), 'base id')]
          : null
        const ids = wanted || (await listBases(cwd)).map((entry) => entry.id)
        const total = { added: 0, modified: 0, removed: 0 }
        for (const id of ids) {
          try {
                                const { base, path: file } = await loadBase(cwd, id)
                    const counts = revertUnreviewed(base)
            if (counts.added + counts.modified + counts.removed > 0) {
              await saveBase(file, base)
              await pruneNodeInject(cwd, id, base.nodes.map((entry) => entry.id))
              await pruneCollapsed(cwd, id, base.nodes.map((entry) => entry.id))
              total.added += counts.added
              total.modified += counts.modified
              total.removed += counts.removed
            }
          } catch {
            // One unreadable base is not a reason to leave the others alone.
          }
        }
        invalidate(cwd)
        send(res, 200, { ok: true, reverted: total })
        return
      }
      if (action === 'activity') {
        send(res, 200, {
          ok: true,
          ...(await readActivity(cwd, { session: payload.session, limit: payload.limit })),
        })
        return
      }
      if (action === 'parent') {
        send(res, 200, {
          ok: true,
          ...(await setParent(cwd, payload.base, { node: payload.node, parent: payload.parent })),
        })
        return
      }
      if (action === 'width') {
        send(res, 200, {
          ok: true,
          ...(await setWidth(cwd, payload.base, {
            node: payload.node,
            width: payload.width,
            height: payload.height,
          })),
        })
        return
      }
      if (action === 'shape') {
        send(res, 200, { ok: true, ...(await setShape(cwd, payload.base, payload.shape)) })
        return
      }
      if (action === 'collapse') {
        send(res, 200, { ok: true, ...(await setCollapsed(cwd, payload.base, payload)) })
        return
      }
      if (action === 'color') {
        send(res, 200, {
          ok: true,
          ...(await setColor(cwd, payload.base, payload.node, payload.color)),
        })
        return
      }
      if (action === 'order') {
        send(res, 200, { ok: true, ...(await setOrder(cwd, payload.order)) })
        return
      }
      if (action === 'nodeInject') {
        const baseId = String(payload.base ?? '')
        const nodeId = String(payload.node ?? '')
        if (baseId === LINGSHU_BASE_ID) throw new Error('灵枢知识由灵枢自身注入；请用灵枢工具调整')
        if (!['inherit', 'full', 'index'].includes(payload.mode)) throw new Error('invalid node injection mode')
        const visible = await readPanelState(cwd, payload.session)
        if (!visible.bases.includes(baseId)) throw new Error('this knowledge base is not available to this Session')
        const { base } = await loadBase(cwd, baseId)
        if (!base.nodes.some((node) => node.id === nodeId)) throw new Error('no such node')
        const nodeInject = await writeNodeInject(cwd, baseId, nodeId, payload.mode)
        await refreshPolicies(cwd)
        send(res, 200, { ok: true, nodeInject })
        return
      }
      if (action === 'inject') {
        // 注入方式是全局库的默认值，不需要会话/工作区参数。
        const baseId = String(payload.base ?? '')
        if (!baseId) throw new Error('an injection mode needs a base id')
        if (baseId === LINGSHU_BASE_ID) throw new Error('灵枢知识由灵枢自身注入；请用灵枢工具调整')
        if (payload.mode !== 'full' && payload.mode !== 'index') {
          throw new Error('an injection mode is either full or index')
        }
        const inject = await writeInject(cwd, baseId, payload.mode)
        // The prompt is built from this, so the cached outline is now wrong.
        await refreshPolicies(cwd)
        send(res, 200, { ok: true, inject })
        return
      }

      if (action === 'name') {
        if (typeof payload.session !== 'string' || payload.session.length === 0) {
          throw new Error('a name needs the Session it belongs to')
        }
        // 名称存在全局 layout.json 里，但键是会话 id：面板把当前会话 id 放在 `session` 里。
        const target = typeof payload.target === 'string' && payload.target ? payload.target : payload.session
        send(res, 200, { ok: true, names: await writeName(cwd, target, payload.name) })
        return
      }

      if (action === 'layout') {
        send(res, 200, { ok: true, ...(await setLayout(cwd, payload.base, payload.positions)) })
        return
      }
      if (action === 'rename') {
        send(res, 200, { ok: true, ...(await renameBaseFromPanel(cwd, payload.base, payload.name)) })
        return
      }
      if (action === 'remove') {
        send(res, 200, { ok: true, ...(await removeBaseFromPanel(cwd, payload.base)) })
        return
      }
      if (action === 'linkNote') {
        send(res, 200, { ok: true, ...(await setLinkNoteFromPanel(cwd, payload)) })
        return
      }
      if (action === 'changes') {
        send(res, 200, {
          ok: true,
          ...(await applyChanges(cwd, payload.base, {
            edits: payload.edits,
            links: payload.links,
            removeLinks: payload.removeLinks,
            review: payload.review,
          })),
        })
        return
      }

      send(res, 404, { ok: false, error: `unknown action "${action}"` })
    } catch (error) {
      // The message is shown in the panel, so it has to be the real reason rather than a
      // generic failure: "no knowledge base \"x\"" is actionable, "500" is not.
      send(res, 400, { ok: false, error: (error && error.message) || String(error) })
    }
  }
}
