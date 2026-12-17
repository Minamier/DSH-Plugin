// 关键词清洗回归：逐层关键词（taxonomy.buildKeywordLayers）与主题关键词提取（bm25.extractKeywords）。
//
// 纯函数测试：不需要真实数据目录，但同样调用 isolateProcess 隔离进程环境。
// 运行：node test/test-keywords.mjs

import { join } from 'node:path'
import { isolateProcess } from './test-support.mjs'
import {
  buildKeywordLayers,
  LAYER_LABELS,
  LAYERS,
  TYPE_LABELS,
  TYPES,
} from '../lib/brain/taxonomy.js'
import { extractKeywords, tokenize } from '../lib/brain/bm25.js'

isolateProcess('keywords')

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

// 固定的 type/layer 元数据词（中英文名）。
const METADATA = new Set([
  ...TYPES, ...LAYERS,
  ...Object.values(TYPE_LABELS), ...Object.values(LAYER_LABELS),
])
const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'are', 'was', 'were', 'be', 'been', 'to', 'of',
  'in', 'on', 'a', 'an', 'is', 'as', 'by', 'or', 'at', 'it', 'its', 'if', 'not', 'but', 'than', 'then',
  'there', 'their', 'they', 'you', 'your', 'we', 'our', 'can', 'will', 'must', 'should', 'could', 'may',
  'might', 'do', 'does', 'did', 'have', 'has', 'had', 'into', 'over', 'under', 'about', 'after', 'before',
  'between', 'through', 'during', 'without', 'within', 'also', 'more', 'most', 'some', 'any', 'all',
  'each', 'every', 'no', 'yes',
])
const MARKDOWN_SYMBOLS = /[*#`~>|]/
const PURE_PUNCT = /^[\p{P}\p{S}]+$/u

/** 关键词质量检查器：返回违规关键词列表（空数组表示干净）。 */
function violationsOf(keywords) {
  const bad = []
  for (const raw of keywords) {
    const keyword = String(raw)
    const reasons = []
    if (keyword.length < 2) reasons.push('单字/过短')
    if (PURE_PUNCT.test(keyword)) reasons.push('纯标点')
    if (MARKDOWN_SYMBOLS.test(keyword)) reasons.push('Markdown 符号')
    if (/^[\p{P}\p{S}]/u.test(keyword) || /[\p{P}\p{S}]$/u.test(keyword)) reasons.push('首尾标点')
    if (METADATA.has(keyword.toLowerCase())) reasons.push('type/layer 元数据词')
    if (STOPWORDS.has(keyword.toLowerCase())) reasons.push('停用词')
    if (reasons.length) bad.push({ keyword, reasons })
  }
  return bad
}

// --- 脏样本：一份带 Markdown 标记、元数据词、停用词、单字的正文 --------------------
console.log('dirty sample')
const dirtyText = [
  '**发布流程**：',
  '# 标题',
  '- 列表项说明。**',
  '规则·规范 记忆·经验 项目层 规范层 规则',
  'the and for with this that from are was were be been to of in on a an is as by or at it its',
  'if not but than then there their they you your we our can will must should could may might',
  'do does did have has had into over under about after before between through during without',
  'within also more most some any all each every no yes',
  '部署 pipeline release',
].join('\n')

const keywords = extractKeywords(dirtyText, { limit: 50 })
const rawTokens = tokenize(dirtyText)

// 故意违规样本：未清洗的 token 必然触发检查器；清洗后的关键词必须零违规。
const rawViolations = violationsOf(rawTokens)
check('检查器能拦截未清洗的坏样本（含 **、#、元数据词、停用词）', rawViolations.length > 0, JSON.stringify(rawViolations.slice(0, 5)))
const cleanedViolations = violationsOf(keywords)
check('清洗后的关键词零违规', cleanedViolations.length === 0, JSON.stringify(cleanedViolations))

check('关键词不含 ** 等 Markdown 碎片', keywords.every((k) => !k.includes('*') && !k.includes('#') && !k.includes('`')), JSON.stringify(keywords))
check('关键词不含 。** 这类句读碎片', keywords.every((k) => !/[。，、；：！？]/.test(k)), JSON.stringify(keywords))
check('关键词不含纯标点', keywords.every((k) => !PURE_PUNCT.test(k)), JSON.stringify(keywords))
check('关键词不含单字', keywords.every((k) => k.length >= 2), JSON.stringify(keywords))
const metadataHits = keywords.filter((k) => METADATA.has(k.toLowerCase()) || METADATA.has(k))
check('关键词不含 type/layer 固定元数据词', metadataHits.length === 0, JSON.stringify(metadataHits))
const stopHits = keywords.filter((k) => STOPWORDS.has(k.toLowerCase()))
check('关键词不含中英文停用词', stopHits.length === 0, JSON.stringify(stopHits))
check('清洗后保留有效主题词（发布/流程/部署/pipeline/release）',
  ['发布', '流程', '部署', 'pipeline', 'release'].every((word) => keywords.includes(word)),
  JSON.stringify(keywords))

// 中文元数据词及其切词碎片（规则/规范/记忆/经验/项目/目层/规范层 等）都不应出现。
const fragmentHits = keywords.filter((k) => ['规则', '规范', '记忆', '经验', '项目', '目层', '规范层', '项目层', '标准', '全局'].includes(k))
check('元数据中文词的切词碎片也已过滤', fragmentHits.length === 0, JSON.stringify(fragmentHits))

// 英文元数据名同样过滤。
const englishMeta = extractKeywords('rule memory project standard global rejected doc-rag structured code deployment', { limit: 20 })
check('英文 type/layer 名称被过滤', !englishMeta.some((k) => METADATA.has(k)) && englishMeta.includes('deployment'), JSON.stringify(englishMeta))

// --- 向后兼容：extra 选项仍生效且同样清洗 -------------------------------------------
console.log('\nextra & limit')
const withExtra = extractKeywords('普通文本 说明', { limit: 20, extra: ['**自定义词**', '记忆·经验', '项目层', '的', 'pipeline'] })
check('extra 有效词仍进入结果', withExtra.includes('自定义词') && withExtra.includes('pipeline'), JSON.stringify(withExtra))
check('extra 中的 Markdown/元数据词/单字被清洗', !withExtra.some((k) => k.includes('*') || METADATA.has(k) || k === '的'), JSON.stringify(withExtra))
check('limit 截断生效', extractKeywords('部署 发布 测试 检查 流程 标签 版本 回滚 日志 监控', { limit: 3 }).length <= 3)

// --- 逐层关键词 -----------------------------------------------------------------------
console.log('\nkeyword layers')
const built = buildKeywordLayers({
  type: 'rule', layer: 'standard', tags: ['提交规范'], aliases: ['commit'], title: '提交规范必须带 type',
  body: '提交信息必须使用 type: 内容 的格式。', path: 'docs/git.md', source: 'git.md',
}, extractKeywords)
check('L1 只有一个值', Array.isArray(built.layers.L1.keywords) && built.layers.L1.keywords.length === 1, JSON.stringify(built.layers.L1))
check('L1 是类型词「规则·规范」', built.layers.L1.keywords[0] === '规则·规范' && built.l1 === '规则·规范', JSON.stringify(built.layers.L1))
check('L2 取路径/来源首段 docs', built.layers.L2.keywords.length > 0 && built.layers.L2.keywords.includes('docs'), JSON.stringify(built.layers.L2))
check('L3 非空且无违规词', built.layers.L3.keywords.length > 0 && violationsOf(built.layers.L3.keywords).length === 0,
  JSON.stringify({ l3: built.layers.L3, bad: violationsOf(built.layers.L3.keywords) }))
check('all 为去重平铺数组且不含重复类型词', Array.isArray(built.all) && new Set(built.all).size === built.all.length
  && built.all.filter((item) => item === '规则·规范').length === 1, JSON.stringify(built.all))

// 无 source/path/tags：L2 必须是空数组，不再回退层名（项目层/规范层等）。
const bare = buildKeywordLayers({
  type: 'memory', layer: 'standard', title: '部署流程', body: '部署前先跑通测试再打标签。',
}, extractKeywords)
check('无 source/tags 时 L2 为空数组', Array.isArray(bare.layers.L2.keywords) && bare.layers.L2.keywords.length === 0
  && Array.isArray(bare.l2) && bare.l2.length === 0, JSON.stringify(bare.layers.L2))
check('空 L2 不回退层名', !bare.layers.L2.keywords.includes('规范层') && !bare.all.includes('规范层'), JSON.stringify(bare.layers.L2))
check('无 tags 的 L1 仍为单值', bare.layers.L1.keywords.length === 1 && bare.layers.L1.keywords[0] === '记忆·经验', JSON.stringify(bare.layers.L1))

// tags 为字符串/空数组时同样处理。
const tagStr = buildKeywordLayers({ type: 'code', layer: 'project', tags: '  ', title: '模块结构', body: '仓库目录说明。' }, extractKeywords)
check('tags 为空白字符串时 L2 为空', tagStr.layers.L2.keywords.length === 0, JSON.stringify(tagStr.layers.L2))
const tagArr = buildKeywordLayers({ type: 'code', layer: 'project', tags: ['  ', '模块'], title: '模块结构', body: '仓库目录说明。' }, extractKeywords)
check('tags 数组去掉空白项后取第一个有效标签', JSON.stringify(tagArr.layers.L2.keywords) === JSON.stringify(['模块']), JSON.stringify(tagArr.layers.L2))

// 空标题正文时 L3 仍用「未命名」兜底，L2 为空。
const noTopic = buildKeywordLayers({ type: 'structured', layer: 'global', title: '', body: '' }, extractKeywords)
check('空主题有兜底且 L2 为空', noTopic.layers.L3.keywords.length === 1 && noTopic.layers.L3.keywords[0] === '未命名'
  && noTopic.layers.L2.keywords.length === 0,
  JSON.stringify({ l2: noTopic.layers.L2, l3: noTopic.layers.L3 }))

console.log('\n' + passed + ' passed, ' + failed + ' failed')
process.exit(failed ? 1 : 0)
