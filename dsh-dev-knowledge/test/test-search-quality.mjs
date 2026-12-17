// 检索质量回归（task-2）：软加权预筛、短语加分、去重/多样性、rejected 默认排除。
//
// 隔离运行：不访问真实知识库；临时工作区由 isolateProcess/test-support 指向 test-artifacts/tmp。
// 运行：node test/test-search-quality.mjs

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isolateProcess } from './test-support.mjs'
import { newBase, pathFor, saveBase } from '../lib/store.js'
import { listKnowledge, searchKnowledge } from '../lib/brain/service.js'
import { docsOfBases, flatKeywords, matchesFilters, searchDocs, tier1Prefilter, usableKeywords } from '../lib/brain/search.js'
import { BM25Index, tokenize } from '../lib/brain/bm25.js'

const isolation = isolateProcess('search-quality')
const cwd = mkdtempSync(join(tmpdir(), 'devkb-search-quality-'))
process.env.DSH_DEV_KNOWLEDGE_ROOT = cwd
console.log('workspace: ' + cwd + '\n')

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

// --- 构造隔离库 --------------------------------------------------------------------
const base = newBase('quality', '质量回归', '根说明', '这是检索质量回归测试库，仅用于隔离测试。')
base.nodes.push(
  {
    id: 'n2', parent: 'n1', title: '主库复用约定',
    body: '准备写库前先检索已有条目：检索先于记忆是协作规范，重复条目应复用。',
    type: 'rule', layer: 'standard', state: 'verified',
    // 故意污染：关键词只有元数据/碎片，没有查询词；旧关键词硬门很容易漏召回。
    keywords: ['记忆·经验', '项目层', '**'],
    tags: ['复用'], aliases: [],
  },
  {
    id: 'n3', parent: 'n1', title: '写前查重',
    body: '任何写入之前先查已有条目，检索先于记忆，避免重复。',
    type: 'memory', layer: 'project', state: 'unverified',
    // 关键词缺失：只靠正文命中，软预筛必须放行。
    tags: ['写库'], aliases: ['dedupe'],
  },
  {
    id: 'n10', parent: 'n1', title: '两级检索说明',
    body: '检索采用两级检索流程：第一层预筛候选，第二层精排。',
    type: 'rule', layer: 'standard', state: 'verified', keywords: ['检索'],
  },
  {
    id: 'n11', parent: 'n1', title: '零散样本',
    body: '两次尝试，级别不同，检查一下，索要资料。',
    type: 'memory', layer: 'project', state: 'unverified', keywords: ['零散'],
  },
  {
    id: 'n20', parent: 'n1', title: '统一鉴权方案',
    body: '统一鉴权方案使用令牌刷新：访问令牌过期后使用刷新令牌重新获取，并记录审计日志。',
    type: 'rule', layer: 'standard', state: 'verified', keywords: ['鉴权'],
  },
  {
    id: 'n21', parent: 'n1', title: '统一鉴权方案',
    body: '统一鉴权方案使用令牌刷新：访问令牌过期后使用刷新令牌重新获取，并记录审计日志！',
    type: 'rule', layer: 'standard', state: 'unverified', keywords: ['鉴权'],
  },
  {
    id: 'n22', parent: 'n1', title: '令牌刷新流程',
    body: '刷新令牌流程：先校验签名，再签发新的访问令牌，失效的旧令牌进入拒绝列表，全程写入审计。',
    type: 'rule', layer: 'standard', state: 'verified', keywords: ['令牌'],
  },
  {
    id: 'n23', parent: 'n1', title: '刷新令牌步骤',
    body: '刷新令牌流程：先校验签名，再签发新的访问令牌，失效的旧令牌进入拒绝列表，全程写入审计。',
    type: 'memory', layer: 'project', state: 'unverified', keywords: ['令牌'],
  },
  {
    id: 'n30', parent: 'n1', title: '否证：异步部署被否定',
    body: '否证记录：异步部署会导致顺序错乱，已被否定。',
    type: 'rule', layer: 'rejected', state: 'doubted', keywords: ['异步部署'], tags: ['部署'],
  },
  {
    id: 'n40', parent: 'n1', title: '发布前必须跑检查',
    body: '发布前必须跑通测试并确认全部通过。',
    type: 'rule', layer: 'standard', state: 'verified', keywords: ['发布', '检查'],
  },
)
await saveBase(pathFor(cwd, 'quality'), base)
const allDocs = docsOfBases([base])
const nodeIdsOf = (result) => result.items.map((item) => item.nodeId)
const titleOf = (item) => String(item.title || '')

// --- a) 关键词污染/缺失时，正文命中仍能召回并进入前 5 -----------------------------
console.log('a) soft prefilter recall')
const polluted = await searchKnowledge(cwd, '检索先于记忆', { limit: 10 })
check('污染关键词节点进入前 5（软预筛不再以关键词为硬门）',
  polluted.items.slice(0, 5).some((item) => item.nodeId === 'n2'),
  JSON.stringify({ top: polluted.items.slice(0, 5).map((item) => item.nodeId + ':' + item.title) }))
check('关键词缺失、仅正文命中的节点进入前 5',
  polluted.items.slice(0, 5).some((item) => item.nodeId === 'n3'),
  JSON.stringify({ top: polluted.items.slice(0, 5).map((item) => item.nodeId + ':' + item.title) }))
check('tier1 保持既有字段且有候选',
  polluted.tier1 && polluted.tier1.candidates >= 1 && polluted.tier1.matchedTitleOrKeyword === true
    && typeof polluted.tier1.scanned === 'number',
  JSON.stringify(polluted.tier1))

// nodeMeta 不再把 keywordLayers 平铺进 keywords。
const docN3 = allDocs.find((doc) => doc.nodeId === 'n3')
// Set 顺序：显式 aliases 在前、tags 在后。
check('nodeMeta：keywords 缺失时只用显式 keywords/aliases/tags，不平铺 keywordLayers',
  docN3.keywords.length === 2 && docN3.keywords.includes('写库') && docN3.keywords.includes('dedupe')
    && !docN3.keywords.includes('检索') && !docN3.keywords.includes('记忆·经验'),
  JSON.stringify(docN3.keywords))

// 故意坏样本：模拟旧的「仅靠 keywords/tags/aliases/title 的词法硬门」预筛。
// 该硬门会把仅正文命中的 n3 丢掉；若当前实现仍是硬门，上面 n3 的断言就会失败。
const query = '检索先于记忆'
const qTokens = tokenize(query)
const hardGateDocs = allDocs.filter((doc) => doc.layer !== 'rejected').filter((doc) => {
  const fields = [...(doc.keywords || []), ...(doc.tags || []), ...(doc.aliases || []), doc.title]
    .map((value) => String(value || '').toLowerCase())
  return qTokens.some((token) => fields.some((field) => field.includes(token)))
})
const badResult = searchDocs(hardGateDocs, query, { limit: 10 })
check('坏样本（关键词/标签硬门预筛）确实会漏掉正文命中的 n3（测试有效性反证）',
  !badResult.items.some((item) => item.nodeId === 'n3'),
  JSON.stringify(badResult.items.map((item) => item.nodeId + ':' + item.title)))
check('坏样本硬门仍保留关键词命中的 n2（不是全空导致的反证）',
  badResult.items.some((item) => item.nodeId === 'n2'),
  JSON.stringify(badResult.items.map((item) => item.nodeId)))

// tier1Prefilter 单元级结构：返回 candidates/scanned/matched 字段。
const t1 = tier1Prefilter(allDocs, '检索先于记忆', {}, {})
check('tier1Prefilter 返回结构完整（candidates/scanned/matched）',
  Array.isArray(t1.candidates) && typeof t1.scanned === 'number' && typeof t1.matched === 'boolean'
    && t1.candidates.some((doc) => doc.nodeId === 'n3'),
  JSON.stringify({ candidates: t1.candidates.length, scanned: t1.scanned, matched: t1.matched }))

// --- b) 近似重复节点去重与多样性 ------------------------------------------------
console.log('\nb) dedupe & diversity')
const dedup = await searchKnowledge(cwd, '令牌刷新', { limit: 20 })
const sameTitleCount = dedup.items.filter((item) => titleOf(item) === '统一鉴权方案').length
check('同标题归一化的近似重复节点只保留最高分一条（n20/n21 仅一条）',
  dedup.items.filter((item) => item.nodeId === 'n20' || item.nodeId === 'n21').length === 1,
  JSON.stringify(dedup.items.map((item) => item.nodeId + ':' + item.title)))
check('同标题节点簇只出现 1 次', sameTitleCount <= 1, JSON.stringify(dedup.items.map((item) => item.title)))
check('正文高度重叠、标题不同的节点只保留一条（n22/n23 仅一条）',
  dedup.items.filter((item) => item.nodeId === 'n22' || item.nodeId === 'n23').length === 1,
  JSON.stringify(dedup.items.map((item) => item.nodeId + ':' + item.title)))
const normalizedTitles = dedup.items.map((item) => item.title.replace(/[\s\p{P}\p{S}]+/gu, ''))
check('返回结果中不出现重复标题簇（前列不反复同一批节点）',
  new Set(normalizedTitles).size === normalizedTitles.length,
  JSON.stringify(normalizedTitles))

// --- c) 短语匹配优于分散单字匹配 -------------------------------------------------
console.log('\nc) phrase vs scattered')
const phrase = await searchKnowledge(cwd, '两级检索', { limit: 20 })
const phraseIndex = phrase.items.findIndex((item) => item.nodeId === 'n10')
const scatteredIndex = phrase.items.findIndex((item) => item.nodeId === 'n11')
check('含「两级检索」短语的 n10 排在只分散出现单字的 n11 之前',
  phraseIndex >= 0 && scatteredIndex >= 0 && phraseIndex < scatteredIndex,
  JSON.stringify({ order: phrase.items.map((item) => item.nodeId + ':' + item.score), phraseIndex, scatteredIndex }))
check('短语节点的匹配分高于分散单字节点',
  phraseIndex >= 0 && scatteredIndex >= 0 && phrase.items[phraseIndex].score > phrase.items[scatteredIndex].score,
  JSON.stringify({ phraseScore: phrase.items[phraseIndex]?.score, scatteredScore: phrase.items[scatteredIndex]?.score }))

// --- d) rejected 默认排除，显式选项/过滤才纳入 -----------------------------------
console.log('\nd) rejected semantics')
const rejectedDoc = allDocs.find((doc) => doc.nodeId === 'n30')
check('matchesFilters 默认排除 rejected', matchesFilters(rejectedDoc, {}) === false)
check('matchesFilters：includeRejected 显式选项纳入 rejected',
  matchesFilters(rejectedDoc, {}, { includeRejected: true }) === true
    && matchesFilters(rejectedDoc, { includeRejected: true }) === true)
check('matchesFilters：filters.layer=rejected 显式纳入 rejected',
  matchesFilters(rejectedDoc, { layer: 'rejected' }) === true)

// 查询「否定部署」：n30 是唯一否证层命中（正文含「否证记录」「异步部署」）；
// 不能断言 total===0，因为软预筛会让同含「部署」字样的其它节点成为候选，这里只验证 rejected 节点与计数排除。
const defaultSearch = await searchKnowledge(cwd, '否定部署', { limit: 10 })
check('searchKnowledge 默认不返回 rejected 节点且 counts 不计入 rejected',
  !nodeIdsOf(defaultSearch).includes('n30')
    && defaultSearch.items.every((item) => item.layer !== 'rejected')
    && defaultSearch.counts && defaultSearch.counts.byLayer.rejected === undefined,
  JSON.stringify({ ids: nodeIdsOf(defaultSearch), total: defaultSearch.total, byLayer: defaultSearch.counts?.byLayer }))
const includeSearch = await searchKnowledge(cwd, '否定部署', { limit: 10, includeRejected: true })
check('searchKnowledge includeRejected:true 可显式查到 rejected 节点',
  nodeIdsOf(includeSearch).includes('n30'), JSON.stringify(nodeIdsOf(includeSearch)))
const layerSearch = await searchKnowledge(cwd, '异步部署', { limit: 10, filters: { layer: 'rejected' } })
check('searchKnowledge filters.layer=rejected 只返回 rejected 节点',
  layerSearch.items.length >= 1 && layerSearch.items.every((item) => item.layer === 'rejected')
    && nodeIdsOf(layerSearch).includes('n30'),
  JSON.stringify(layerSearch.items.map((item) => item.nodeId + ':' + item.layer)))

const defaultList = await listKnowledge(cwd, { limit: 50 })
check('listKnowledge 默认不返回 rejected 节点与计数',
  !nodeIdsOf(defaultList).includes('n30')
    && defaultList.items.every((item) => item.layer !== 'rejected')
    && defaultList.counts && defaultList.counts.byLayer.rejected === undefined
    && defaultList.total === 10,
  JSON.stringify({ total: defaultList.total, byLayer: defaultList.counts?.byLayer, ids: nodeIdsOf(defaultList) }))
const includeList = await listKnowledge(cwd, { limit: 50, includeRejected: true })
check('listKnowledge includeRejected:true 可显式查到 rejected 节点',
  nodeIdsOf(includeList).includes('n30') && includeList.total === 11,
  JSON.stringify({ total: includeList.total, ids: nodeIdsOf(includeList) }))
const layerList = await listKnowledge(cwd, { limit: 50, filters: { layer: 'rejected' } })
check('listKnowledge filters.layer=rejected 只返回 rejected 节点',
  layerList.total === 1 && layerList.items.length === 1 && layerList.items[0].nodeId === 'n30'
    && layerList.counts.byLayer.rejected === 1,
  JSON.stringify({ total: layerList.total, items: layerList.items.map((item) => item.nodeId), counts: layerList.counts?.byLayer }))

// 默认检索的 counts 与 list 默认计数一致（均排除 rejected）。
const emptySearch = await searchKnowledge(cwd, '', { limit: 50 })
check('无查询检索默认也排除 rejected，counts 不含 rejected',
  !nodeIdsOf(emptySearch).includes('n30')
    && emptySearch.counts && emptySearch.counts.byLayer.rejected === undefined
    && Object.values(emptySearch.counts.byLayer).reduce((sum, n) => sum + n, 0) === 10,
  JSON.stringify(emptySearch.counts?.byLayer))

// --- e) 既有过滤与空结果行为 -----------------------------------------------------
console.log('\ne) filters & empty result')
const byType = await searchKnowledge(cwd, '', { limit: 50, filters: { type: 'rule' } })
check('filter type=rule 仍正常', byType.items.length > 0 && byType.items.every((item) => item.type === 'rule'),
  JSON.stringify(byType.items.map((item) => item.type)))
const byState = await searchKnowledge(cwd, '', { limit: 50, filters: { state: 'verified' } })
check('filter state=verified 仍正常', byState.items.length > 0 && byState.items.every((item) => item.state === 'verified'),
  JSON.stringify(byState.items.map((item) => item.state)))
const byKeyword = await searchKnowledge(cwd, '', { limit: 50, filters: { keyword: '发布' } })
check('filter keyword=发布 仍命中 n40',
  byKeyword.items.length >= 1 && byKeyword.items.some((item) => item.nodeId === 'n40'),
  JSON.stringify(byKeyword.items.map((item) => item.nodeId)))
const noHit = await searchKnowledge(cwd, 'zzqqxxyy', { limit: 10 })
check('无命中返回空结果且 ok=true（不报错）',
  noHit.ok === true && noHit.items.length === 0 && noHit.total === 0
    && typeof noHit.completeness === 'boolean' && noHit.counts && typeof noHit.counts.byType === 'object',
  JSON.stringify({ ok: noHit.ok, items: noHit.items.length, total: noHit.total, completeness: noHit.completeness }))
const envelopeKeys = ['ok', 'query', 'filters', 'tier1', 'tier2', 'total', 'returned', 'offset', 'limit',
  'completeness', 'items', 'counts', 'truncated', 'note']
check('检索信封字段保持兼容',
  envelopeKeys.every((key) => key in polluted)
    && polluted.tier2 && typeof polluted.tier2.scored === 'number'
    && polluted.returned === polluted.items.length,
  JSON.stringify({ keys: Object.keys(polluted), tier2: polluted.tier2 }))

// --- f) 关键词清洗：L1/元数据词不进检索匹配 ---------------------------------------
console.log('\nf) keyword metadata excluded')
const pollutedDoc = allDocs.find((doc) => doc.nodeId === 'n2')
const n2Layers = pollutedDoc.keywordLayers || {}
const flatWords = flatKeywords(pollutedDoc.keywordLayers)
check('keywordFlat 不含 L1 类型词（记忆·经验）与层名',
  !pollutedDoc.keywordFlat.includes('记忆·经验')
    && !pollutedDoc.keywordFlat.includes('项目层')
    && !pollutedDoc.keywordFlat.includes('规范层')
    && !flatWords.some((word) => ['记忆·经验', '项目层', '规范层', '规则·规范'].includes(word)),
  JSON.stringify({ keywordFlat: pollutedDoc.keywordFlat, flatWords, n2Layers }))
check('keywordFlat 只保留清洗后的 L2/L3 分词（n2 的「复用」保留）',
  flatWords.includes('复用')
    && !flatWords.some((word) => /[*#`~>|]/.test(word) || word.length < 2),
  JSON.stringify(flatWords))
check('usableKeywords 过滤元数据词/Markdown 碎片/单字并去重',
  JSON.stringify(usableKeywords(['记忆·经验', '项目层', '**', '复用', '复用', '写库', 'a'])) === JSON.stringify(['复用', '写库']),
  JSON.stringify(usableKeywords(['记忆·经验', '项目层', '**', '复用', '复用', '写库', 'a'])))

// 坏样本反证：查询「记忆·经验」确实能命中被 tokenize 的文本（例如未清洗的旧索引），
// 而经清洗的 keyword/keywordLayers 输入不会再命中。
const rawTextIndex = new BM25Index([{ id: 'x', title: '主体说明', body: '记忆·经验' }])
const rawTextHit = rawTextIndex.search('记忆·经验').some((hit) => hit.id === 'x')
const dirtyL1Flat = [...(n2Layers.L1?.keywords || []), '复用']
const dirtyIndex = new BM25Index([{
  id: 'x', title: '主体说明', keywords: [], keywordLayers: dirtyL1Flat, body: '仅描述复用一个概念。',
}])
const dirtyMetaHit = dirtyIndex.search('记忆·经验').some((hit) => hit.id === 'x')
const cleanIndex = new BM25Index([{
  id: 'x', title: '主体说明', keywords: [], keywordLayers: usableKeywords(flatKeywords({ L2: { keywords: ['复用'] }, L3: { keywords: [] } })), body: '仅描述复用一个概念。',
}])
const cleanMetaHit = cleanIndex.search('记忆·经验').some((hit) => hit.id === 'x')
check('坏样本：未清洗文本会被仅元数据查询命中（测试有效性反证）',
  rawTextHit && !dirtyMetaHit && !cleanMetaHit,
  JSON.stringify({ rawTextHit, dirtyMetaHit, cleanMetaHit }))
check('清洗后的合成文档仍可被其正常关键词「复用」命中',
  cleanIndex.search('复用').some((hit) => hit.id === 'x'),
  JSON.stringify(cleanIndex.search('复用')))

// 构造两个节点：A 仅带 L1/L2/L3 元数据词，B 正文/keywords 真实含查询词。
const metaBase = newBase('metatest', '元数据隔离回归', '根说明', '用于验证 L1/元数据词不参与检索匹配。')
metaBase.nodes.push(
  {
    id: 'mA', parent: 'n1', title: '系统配置说明',
    body: '这里是关于系统设定的普通说明，未涉及其他内容。',
    type: 'memory', layer: 'project', state: 'unverified',
    keywordLayers: {
      L1: { label: '类型', keywords: ['记忆·经验'] },
      L2: { label: '领域', keywords: ['项目层'] },
      L3: { label: '主题', keywords: ['规范层'] },
    },
  },
  {
    id: 'mB', parent: 'n1', title: '正文含记忆样本',
    body: '这条节点正文明确包含记忆与复用两个词，用于对照。',
    type: 'memory', layer: 'project', state: 'unverified',
    keywords: ['复用'],
    keywordLayers: {
      L1: { label: '类型', keywords: ['记忆·经验'] },
      L2: { label: '领域', keywords: ['复用'] },
      L3: { label: '主题', keywords: ['正文', '记忆'] },
    },
  },
)
await saveBase(pathFor(cwd, 'metatest'), metaBase)
const metaDocs = docsOfBases([metaBase])
const docA = metaDocs.find((doc) => doc.nodeId === 'mA')
const docB = metaDocs.find((doc) => doc.nodeId === 'mB')
check('元数据样本 mA 的 keywordFlat 为空（L1/L2/L3 全被清洗）',
  docA.keywordFlat.length === 0,
  JSON.stringify(docA.keywordFlat))
check('元数据样本 mB 的清洗后关键词保留正常词（复用），不含元数据词',
  docB.keywordFlat.includes('复用')
    && docB.keywordFlat.includes('正文')
    && !docB.keywordFlat.some((word) => ['记忆·经验', '项目层', '规范层', '记忆'].includes(word)),
  JSON.stringify(docB.keywordFlat))

for (const query2 of ['记忆', '项目层', '规范层']) {
  const metaT1 = tier1Prefilter(metaDocs, query2, {}, {})
  const metaSearch = await searchKnowledge(cwd, query2, { limit: 20, filters: { base: 'metatest' } })
  const metaIds = metaSearch.items.map((item) => item.nodeId)
  check(`查询「${query2}」：tier1 候选不含仅带元数据词的 mA`,
    !metaT1.candidates.some((doc) => doc.nodeId === 'mA'),
    JSON.stringify(metaT1.candidates.map((doc) => doc.nodeId)))
  if (query2 === '记忆') {
    check('查询「记忆」：searchKnowledge 只命中正文/keywords 真实含词的 mB',
      metaIds.includes('mB') && !metaIds.includes('mA'),
      JSON.stringify({ ids: metaIds, top: metaSearch.items.map((item) => item.nodeId + ':' + item.score) }))
    check('查询「记忆」：tier1.matched 由 mB 触发且只含 mB',
      metaT1.matched === true && metaT1.candidates.length === 1 && metaT1.candidates[0].nodeId === 'mB',
      JSON.stringify({ matched: metaT1.matched, candidates: metaT1.candidates.map((doc) => doc.nodeId) }))
  } else {
    check(`查询「${query2}」：仅靠元数据词的 mA 不命中，searchKnowledge 也不返回 mA`,
      !metaIds.includes('mA'),
      JSON.stringify(metaIds))
  }
}

// 清洗后 L2/L3 的正常关键词仍能命中。
const l2n2 = await searchKnowledge(cwd, '复用', { limit: 20 })
check('清洗后关键词「复用」仍命中 n2',
  l2n2.items.some((item) => item.nodeId === 'n2'),
  JSON.stringify(l2n2.items.slice(0, 6).map((item) => item.nodeId + ':' + item.title)))
const l3n3 = await searchKnowledge(cwd, '写库', { limit: 20 })
check('清洗后关键词/tag「写库」仍命中 n3',
  l3n3.items.some((item) => item.nodeId === 'n3'),
  JSON.stringify(l3n3.items.slice(0, 6).map((item) => item.nodeId + ':' + item.title)))
const l3n10 = await searchKnowledge(cwd, '检索', { limit: 20 })
check('清洗后关键词「检索」仍命中 n10',
  l3n10.items.some((item) => item.nodeId === 'n10'),
  JSON.stringify(l3n10.items.slice(0, 6).map((item) => item.nodeId + ':' + item.title)))
// countsOf 的关键词计数也不含 L1/元数据词。
const countsFlat = (polluted.counts?.keywords || []).map((entry) => entry.word)
check('counts.keywords 不含 L1 类型词与层名',
  !countsFlat.includes('记忆·经验') && !countsFlat.includes('项目层') && !countsFlat.includes('规范层'),
  JSON.stringify(countsFlat.slice(0, 20)))

console.log('\n' + passed + ' passed, ' + failed + ' failed')
process.exit(failed ? 1 : 0)
