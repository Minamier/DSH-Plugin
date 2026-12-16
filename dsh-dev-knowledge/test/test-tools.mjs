/**
 * 工具层冒烟：经 devkb_* 工具的真实 execute 路径验证
 * 写入管线（分类/层/状态/逐层关键词）→ 两级检索 → 枚举 → 文档入库 → 复核与事件链。
 */
import assert from 'node:assert/strict'
import { access, mkdtemp, rm, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { isolateProcess } from './test-support.mjs'
import { TOOLS } from '../lib/tools.js'
import { loadBase } from '../lib/store.js'

const isolation = isolateProcess('tools')
const globalRoot = isolation.globalRoot
const workspace = await mkdtemp(join(tmpdir(), 'devkb-tools-workspace-'))
const otherWorkspace = await mkdtemp(join(tmpdir(), 'devkb-tools-other-'))
const exec = { agent: { session: { header: { cwd: workspace, id: 'sess-tools' } } } }
const tool = (name) => {
  const found = TOOLS.find((entry) => entry.name === name)
  assert.ok(found, 'missing tool ' + name)
  return found
}
let passed = 0
function ok(condition, label) {
  assert.ok(condition, label)
  passed++
}

try {
  ok(TOOLS.length === 13, 'TOOLS length is 13, got ' + TOOLS.length)
  ok(['devkb_search', 'devkb_list', 'devkb_ingest', 'devkb_verify', 'devkb_write'].every((name) => TOOLS.some((entry) => entry.name === name)), 'new tools registered')

  const created = await tool('devkb_create_base').execute({ id: 'notes', name: '测试库' }, exec)
  ok(/Created base "notes"/.test(created), 'create_base output: ' + created)

  const written = await tool('devkb_write').execute({
    base: 'notes',
    title: '最终交付汇报三段式',
    body: '结论 → 事实依据 → 建议。\n\n什么时候该想起它：向用户做最终交付时',
    session_name: '工具冒烟',
    type: 'rule',
    layer: 'standard',
    tags: ['交付', '汇报'],
    keywords: ['交付汇报', '三段式'],
  }, exec)
  ok(/Added node n\d+/.test(written), 'write output: ' + written)
  ok(written.includes('规则') && written.includes('规范层') && written.includes('未复核'), 'meta summary in write output: ' + written)
  const nodeId = /Added node (n\d+)/.exec(written)[1]

  const { base } = await loadBase(globalRoot, 'notes')
  const node = base.nodes.find((entry) => entry.id === nodeId)
  ok(node.type === 'rule', 'stored type rule')
  ok(node.layer === 'standard', 'stored layer standard')
  ok(node.state === 'unverified', 'new node defaults to unverified')
  ok(Array.isArray(node.keywords) && node.keywords.includes('交付汇报'), 'keywords stored: ' + (node.keywords || []).join(','))
  ok(node.keywordLayers && node.keywordLayers.L1 && node.keywordLayers.L2 && node.keywordLayers.L3, 'keyword layers stored')

  // dedup: same content returns the existing id and adds nothing
  const deduped = await tool('devkb_write').execute({
    base: 'notes',
    title: '最终交付汇报三段式',
    body: '结论 → 事实依据 → 建议。\n\n什么时候该想起它：向用户做最终交付时',
    session_name: '工具冒烟',
    type: 'rule',
    layer: 'standard',
  }, exec)
  ok(deduped.includes('deduped=true') && deduped.includes(nodeId), 'dedup output: ' + deduped)
  ok((await loadBase(globalRoot, 'notes')).base.nodes.length === 2, 'dedup adds no node')

  // two-tier search: hit in title/body
  const hit = await tool('devkb_search').execute({ query: '交付汇报', base: 'notes' }, exec)
  ok(hit.includes('检索') && hit.includes('最终交付汇报三段式') && hit.includes(nodeId), 'search hit: ' + hit)
  ok(hit.includes('关键词：') && hit.includes('规则'), 'search shows keywords and labels: ' + hit)
  // filters
  const filtered = await tool('devkb_search').execute({ query: '交付汇报', base: 'notes', layer: 'standard', type: 'rule', state: 'unverified', keyword: '三段式' }, exec)
  ok(filtered.includes(nodeId), 'search filters hit: ' + filtered)
  const none = await tool('devkb_search').execute({ query: '交付汇报', base: 'notes', layer: 'rejected' }, exec)
  ok(!none.includes('最终交付汇报三段式') && none.includes('0 条'), 'filtered-out search returns 0: ' + none)

  // list without keyword
  const listed = await tool('devkb_list').execute({ base: 'notes', layer: 'standard', sort: 'title' }, exec)
  ok(listed.includes('枚举') && listed.includes('最终交付汇报三段式') && listed.includes('规则'), 'list output: ' + listed)
  const listedNone = await tool('devkb_list').execute({ base: 'notes', type: 'code' }, exec)
  ok(listedNone.includes('0 个节点'), 'empty list output: ' + listedNone)

  // ingest text
  const ingested = await tool('devkb_ingest').execute({
    base: 'notes',
    name: 'deploy-guide.md',
    text: '# 部署手册\n\n部署前先跑 npm run check:all，确认全部通过后再重启 DSH。\n\n什么时候该想起它：准备部署插件时',
    title: '部署手册',
    layer: 'standard',
    tags: ['部署'],
  }, exec)
  ok(ingested.includes('已导入文档为节点') && ingested.includes('文档 RAG'), 'ingest output: ' + ingested)
  ok(/附件：assets\/[0-9a-f]+\.md/.test(ingested), 'ingest stores attachment: ' + ingested)
  const ingestId = /已导入文档为节点 (n\d+)/.exec(ingested)[1]
  const ingestNode = (await loadBase(globalRoot, 'notes')).base.nodes.find((entry) => entry.id === ingestId)
  ok(ingestNode.type === 'doc-rag' && ingestNode.source === 'deploy-guide.md', 'ingest node metadata: ' + JSON.stringify({ type: ingestNode.type, source: ingestNode.source }))
  const attachment = /附件：(assets\/[0-9a-f]+\.md)/.exec(ingested)[1]
  const attachmentText = await readFile(join(globalRoot, '.dsh-dev-knowledge', attachment), 'utf8')
  ok(attachmentText.includes('部署前先跑'), 'attachment bytes stored')
  ok(ingested.includes('未复核'), 'ingest node unverified')

  // 来源文件按会话工作区解析，但数据与附件落在全局根；越界拒绝；另一工作区会话能读到同一份全局库。
  await writeFile(join(workspace, 'local-note.md'), '# 本地来源\n\n来自当前会话工作区的文件。\n\n什么时候该想起它：测试来源解析时')
  const fromWorkspace = await tool('devkb_ingest').execute({ base: 'notes', path: 'local-note.md', title: '本地来源文档', layer: 'standard' }, exec)
  ok(/已导入文档为节点/.test(fromWorkspace), 'ingest relative to session workspace: ' + fromWorkspace)
  const localAttachment = /附件：(assets\/[0-9a-f]+\.md)/.exec(fromWorkspace)[1]
  const localBytes = await readFile(join(globalRoot, '.dsh-dev-knowledge', localAttachment), 'utf8')
  ok(localBytes.includes('来自当前会话工作区'), 'workspace source bytes are stored in the global root assets')
  await assert.rejects(readFile(join(workspace, '.dsh-dev-knowledge', 'notes.json'), 'utf8'),
    'knowledge data must not be written into the session workspace')
  await assert.rejects(access(join(workspace, '.dsh-dev-knowledge', localAttachment)),
    'attachment must not be written into the session workspace')
  const traversal = await tool('devkb_ingest').execute({ base: 'notes', path: '../outside.md', title: '越界', text: undefined }, exec)
    .then(() => null, (error) => error.message)
  ok(typeof traversal === 'string' && /inside this workspace/.test(traversal), 'ingest refuses paths outside the session workspace: ' + traversal)
  await writeFile(join(otherWorkspace, 'other.md'), 'outside-workspace-file')
  await writeFile(join(workspace, 'photo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  const withImage = await tool('devkb_write').execute({
    base: 'notes', title: '带图笔记', body: '图片来自工作区', image: 'photo.png', session_name: '工具冒烟',
  }, exec)
  const imageRel = /Attached (assets\/[0-9a-f]+\.png)/.exec(withImage)?.[1]
  ok(Boolean(imageRel), 'image write reports attachment: ' + withImage)
  const imageBase = await loadBase(globalRoot, 'notes')
  ok(imageBase.base.nodes.some((node) => String(node.body).includes('![](' + imageRel + ')')),
    'image markdown is recorded in the global node body')
  ok((await readFile(join(globalRoot, '.dsh-dev-knowledge', imageRel))).length > 0, 'image bytes land in the global root assets')
  await assert.rejects(access(join(workspace, '.dsh-dev-knowledge', imageRel)), 'image is not stored in the session workspace')
  const outsideImage = await tool('devkb_write').execute({
    base: 'notes', title: '越界图片', body: 'x', image: join(otherWorkspace, 'other.md'), session_name: '工具冒烟',
  }, exec).then(() => null, (error) => error.message)
  ok(typeof outsideImage === 'string' && /inside this workspace/.test(outsideImage), 'image refuses paths outside the session workspace: ' + outsideImage)
  const otherExec = { agent: { session: { header: { cwd: otherWorkspace, id: 'sess-other' } } } }
  const readFromOther = await tool('devkb_read').execute({ base: 'notes' }, otherExec)
  ok(readFromOther.text.includes('最终交付汇报三段式') && readFromOther.text.includes('带图笔记'),
    'another workspace session reads the same global base: ' + readFromOther.text.slice(0, 80))

  // verify node
  const verified = await tool('devkb_verify').execute({ base: 'notes', node: nodeId, verdict: 'verified', evidence: '测试冒烟' }, exec)
  ok(verified.includes('已记录复核') && verified.includes('已复核') && verified.includes('测试冒烟'), 'verify output: ' + verified)
  const afterVerify = (await loadBase(globalRoot, 'notes')).base.nodes.find((entry) => entry.id === nodeId)
  ok(afterVerify.state === 'verified', 'node state verified')
  ok(Array.isArray(afterVerify.reviews) && afterVerify.reviews.length === 1 && afterVerify.reviews[0].by === 'sess-tools', 'review appended')

  // verify event chain
  const chain = await tool('devkb_verify').execute({}, exec)
  ok(chain.includes('事件链有效') && chain.includes('待复核队列'), 'verify chain output: ' + chain)
  ok(/事件总数：[1-9]/.test(chain), 'event count present: ' + chain)

  // search after verify sees the new state
  const verifiedHit = await tool('devkb_search').execute({ query: '交付汇报', base: 'notes', state: 'verified' }, exec)
  ok(verifiedHit.includes(nodeId), 'search by verified state: ' + verifiedHit)

  console.log(`tools: global root create/write/dedup/search/list/ingest/verify, workspace-relative sources, traversal refusal and cross-workspace reads passed (${passed} assertions)`)
} finally {
  await rm(workspace, { recursive: true, force: true })
  await rm(otherWorkspace, { recursive: true, force: true })
}
