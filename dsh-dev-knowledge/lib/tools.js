/**
 * The model-facing tools.
 *
 * Six, deliberately: read, create a base, write a node, link two nodes, soft-remove a node,
 * and switch a base on or off. That is the set the user described — the model builds a
 * knowledge base, edits nodes, branches them, connects one node to another, and decides what
 * the Session should be reading — and nothing beyond it.
 *
 * Every write sets the node's `change` marker, because that marker is the only reason the
 * user can tell what the model touched. A tool that wrote silently would leave the panel
 * lying.
 *
 * Every write also invalidates the cached prompt outline, so the next assembly sees it. That
 * is a same-process call rather than a file watch: the writer and the cache live together.
 */

import { readFileSync } from 'node:fs'
import { appendFile, mkdir, readFile, stat } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { serialize, writeJson } from './fsjson.js'
import { log } from './log.js'
import { attachmentPage, attachmentPaths } from './attachments.js'
import {
  addLink,
  assertId,
  describeBase,
  describeAttachments,
  describeNode,
  DIRNAME,
  listBases,
  loadBase,
  putImage,
  newBase,
  pathFor,
  removeBase,
  removeLink,
  saveBase,
  setLinkNote,
  removeNode,
  upsertNode,
  writeBaseFile,
} from './store.js'
import {
  pruneNodeInject, pruneCollapsed, readAttachmentMode, DIARY_BASE_ID, diaryBaseFor, isDiaryBase, readDiary, readLive, readNames, readSelection, readSessionSelection, writeName,
  writeSelection,
} from './state.js'
import { sessionIdOf, sessionWorkspace } from './session.js'
import { knowledgeRoot } from './home.js'
import { invalidate, triggerOf, briefOf } from './outline.js'
import {
  ingestDocument,
  listKnowledge,
  reviewNode,
  saveNode,
  searchKnowledge,
  verifyKnowledge,
} from './brain/service.js'
import { metaSummary } from './brain/write.js'
import { LAYERS, STATES, STATE_LABELS, TYPES } from './brain/taxonomy.js'

/**
 * 工具读写的知识库根目录：所有 DSH 会话共用插件根下的全局知识库，不随会话工作区变化。
 * store/state/outline 会在传入的 root 下再拼 `.dsh-dev-knowledge`。
 */
function cwdOf() {
  return knowledgeRoot()
}

/**
 * 用户传入来源文件（图片、ingest 的 path）的解析基准：优先当前会话工作区，缺失时回退进程工作目录。
 * 仅用于解析/校验来源文件，写入与存储始终落在全局知识库根（cwdOf()）。
 */
function sourceRootOf(exec) {
  const cwd = sessionWorkspace(exec)
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : process.cwd()
}

/**
 * Refuse to touch a base that is switched off for this session.
 *
 * Three levels, matching how the panel reads them: a session's own list, the workspace default, and — when
 * there is no file at all — everything on. A switched-off base is still reachable by the user through the
 * panel; this only stops the model from working on something it cannot read.
 */
async function assertEnabled(cwd, baseId, sessionId, what) {
  // A diary belongs to the conversation keeping it. The outline hides it and the panel hides it; this stops a tool
  // that guesses the id from reaching it anyway. Reported as "no such base" rather than "not allowed", because to this
  // session it does not exist — and naming it would tell a model that something is there.
  if (isDiaryBase(baseId)) {
    // The diary a conversation may write is its own, named by a hash of its id. Another conversation's diary is not "switched
    // off" — it does not exist here, which is also what the error says.
    if (baseId !== diaryBaseFor(sessionId) || !(await readDiary(cwd, sessionId))) {
      throw new Error('there is no knowledge base "' + baseId + '" in this workspace')
    }
    // Keeping a diary means being able to write it. The enabled list is a different question — "is this base part of
    // the workspace's reading material" — and the diary answers to its own switch. Consulting both meant a session
    // that had just turned the diary on was still told the base was switched off, because the base existed before the
    // conversation did and so was never in its list.
    return
  }
  // Either it is there or it is not, and those are different answers. "switched off" for a base that does not exist sends the
  // model to a switch in the panel that is not there either.
  try {
    await loadBase(cwd, baseId)
  } catch {
    throw new Error('there is no knowledge base "' + baseId + '" in this workspace')
  }
  const enabled = await readSelection(cwd, sessionId)
  if (enabled === null || enabled.has(baseId)) return
  throw new Error(
    'knowledge base "' + baseId + '" is switched off, so it cannot be ' + what + '. '
    + 'Ask the user to switch it on in the knowledge panel if it should be. '
    + 'Do not write into it from memory: you cannot see what is already there.',
  )
}

/**
 * Copy one picture into the base and return the markdown line for it.
 *
 * The path is confined to the workspace on purpose: it is a model-supplied string, and without that check this becomes "copy any
 * readable file on this machine into a place the panel serves over HTTP".
 */
async function attachPicture(cwd, sourceRoot, asked) {
  const inside = resolve(sourceRoot, String(asked).trim())
  const root = resolve(sourceRoot)
  if (inside !== root && !inside.startsWith(root + sep)) {
    throw new Error('image must be a file inside this workspace: ' + root)
  }
  let size = 0
  try {
    size = (await stat(inside)).size
  } catch {
    throw new Error('no such file: ' + inside)
  }
  if (size > 8 * 1024 * 1024) throw new Error('image is larger than 8 MB')
  const saved = await putImage(cwd, inside)
  return { line: '![](' + saved.rel + ')', rel: saved.rel, bytes: saved.bytes }
}

/** Pictures a node points at. */
const IMAGE_MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' }

const BASE_PROP = {
  type: 'string',
  description: 'Knowledge base id, i.e. the file name under .dsh-dev-knowledge/ without .json.',
}

/** Read one base, one node, or list them all when `base` is omitted. */
const read = {
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        text: { type: 'string' },
        pictures: { type: 'array', items: { type: 'object', additionalProperties: true } },
      },
      required: ['text', 'pictures'],
    },
    render: (_args, value) => [
      { type: 'text', text: String((value && value.text) || '') },
      ...(((value && value.pictures) || []).map((ref) => ({ type: 'image', attachment: ref }))),
    ],
  },
  name: 'devkb_read',
  description:
    'Read a knowledge base: its tree of nodes with ids, titles, bodies, links, and which nodes '
    + 'still carry an unreviewed change marker. Omit `base` to list every base in this workspace, '
    + 'with a node and link count each. Read before writing, because every other tool here takes '
    + 'node ids that only this one tells you. '
    + 'Pass `node` to read a single node instead of the whole base: you get its body plus one line '
    + 'for everything it is connected to — its parent, its children, and its links — so following an '
    + 'association from the outline costs one node instead of a whole base. '
    + 'Attachment policy follows workspace settings: on-demand lists files only; required includes supported text and images. '
    + 'Use attachment to fetch one referenced asset and offset/limit to page text (up to 8000 characters).',
  parameters: {
    type: 'object',
    properties: {
      base: { ...BASE_PROP, description: BASE_PROP.description + ' Omit to list all.' },
      node: {
        type: 'string',
        description: 'A node id inside that base. Reads just this node and what it is connected to. '
          + 'The outline lists links as id pairs; this is how you find out what the other end says '
          + 'without pulling the whole base.',
      },
      attachment: { type: 'string', description: 'Exact assets/... path listed by this node. Requires base and node. Reads one file only.' },
      offset: { type: 'integer', minimum: 0, description: 'Text character offset, default 0.' },
      limit: { type: 'integer', minimum: 1, maximum: 8000, description: 'Maximum text characters, default 8000.' },
    },
    additionalProperties: false,
  },
  async execute(args, exec) {
    const cwd = cwdOf(exec)
    const mode = await readAttachmentMode(cwd)
    if (args?.attachment !== undefined && (!args.base || !args.node)) throw new Error('attachment requires base and node')
    if ((args?.offset !== undefined || args?.limit !== undefined) && args?.attachment === undefined) throw new Error('offset and limit require attachment')
    if (args && typeof args.base === 'string' && args.base.trim()) {
      const wanted = assertId(args.base.trim(), 'base id')
      // A base that is switched off is off for the model, not merely out of sight.
      await assertEnabled(cwd, wanted, sessionIdOf(exec), 'read')
      const { base } = await loadBase(cwd, wanted)
      const wantedNode = typeof args.node === 'string' && args.node.trim() ? args.node.trim() : null
      if (wantedNode) {
        const one = describeNode(base, wantedNode, briefOf, cwd, mode === 'required' && args.attachment === undefined)
        if (one === null) {
          // Not a silent empty string: that reads as "this node is empty", which is a different fact.
          throw new Error(
            'no node "' + wantedNode + '" in base "' + wanted + '". Read the base without `node` '
            + 'to see the ids it has.',
          )
        }
        const node = base.nodes.find((entry) => entry.id === wantedNode)
        if (args.attachment !== undefined) {
          if (!attachmentPaths(node).includes(args.attachment)) throw new Error('attachment must be an asset path referenced by this node')
          if (/\.(png|jpe?g|gif|webp)$/i.test(args.attachment)) return nodePictures(cwd, [node], [args.attachment])
          return { text: attachmentPage(cwd, node, args.attachment, args.offset, args.limit), pictures: [] }
        }
        return mode === 'required' ? nodePictures(cwd, [node], null, one) : { text: one, pictures: [] }
      }
      const attachments = base.nodes.filter((node) => attachmentPaths(node).length).map((node) =>
        'node ' + node.id + '\n' + describeAttachments(node, cwd, mode === 'required').join('\n')).join('\n')
      const text = describeBase(base) + (attachments ? '\n' + attachments : '')
      return mode === 'required' ? nodePictures(cwd, base.nodes, null, text) : { text, pictures: [] }
    }
    // The diary is one conversation's. A session that is not keeping one should not be told the base exists —
    // the same rule as the outline and the panel, in the third place a model can learn a base's name.
    const allBases = await listBases(cwd)
    const bases = (await readDiary(cwd, sessionIdOf(exec)))
      ? allBases
      : allBases.filter((base) => base.id !== DIARY_BASE_ID)
    if (bases.length === 0) {
      return { text: 'No knowledge bases in this workspace yet. Create one with devkb_create_base.', pictures: [] }
    }
    return { text: bases
      .map((base) => `${base.id} — ${base.name} (${base.nodes.length} nodes, ${base.links.length} links)`)
      .join('\n'), pictures: [] }
  },
}

/** Create a base, with one root node so it is usable immediately. */
const createBase = {
  name: 'devkb_create_base',
  description:
    'Create a new knowledge base. Use this when the user asks to start one, or when a topic '
    + 'clearly deserves its own base rather than another branch. The new base starts with a '
    + 'single root node, marked as an unreviewed addition.',
  parameters: {
    type: 'object',
    properties: {
      id: { ...BASE_PROP, description: 'Id for the new base: letters, digits and dashes, max 64. Becomes the file name.' },
      name: { type: 'string', description: 'Display name. Defaults to the id.' },
      first_title: { type: 'string', description: 'Title of the root node. Defaults to the display name.' },
      first_body: { type: 'string', description: 'Body of the root node.' },
    },
    required: ['id'],
    additionalProperties: false,
  },
  async execute(args, exec) {
    const cwd = cwdOf(exec)
    const id = assertId(String(args?.id ?? '').trim(), 'base id')
    // Not gated: a base being created is in no list yet, so there is nothing to be switched off.
    const existing = (await listBases(cwd)).find((base) => base.id === id)
    if (existing) throw new Error(`knowledge base "${id}" already exists`)
    const base = newBase(id, args?.name, args?.first_title, args?.first_body)
    // The root node is written by whoever created the base, and it was the one node in a new base with no
    // author. Set here rather than inside newBase, which has no idea who called it.
    const author = sessionIdOf(exec)
    if (author) base.nodes[0].by = author
    await pruneNodeInject(cwd, id, [])
    await pruneCollapsed(cwd, id, [])
    await saveBase(pathFor(cwd, id), base)
    invalidate(cwd)
    // Make it usable here, now.
    //
    // The session's own list was written when it started, so a base created afterwards is not in it and the next read or
    // write is refused as "switched off" — true of the list, false of the situation, and the user's only remedy was to
    // find the base in the panel and flip it by hand. A session with no list of its own is left alone: no list means
    // "all of them", and writing one here would turn that into a fixed list nobody asked for.
    try {
      // Either kind of list: this session's own, or the workspace default it inherits. Adding only to a session list left the
      // common case broken — no session file, a workspace list that does not name the new base, and the very next write refused.
      const own = await readSessionSelection(cwd, author)
      const current = own || (await readSelection(cwd, author))
      if (current && !current.has(id)) {
        await writeSelection(cwd, [...current, id], author)
      }
    } catch (error) {
      // Not worth failing the create for: the base exists, and the panel can still switch it on.
      log('FAIL adding a new base to the session list: ' + ((error && error.message) || error))
    }
    return `Created base "${id}" (${base.name}) with root node ${base.nodes[0].id}.`
  },
}

/** Create a node, or update one in place. */
const writeNode = {
  name: 'devkb_write',
  description:
    'Write one node. Omit `node` to append a new node (it is marked as an unreviewed addition); '
    + 'pass an existing node id to change its title, body or parent (it is marked as an unreviewed '
    + 'modification). '
    + 'Every node carries a five-way content `type` (doc-rag 文档RAG / memory 记忆·经验 / rule 规则·规范 / '
    + 'structured 结构化知识 / code 代码仓库), a `layer` (project 项目层 / standard 规范层 / global 全局层 / '
    + 'rejected 否证层), a verification `state` (unverified / verified / doubted / expired) and auto-built '
    + 'keyword layers (L1 type, L2 domain, L3 topic). Set `type` and `layer` deliberately; keywords are '
    + 'generated for you unless you pass them. '
    + 'A write whose content is byte-identical to an existing node is deduplicated (returns the existing '
    + 'id, nothing added); a write contradicting an existing node of the same layer and type is deferred '
    + 'to the pending queue instead of overwriting it — read both nodes and resolve with the user, then '
    + 'pass onConflict:"override" only when the user confirmed the old one is wrong. '
    + 'Decide `parent` on purpose; do not let it default. Both answers are right for different '
    + 'content: nodes that are genuinely peers belong side by side, and a base that is nothing but '
    + 'peers is a perfectly good base; a node that is a detail, a step, or one kind of an existing '
    + 'node belongs under that node. The question to ask about each new node is which of those it is '
    + '— if you would write "X: Y" and Y only makes sense as part of X, it is a child of X. The '
    + 'failure to avoid is neither flatness nor depth: it is answering that question the same way '
    + 'every time because the default is easier than deciding. '
    + 'The user sees these markers in the panel and reviews them there, so write only what the user '
    + 'asked for or what the evidence supports.',
  parameters: {
    type: 'object',
    properties: {
      session_name: {
        type: 'string',
        description: 'A short name for this conversation, e.g. what it is working on. Required the first '
          + 'time you write in a workspace, and used to label the nodes you write so the user can tell '
          + 'which session wrote what. After the first write it is ignored — the name does not change.',
      },
      base: BASE_PROP,
      node: { type: 'string', description: 'Existing node id to update. Omit to create a new node.' },
      title: { type: 'string', description: 'Node title. Required when creating.' },
      image: {
        type: 'string',
        description: 'Path to an image file inside this workspace (png/jpg/gif/webp/svg, up to 8 MB). It is copied into '
          + '.dsh-dev-knowledge/assets and a markdown line pointing at it is appended to the body.',
      },
      body: {
        type: 'string',
        description: 'Node body: the note itself. End it with a line beginning 「什么时候该想起它:」 — '
          + 'that line becomes the node\'s one-line summary in the prompt, and a note that does not say '
          + 'when it applies is a note that gets read too late to help.',
      },
      parent: {
        // A plain string rather than a string-or-null union: a union is one more thing a
        // parameter validator can reject, and "root" says the same thing unambiguously.
        type: 'string',
        description: 'Id of the parent node, or "root" for a top-level node. Re-parenting an '
          + 'existing node moves its whole subtree.',
      },
      type: {
        type: 'string',
        enum: TYPES,
        description: 'Content type: doc-rag 文档RAG / memory 记忆·经验 / rule 规则·规范 / structured 结构化知识 / '
          + 'code 代码仓库. Omit to let the system infer from title/body (default memory).',
      },
      layer: {
        type: 'string',
        enum: LAYERS,
        description: 'Ownership layer: project 项目层 / standard 规范层 / global 全局层 / rejected 否证层. '
          + 'Omit to infer (default project). Same layer + same type is the scope where contradictions are detected.',
      },
      state: {
        type: 'string',
        enum: STATES,
        description: 'Verification state. Default unverified for new nodes; prefer devkb_verify to change it '
          + 'after checking evidence, rather than writing state directly.',
      },
      tags: { type: 'array', items: { type: 'string' }, description: 'Short tags (up to 12) for filtering and retrieval.' },
      aliases: { type: 'array', items: { type: 'string' }, description: 'Alternative names / aliases (up to 12) so the node is found by other wording.' },
      keywords: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional explicit keywords (short domain/topic words, up to 16). Usually omit: L1/L2/L3 keywords '
          + 'are auto-generated from type, layer, tags, title and body.',
      },
      inject: {
        type: 'string',
        enum: ['always', 'on-demand'],
        description: 'always = 常驻注入（把正文/摘要放进系统提示，成本高但模型一定知道）；on-demand = 按需检索（默认）。',
      },
      onConflict: {
        type: 'string',
        enum: ['defer', 'override'],
        description: 'What to do when the write contradicts an existing node of the same layer/type. '
          + 'defer (default) puts it in the pending review queue; override writes anyway — use only after the '
          + 'user explicitly confirmed the old conclusion is wrong.',
      },
      onDuplicate: {
        type: 'string',
        enum: ['defer', 'override'],
        description: 'What to do when a new node is a near-duplicate (same base/type/layer, normalized title equal '
          + 'or body token Jaccard >= 0.85) of an existing node. defer (default) returns near-duplicate without writing; '
          + 'override writes anyway — use only after reading the existing node and confirming the new one is needed.',
      },
    },
    required: ['base'],
    additionalProperties: false,
  },
  async execute(args, exec) {
    const cwd = cwdOf(exec)
    const baseId = assertId(String(args?.base ?? '').trim(), 'base id')
    // A base that is switched off is off for the model, not merely out of sight.
    await assertEnabled(cwd, baseId, sessionIdOf(exec), 'written to')
    const { base } = await loadBase(cwd, baseId)
    const rawParent = args?.parent
    const parent = rawParent === undefined
      ? undefined
      : (rawParent === 'root' || rawParent === '' || rawParent === null ? null : String(rawParent).trim())
    // Named once. The name is stored with the layout, which is presentation: it labels nodes for the user
    // and never reaches the prompt.
    const sessionId = sessionIdOf(exec)
    const names = await readNames(cwd)
    const offered = typeof args?.session_name === 'string' ? args.session_name.trim().slice(0, 40) : ''
    if (sessionId && !names[sessionId] && !offered) {
      throw new Error(
        'before the first write in a workspace, pass session_name: a short name for this conversation, '
        + 'e.g. what you are working on. It labels the nodes you write so the user can tell which session '
        + 'wrote what. Write the node again with it.',
      )
    }
    if (sessionId && !names[sessionId] && offered) {
      await writeName(cwd, sessionId, offered)
    }

    // Whether this write revives a node that was marked removed: the panel draws it faded, and the reply should say the
    // opposite of what it said before rather than looking like an ordinary edit.
    const targetId = typeof args?.node === 'string' && args.node.trim() ? args.node.trim() : undefined
    const wasRemoved = targetId
      ? Boolean(base.nodes.find((entry) => entry.id === targetId && entry.change === 'removed'))
      : false
    // Pictures first: a bad path must fail before anything is written.
    let body = args?.body
    let attached = null
    if (typeof args?.image === 'string' && args.image.trim()) {
      attached = await attachPicture(cwd, sourceRootOf(exec), args.image)
      body = (typeof body === 'string' && body.length > 0 ? body.replace(/\s+$/, '') + '\n\n' : '') + attached.line
    }
    const picture = attached
      ? ` Attached ${attached.rel} (${Math.round(attached.bytes / 1024)} KB).`
      : ''
    if (!targetId) {
      await pruneNodeInject(cwd, base.id, base.nodes.map((entry) => entry.id))
      await pruneCollapsed(cwd, base.id, base.nodes.map((entry) => entry.id))
    }
    // 优先走大脑写入管线：判重（deduped）、冲突 DEFER（pending 队列）、元数据（五类/层/验证态/逐层关键词）、事件流。
    const result = await saveNode(cwd, {
      baseId: base.id,
      node: targetId,
      title: args?.title,
      body,
      parent,
      // Which session this is. The same lookup the outline cache uses, and the only handle that stays the
      // same across turns of one conversation.
      by: sessionId,
      eventBy: sessionId || 'agent',
      exec,
      writeMode: 'agent',
      args: {
        type: args?.type,
        layer: args?.layer,
        state: args?.state,
        tags: args?.tags,
        aliases: args?.aliases,
        keywords: args?.keywords,
        inject: args?.inject,
        onConflict: args?.onConflict,
        onDuplicate: args?.onDuplicate,
      },
    })
    if (result.action === 'deduped') {
      return `未新增：内容与已有节点 ${result.node.id} "${result.node.title}" 完全相同（deduped=true，base "${base.id}"，未写入）。`
        + '需要修改请传入该 node id 做更新；不要重复写。'
    }
    if (result.action === 'near-duplicate') {
      return `未新增：与已有节点 ${(result.similar || [result.node.id]).join('、')} 疑似重复`
        + `（${result.reason === 'title' ? '标题归一化相同' : '正文高度相似（Jaccard ≥ 0.85）'}，base "${base.id}"，未写入）。`
        + `请先 devkb_read 查看 ${result.node.id} "${result.node.title}"，补充该节点；`
        + '确认要新建时再带 onDuplicate:"override"（或 onConflict:"override"）重写。'
    }
    if (result.action === 'deferred') {
      return `未写入：与节点 ${result.node.id} "${result.node.title}" 可能冲突（同层同类型相反结论），已进入待复核队列`
        + ` ${result.pending?.id || ''}（.dsh-dev-knowledge/pending.json，base "${base.id}"）。`
        + '请先 devkb_read 读这两个节点，与用户确认哪条正确；确认旧结论作废后，再带 onConflict:"override" 重写。'
    }
    // Say when this landed, and whether the node is retrievable.
    //
    // The stamp is half of an answer to "is the outline I am reading newer than my write?". The other half is
    // on the outline's base header, and the two are meant to be compared: a test session could not tell
    // whether a node it had just written was already in the injected index, and the failure mode of guessing
    // wrong is to decide the write did not take and write it again — leaving duplicates in the base.
    //
    // In index mode a node is reached through its trigger line, so a body without one has nothing for the
    // model to match against, and nothing said so.
    const stamp = result.node.updatedAt || result.node.at ? ` (at ${result.node.updatedAt || result.node.at})` : ''
    const missingTrigger = result.node.body && String(result.node.body).trim() && !triggerOf(result.node.body).found
    const warning = missingTrigger
      ? '\n\n⚠ 这条没有触发行，所以它在索引模式下几乎不会被取到 —— 模型只有标题可以匹配。'
        + '在正文最后一行加一句：什么时候该想起它：<什么情况下这条适用>。'
      : ''
    const meta = metaSummary(result.node)
    if (wasRemoved) {
      return `Restored node ${result.node.id} "${result.node.title}" in base "${base.id}" — it had been marked removed.`
        + stamp + picture + warning + `\n分类：${meta}`
    }
    return (result.action === 'added'
      ? `Added node ${result.node.id} "${result.node.title}" to base "${base.id}".`
      : `Updated node ${result.node.id} "${result.node.title}" in base "${base.id}".`) + stamp + picture + warning
      + `\n分类：${meta}`
  },
}

/** Connect two nodes. */
const link = {
  name: 'devkb_link',
  description:
    'Link two nodes in the same base. A link is an association, not a parent-child relation: use '
    + 'it when one node refers to something another node explains, for example a step that says '
    + '"read the manual first" and the node that says where the manual lives. The link is drawn as '
    + 'a dashed line in the panel. '
    + 'A `note` is required, and it is most of the link\'s value. The note is what another session '
    + 'sees in its outline, and it is the only reason that session would ever follow the line: a link '
    + 'with nothing on it says "these two are related" and nothing about when following it is worth '
    + 'doing, which is not enough to act on. Write it the way you would write a trigger line — the '
    + 'situation in which the reader wants the other end. '
    + 'Call it again on the same pair to rewrite that note; the pair stays as it is and only the note '
    + 'changes, so a note that turned out to be wrong is worth fixing rather than living with.',
  parameters: {
    type: 'object',
    properties: {
      base: BASE_PROP,
      from: { type: 'string', description: 'Node id the association starts from.' },
      to: { type: 'string', description: 'Node id it points at.' },
      note: {
        type: 'string',
        description: 'One line on why they are related — and specifically, when following the link is '
          + 'useful. It reaches other sessions through the outline, so write it for a reader who has '
          + 'only the two titles.',
      },
    },
    required: ['base', 'from', 'to', 'note'],
    additionalProperties: false,
  },
  async execute(args, exec) {
    const cwd = cwdOf(exec)
    // A base that is switched off is off for the model, not merely out of sight.
    const baseId = assertId(String(args?.base ?? '').trim(), 'base id')
    await assertEnabled(cwd, baseId, sessionIdOf(exec), 'linked in')
    const path = pathFor(cwd, baseId)
    // The schema requires the key; it cannot require that the key says anything. An empty note is exactly the
    // failure this requirement exists to prevent, and it would otherwise pass silently — the same shape as the
    // missing trigger line, and the same reason it is checked here rather than trusted.
    const note = typeof args?.note === 'string' ? args.note.trim() : ''
    if (!note) {
      throw new Error(
        'devkb_link needs a note saying why these two nodes are related and when following the link is '
        + 'useful. It is not decoration: the note is what other sessions see in their outline, and a link '
        + 'with nothing on it cannot be acted on. Write it like a trigger line, then call this again.',
      )
    }
    const from = String(args?.from ?? '').trim()
    const to = String(args?.to ?? '').trim()

    // A second call on the same pair updates the note instead of refusing.
    //
    // It used to throw `already linked`, and that made a note permanent: the note is a sentence about *when*
    // following the link is useful, and those get rewritten as understanding improves. Refusing the rewrite
    // left only one way to fix a note — delete the link and draw it again — and this tool has no delete, so a
    // wrong note could only be corrected by editing the JSON by hand. Two sessions reported hitting that
    // before it was fixed here.
    //
    // The note stays required, including on an update: an empty one is still exactly the failure the
    // requirement exists to prevent.
    // 读—改—写整体串行，避免与并发写入互相覆盖。
    return serialize(path, async () => {
      const { base } = await loadBase(cwd, baseId)
      const pair = (link) => (link.from === from && link.to === to) || (link.from === to && link.to === from)
      const existing = base.links.find(pair)
      if (existing) {
        const before = typeof existing.note === 'string' ? existing.note : ''
        if (before === note) {
          return `${existing.from} <-> ${existing.to} in base "${base.id}" already carries exactly that note. `
            + 'Nothing changed.'
        }
        setLinkNote(base, { from, to, note })
        await writeBaseFile(path, base)
        invalidate(cwd)
        return `Updated the note on ${existing.from} <-> ${existing.to} in base "${base.id}".`
      }

      const added = addLink(base, { from, to, note })
      await writeBaseFile(path, base)
      invalidate(cwd)
      return `Linked ${added.from} <-> ${added.to} in base "${base.id}".`
    })
  },
}

/** Remove the association between two nodes. */
const unlink = {
  name: 'devkb_unlink',
  description:
    'Remove the association between two nodes. The nodes stay; only the dashed line goes. '
    + 'Use it when a note says the two are related and they are not, or when the connection was drawn by mistake. '
    + 'Removing a link a user drew by hand is a change they did not ask for — say so in your reply rather than doing it silently.',
  parameters: {
    type: 'object',
    properties: {
      base: BASE_PROP,
      from: { type: 'string', description: 'One end of the link.' },
      to: { type: 'string', description: 'The other end.' },
    },
    required: ['base', 'from', 'to'],
    additionalProperties: false,
  },
  async execute(args, exec) {
    const cwd = cwdOf(exec)
    const id = assertId(String(args?.base ?? '').trim(), 'base id')
    await assertEnabled(cwd, id, sessionIdOf(exec), 'unlinked')
    const path = pathFor(cwd, id)
    const from = String(args?.from ?? '').trim()
    const to = String(args?.to ?? '').trim()
    return serialize(path, async () => {
      const { base } = await loadBase(cwd, id)
      removeLink(base, { from, to })
      await writeBaseFile(path, base)
      invalidate(cwd)
      return `Removed the link between ${from} and ${to} in base "${base.id}". The nodes are unchanged.`
    })
  },
}

/** Soft-remove a node. */
const remove = {
  name: 'devkb_remove_node',
  description:
    'Mark a node as removed. The node is kept in the base and shown greyed out with a removal '
    + 'marker, so the user can see what went and undo it by hand; its children move up to its '
    + 'parent, and its links go away. Never use this to hide a mistake: tell the user instead.',
  parameters: {
    type: 'object',
    properties: {
      base: BASE_PROP,
      node: { type: 'string', description: 'Node id to mark as removed.' },
    },
    required: ['base', 'node'],
    additionalProperties: false,
  },
  async execute(args, exec) {
    const cwd = cwdOf(exec)
    // A base that is switched off is off for the model, not merely out of sight.
    const baseId = assertId(String(args?.base ?? '').trim(), 'base id')
    await assertEnabled(cwd, baseId, sessionIdOf(exec), 'changed')
    const path = pathFor(cwd, baseId)
    return serialize(path, async () => {
      const { base } = await loadBase(cwd, baseId)
      const node = removeNode(base, String(args?.node ?? '').trim())
      await writeBaseFile(path, base)
      invalidate(cwd)
      return `Marked node ${node.id} "${node.title}" as removed in base "${base.id}".`
    })
  },
}

/**
 * Switch a base on or off for this Session.
 *
 * An enabled base is the only thing injected into the system prompt, so this is what decides
 * whether the agent is reading a knowledge base at all. It is also the control the panel's
 * switches show — the panel reads the same file; it just cannot write it yet.
 */
const select = {
  name: 'devkb_select',
  description:
    'Switch a knowledge base on or off. Only the switched-on bases are put in the system prompt as '
    + 'an outline, which is how the knowledge actually reaches you in later turns. Use it when the '
    + 'user asks to enable, disable, or "start using" a base. The panel in the right sidebar shows '
    + 'the same switches.',
  parameters: {
    type: 'object',
    properties: {
      base: BASE_PROP,
      enabled: {
        type: 'boolean',
        description: 'true to switch it on, false to switch it off. Omit to toggle it.',
      },
    },
    required: ['base'],
    additionalProperties: false,
  },
  async execute(args, exec) {
    const cwd = cwdOf(exec)
    const id = assertId(String(args?.base ?? '').trim(), 'base id')
    const bases = await listBases(cwd)
    if (!bases.some((base) => base.id === id)) {
      throw new Error(`no knowledge base "${id}" in ${DIRNAME}/; check the id with devkb_read`)
    }

    const path = join(cwd, DIRNAME, 'selection.json')
    // 按文件路径串行读—改—写，并用 fsjson 原子写；保留 selection.json 中 order/inject/live/diary 等既有字段。
    const result = await serialize(path, async () => {
      let raw = {}
      let current = []
      try {
        const parsed = JSON.parse(await readFile(path, 'utf8'))
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          raw = parsed
          if (Array.isArray(raw.enabled)) current = raw.enabled.map(String)
          else current = bases.map((base) => base.id)
        } else {
          current = bases.map((base) => base.id)
        }
      } catch {
        // No selection file yet: start from every base being on, which is what the outline
        // module assumes while the file is missing.
        current = bases.map((base) => base.id)
      }
      const on = new Set(current)
      const wanted = typeof args?.enabled === 'boolean' ? args.enabled : !on.has(id)
      if (wanted) on.add(id)
      else on.delete(id)

      const nextEnabled = bases.map((base) => base.id).filter((candidate) => on.has(candidate))
      await writeJson(path, { ...raw, version: 1, enabled: nextEnabled })
      return { enabled: nextEnabled, wanted }
    })
    invalidate(cwd)
    return `Base "${id}" is now ${result.wanted ? 'on' : 'off'}. Enabled: ${result.enabled.join(', ') || '(none)'}.`
  },
}

/**
 * Take a whole base out of play.
 *
 * Separate from `devkb_remove_node`, which only marks a node: a base created by mistake
 * should stop existing, while a base full of work should not be one command away from gone.
 * This moves the file aside instead of unlinking it, and reports where it went.
 */
const removeBaseTool = {
  name: 'devkb_remove_base',
  description:
    'Remove one whole knowledge base. It is moved to .dsh-dev-knowledge/.removed/ rather than '
    + 'deleted, so it can be restored by hand, and it is dropped from the enabled set so nothing '
    + 'refers to a base that no longer exists. Use it to undo a base created by mistake, or when '
    + 'the user asks to get rid of one — not for retiring a single node, which is '
    + 'devkb_remove_node.',
  parameters: {
    type: 'object',
    properties: { base: BASE_PROP },
    required: ['base'],
    additionalProperties: false,
  },
  async execute(args, exec) {
    const cwd = cwdOf(exec)
    const id = assertId(String(args?.base ?? '').trim(), 'base id')
    // A base that is switched off is off for the model, not merely out of sight.
    await assertEnabled(cwd, id, sessionIdOf(exec), 'removed')
    const target = await removeBase(cwd, id)
    await pruneNodeInject(cwd, id, [])
    await pruneCollapsed(cwd, id, [])

    // Drop it from the enabled set too, or the selection would keep naming a base that no
    // longer lists — harmless to the outline, but a lie in the file.
    const selection = await readSelection(cwd)
    let dropped = false
    if (selection !== null && selection.has(id)) {
      selection.delete(id)
      await writeSelection(cwd, [...selection])
      dropped = true
    }
    invalidate(cwd)
    return `Removed base "${id}"${dropped ? ' (and switched it off)' : ''}. `
      + `It is at ${target} — move the file back into ${DIRNAME}/ to restore it.`
  },
}

/** 从工具参数里取检索过滤条件（空的丢掉）。 */
function filterArgs(args) {
  const filters = {}
  if (typeof args?.base === 'string' && args.base.trim()) filters.base = assertId(args.base.trim(), 'base id')
  if (typeof args?.layer === 'string' && args.layer) filters.layer = args.layer
  if (typeof args?.type === 'string' && args.type) filters.type = args.type
  if (typeof args?.state === 'string' && args.state) filters.state = args.state
  if (typeof args?.tag === 'string' && args.tag.trim()) filters.tag = args.tag.trim()
  if (typeof args?.keyword === 'string' && args.keyword.trim()) filters.keyword = args.keyword.trim()
  return filters
}

/** 命中条目的紧凑展示（工具文本）。 */
function formatHit(item, body) {
  const kw = (item.keywords || []).slice(0, 8).join('、')
  const lines = [`- ${item.nodeId} [${item.baseId}] ${item.title} — ${item.typeLabel || item.type} · ${item.layerLabel || item.layer} · ${item.stateLabel || item.state}`]
  if (kw) lines.push(`  关键词：${kw}`)
  if (item.matched && item.matched.length) lines.push(`  命中：${item.matched.join(' / ')}`)
  const text = body || item.snippet
  if (text) lines.push('  ' + String(text).replace(/\s+/g, ' ').trim().slice(0, 260))
  return lines.join('\n')
}

/** 两级检索核心：先关键词/层/类型/状态筛选，再 BM25 精排；返回可读文本。 */
const search = {
  name: 'devkb_search',
  description:
    'Search the knowledge bases (two-tier: filter + keyword prefilter on title/keywords/tags/aliases, then BM25 '
    + 'ranking over title/body). Returns node ids, base ids, type / layer / state labels, keywords, matched terms '
    + 'and a snippet. Search BEFORE writing: the same fact may already exist (dedup) or contradict an existing '
    + 'node (conflict). Omit filters to search all enabled bases. Chinese queries are tokenized into single chars '
    + 'and bigrams, so short queries like "交付 汇报" work. If there are no results the tool scanned everything and '
    + 'says so; if results are truncated it says completeness=false — never claim "there is none" without checking '
    + 'the note. Read a full node with devkb_read(base, node).',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Keywords or a short phrase; empty string lists hot nodes instead.' },
      base: { ...BASE_PROP, description: BASE_PROP.description + ' Omit to search every enabled base.' },
      layer: { type: 'string', enum: LAYERS, description: 'Restrict to one ownership layer.' },
      type: { type: 'string', enum: TYPES, description: 'Restrict to one of the five content types.' },
      state: { type: 'string', enum: STATES, description: 'Restrict to one verification state.' },
      tag: { type: 'string', description: 'Only nodes carrying this tag (exact, case-insensitive).' },
      keyword: { type: 'string', description: 'Only nodes whose keywords/tags/aliases/title contain this word.' },
      limit: { type: 'integer', minimum: 1, maximum: 20, description: 'Max results (default 8).' },
      offset: { type: 'integer', minimum: 0, description: 'Pagination offset (default 0).' },
      include_body: { type: 'boolean', description: 'Include full body in results (default false: snippet only).' },
    },
    required: ['query'],
    additionalProperties: false,
  },
  async execute(args, exec) {
    const cwd = cwdOf(exec)
    const query = typeof args?.query === 'string' ? args.query.trim() : ''
    const result = await searchKnowledge(cwd, query, {
      filters: filterArgs(args),
      limit: args?.limit,
      offset: args?.offset,
      includeBody: args?.include_body === true,
      onlyEnabled: true,
      sessionId: sessionIdOf(exec),
    })
    const lines = [`检索「${result.query}」：${result.total} 条${result.query ? '命中' : '节点'}`
      + `（预筛 ${result.tier1?.candidates ?? 0}/${result.tier1?.scanned ?? 0} → ${result.tier2?.stage || '精排'}）`]
    if (!result.items.length) {
      lines.push(result.note || '已扫描全部可检索节点，确实没有匹配。')
      lines.push('可尝试：去掉 layer/type/state 筛选，换更短的关键词，或用 devkb_list 按层/类型枚举。')
      return lines.join('\n')
    }
    for (const item of result.items) lines.push(formatHit(item, item.body))
    if (result.truncated) {
      lines.push(`⚠ 仅返回 ${result.returned}/${result.total} 条（completeness=false）：请加 limit/offset 或收紧筛选，不要据此断言「没有」`)
    }
    if (result.total === 0 && result.note) lines.push('提示：' + result.note)
    lines.push('读完整节点：devkb_read(base, node)。')
    return lines.join('\n')
  },
}

/** 无关键词枚举：list 是一等操作。 */
const list = {
  name: 'devkb_list',
  description:
    'Enumerate knowledge nodes without a keyword, filtered by layer / type / state / tag / keyword. Use it when you '
    + 'do not know what words are in the base yet (search needs words; list does not), or to browse one layer such as '
    + 'standard 规范层. Sorted by updated time by default. Node ids and base ids are included so you can follow up '
    + 'with devkb_read.',
  parameters: {
    type: 'object',
    properties: {
      base: { ...BASE_PROP, description: BASE_PROP.description + ' Omit to list every enabled base.' },
      layer: { type: 'string', enum: LAYERS },
      type: { type: 'string', enum: TYPES },
      state: { type: 'string', enum: STATES },
      tag: { type: 'string' },
      keyword: { type: 'string' },
      sort: { type: 'string', enum: ['updated', 'created', 'title', 'hits'], description: 'Sort order (default updated).' },
      limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Max nodes (default 30).' },
      offset: { type: 'integer', minimum: 0 },
    },
    additionalProperties: false,
  },
  async execute(args, exec) {
    const cwd = cwdOf(exec)
    const result = await listKnowledge(cwd, {
      filters: filterArgs(args),
      sort: args?.sort,
      limit: args?.limit ?? 30,
      offset: args?.offset ?? 0,
      onlyEnabled: true,
      sessionId: sessionIdOf(exec),
    })
    const byLayer = Object.entries(result.counts?.byLayer || {}).map(([key, count]) => `${key} ${count}`).join(' · ')
    const byType = Object.entries(result.counts?.byType || {}).map(([key, count]) => `${key} ${count}`).join(' · ')
    const lines = [`枚举：${result.total} 个节点（按层：${byLayer || '无'}；按类型：${byType || '无'}）`]
    if (!result.items.length) {
      lines.push('没有符合条件的节点。可去掉筛选，或先用 devkb_read 看库里有什么。')
      return lines.join('\n')
    }
    for (const item of result.items) lines.push(formatHit(item, item.snippet))
    if (!result.completeness) lines.push(`⚠ 仅返回 ${result.returned}/${result.total} 个，用 limit/offset 继续。`)
    lines.push('读完整节点：devkb_read(base, node)。')
    return lines.join('\n')
  },
}

/** 导入文档为一个 doc-rag 节点（文本提取 + 附件 + 分类/关键词 + 写入管线）。 */
const ingest = {
  name: 'devkb_ingest',
  description:
    'Ingest a document or text into a base as one doc-rag node (not chunked). Provide either `path` (a file inside '
    + 'this workspace: .md/.txt/.json/.csv/.html, or .docx/.pdf/.xlsx/.pptx) or `text`. The original file is saved '
    + 'as an attachment under .dsh-dev-knowledge/assets/ and referenced in the body; text is capped at 60000 chars '
    + '(the full original stays in the attachment). The node goes through the normal write pipeline: classification '
    + '(type doc-rag, layer, state unverified, L1/L2/L3 keywords), dedup, conflict check and event log. Prefer this '
    + 'over devkb_write when the user asked to "add this document to the knowledge base" — devkb_write is for notes '
    + 'you author. PDF text extraction is not supported and returns a warning; images are stored as attachments only.',
  parameters: {
    type: 'object',
    properties: {
      base: BASE_PROP,
      path: { type: 'string', description: 'File path inside the workspace to ingest.' },
      text: { type: 'string', description: 'Raw text to ingest instead of a file (name defaults to text.md).' },
      name: { type: 'string', description: 'Display file name (defaults to the basename of path, or text.md).' },
      title: { type: 'string', description: 'Node title. Defaults to the file name without extension.' },
      layer: { type: 'string', enum: LAYERS },
      tags: { type: 'array', items: { type: 'string' } },
      aliases: { type: 'array', items: { type: 'string' } },
      keywords: { type: 'array', items: { type: 'string' } },
      inject: { type: 'string', enum: ['always', 'on-demand'] },
      parent: { type: 'string', description: 'Parent node id, or "root" (default root).' },
      onConflict: { type: 'string', enum: ['defer', 'override'] },
    },
    required: ['base'],
    additionalProperties: false,
  },
  async execute(args, exec) {
    const cwd = cwdOf(exec)
    const baseId = assertId(String(args?.base ?? '').trim(), 'base id')
    await assertEnabled(cwd, baseId, sessionIdOf(exec), 'written to')
    const hasPath = typeof args?.path === 'string' && args.path.trim()
    const hasText = typeof args?.text === 'string' && args.text.length > 0
    if (!hasPath && !hasText) throw new Error('devkb_ingest 需要 path（工作区内文件）或 text（文本内容）之一')
    let bytes
    let name = typeof args?.name === 'string' && args.name.trim() ? args.name.trim() : ''
    if (hasPath) {
      const sourceRoot = sourceRootOf(exec)
      const inside = resolve(sourceRoot, String(args.path).trim())
      const root = resolve(sourceRoot)
      if (inside !== root && !inside.startsWith(root + sep)) throw new Error('file must be a file inside this workspace: ' + root)
      let info
      try {
        info = await stat(inside)
      } catch {
        throw new Error('no such file: ' + inside)
      }
      if (!info.isFile()) throw new Error('not a file: ' + inside)
      if (info.size > 8 * 1024 * 1024) throw new Error('file is larger than 8 MB: ' + inside)
      bytes = await readFile(inside)
      if (!name) name = inside.split(/[\\/]/).pop()
    } else {
      if (!name) name = 'text.md'
    }
    const parent = args?.parent === undefined
      ? null
      : (args.parent === 'root' || args.parent === '' || args.parent === null ? null : String(args.parent).trim())
    const outcome = await ingestDocument(cwd, {
      baseId,
      name,
      bytes,
      text: hasPath ? undefined : String(args.text),
      title: typeof args?.title === 'string' && args.title.trim() ? args.title.trim() : undefined,
      type: 'doc-rag',
      layer: args?.layer,
      tags: args?.tags,
      aliases: args?.aliases,
      keywords: args?.keywords,
      inject: args?.inject,
      parent,
      onConflict: args?.onConflict,
      by: sessionIdOf(exec) ?? null,
      exec,
      writeMode: sessionIdOf(exec) ? 'agent' : 'human',
      sourcePath: name,
    })
    const doc = outcome.doc || {}
    const detail = [
      doc.warning ? '⚠ ' + doc.warning : '',
      doc.attachment ? `附件：${doc.attachment}` : '',
      doc.bytes !== undefined ? `${Math.round(Number(doc.bytes) / 1024)} KB` : '',
    ].filter(Boolean).join(' · ')
    if (outcome.action === 'deduped') {
      return `未新增：内容与已有节点 ${outcome.node.id} "${outcome.node.title}" 完全相同（deduped=true）。`
        + (detail ? `\n${detail}` : '')
    }
    if (outcome.action === 'deferred') {
      return `未写入：与节点 ${outcome.node.id} "${outcome.node.title}" 可能冲突，已进入待复核队列（pending.json）。`
        + '请先读两个节点并与用户确认，再用 onConflict:"override" 重试。'
    }
    return `已导入文档为节点 ${outcome.node.id} "${outcome.node.title}"（base "${baseId}"，${outcome.action}）。`
      + `\n分类：${metaSummary(outcome.node)}` + (detail ? `\n${detail}` : '')
  },
}

/** 验证态复核 + 事件链校验。 */
const verify = {
  name: 'devkb_verify',
  description:
    'Record a verification verdict on a node, or verify the event chain when no node is given. With `base` and '
    + '`node`: appends a review entry { by, verdict, state, at, hash, evidence } to the node, updates its state '
    + '(verified 已复核 / doubted 存疑 / expired 已过期) and appends a review event. With neither: checks the '
    + 'events.jsonl hash chain, returns event counts by type and the pending review queue. `by` is required — a '
    + 'verification is a structured fact, not an anonymous claim; it defaults to the current session id.',
  parameters: {
    type: 'object',
    properties: {
      base: { ...BASE_PROP, description: BASE_PROP.description + ' Required with node.' },
      node: { type: 'string', description: 'Node id to review. Omit to verify the event chain instead.' },
      verdict: { type: 'string', enum: ['verified', 'doubted', 'expired'], description: 'Review outcome (default verified).' },
      by: { type: 'string', description: 'Who reviewed it: session or sub-agent id. Defaults to the current session id.' },
      evidence: { type: 'string', description: 'Short evidence / reason for the verdict.' },
    },
    additionalProperties: false,
  },
  async execute(args, exec) {
    const cwd = cwdOf(exec)
    const nodeId = typeof args?.node === 'string' && args.node.trim() ? args.node.trim() : ''
    if (nodeId) {
      const baseId = assertId(String(args?.base ?? '').trim(), 'base id')
      await assertEnabled(cwd, baseId, sessionIdOf(exec), 'verified')
      const by = (typeof args?.by === 'string' && args.by.trim()) || sessionIdOf(exec) || ''
      if (!by) {
        throw new Error('devkb_verify 复核节点需要 by（谁复核的）—— 这是结构化事实，不接受空声明。修复步骤：1. 传 by: "<session-id>"；2. 重试')
      }
      const result = await reviewNode(cwd, {
        baseId,
        node: nodeId,
        verdict: args?.verdict || 'verified',
        by,
        evidence: args?.evidence,
      })
      const evidence = result.review.evidence ? `，证据：${result.review.evidence}` : ''
      return `已记录复核：${baseId}/${nodeId} → ${result.review.verdict}（${STATE_LABELS[result.node.state] || result.node.state}；`
        + `by ${by}${evidence}；共 ${result.node.reviews.length} 条 reviews；事件已追加）。`
    }
    const report = await verifyKnowledge(cwd)
    const byType = Object.entries(report.byType || {}).map(([key, count]) => `${key} ${count}`).join(' · ') || '无'
    const lines = [
      report.ok ? '事件链有效：events.jsonl 哈希链完整。' : `事件链异常：${(report.chain && report.chain.error) || '校验失败'}`,
      `事件总数：${report.events}（按类型：${byType}）`,
      `待复核队列：${report.pendingCount} 条`,
    ]
    for (const item of (report.pending || []).slice(0, 8)) {
      lines.push(`- ${item.id} ${item.candidate?.title || ''} ↔ 冲突节点 ${item.conflictsWith || '?'}（${item.at || ''}）`)
    }
    if (report.pendingCount > 8) lines.push(`（其余 ${report.pendingCount - 8} 条见 .dsh-dev-knowledge/pending.json）`)
    return lines.join('\n')
  },
}

/** Every tool this bundle contributes, in the order they are worth reading. */
async function nodePictures(cwd, nodes, selected = null, text = '') {
  const all = [...new Set(nodes.flatMap(attachmentPaths))].filter((path) => /\.(png|jpe?g|gif|webp)$/i.test(path))
    .filter((path) => !selected || selected.includes(path))
  const rels = all.slice(0, 6)
  const notes = [text]
  if (all.length > 6) notes.push('Only the first 6 pictures are included; fetch remaining pictures individually with devkb_read attachment.')
  if (!rels.length) return { text: text || 'No supported pictures on these nodes.', pictures: [] }
  if (!hostAttachments) return { text: notes.concat('Pictures were NOT delivered: host attachment service is unavailable.').join('\n'), pictures: [] }
  const files = []
  for (const rel of rels) {
    const suffix = '.' + rel.split('.').pop().toLowerCase().replace('jpeg', 'jpg')
    try {
      files.push({ data: readFileSync(resolve(cwd, '.dsh-dev-knowledge', rel)), mediaType: IMAGE_MIME[suffix], name: rel.split('/').pop() })
    } catch {
      notes.push('Picture missing or unreadable: ' + rel)
    }
  }
  if (!files.length) return { text: notes.join('\n'), pictures: [] }
  try {
    const saved = await hostAttachments.saveImages(files)
    const pictures = (Array.isArray(saved) ? saved : []).map((ref) => ref.image || ref)
    notes.push(pictures.length + ' picture(s) delivered: ' + files.map((file) => file.name).join(', '))
    if (pictures.length !== files.length) notes.push('Warning: the host returned fewer pictures than requested.')
    return { text: notes.join('\n'), pictures }
  } catch (error) {
    return { text: notes.concat('Pictures were NOT delivered: ' + error.message).join('\n'), pictures: [] }
  }
}

const showImages = {
  name: 'devkb_show_images',
  description: 'Show the pictures attached to a node. devkb_read gives their paths; this hands the pictures themselves to the '
    + 'model, so a screenshot in a note can be looked at without guessing which file matters.',
  parameters: {
    type: 'object',
    properties: {
      base: BASE_PROP,
      node: { type: 'string', description: 'Node id whose pictures to show.' },
    },
    required: ['base', 'node'],
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        text: { type: 'string' },
        pictures: { type: 'array', items: { type: 'object', additionalProperties: true } },
      },
      required: ['text', 'pictures'],
    },
    render: (_args, value) => [
      { type: 'text', text: String((value && value.text) || '') },
      ...(((value && value.pictures) || []).map((ref) => ({ type: 'image', attachment: ref }))),
    ],
  },
  isConcurrencySafe: () => true,
  async execute(args, exec) {
    const cwd = cwdOf(exec)
    const wanted = assertId(String((args && args.base) || '').trim(), 'base id')
    await assertEnabled(cwd, wanted, sessionIdOf(exec), 'read')
    const { base } = await loadBase(cwd, wanted)
    const id = String((args && args.node) || '').trim()
    const node = base.nodes.find((entry) => entry.id === id)
    if (!node) throw new Error('no node "' + id + '" in base "' + wanted + '"')
    return nodePictures(cwd, [node])
  },
}

const RAW_TOOLS = [read, search, list, createBase, writeNode, ingest, verify, link, unlink, remove, select, removeBaseTool, showImages]

/**
 * Append one line describing a tool call, so a session's use of the base can be read afterwards.
 *
 * Deliberately terse: one line per call, with what it touched. This is a log for reading, not a store
 * for querying.
 */
/**
 * Read the activity log back into records.
 *
 * Lives next to `note` on purpose: the writer and the reader are the two halves of one format, and splitting them
 * across files is how a field list drifts. The separator is padded with two spaces on each side so a session id or
 * a node title containing a pipe does not split a record in half.
 *
 * `what` is optional — `devkb_link` records only the base — so the tail is read from the end and the middle is
 * whatever is left.
 */
export function parseActivity(text) {
  const out = []
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim()
    if (!line) continue
    const parts = line.split('  |  ')
    if (parts.length < 4) continue
    const took = parts[parts.length - 1]
    const what = parts.length > 4 ? parts.slice(3, -1).join('  |  ') : ''
    out.push({
      at: parts[0],
      session: parts[1],
      tool: parts[2],
      what,
      took,
    })
  }
  return out
}

/** The field separator, shared by the writer and the reader. Padded so a title containing a pipe cannot break a row. */
const ACTIVITY_SEP = '  |  '

/** One line of `activity.log`, from the pieces a record has. */
function activityRecord(at, sessionId, tool, what, tail) {
  // Placeholders rather than omission: a dropped field shifts every column after it, which is how a line ends up reading
// `kb-verify,,3ms`.
return [at, sessionId || '(no session)', tool, what || '-', tail || '-'].join(ACTIVITY_SEP)
}

/** A timestamp in the same shape the records use, local time. */
function activityStamp() {
  const two = (value) => String(value).padStart(2, '0')
  const now = new Date()
  return now.getFullYear() + '-' + two(now.getMonth() + 1) + '-' + two(now.getDate())
    + ' ' + two(now.getHours()) + ':' + two(now.getMinutes()) + ':' + two(now.getSeconds())
}

/**
 * A record written before the tool runs, so a reader can tell "running now" from "has not happened yet".
 *
 * Only written when the workspace asks for it — see `readLive`. It doubles the file's growth, and the finished record
 * is the one an audit needs; this one exists for the panel's live line.
 */
async function noteStart(cwd, sessionId, tool, args) {
  try {
    const what = [args && args.base, args && args.node, args && args.title, args && args.attachment]
      .filter((part) => typeof part === 'string' && part).join(' / ')
    const file = join(cwd, '.dsh-dev-knowledge', 'activity.log')
    await mkdir(dirname(file), { recursive: true })
    await appendFile(file, activityRecord(activityStamp(), sessionId, tool, what, 'running') + '\n', 'utf8')
  } catch {
    // Same rule as the finished record: a log is not worth failing a tool for, and a missing start line only costs
    // the live indicator for that one call.
  }
}

let noteFailed = false

async function note(cwd, sessionId, tool, args, result, took, error) {
  try {
    // The id, when this call did not carry one: a create has no id until it has run, and the returned sentence
    // names it (`Added node o46 "..."`). Reading our own sentence is a coupling — it breaks silently if the wording
    // changes — but the alternative is a panel line that cannot be taken back to a node.
    const resultId = !(args && args.node) && typeof result === 'string'
      ? (/(?:node)\s+([A-Za-z0-9][A-Za-z0-9_-]*)/.exec(result) || [])[1]
      : undefined
    // Joined here, not left as an array: an array reaching the record becomes `a,b,c` through toString, which is what made
    // the log read like a list of ids glued together.
    const what = [args && args.base, (args && args.node) || resultId, args && args.title, args && args.attachment]
      .filter((part) => typeof part === 'string' && part).join(' / ')
    const shape = result === undefined || result === null ? ''
      : typeof result === 'string' ? ' ' + result.length + ' chars'
        : typeof result.text === 'string' ? ' ' + result.text.length + ' chars ' + (result.pictures || []).length + ' pictures'
          : ' ' + typeof result
    const outcome = error ? ' FAILED ' + (error.message || error) : shape
    const line = activityRecord(activityStamp(), sessionId, tool, what, took + 'ms' + outcome)
    const file = join(cwd, '.dsh-dev-knowledge', 'activity.log')
    await mkdir(dirname(file), { recursive: true })
    await appendFile(file, line + '\n', 'utf8')
  } catch (error) {
    // A log is not worth failing a tool for, so this does not rethrow. But it does report — once — because
    // swallowing silently is how a broken instrument came to look exactly like an unused one: every call
    // threw a ReferenceError and the file stayed empty.
    if (!noteFailed) {
      noteFailed = true
      log('FAIL writing the activity log (reporting once): ' + ((error && error.message) || error))
    }
  }
}

/** Set once the tool exec shape has been reported. */
let execShapeLogged = false

/** The same tools, with each call recorded. */
/**
 * The host attachment service, handed in by index.js. It is the only route from a file on disk to an image block in a
 * tool result; null when the host does not expose it, and every use is guarded.
 */
let hostAttachments = null

export function useHostAttachments(service) {
  hostAttachments = service && typeof service.saveImages === 'function' ? service : null
}

export const TOOLS = RAW_TOOLS.map((tool) => Object.assign({}, tool, {
  async execute(args, exec) {
    const started = Date.now()
    // Once: what a tool's exec actually carries. The provider finds the id on its agent and this does not,
    // and the two are supposed to be looking at the same object.
    if (!execShapeLogged) {
      execShapeLogged = true
      const shape = (value, label) => {
        try {
          return label + '=[' + Object.keys(value || {}).join(',') + ']'
        } catch {
          return label + '=(unreadable)'
        }
      }
      const agent = exec && exec.agent
      const session = agent && agent.session
      log('tool exec shape: exec=' + shape(exec, '')
        + ' agent=' + (agent ? Object.keys(agent).join(',') : 'none')
        + ' session=' + (session ? Object.keys(session).join(',') : 'none')
        + ' header=' + (session && session.header ? Object.keys(session.header).join(',') : 'none')
        + ' id-found=' + JSON.stringify(sessionIdOf(agent)))
    }
    try {
      // The start line is written only when this workspace asked for it. Reading the switch costs one small file read
      // per call, which is the price of not caching a setting the user can flip while the process runs.
      const live = await readLive(cwdOf(exec))
      if (live) await noteStart(cwdOf(exec), sessionIdOf(exec), tool.name, args)
      const result = await tool.execute(args, exec)
      await note(cwdOf(exec), sessionIdOf(exec), tool.name, args, result, Date.now() - started, null)
      return result
    } catch (error) {
      await note(cwdOf(exec), sessionIdOf(exec), tool.name, args, null, Date.now() - started, error)
      throw error
    }
  },
}))
