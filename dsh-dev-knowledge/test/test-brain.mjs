// 大脑层回归：分类/逐层关键词 → 写入管线（判重/冲突 DEFER/事件流）→ 文档入库 → 两级检索 → 复核。
//
// 用临时工作区，不碰任何真实知识库；每个断言都指向一个可观察的落盘结果或返回字段。
//
// 运行：node test/test-brain.mjs

import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { newBase, pathFor, saveBase, loadBase, listBases } from '../lib/store.js'
import { createHandler } from '../lib/routes.js'
import { isolateProcess } from './test-support.mjs'
import {
  buildKeywordLayers,
  normalizeLayer,
  normalizeState,
  normalizeType,
  TYPE_LABELS,
} from '../lib/brain/taxonomy.js'
import { extractKeywords, BM25Index } from '../lib/brain/bm25.js'
import { conflictWith, readPending } from '../lib/brain/write.js'
import { verifyEvents, readEvents } from '../lib/brain/events.js'
import {
  ingestDocument,
  listKnowledge,
  reviewNode,
  saveNode,
  searchKnowledge,
  verifyKnowledge,
} from '../lib/brain/service.js'

let passed = 0
let failed = 0
function check(name, ok, detail) {
  if (ok) {
    passed += 1
    console.log('  ok   ' + name)
  } else {
    failed += 1
    console.log('  FAIL ' + name + (detail !== undefined ? '  <- ' + String(detail) : ''))
  }
}

const isolation = isolateProcess('brain')
const cwd = mkdtempSync(join(tmpdir(), 'devkb-brain-'))
process.env.DSH_DEV_KNOWLEDGE_ROOT = cwd
const otherWorkspace = mkdtempSync(join(tmpdir(), 'devkb-brain-other-'))
console.log('workspace: ' + cwd + '\n')

// --- 分类与逐层关键词 -----------------------------------------------------------
console.log('taxonomy')
check('五种分类齐全', ['doc-rag', 'memory', 'rule', 'structured', 'code'].every((type) => typeof TYPE_LABELS[type] === 'string'))
check('显式类型原样保留', normalizeType('rule', '随便什么标题', '') === 'rule')
check('标题含「必须」时默认归为 rule', normalizeType(undefined, '必须遵守的提交规范', '') === 'rule')
check('标题含「源码」时默认归为 code', normalizeType(undefined, 'client 源码结构', '') === 'code')
check('指定了 layer 就归一', normalizeLayer('global', '', '') === 'global')
check('未知 layer 回退 project', normalizeLayer('nonsense', '', '') === 'project')
check('state 归一 verified', normalizeState('verified', 'unverified') === 'verified')
check('未知 state 回退 fallback', normalizeState('nonsense', 'unverified') === 'unverified')

const built = buildKeywordLayers({
  type: 'rule', layer: 'standard', tags: ['提交规范'], aliases: ['commit'], title: '提交规范必须带 type',
  body: '提交信息必须使用 type: 内容 的格式。', path: 'docs/git.md', source: 'git.md',
}, extractKeywords)
check('L1 是类型层', built.layers.L1 && built.layers.L1.keywords.includes('规则·规范'), JSON.stringify(built.layers.L1))
check('L2 是领域层（取路径/来源首段）', built.layers.L2 && built.layers.L2.keywords.length > 0 && built.layers.L2.keywords.includes('docs'), JSON.stringify(built.layers.L2))
check('L3 是主题层', built.layers.L3 && built.layers.L3.keywords.length > 0, JSON.stringify(built.layers.L3))

// --- BM25 ------------------------------------------------------------------------
console.log('\nbm25')
const index = new BM25Index()
index.add({ id: 'a', title: '发布流程', body: '发布前必须跑通测试与检查，然后打标签。', keywords: ['发布'], keywordLayers: { L1: { keywords: ['流程'] }, L2: { keywords: ['release'] }, L3: { keywords: ['检查'] } } })
const hit = index.search('发布 测试', 5)
check('中文关键词命中', hit.length === 1 && hit[0].id === 'a', JSON.stringify(hit))
const index2 = new BM25Index()
index2.add({ id: 'b', title: '部署方式', body: '部署采用同步方式。' })
index2.add({ id: 'c', title: '数据库', body: '数据库连接池配置。' })
check('按词频区分相关度', index2.search('部署 同步')[0].id === 'b')
index2.remove('b')
check('remove 后不再命中', index2.search('部署').length === 0)

// --- 写入管线 --------------------------------------------------------------------
console.log('\nwrite pipeline')
await saveBase(pathFor(cwd, 'notes'), newBase('notes', '笔记', '根说明', '这是一个测试库。'))
const created = await saveNode(cwd, {
  baseId: 'notes', title: '发布前必须跑检查', body: '发布前必须跑通 npm run check 并确认全部通过。',
  args: { type: 'rule', layer: 'standard', tags: ['发布'], keywords: ['发布', '检查'] },
  by: 'test-agent',
})
check('新节点写入成功', created.action === 'added' && created.node.id, JSON.stringify(created.action))
check('元数据写入节点', created.node.type === 'rule' && created.node.layer === 'standard' && created.node.state === 'unverified')
check('关键字保留', Array.isArray(created.node.keywords) && created.node.keywords.includes('发布'), JSON.stringify(created.node.keywords))
check('逐层关键词落盘', created.node.keywordLayers && created.node.keywordLayers.L1 && created.node.keywordLayers.L3, JSON.stringify(created.node.keywordLayers || null))
check('内容指纹落盘', typeof created.node.contentHash === 'string' && created.node.contentHash.length === 64)
check('存在 event 流', existsSync(join(cwd, '.dsh-dev-knowledge', 'events.jsonl')))
const chain1 = await verifyEvents(join(cwd, '.dsh-dev-knowledge'))
check('事件哈希链有效', chain1.ok === true, JSON.stringify(chain1))

const dedup = await saveNode(cwd, {
  baseId: 'notes', title: '发布前必须跑检查', body: '发布前必须跑通 npm run check 并确认全部通过。',
})
check('相同内容判重', dedup.action === 'deduped' && dedup.node.id === created.node.id, JSON.stringify(dedup.action))
const afterDedup = await loadBase(cwd, 'notes')
check('判重不新增节点', afterDedup.base.nodes.length === 2, String(afterDedup.base.nodes.length))

check('冲突判据：同步 vs 异步', conflictWith(
  { type: 'rule', layer: 'standard', title: '部署使用异步方式', body: '部署使用异步方式执行。' },
  { type: 'rule', layer: 'standard', title: '部署使用同步方式', body: '部署使用同步方式执行。' },
) === true)
check('冲突判据：同向不冲突', conflictWith(
  { type: 'rule', layer: 'standard', title: '部署使用同步方式', body: '部署使用同步方式执行。' },
  { type: 'rule', layer: 'standard', title: '部署使用同步方式', body: '部署使用同步方式执行。' },
) === false)

const syncNode = await saveNode(cwd, {
  baseId: 'notes', title: '部署使用同步方式', body: '部署使用同步方式执行，保证顺序。',
  args: { type: 'rule', layer: 'standard' },
})
check('对立断言先写入成功', syncNode.action === 'added', JSON.stringify(syncNode.action))
const defer = await saveNode(cwd, {
  baseId: 'notes', title: '部署使用异步方式', body: '部署使用异步方式执行，保证顺序。',
  args: { type: 'rule', layer: 'standard' },
})
check('对立断言被 DEFER', defer.action === 'deferred', JSON.stringify(defer.action))
const pending = await readPending(cwd)
check('待复核队列有 1 条', pending.length === 1 && pending[0].conflictsWith === syncNode.node.id, JSON.stringify(pending))
const afterDefer = await loadBase(cwd, 'notes')
check('DEFER 不写入既有节点', afterDefer.base.nodes.length === 3, String(afterDefer.base.nodes.length))
const override = await saveNode(cwd, {
  baseId: 'notes', title: '部署使用同步方式与异步方式说明', body: '这里只补充说明，不构成冲突。',
  args: { type: 'rule', layer: 'standard', onConflict: 'override' },
})
check('onConflict=override 可跳过冲突检查', override.action === 'added', JSON.stringify(override.action))

let subagentRejected = false
try {
  await saveNode(cwd, {
    baseId: 'notes', title: '子代理写的', body: '不应写入',
    exec: { agent: { session: { header: { delegationDepth: 1 } } } },
  })
} catch (error) {
  subagentRejected = /子代理|委派/.test(error.message)
}
check('子代理拒绝写库', subagentRejected)

// --- 更新节点 --------------------------------------------------------------------
const noteBase = await loadBase(cwd, 'notes')
const editable = noteBase.base.nodes.find((node) => node.title === '根说明')
const updated = await saveNode(cwd, {
  baseId: 'notes', node: editable.id, title: '根说明（更新）', body: '这是一个测试库，已更新。',
  args: { type: 'memory', layer: 'project' },
})
check('更新既有节点', updated.action === 'updated' && updated.node.title === '根说明（更新）', JSON.stringify(updated.action))
const afterUpdate = await loadBase(cwd, 'notes')
check('更新不新增节点', afterUpdate.base.nodes.length === 4, String(afterUpdate.base.nodes.length))

// --- 文档入库 --------------------------------------------------------------------
console.log('\ningest')
const ingested = await ingestDocument(cwd, {
  baseId: 'notes', name: '架构说明.md',
  text: '# 架构说明\n\n检索采用两级流程：第一层预筛候选，第二层 BM25 精排。\n\n发布必须跑通检查。',
  title: '架构说明', tags: ['检索'],
})
check('文档入库成功', ingested.action === 'added', JSON.stringify(ingested.action))
check('默认归为 doc-rag', ingested.node.type === 'doc-rag', ingested.node.type)
check('默认未验证态', ingested.node.state === 'unverified', ingested.node.state)
check('正文含文档内容', ingested.node.body.includes('两级流程'), ingested.node.body.slice(0, 60))
check('原文件保存为附件', Boolean(ingested.doc.attachment) && existsSync(join(cwd, '.dsh-dev-knowledge', ingested.doc.attachment)), JSON.stringify(ingested.doc))
check('正文带附件引用', ingested.node.body.includes(ingested.doc.attachment), ingested.node.body.slice(-40))
check('来源记录文件名', ingested.node.source === '架构说明.md', ingested.node.source)
check('文档正文可被关键词命中', ingested.node.keywords.includes('检索') || (ingested.node.keywordLayers && JSON.stringify(ingested.node.keywordLayers).includes('检索')), JSON.stringify(ingested.node.keywordLayers))

const dupDoc = await ingestDocument(cwd, {
  baseId: 'notes', name: '架构说明.md',
  text: '# 架构说明\n\n检索采用两级流程：第一层预筛候选，第二层 BM25 精排。\n\n发布必须跑通检查。',
})
check('同一文档重复导入不新增', dupDoc.action === 'deduped', JSON.stringify(dupDoc.action))

// --- 两级检索 --------------------------------------------------------------------
console.log('\nsearch')
const search = await searchKnowledge(cwd, '两级 检索', { limit: 10 })
check('检索返回信封', typeof search.ok === 'boolean' && Array.isArray(search.items), JSON.stringify(Object.keys(search)))
check('Tier1 预筛有候选', search.tier1 && search.tier1.candidates >= 1 && search.tier1.matchedTitleOrKeyword === true, JSON.stringify(search.tier1))
check('Tier2 精排有结果', search.tier2 && search.tier2.scored >= 1 && search.items.length >= 1, JSON.stringify(search.tier2))
check('命中架构说明', search.items.some((item) => item.title === '架构说明'), JSON.stringify(search.items.map((item) => item.title)))
check('结果带分类/层/状态/关键词', search.items[0].type && search.items[0].layer && search.items[0].state && Array.isArray(search.items[0].keywords), JSON.stringify(search.items[0]))
check('结果不含正文（默认）', search.items.every((item) => item.body === undefined), JSON.stringify(search.items[0].body))
check('检索给出计数与完整性', search.counts && search.counts.byType && typeof search.completeness === 'boolean' && search.total >= 1, JSON.stringify({ counts: search.counts, completeness: search.completeness, total: search.total }))

const byType = await searchKnowledge(cwd, '', { filters: { type: 'rule' } })
check('filter type=rule 只返回规则', byType.items.length > 0 && byType.items.every((item) => item.type === 'rule'), JSON.stringify(byType.items.map((item) => item.type)))
const byState = await searchKnowledge(cwd, '', { filters: { state: 'unverified' } })
check('filter state=unverified 只返回未验证', byState.items.length > 0 && byState.items.every((item) => item.state === 'unverified'))
const byKeyword = await searchKnowledge(cwd, '', { filters: { keyword: '发布' } })
check('filter keyword 命中含该关键词的节点', byKeyword.items.length >= 1 && byKeyword.items.some((item) => item.title === '发布前必须跑检查'), JSON.stringify(byKeyword.items.map((item) => item.title)))
const noHit = await searchKnowledge(cwd, 'zzqqxxyy')
check('无命中返回空而不是报错', noHit.items.length === 0 && noHit.ok === true)

const listed = await listKnowledge(cwd, { limit: 50 })
check('listKnowledge 列出全部节点', listed.items.length === 5, String(listed.items.length))
check('list 带类型计数', listed.counts && listed.counts.byType && typeof listed.counts.byType === 'object', JSON.stringify(listed.counts))

// --- 复核与事件校验 --------------------------------------------------------------
console.log('\nreview & verify')
const reviewed = await reviewNode(cwd, { baseId: 'notes', node: ingested.node.id, verdict: 'verified', by: 'reviewer-1', evidence: '跑过 npm run check' })
check('复核迁移到 verified', reviewed.node.state === 'verified' && reviewed.previousState === 'unverified', reviewed.node.state)
check('复核记录追加 reviews', Array.isArray(reviewed.node.reviews) && reviewed.node.reviews.length === 1 && reviewed.node.reviews[0].evidence === '跑过 npm run check')
const doubtful = await reviewNode(cwd, { baseId: 'notes', node: ingested.node.id, verdict: 'refuted', by: 'reviewer-2' })
check('反驳迁移到 doubted', doubtful.node.state === 'doubted', doubtful.node.state)

const verify = await verifyKnowledge(cwd)
check('verifyKnowledge 链有效', verify.ok === true, JSON.stringify(verify.chain))
check('事件里有 write 与 review', verify.byType.write === 5 && verify.byType.review === 2, JSON.stringify(verify.byType))
check('待复核队列仍可读', verify.pendingCount === 1, String(verify.pendingCount))
const events = await readEvents(join(cwd, '.dsh-dev-knowledge'))
check('事件数量与写入/复核次数一致', events.length === verify.events && events.length === 7, String(events.length))

// 篡改事件流后必须报错，而不是静默通过。
const eventPath = join(cwd, '.dsh-dev-knowledge', 'events.jsonl')
const original = readFileSync(eventPath, 'utf8')
const tampered = original.replace('"verified"', '"doubted"')
writeFileSync(eventPath, tampered, 'utf8')
const broken = await verifyKnowledge(cwd)
check('篡改事件后链校验失败', broken.ok === false, JSON.stringify(broken.chain))
writeFileSync(eventPath, original, 'utf8')
const restored = await verifyKnowledge(cwd)
check('还原事件后链校验恢复', restored.ok === true)

// --- 全局语义：不同工作区会话的 /state 与 /workspaces 指向同一份全局知识 --------------------
console.log('\nglobal routes')
const routeEvents = []
const handle = createHandler({
  sessions: { get: (id) => id === 'brain-a' ? { header: { id, cwd } } : id === 'brain-b' ? { header: { id, cwd: otherWorkspace } } : undefined },
  get: (service) => service === 'sessionPersistence' ? {
    open: async () => { routeEvents.push('open'); throw new Error('persistence must not be opened for global routes') },
  } : undefined,
})
async function routeCall(method, action, payload) {
  const req = { method, url: '/dsh-dev-knowledge/' + action, headers: payload === undefined ? {} : { 'content-type': 'application/json' },
    on(type, listener) { if (type === 'data' && payload !== undefined) listener(Buffer.from(JSON.stringify(payload))); if (type === 'end') listener(); return this } }
  let status, body
  await handle(req, { writeHead(code) { status = code }, setHeader() {}, end(chunk) { body = JSON.parse(String(chunk)) } })
  return { status, ...body }
}
const stateA = await routeCall('GET', 'state?session=brain-a')
const stateB = await routeCall('GET', 'state?session=brain-b')
check('不同工作区会话 /state 读取同一全局库', stateA.ok === true && stateB.ok === true
  && stateA.bases.includes('notes') && stateB.bases.includes('notes')
  && JSON.stringify(stateA.bases) === JSON.stringify(stateB.bases),
  JSON.stringify({ a: stateA.bases, b: stateB.bases }))
const wsA = await routeCall('GET', 'workspaces?session=brain-a')
const wsB = await routeCall('GET', 'workspaces?session=brain-b')
check('两个工作区会话 /workspaces 都只返回单一全局条目', wsA.workspaces && wsA.workspaces.length === 1
  && wsB.workspaces && wsB.workspaces.length === 1 && wsA.workspaces[0].global === true && wsB.workspaces[0].global === true
  && wsA.workspaces[0].scope === 'global' && wsA.workspaces[0].dataDir === wsA.dataDir
  && wsA.dataDir === cwd && wsB.dataDir === cwd,
  JSON.stringify({ a: wsA.workspaces, b: wsB.workspaces }))
const written = await routeCall('PUT', 'layout', { session: 'brain-b', workspace: otherWorkspace, base: 'notes', positions: { n1: { x: 7, y: 9 } } })
check('另一工作区会话的写请求落到全局根', written.ok === true && (await routeCall('GET', 'state?session=brain-a')).positions?.notes?.n1?.x === 7,
  JSON.stringify(written))
check('全局路由不访问 sessionPersistence', routeEvents.length === 0, JSON.stringify(routeEvents))
const crossBase = await loadBase(cwd, 'notes')
check('全局根包含另一工作区写入的节点', crossBase.base.nodes.some((node) => node.title === '发布前必须跑检查'))

// pending.json 不能被当成知识库列出。
const bases = await listBases(cwd)
check('pending.json 不被列为知识库', bases.every((base) => base.id !== 'pending'), JSON.stringify(bases.map((base) => base.id)))

rmSync(otherWorkspace, { recursive: true, force: true })
rmSync(cwd, { recursive: true, force: true })
console.log('\n' + passed + ' passed, ' + failed + ' failed')
process.exit(failed ? 1 : 0)
