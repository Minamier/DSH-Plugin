/**
 * 工具层冒烟：经 devkb_* 工具的真实 execute 路径验证
 * 写入管线（分类/层/状态/逐层关键词）→ 两级检索 → 枚举 → 文档入库 → 复核与事件链。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { TOOLS } from '../lib/tools.js'
import { loadBase } from '../lib/store.js'

const cwd = await mkdtemp(join(tmpdir(), 'devkb-tools-'))
const exec = { agent: { session: { header: { cwd, id: 'sess-tools' } } } }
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

  const { base } = await loadBase(cwd, 'notes')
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
  ok((await loadBase(cwd, 'notes')).base.nodes.length === 2, 'dedup adds no node')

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
  const ingestNode = (await loadBase(cwd, 'notes')).base.nodes.find((entry) => entry.id === ingestId)
  ok(ingestNode.type === 'doc-rag' && ingestNode.source === 'deploy-guide.md', 'ingest node metadata: ' + JSON.stringify({ type: ingestNode.type, source: ingestNode.source }))
  const attachment = /附件：(assets\/[0-9a-f]+\.md)/.exec(ingested)[1]
  const attachmentText = await readFile(join(cwd, '.dsh-dev-knowledge', attachment), 'utf8')
  ok(attachmentText.includes('部署前先跑'), 'attachment bytes stored')
  ok(ingested.includes('未复核'), 'ingest node unverified')

  // verify node
  const verified = await tool('devkb_verify').execute({ base: 'notes', node: nodeId, verdict: 'verified', evidence: '测试冒烟' }, exec)
  ok(verified.includes('已记录复核') && verified.includes('已复核') && verified.includes('测试冒烟'), 'verify output: ' + verified)
  const afterVerify = (await loadBase(cwd, 'notes')).base.nodes.find((entry) => entry.id === nodeId)
  ok(afterVerify.state === 'verified', 'node state verified')
  ok(Array.isArray(afterVerify.reviews) && afterVerify.reviews.length === 1 && afterVerify.reviews[0].by === 'sess-tools', 'review appended')

  // verify event chain
  const chain = await tool('devkb_verify').execute({}, exec)
  ok(chain.includes('事件链有效') && chain.includes('待复核队列'), 'verify chain output: ' + chain)
  ok(/事件总数：[1-9]/.test(chain), 'event count present: ' + chain)

  // search after verify sees the new state
  const verifiedHit = await tool('devkb_search').execute({ query: '交付汇报', base: 'notes', state: 'verified' }, exec)
  ok(verifiedHit.includes(nodeId), 'search by verified state: ' + verifiedHit)

  console.log(`tools: create/write/dedup/search/list/ingest/verify and keyword-state metadata passed (${passed} assertions)`)
} finally {
  await rm(cwd, { recursive: true, force: true })
}
