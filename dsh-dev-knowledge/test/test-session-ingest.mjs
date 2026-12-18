// 会话入库（task-21）回归：session-reader / refine / write / status / model-config / routes。
//
// 全部用隔离临时根（test-support.mjs 的 isolateProcess，落在插件目录 test-artifacts/tmp，非 C 盘），
// 不触碰真实 .dsh-dev-knowledge；每个断言都对应可观察的返回字段或落盘结果。
//
// 运行：node test/test-session-ingest.mjs

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isolateProcess } from './test-support.mjs'
import {
  CURSOR_ZERO,
  normalizeCursor,
  cursorOf,
  compareCursors,
  isCursorNewer,
  eventsAfterCursor,
  hasNewEvents,
  extractMessages,
  formatMessages,
  formatTranscript,
  readSessionEvents,
  readSessionFromHost,
  createHostReader,
  resolveSessionQuery,
} from '../lib/session-ingest/session-reader.js'
import {
  CATEGORIES,
  FIXED_SUBCATEGORIES,
  buildRefinePrompt,
  parseJsonLoose,
  normalizeCandidates,
  parseRefineOutput,
  transcriptOf,
  refineSession,
  resolveRefineModel,
} from '../lib/session-ingest/refine.js'
import {
  BASE_IDS,
  BASE_LABELS,
  writeCandidates,
  resolveBaseId,
  resolveParent,
} from '../lib/session-ingest/write.js'
import {
  PHASES,
  statusPath,
  readStatus,
  readSessionStatus,
  setSessionStatus,
  removeSessionStatus,
  listSessionStatuses,
  compareCursor,
  hasNewActivity,
  statusOf,
  setPhase,
  markIngested,
  markFailed,
  runIngest,
  isBusy,
  activeSessions,
  activeTask,
  waitForTask,
  currentCursor,
  sessionColor,
  cursorFromReaderResult,
  cursorFromEvents,
  clearStatusCache,
} from '../lib/session-ingest/status.js'
import {
  MODEL_FILE,
  DEFAULT_AGENT_MODEL,
  agentModelPath,
  normalizeAgentModel,
  hasAgentModel,
  readAgentModel,
  writeAgentModel,
} from '../lib/session-ingest/model-config.js'
import { createHandler } from '../lib/routes.js'
import { ingestState, listIngestModels, resolveCallModel } from '../lib/session-ingest/routes.js'
import { loadBase, newBase, pathFor, saveBase } from '../lib/store.js'
import { readPending } from '../lib/brain/write.js'
import { PLUGIN_ROOT, knowledgeRoot } from '../lib/home.js'
import { rmSync } from 'node:fs'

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

const isolation = isolateProcess('session-ingest')
const cwd = isolation.globalRoot
process.env.DSH_DEV_KNOWLEDGE_ROOT = cwd
// 灵枢只读投影与本测试无关；指向不存在目录，避免本机 ~/.dsh 数据影响全局面板状态。
process.env.MDCG_STATE_ROOT = join(cwd, 'no-lingshu-state')
console.log('workspace: ' + cwd + '\n')

// 隔离守卫：测试进程内 knowledgeRoot() 必须指向隔离根目录，而不是插件根 .dsh-dev-knowledge 数据目录。
check('隔离守卫：knowledgeRoot() 返回隔离根目录', knowledgeRoot() === cwd && knowledgeRoot() !== PLUGIN_ROOT,
  JSON.stringify({ knowledgeRoot: knowledgeRoot(), cwd, PLUGIN_ROOT }))
check('隔离守卫：数据目录落在隔离根下（不是插件根 .dsh-dev-knowledge）',
  join(knowledgeRoot(), '.dsh-dev-knowledge') !== join(PLUGIN_ROOT, '.dsh-dev-knowledge')
  && join(knowledgeRoot(), '.dsh-dev-knowledge').startsWith(cwd),
  JSON.stringify({ dataDir: join(knowledgeRoot(), '.dsh-dev-knowledge'), pluginDataDir: join(PLUGIN_ROOT, '.dsh-dev-knowledge') }))

/** 一组事件：会话头 + 一轮用户/助手对话。 */
function sampleEvents() {
  return [
    { type: 'session', seq: 0, time: 1000 },
    {
      type: 'user/message', seq: 1, time: 1001,
      data: { id: 'u1', message: { id: 'u1', content: [{ type: 'text', text: '约定：发布前必须跑 npm run check' }] } },
    },
    {
      type: 'assistant/message', seq: 2, time: 1002,
      data: { id: 'a1', message: { id: 'a1', content: [{ type: 'text', text: '好的，已记录。' }] } },
    },
  ]
}

async function main() {
  /* ------------------------------ a. session-reader ------------------------------ */
  console.log('session-reader')
  check('CURSOR_ZERO 是 {seq:-1,time:0}', CURSOR_ZERO.seq === -1 && CURSOR_ZERO.time === 0, JSON.stringify(CURSOR_ZERO))
  check('normalizeCursor(number) 视为 seq', JSON.stringify(normalizeCursor(5)) === JSON.stringify({ seq: 5, time: 0 }))
  check('normalizeCursor(null) 为 null', normalizeCursor(null) === null)
  check('normalizeCursor(ISO 时间串) 解析 time', normalizeCursor('2026-01-01T00:00:00Z')?.time === Date.parse('2026-01-01T00:00:00Z'), JSON.stringify(normalizeCursor('2026-01-01T00:00:00Z')))
  check('normalizeCursor({index,at}) 映射到 {seq,time}', JSON.stringify(normalizeCursor({ index: 3, at: 1000 })) === JSON.stringify({ seq: 3, time: 1000 }))
  check('compareCursors 先比 seq 再比 time', compareCursors({ seq: 2, time: 1 }, { seq: 1, time: 999 }) > 0
    && compareCursors({ seq: 2, time: 1 }, { seq: 2, time: 2 }) < 0
    && isCursorNewer({ seq: 3, time: 0 }, { seq: 2, time: 9 }) === true)
  check('cursorOf([]) 为 CURSOR_ZERO', JSON.stringify(cursorOf([])) === JSON.stringify(CURSOR_ZERO))
  check('cursorOf(events) 取最大 seq/time', JSON.stringify(cursorOf(sampleEvents())) === JSON.stringify({ seq: 2, time: 1002 }), JSON.stringify(cursorOf(sampleEvents())))
  check('cursorOf 不回退到 previous 之前', JSON.stringify(cursorOf(sampleEvents(), { seq: 5, time: 5000 })) === JSON.stringify({ seq: 5, time: 5000 }))

  const events0 = sampleEvents()
  check('空事件数组：readSessionEvents 返回空结果与 CURSOR_ZERO', (() => {
    const empty = readSessionEvents([], {})
    return empty.ok === true && empty.hasNew === false && empty.messages.length === 0
      && JSON.stringify(empty.cursor) === JSON.stringify(CURSOR_ZERO) && empty.totalEvents === 0
  })())
  const full = readSessionEvents(events0, {})
  check('有新事件（无游标）：messages/transcript/cursor 齐备', full.ok === true && full.hasNew === true
    && full.messages.length === 2 && full.messages[0].role === 'user'
    && JSON.stringify(full.cursor) === JSON.stringify({ seq: 2, time: 1002 })
    && full.transcript.includes('[用户]') && full.transcript.includes('npm run check'))
  const atLatest = readSessionEvents(events0, { sinceCursor: { seq: 2, time: 1002 } })
  check('无新事件（游标=最新）：events/messages 为空，cursor 不变', atLatest.ok === true && atLatest.hasNew === false
    && atLatest.events.length === 0 && atLatest.messages.length === 0
    && JSON.stringify(atLatest.cursor) === JSON.stringify({ seq: 2, time: 1002 }))
  check('hasNewEvents：游标=最新为 false，加新事件后为 true', hasNewEvents(events0, { seq: 2, time: 1002 }) === false
    && hasNewEvents(events0.concat([{ type: 'user/message', seq: 3, time: 1003, data: { id: 'u2', message: { content: '继续' } } }]), { seq: 2, time: 1002 }) === true)
  check('eventsAfterCursor 忽略 session 头行并只返回游标后事件',
    eventsAfterCursor(events0, { seq: 1, time: 1001 }).length === 1
    && eventsAfterCursor(events0, { seq: 1, time: 1001 })[0].seq === 2
    && eventsAfterCursor(events0, null).every((event) => event.type !== 'session'))
  const events1 = events0.concat([{ type: 'user/message', seq: 3, time: 1003, data: { id: 'u2', message: { content: [{ type: 'text', text: '新增事件：补充说明' }] } } }])
  const incremental = readSessionEvents(events1, { sinceCursor: { seq: 2, time: 1002 } })
  check('有新事件（游标之后）：只返回新消息，cursor 前进', incremental.ok === true && incremental.hasNew === true
    && incremental.messages.length === 1 && incremental.messages[0].text.includes('新增事件')
    && JSON.stringify(incremental.cursor) === JSON.stringify({ seq: 3, time: 1003 })
    && incremental.transcript.includes('新增事件') && !incremental.transcript.includes('npm run check'))
  check('快照里带 session 时返回 sessionId/title', (() => {
    const snap = readSessionEvents({ session: { id: 's-snap', title: '会话标题' }, events: events0 }, {})
    return snap.ok === true && snap.sessionId === 's-snap' && snap.title === '会话标题'
  })())
  check('无效来源返回 ok:false 与可读 error', (() => {
    const bad = readSessionEvents('not-an-events-array', {})
    return bad.ok === false && typeof bad.error === 'string' && bad.error.length > 0
  })())

  // 消息提取：去重、忽略工具噪音、includeTools 才收、formatTranscript 截断保留尾部。
  const noisy = [
    { type: 'user/message', seq: 1, time: 10, data: { id: 'm1', message: { content: [{ type: 'text', text: '第一条' }] } } },
    { type: 'user/message', seq: 2, time: 11, data: { id: 'm1', message: { content: [{ type: 'text', text: '重复 id 不应重复出现' }] } } },
    { type: 'tool/call', seq: 3, time: 12, data: { id: 't1', name: 'devkb_read', arguments: {} } },
    { type: 'tool/result', seq: 4, time: 13, data: { id: 't1', content: [{ type: 'text', text: '结果' }] } },
    { type: 'system/message', seq: 5, time: 14, data: { id: 'sys1', message: { content: '系统提示' } } },
  ]
  const plainMessages = extractMessages(noisy)
  check('extractMessages 默认过滤 tool/system 并按消息 id 去重', plainMessages.length === 1 && plainMessages[0].text === '第一条', JSON.stringify(plainMessages))
  const toolMessages = extractMessages(noisy, { includeTools: true, includeSystem: true })
  // tool/call 与 tool/result 共用 id=t1，按 id 去重后只剩 1 条 tool 消息，加上 user 与 system 共 3 条。
  check('extractMessages includeTools/includeSystem 才收', toolMessages.some((m) => m.role === 'tool') && toolMessages.some((m) => m.role === 'system') && toolMessages.length === 3, JSON.stringify(toolMessages.map((m) => m.role)))
  check('formatMessages / formatTranscript 角色标签', formatMessages(plainMessages).includes('用户：')
    && formatTranscript(plainMessages).includes('[用户] 第一条'))
  const longTranscript = formatTranscript(full.messages, { maxChars: 12 })
  check('formatTranscript(maxChars) 保留尾部并标注省略', longTranscript.startsWith('…（省略前文）') && longTranscript.length <= 12 + '…（省略前文）\n'.length, JSON.stringify(longTranscript))

  // 宿主读取：最小假 sessionQuery。
  const hostEvents = sampleEvents()
  const sessionQuery = {
    readSession: async (id) => (id === 's-host' ? { session: { id, title: '宿主快照标题' }, events: hostEvents } : null),
    readTitle: async () => '宿主标题',
  }
  check('resolveSessionQuery 识别 ctx.sessionQuery 与直接服务', resolveSessionQuery({ sessionQuery }) === sessionQuery
    && resolveSessionQuery(sessionQuery) === sessionQuery && resolveSessionQuery({}) === null)
  const hostReader = createHostReader({ sessionQuery })
  const hostRead = await hostReader.read('s-host')
  check('createHostReader().read 走假 sessionQuery', hostRead.ok === true && hostRead.sessionId === 's-host'
    && hostRead.title === '宿主标题' && hostRead.messages.length === 2
    && JSON.stringify(hostRead.cursor) === JSON.stringify({ seq: 2, time: 1002 }))
  let readerError = ''
  try { createHostReader({}) } catch (error) { readerError = error.message }
  check('缺少 sessionQuery 时 createHostReader 抛可读错误', /sessionQuery/.test(readerError), readerError)
  let missingReadError = ''
  try { await hostReader.read('missing') } catch (error) { missingReadError = error.message }
  check('宿主读不到会话时 reader.read 抛错', /读取会话 missing 失败/.test(missingReadError), missingReadError)
  const hostAsync = await readSessionEvents({ sessionQuery }, 's-host')
  check('readSessionEvents(ctx, sessionId) 异步入口可用', hostAsync.ok === true && hostAsync.sessionId === 's-host'
    && hostAsync.messages.length === 2, JSON.stringify({ ok: hostAsync.ok, error: hostAsync.error }))
  const fromHostMissing = await readSessionFromHost({ sessionQuery }, 'missing')
  check('readSessionFromHost 失败不抛错，返回 ok:false + error', fromHostMissing.ok === false && /读取会话 missing 失败/.test(fromHostMissing.error || ''), JSON.stringify(fromHostMissing.error))
  const noSession = await readSessionFromHost({ sessionQuery }, '')
  check('readSessionFromHost 缺 sessionId 返回可读错误', noSession.ok === false && /需要 sessionId/.test(noSession.error || ''), noSession.error)

  // 真实宿主：ctx 是 Cordis 反射代理，直接读未 inject 的属性会抛错，只有 ctx.get 可用。
  const cordisSessionQuery = {
    readSession: async (id) => ({ session: { id, title: '代理快照' }, events: hostEvents }),
    readTitle: async () => '代理标题',
  }
  const cordisCtxReader = new Proxy({
    get(name) { return name === 'sessionQuery' ? cordisSessionQuery : undefined },
  }, {
    get(target, prop) {
      if (prop === 'get') return target.get
      if (typeof prop === 'string' && prop !== 'then' && prop !== 'toJSON') {
        throw new Error(`cannot get property "${prop}" without inject`)
      }
      return undefined
    },
  })
  check('Cordis 代理 ctx：resolveSessionQuery 经 ctx.get 取到 sessionQuery',
    resolveSessionQuery(cordisCtxReader) === cordisSessionQuery
    && createHostReader(cordisCtxReader).query === cordisSessionQuery)
  const cordisHostRead = await readSessionFromHost(cordisCtxReader, 's-cordis')
  check('Cordis 代理 ctx：readSessionFromHost 不抛错并读到会话',
    cordisHostRead.ok === true && cordisHostRead.sessionId === 's-cordis'
    && cordisHostRead.title === '代理标题' && cordisHostRead.messages.length === 2
    && JSON.stringify(cordisHostRead.cursor) === JSON.stringify({ seq: 2, time: 1002 }),
    JSON.stringify({ ok: cordisHostRead.ok, error: cordisHostRead.error, messages: cordisHostRead.messages?.length }))

  /* ---------------------------------- b. refine ---------------------------------- */
  console.log('\nrefine')
  check('CATEGORIES 恰为 rules/solutions/apps', JSON.stringify(CATEGORIES) === JSON.stringify(['rules', 'solutions', 'apps']))
  check('FIXED_SUBCATEGORIES 来自配置（白名单）', Array.isArray(FIXED_SUBCATEGORIES.rules) && FIXED_SUBCATEGORIES.rules.includes('r-agent')
    && FIXED_SUBCATEGORIES.solutions.includes('s-method') && FIXED_SUBCATEGORIES.apps.includes('a-api'))
  const rawCandidates = [
    { category: 'rules', title: '规则标题', body: '规则正文', keywords: ['a', 'a', ' b ', 3], subcategory: 'r-agent' },
    { category: '方案', title: '方案标题', body: '方案正文', subcategory: '方法与工作流' },
    { category: 'apps', title: '应用标题', body: '应用正文', subcategory: '不存在的子分类' },
    { category: '流水账', title: '业务功能开发记录', body: '实现了某页面' },
    { category: 'rules', title: '未知子分类也保留', body: '正文', subcategory: 'r-unknown' },
    { category: 'rules', title: '', body: '缺标题' },
    { category: 'rules', title: '缺正文', body: '   ' },
    { category: 'rules', title: '规则标题', body: '同大类同标题的重复项' },
    'not an object',
    { category: 'solutions', title: '方案标题', body: '不同大类同标题不算重复', subcategory: 's-tools' },
  ]
  const normalized = normalizeCandidates(rawCandidates)
  const byTitle = (title) => normalized.candidates.find((c) => c.title === title)
  // 同类同标题（第 0/7 条 rules 规则标题、第 1/9 条 solutions 方案标题）去重后保留 4 条。
  check('normalizeCandidates 只保留 rules/solutions/apps 且归一中英文大类',
    normalized.candidates.length === 4 && byTitle('规则标题')?.category === 'rules' && byTitle('方案标题')?.category === 'solutions'
    && byTitle('应用标题')?.category === 'apps' && byTitle('未知子分类也保留')?.category === 'rules',
    JSON.stringify({ kept: normalized.candidates.map((c) => c.category + ':' + c.title), dropped: normalized.dropped }))
  check('normalizeCandidates 丢弃流水账/未知分类/缺标题/缺正文/重复/非对象',
    normalized.dropped.some((d) => /category 非法/.test(d.reason) && /流水账/.test(d.reason))
    && normalized.dropped.some((d) => d.reason === '缺少 title')
    && normalized.dropped.some((d) => d.reason === '缺少 body')
    && normalized.dropped.some((d) => /重复/.test(d.reason))
    && normalized.dropped.some((d) => d.reason === '不是对象'),
    JSON.stringify(normalized.dropped))
  check('normalizeCandidates 子分类只保留白名单成员，中文名归一为固定 id，未知省略',
    byTitle('规则标题')?.subcategory === 'r-agent' && byTitle('方案标题')?.subcategory === 's-method'
    && byTitle('应用标题')?.subcategory === undefined && byTitle('未知子分类也保留')?.subcategory === undefined,
    JSON.stringify(normalized.candidates.map((c) => [c.title, c.subcategory])))
  check('normalizeCandidates 清理关键词（去重/去非字符串/空）',
    JSON.stringify(byTitle('规则标题').keywords) === JSON.stringify(['a', 'b']), JSON.stringify(byTitle('规则标题').keywords))
  check('normalizeCandidates 超上限计数丢弃', (() => {
    const limited = normalizeCandidates(Array.from({ length: 4 }, (_, i) => ({ category: 'rules', title: 'T' + i, body: 'B' + i })), { maxCandidates: 2 })
    return limited.candidates.length === 2 && limited.dropped.some((d) => /超过上限/.test(d.reason))
  })())

  const fenced = parseJsonLoose('```json\n[{"category":"rules","title":"T","body":"B"}]\n```')
  check('parseJsonLoose 剥离 ```json 围栏', Array.isArray(fenced) && fenced[0].title === 'T', JSON.stringify(fenced))
  check('parseRefineOutput 认 {candidates:[...]} 外壳', (() => {
    const parsed = parseRefineOutput('{"candidates":[{"category":"solutions","title":"T2","body":"B2"}]}')
    return parsed.candidates.length === 1 && parsed.candidates[0].category === 'solutions'
  })())
  check('parseRefineOutput 空数组返回空候选', (() => {
    const parsed = parseRefineOutput('[]')
    return parsed.candidates.length === 0 && parsed.dropped.length === 0
  })())
  let parseError = ''
  try { parseRefineOutput('这不是 JSON') } catch (error) { parseError = error.message }
  check('parseRefineOutput 非法文本抛可读错误', /无法解析/.test(parseError), parseError)
  const prompt = buildRefinePrompt('abcdefghij', { maxChars: 5 })
  check('buildRefinePrompt 超长时只保留尾部并标注截断', prompt.includes('fghij') && !prompt.includes('abcde') && prompt.includes('截断'), prompt)
  check('transcriptOf 支持字符串/消息数组/结果对象', transcriptOf('直接文本') === '直接文本'
    && transcriptOf([{ role: 'user', text: '你好' }]) === '[用户] 你好'
    && transcriptOf({ transcript: '已有 transcript' }) === '已有 transcript')
  check('resolveRefineModel 显式模型优先于配置', (() => resolveRefineModel({ model: 'p:m' }) !== null)())
  const resolvedModel = await resolveRefineModel({ model: 'p:m' })
  check('resolveRefineModel 解析 provider:model 字符串', resolvedModel.provider === 'p' && resolvedModel.model === 'm', JSON.stringify(resolvedModel))

  const validOutput = JSON.stringify([{ category: 'rules', title: '会话提炼规则', body: '提炼正文', keywords: ['入库'] }])
  const promptSeen = []
  const refined = await refineSession('用户：我们约定发布前必须跑 npm run check', {
    callModel: async (args) => { promptSeen.push(args); return validOutput },
    root: cwd,
    sessionId: 's-refine',
  })
  check('refineSession 调 callModel 并解析候选', refined.ok === true && refined.skipped === false
    && refined.candidates.length === 1 && refined.candidates[0].title === '会话提炼规则'
    && refined.attempts === 1 && promptSeen.length === 1
    && promptSeen[0].sessionId === 's-refine' && typeof promptSeen[0].system === 'string' && promptSeen[0].system.length > 0,
    JSON.stringify(refined))
  const refinedObject = await refineSession('同一段会话文本', {
    callModel: async () => ({ text: validOutput }),
    root: cwd,
  })
  check('refineSession 接受 {text} 对象返回', refinedObject.ok === true && refinedObject.candidates.length === 1)
  const emptyRefine = await refineSession('   ', { callModel: async () => { throw new Error('不应调用模型') }, root: cwd })
  check('空会话不调用模型：skipped:true / attempts:0', emptyRefine.ok === true && emptyRefine.skipped === true
    && emptyRefine.attempts === 0 && emptyRefine.candidates.length === 0, JSON.stringify(emptyRefine))
  let retryCalls = 0
  const retried = await refineSession('用户：重试测试', {
    callModel: async () => {
      retryCalls += 1
      if (retryCalls === 1) throw new Error('第一次模型调用失败')
      return validOutput
    },
    root: cwd,
  })
  check('refineSession 失败后自动重试成功（attempts=2）', retried.ok === true && retried.attempts === 2 && retryCalls === 2
    && retried.candidates.length === 1, JSON.stringify({ attempts: retried.attempts, calls: retryCalls }))
  let exhaustedError = null
  try {
    await refineSession('用户：永远返回非法输出', {
      callModel: async () => '完全不是 JSON 的输出',
      root: cwd,
      maxRetries: 2,
    })
  } catch (error) { exhaustedError = error }
  check('refineSession 重试耗尽抛错（共尝试 3 次，error.attempts 可查）',
    exhaustedError instanceof Error && exhaustedError.attempts === 3 && /共尝试 3 次/.test(exhaustedError.message)
    && Array.isArray(exhaustedError.failures) && exhaustedError.failures.length === 3,
    exhaustedError && exhaustedError.message)
  let allInvalidError = null
  try {
    await refineSession('用户：全部非法', {
      callModel: async () => '[{"category":"流水账","title":"T","body":"B"}]',
      root: cwd,
      maxRetries: 0,
    })
  } catch (error) { allInvalidError = error }
  check('候选全部被过滤视为失败（不静默当成功）', allInvalidError instanceof Error && /全部不合法/.test(allInvalidError.message), allInvalidError && allInvalidError.message)

  /* ---------------------------------- c. write ----------------------------------- */
  console.log('\nwrite')
  const writeRoot = isolation.tempDir('session-ingest-write-')
  const rulesBase = newBase('rules', '规则')
  rulesBase.nodes.push({ id: 'r-agent', parent: null, title: 'Agent 规范', body: '', change: 'added', at: new Date().toISOString() })
  await saveBase(pathFor(writeRoot, 'rules'), rulesBase)
  check('BASE_IDS/BASE_LABELS 固定三类', JSON.stringify(BASE_IDS) === JSON.stringify(['rules', 'solutions', 'apps'])
    && BASE_LABELS.rules === '规则' && BASE_LABELS.apps === '应用')
  check('resolveBaseId 识别中英文别名', resolveBaseId('rules') === 'rules' && resolveBaseId('规则') === 'rules'
    && resolveBaseId('方案') === 'solutions' && resolveBaseId('app') === 'apps' && resolveBaseId('logs') === null)
  const loadedRules = (await loadBase(writeRoot, 'rules')).base
  check('resolveParent 按子分类 id/标题定位', resolveParent(loadedRules, 'rules', { subcategory: 'r-agent' }) === 'r-agent'
    && resolveParent(loadedRules, 'rules', { subcategory: 'Agent 规范' }) === 'r-agent'
    && resolveParent(loadedRules, 'rules', { subcategory: '不存在' }) === null)
  const firstWrite = await writeCandidates(writeRoot, [
    { category: 'rules', title: '发布前必须跑检查', body: '发布前必须跑通 npm run check。', keywords: ['发布', '检查'], subcategory: 'r-agent' },
  ])
  const rulesAfter1 = (await loadBase(writeRoot, 'rules')).base
  const writtenNode = rulesAfter1.nodes.find((node) => node.title === '发布前必须跑检查')
  check('writeCandidates 正常写入（auto 建库/写入 rules.json）', firstWrite.ok === true && firstWrite.total === 1
    && firstWrite.written.length === 1 && firstWrite.counts.added === 1
    && firstWrite.written[0].baseId === 'rules' && firstWrite.written[0].parent === 'r-agent'
    && firstWrite.written[0].nodeId === writtenNode.id && writtenNode.parent === 'r-agent',
    JSON.stringify(firstWrite.written) + ' / ' + JSON.stringify(writtenNode))
  check('写入走完整管线（节点元数据 + 事件流落盘）', writtenNode.type === 'memory' && writtenNode.layer === 'project'
    && writtenNode.by === 'session-ingest' && writtenNode.source === 'session-ingest'
    && existsSync(join(writeRoot, '.dsh-dev-knowledge', 'events.jsonl')), JSON.stringify({ type: writtenNode.type, by: writtenNode.by, source: writtenNode.source }))
  const dupWrite = await writeCandidates(writeRoot, [
    { category: 'rules', title: '发布前必须跑检查', body: '发布前必须跑通 npm run check。', keywords: ['发布', '检查'], subcategory: 'r-agent' },
  ])
  check('相同候选项重复写入判重 deduped，不新增节点', dupWrite.ok === true && dupWrite.written.length === 0
    && dupWrite.skipped.length === 1 && dupWrite.skipped[0].action === 'deduped' && dupWrite.counts.deduped === 1
    && (await loadBase(writeRoot, 'rules')).base.nodes.length === rulesAfter1.nodes.length,
    JSON.stringify(dupWrite.skipped))

  const conflictWrite = await writeCandidates(writeRoot, [
    { category: 'rules', title: '部署必须使用同步方式执行', body: '部署使用同步方式执行，保证顺序。', keywords: ['部署'] },
    { category: 'rules', title: '部署必须使用异步方式执行', body: '部署使用异步方式执行，保证顺序。', keywords: ['部署'] },
  ])
  const pendingAfter = await readPending(writeRoot)
  check('相反断言候选项 deferred（进 pending.json，不覆盖既有节点）', conflictWrite.ok === true
    && conflictWrite.counts.added === 1 && conflictWrite.counts.deferred === 1
    && conflictWrite.skipped.length === 1 && conflictWrite.skipped[0].action === 'deferred'
    && conflictWrite.skipped[0].pending && pendingAfter.length === 1
    && pendingAfter[0].conflictsWith === conflictWrite.written[0].nodeId
    && !(await loadBase(writeRoot, 'rules')).base.nodes.some((node) => node.title === '部署必须使用异步方式执行'),
    JSON.stringify({ counts: conflictWrite.counts, pending: pendingAfter.map((p) => p.conflictsWith) }))

  const mixedWrite = await writeCandidates(writeRoot, [
    { category: 'logs', title: '未知大类', body: '不应写入' },
    { category: 'solutions', title: '有效方案', body: '有效方案正文。', subcategory: 's-tools' },
  ])
  check('未知 category 记入 errors 且不影响其余候选项', mixedWrite.ok === false && mixedWrite.errors.length === 1
    && mixedWrite.errors[0].action === undefined && /未知的 category/.test(mixedWrite.errors[0].message)
    && mixedWrite.written.length === 1 && mixedWrite.written[0].title === '有效方案' && mixedWrite.counts.error === 1,
    JSON.stringify({ errors: mixedWrite.errors, written: mixedWrite.written }))
  const autoRoot = isolation.tempDir('session-ingest-auto-')
  const autoWrite = await writeCandidates(autoRoot, [
    { category: 'apps', title: '自动建库应用', body: '目标库不存在时按需创建。', keywords: ['自动化'] },
  ])
  const autoBase = (await loadBase(autoRoot, 'apps')).base
  check('目标库不存在时自动建库（newBase + 顶层节点）', autoWrite.ok === true && autoWrite.counts.added === 1
    && existsSync(pathFor(autoRoot, 'apps')) && autoBase.name === '应用' && autoBase.nodes.length >= 2
    && autoBase.nodes.some((node) => node.title === '自动建库应用' && (node.parent === null || node.parent === undefined)),
    JSON.stringify(autoWrite.written))
  // 近似重复候选项：同一库已有同标题（归一化相同）memory/project 节点，新候选只换正文 → near-duplicate 计入 counts。
  const nearWrite = await writeCandidates(writeRoot, [
    { category: 'rules', title: ' 发布前必须跑检查！ ', body: '另一段完全不同的正文：值班表与会议室安排。', subcategory: 'r-agent' },
  ])
  const nearCountsSum = Object.values(nearWrite.counts).reduce((sum, value) => sum + value, 0)
  check('近似重复候选项记入 skipped 且 action=near-duplicate',
    nearWrite.ok === true && nearWrite.written.length === 0 && nearWrite.skipped.length === 1
    && nearWrite.skipped[0].action === 'near-duplicate' && nearWrite.counts.nearDuplicate === 1,
    JSON.stringify({ skipped: nearWrite.skipped.map((item) => item.action), counts: nearWrite.counts }))
  check('near-duplicate 后 counts 各项之和等于 total',
    nearCountsSum === nearWrite.total && nearCountsSum === 1, JSON.stringify({ counts: nearWrite.counts, total: nearWrite.total }))
  const noBaseWrite = await writeCandidates(autoRoot, [
    { category: 'solutions', title: '不自动建库', body: '应报错' },
  ], { ensureBase: false })
  check('ensureBase:false 时目标库缺失记为该候选项错误', noBaseWrite.ok === false && noBaseWrite.errors.length === 1
    && /不存在/.test(noBaseWrite.errors[0].message) && noBaseWrite.counts.error === 1, JSON.stringify(noBaseWrite.errors))
  rmSync(writeRoot, { recursive: true, force: true })
  rmSync(autoRoot, { recursive: true, force: true })

  /* --------------------------------- d. status ---------------------------------- */
  console.log('\nstatus')
  const sroot = isolation.tempDir('session-ingest-status-')
  const initialStatus = await readStatus(sroot)
  check('readStatus 初始为空结构', initialStatus.version === 1 && Object.keys(initialStatus.sessions).length === 0, JSON.stringify(initialStatus))
  check('未入库会话为 red', statusOf('s-new', null, { seq: 1, time: 1000 }) === 'red'
    && statusOf('s-new', initialStatus, { seq: 1, time: 1000 }) === 'red')
  const ingested = await markIngested(sroot, 's-green', { seq: 2, time: 2000 })
  check('markIngested 写游标/时间并结束入库中', ingested.lastCursor.seq === 2 && ingested.lastCursor.time === 2000
    && typeof ingested.lastIngestedAt === 'string' && ingested.phase === PHASES.DONE && ingested.inProgress === false,
    JSON.stringify(ingested))
  const statusAfterIngest = await readStatus(sroot)
  check('已入库且无新对话为 green（游标相同 / 游标缺省）', statusOf('s-green', statusAfterIngest, { seq: 2, time: 2000 }) === 'green'
    && statusOf('s-green', ingested, { seq: 2, time: 2000 }) === 'green'
    && statusOf('s-green', ingested, undefined) === 'green' && hasNewActivity(ingested, { seq: 2, time: 2000 }) === false)
  check('入库后有新对话为 yellow', statusOf('s-green', statusAfterIngest, { seq: 3, time: 2001 }) === 'yellow'
    && hasNewActivity(ingested, { seq: 3, time: 2001 }) === true && statusOf('s-green', statusAfterIngest, { seq: 3, time: 2001 }) === 'yellow')
  check('compareCursor 先 seq 后 time（status 版）', compareCursor({ seq: 2, time: 2000 }, { seq: 1, time: 9999 }) > 0
    && compareCursor({ seq: 2, time: 2000 }, { seq: 2, time: 2001 }) < 0 && compareCursor('', '') === 0)
  check('状态文件落盘在 .dsh-dev-knowledge/session-ingest-status.json', statusPath(sroot).endsWith(join('.dsh-dev-knowledge', 'session-ingest-status.json'))
    && existsSync(statusPath(sroot))
    && JSON.parse(readFileSync(statusPath(sroot), 'utf8')).sessions['s-green'].lastCursor.seq === 2)

  // 阶段推进 / 失败记录 / 移除。
  const phaseStart = await setPhase(sroot, 's-phase', PHASES.READING)
  check('setPhase 非终态 inProgress=true 并记 startedAt', phaseStart.phase === 'reading' && phaseStart.inProgress === true
    && typeof phaseStart.startedAt === 'string', JSON.stringify(phaseStart))
  const failedRecord = await markFailed(sroot, 's-phase', new Error('模型超时'))
  check('markFailed 记 failed/error 并清 inProgress，保留旧游标', failedRecord.phase === PHASES.FAILED
    && failedRecord.error === '模型超时' && failedRecord.inProgress === false && typeof failedRecord.failedAt === 'string',
    JSON.stringify(failedRecord))
  check('失败会话仍为 red（从未成功入库）', statusOf('s-phase', failedRecord, { seq: 1, time: 1 }) === 'red')
  check('removeSessionStatus 移除状态', (await removeSessionStatus(sroot, 's-phase')) === true
    && (await readSessionStatus(sroot, 's-phase')) === null && !(await listSessionStatuses(sroot)).some((s) => s.sessionId === 's-phase'))

  // 并发触发去重：同一 session 在途时第二次返回 reused，不重复执行 task。
  let releaseGate
  const gate = new Promise((resolve) => { releaseGate = resolve })
  const taskRuns = []
  const firstTask = async (taskCtx) => {
    taskRuns.push('first')
    await taskCtx.setPhase(PHASES.READING)
    await gate
    return { cursor: { seq: 5, time: 5000 }, counts: { refined: 2, written: 1, skipped: 0 } }
  }
  const p1 = runIngest(sroot, 'sess-conc', firstTask)
  check('runIngest 首次启动：在途表有记录', isBusy('sess-conc') === true && activeSessions().includes('sess-conc')
    && activeTask('sess-conc') !== null)
  const waitedPromise = waitForTask('sess-conc')
  check('waitForTask 返回在途任务 promise', waitedPromise !== null && typeof waitedPromise.then === 'function')
  const secondTask = async () => { taskRuns.push('second'); return { cursor: { seq: 6, time: 6000 } } }
  const reentry = await runIngest(sroot, 'sess-conc', secondTask)
  // 首次任务在首个 await（setPhase）之后才进入 task 体；等它走到在途阶段再断言。
  for (let i = 0; i < 100 && taskRuns.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 5))
  check('并发第二次同 session 返回 reused（started:false / reused:true / busy:true）',
    reentry.started === false && reentry.reused === true && reentry.busy === true
    && typeof reentry.promise?.then === 'function' && taskRuns.length === 1 && taskRuns[0] === 'first',
    JSON.stringify({ reentry: { started: reentry.started, reused: reentry.reused, busy: reentry.busy }, taskRuns }))
  const duringPhase = await readSessionStatus(sroot, 'sess-conc')
  check('任务执行中阶段为 reading、inProgress=true', duringPhase && duringPhase.phase === PHASES.READING && duringPhase.inProgress === true
    && duringPhase.startedAt, JSON.stringify(duringPhase))
  releaseGate()
  const [r1, waited] = await Promise.all([p1, waitedPromise])
  check('首次任务成功：写 lastCursor/lastCounts/phase=done', r1.ok === true && r1.started === true && r1.reused === false
    && r1.record.lastCursor.seq === 5 && r1.record.lastCursor.time === 5000
    && r1.record.lastCounts.refined === 2 && r1.record.lastCounts.written === 1
    && r1.record.phase === PHASES.DONE && r1.record.inProgress === false,
    JSON.stringify(r1))
  check('waitForTask 返回同一任务结果，task 只执行一次', waited && waited.ok === true && taskRuns.length === 1, JSON.stringify(taskRuns))
  check('任务结束后清理在途表', isBusy('sess-conc') === false && activeTask('sess-conc') === null)

  // 失败后记 failed 并可重试成功。
  const failedRun = await runIngest(sroot, 'sess-retry', async () => { throw new Error('模型调用失败') })
  const failedState = await readSessionStatus(sroot, 'sess-retry')
  check('任务抛错记 failed（ok:false + error + phase=failed），清理在途表', failedRun.ok === false && failedRun.started === true
    && failedRun.error === '模型调用失败' && failedState.phase === PHASES.FAILED && failedState.error === '模型调用失败'
    && failedState.inProgress === false && isBusy('sess-retry') === false, JSON.stringify({ failedRun, failedState }))
  const retryRun = await runIngest(sroot, 'sess-retry', async () => ({ cursor: { seq: 9, time: 9000 }, counts: { refined: 1 } }))
  const retryState = await readSessionStatus(sroot, 'sess-retry')
  check('失败后重试成功：清 error、写游标、phase=done', retryRun.ok === true && retryRun.record.phase === PHASES.DONE
    && retryRun.record.lastCursor.seq === 9 && retryRun.record.error === undefined
    && retryState.phase === PHASES.DONE && isBusy('sess-retry') === false, JSON.stringify(retryState))

  // 游标/三色适配与会话读取器。
  const curFromEvents = cursorFromEvents([{ seq: 3, time: 3000 }])
  check('cursorFromEvents / cursorFromReaderResult 取游标', curFromEvents.seq === 3 && cursorFromReaderResult({ cursor: { seq: 4, time: 4000 } }).seq === 4
    && JSON.stringify(cursorFromEvents([])) === JSON.stringify(CURSOR_ZERO))
  const ccSource = await currentCursor('s-green', { source: events0 })
  check('currentCursor 支持事件数组来源', ccSource.ok === true && ccSource.cursor.seq === 2 && ccSource.cursor.time === 1002, JSON.stringify(ccSource))
  const colorSame = await sessionColor(sroot, 's-green', { currentCursor: { seq: 2, time: 2000 } })
  const colorNew = await sessionColor(sroot, 's-green', { currentCursor: { seq: 3, time: 2001 } })
  const colorUnknown = await sessionColor(sroot, 's-unknown', { currentCursor: { seq: 1, time: 1 } })
  const colorNoCursor = await sessionColor(sroot, 's-green', {})
  check('sessionColor：red / green / yellow 与读不到游标不误判黄',
    colorSame === 'green' && colorNew === 'yellow' && colorUnknown === 'red' && colorNoCursor === 'green',
    JSON.stringify({ colorSame, colorNew, colorUnknown, colorNoCursor }))
  const colorReader = await sessionColor(sroot, 's-green', { reader: { read: async () => ({ cursor: { seq: 4, time: 4000 } }) } })
  check('sessionColor 支持 reader 读到更新的游标 → yellow', colorReader === 'yellow', colorReader)
  const colorNoNewReader = await sessionColor(sroot, 's-green', { reader: { read: async () => ({ cursor: { seq: 2, time: 2000 } }) } })
  check('sessionColor reader 游标相同 → green', colorNoNewReader === 'green', colorNoNewReader)
  check('status 文件隔离：全局根状态文件在 cwd 下', statusPath(cwd) === join(cwd, '.dsh-dev-knowledge', 'session-ingest-status.json'))
  rmSync(sroot, { recursive: true, force: true })

  // 状态文件瞬时读失败：短退避重试后回退进程内 last-known-good 缓存（回归：已入库会话误显示 red）。
  const cacheRoot = isolation.tempDir('session-ingest-cache-')
  const cacheFile = statusPath(cacheRoot)
  await markIngested(cacheRoot, 's-cached', { seq: 2, time: 2000 })
  check('缓存用例前置：markIngested 后可读且为 green',
    (await readStatus(cacheRoot)).sessions['s-cached']?.lastCursor?.seq === 2
    && (await sessionColor(cacheRoot, 's-cached', { currentCursor: { seq: 2, time: 2000 } })) === 'green')
  writeFileSync(cacheFile, '{"version":1,"sessions":{"s-cached":', 'utf8')
  const statusDuringBroken = await readStatus(cacheRoot)
  const colorDuringBroken = await sessionColor(cacheRoot, 's-cached', { currentCursor: { seq: 2, time: 2000 } })
  const colorBrokenNew = await sessionColor(cacheRoot, 's-cached', { currentCursor: { seq: 3, time: 2001 } })
  check('状态文件损坏（截断）时 readStatus 走 last-known-good 缓存，会话仍为 green / 有新对话 yellow',
    statusDuringBroken.sessions['s-cached']?.lastCursor?.seq === 2
    && colorDuringBroken === 'green' && colorBrokenNew === 'yellow',
    JSON.stringify({ record: statusDuringBroken.sessions['s-cached'], colorDuringBroken, colorBrokenNew }))
  check('损坏期间未知会话仍为 red（缓存不误伤其他会话）',
    (await sessionColor(cacheRoot, 's-never-ingested', { currentCursor: { seq: 1, time: 1 } })) === 'red')
  // ENOENT 视为无记录，不改动缓存。
  rmSync(cacheFile, { force: true })
  const statusMissing = await readStatus(cacheRoot)
  check('状态文件不存在（ENOENT）返回空结构且不改动缓存',
    Object.keys(statusMissing.sessions).length === 0
    && (await sessionColor(cacheRoot, 's-cached', { currentCursor: { seq: 2, time: 2000 } })) === 'red')
  writeFileSync(cacheFile, '{"version":1,"sessions":', 'utf8')
  check('ENOENT 之后文件损坏仍回退此前缓存（缓存未因 ENOENT 清空）',
    (await readStatus(cacheRoot)).sessions['s-cached']?.lastCursor?.seq === 2)
  // 外部恢复有效 JSON：最新有效文件优先于缓存。
  const externalStatus = {
    version: 1,
    sessions: {
      's-cached': { lastCursor: { seq: 1, time: 1000 }, lastIngestedAt: '2026-01-01T00:00:00.000Z', phase: PHASES.DONE, inProgress: false },
      's-external': { lastCursor: { seq: 9, time: 9000 }, lastIngestedAt: '2026-01-02T00:00:00.000Z', phase: PHASES.DONE, inProgress: false },
    },
  }
  writeFileSync(cacheFile, JSON.stringify(externalStatus, null, 2), 'utf8')
  const statusRestored = await readStatus(cacheRoot)
  const colorRestored = await sessionColor(cacheRoot, 's-cached', { currentCursor: { seq: 2, time: 2000 } })
  check('外部恢复为有效 JSON 后重新读取，最新有效文件优先于缓存',
    statusRestored.sessions['s-cached']?.lastCursor?.seq === 1
    && Object.hasOwn(statusRestored.sessions, 's-external')
    && colorRestored === 'yellow'
    && (await sessionColor(cacheRoot, 's-external', { currentCursor: { seq: 9, time: 9000 } })) === 'green',
    JSON.stringify({ cached: statusRestored.sessions['s-cached'], colorRestored }))
  // 坏样本：清缓存后停在损坏文件——必须返回空结构 / red，证明回退断言并非恒真。
  clearStatusCache(cacheRoot)
  writeFileSync(cacheFile, '{ not json', 'utf8')
  const statusNoCache = await readStatus(cacheRoot)
  const colorNoCache = await sessionColor(cacheRoot, 's-cached', { currentCursor: { seq: 2, time: 2000 } })
  check('clearStatusCache 后无缓存读到损坏文件 → 空结构 / red',
    Object.keys(statusNoCache.sessions).length === 0 && colorNoCache === 'red',
    JSON.stringify({ sessions: Object.keys(statusNoCache.sessions), colorNoCache }))
  // sessionColor(options.status)：直接使用调用方给的内存快照，不再读盘。
  const snapshotStatus = {
    version: 1,
    sessions: { 's-mem': { lastCursor: { seq: 2, time: 2000 }, lastIngestedAt: '2026-01-03T00:00:00.000Z' } },
  }
  const colorSnapshotGreen = await sessionColor(cacheRoot, 's-mem', { status: snapshotStatus, currentCursor: { seq: 2, time: 2000 } })
  const colorSnapshotYellow = await sessionColor(cacheRoot, 's-mem', { status: snapshotStatus, currentCursor: { seq: 3, time: 2001 } })
  const colorSnapshotUnknown = await sessionColor(cacheRoot, 's-other', { status: snapshotStatus, currentCursor: { seq: 1, time: 1 } })
  check('sessionColor(options.status) 直接使用内存快照（磁盘停在损坏文件也不读盘）',
    colorSnapshotGreen === 'green' && colorSnapshotYellow === 'yellow' && colorSnapshotUnknown === 'red'
    && readFileSync(cacheFile, 'utf8') === '{ not json',
    JSON.stringify({ colorSnapshotGreen, colorSnapshotYellow, colorSnapshotUnknown }))
  // removeSessionStatus 同步更新缓存：之后即使文件损坏，该会话也不复活为 green。
  await markIngested(cacheRoot, 's-remove', { seq: 4, time: 4000 })
  const removed = await removeSessionStatus(cacheRoot, 's-remove')
  writeFileSync(cacheFile, '{ truncated', 'utf8')
  const statusAfterRemove = await readStatus(cacheRoot)
  const colorRemoved = await sessionColor(cacheRoot, 's-remove', { currentCursor: { seq: 4, time: 4000 } })
  check('removeSessionStatus 后同一会话回到 red（缓存同步清除），损坏文件也不复活',
    removed === true && !Object.hasOwn(statusAfterRemove.sessions, 's-remove') && colorRemoved === 'red',
    JSON.stringify({ removed, sessions: Object.keys(statusAfterRemove.sessions), colorRemoved }))
  rmSync(cacheRoot, { recursive: true, force: true })

  /* ----------------------------- e. model-config -------------------------------- */
  console.log('\nmodel-config')
  const mroot = isolation.tempDir('session-ingest-model-')
  check('MODEL_FILE 常量', MODEL_FILE === 'session-ingest-model.json')
  const defaults = await readAgentModel(mroot)
  check('缺失配置读取默认值（空 provider/model/reasoningEffort）',
    defaults.provider === '' && defaults.model === '' && defaults.reasoningEffort === ''
    && JSON.stringify(defaults) === JSON.stringify(DEFAULT_AGENT_MODEL), JSON.stringify(defaults))
  check('agentModelPath 指向 .dsh-dev-knowledge/session-ingest-model.json',
    agentModelPath(mroot) === join(mroot, '.dsh-dev-knowledge', MODEL_FILE))
  const savedModel = await writeAgentModel({ provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' }, mroot)
  const readBack = await readAgentModel(mroot)
  check('writeAgentModel/readAgentModel 往返一致并落盘', savedModel.provider === 'deepseek' && savedModel.model === 'deepseek-chat'
    && savedModel.reasoningEffort === 'high' && JSON.stringify(readBack) === JSON.stringify(savedModel)
    && JSON.parse(readFileSync(agentModelPath(mroot), 'utf8')).model === 'deepseek-chat', JSON.stringify(readBack))
  check('normalizeAgentModel 解析字符串/清洗对象/丢弃未知字段',
    JSON.stringify(normalizeAgentModel('anthropic:claude')) === JSON.stringify({ provider: 'anthropic', model: 'claude', reasoningEffort: '' })
    && JSON.stringify(normalizeAgentModel({ provider: ' p ', model: ' m ', effort: 'low', unknown: 1 })) === JSON.stringify({ provider: 'p', model: 'm', reasoningEffort: 'low' })
    && normalizeAgentModel(null).provider === '' && normalizeAgentModel('solo-model').provider === '')
  check('hasAgentModel 要求 provider 与 model 都非空', hasAgentModel({ provider: 'a', model: 'b' }) === true
    && hasAgentModel({ provider: '', model: 'b' }) === false && hasAgentModel('') === false)
  writeFileSync(agentModelPath(mroot), '{ broken json', 'utf8')
  check('损坏 JSON 读取回退默认值不抛错', JSON.stringify(await readAgentModel(mroot)) === JSON.stringify(DEFAULT_AGENT_MODEL))
  // cwd 缺省时读全局根（遵守 DSH_DEV_KNOWLEDGE_ROOT 隔离）。
  const globalModel = await writeAgentModel({ provider: 'global-p', model: 'global-m' })
  const globalRead = await readAgentModel()
  check('cwd 缺省时使用隔离全局根（DSH_DEV_KNOWLEDGE_ROOT）', agentModelPath() === agentModelPath(cwd)
    && globalRead.provider === 'global-p' && globalRead.model === 'global-m'
    && existsSync(join(cwd, '.dsh-dev-knowledge', MODEL_FILE)), JSON.stringify({ globalModel, globalRead }))
  rmSync(mroot, { recursive: true, force: true })

  /* ---------------------------------- f. routes --------------------------------- */
  console.log('\nroutes')
  const routeEvents = sampleEvents()
  let releaseModelGate
  const modelGate = new Promise((resolve) => { releaseModelGate = resolve })
  let modelMode = 'gated-json'
  const ctx = {
    sessionQuery: {
      readSession: async (id) => {
        if (id === 'missing') return null
        return { session: { id, title: '入库会话' }, events: routeEvents.map((event) => ({ ...event })) }
      },
      readTitle: async () => '入库会话',
    },
    ingestCallModel: async () => {
      if (modelMode === 'gated-json') {
        await modelGate
        return JSON.stringify([{ category: 'rules', title: '路由入库规则', body: '从会话提炼的规则。', keywords: ['入库'] }])
      }
      if (modelMode === 'throw') throw new Error('模型服务不可用')
      return JSON.stringify([{ category: 'rules', title: '重试后入库规则', body: '重试成功后写入的规则。', keywords: ['重试'] }])
    },
    listIngestModels: [{ provider: 'mock', model: 'mock-1', label: 'Mock / mock-1' }],
  }
  const handle = createHandler(ctx)
  async function call(method, action, payload) {
    const req = {
      method,
      url: '/dsh-dev-knowledge/' + action,
      headers: payload === undefined ? {} : { 'content-type': 'application/json' },
      on(type, listener) {
        if (type === 'data' && payload !== undefined) listener(Buffer.from(JSON.stringify(payload)))
        if (type === 'end') listener()
        return this
      },
    }
    let status
    let body
    await handle(req, {
      writeHead(code) { status = code },
      setHeader() {},
      end(chunk) { body = chunk === undefined || chunk === '' ? null : JSON.parse(String(chunk)) },
    })
    return { status, ...(body || {}) }
  }

  // 模型配置 GET/PUT。
  const modelBefore = await call('GET', 'ingestModel')
  check('GET ingestModel 返回当前配置与注入的模型列表', modelBefore.status === 200 && modelBefore.ok === true
    && modelBefore.model.provider === 'global-p' && Array.isArray(modelBefore.models)
    && modelBefore.models.length === 1 && modelBefore.models[0].provider === 'mock' && modelBefore.models[0].model === 'mock-1'
    && modelBefore.models[0].label === 'Mock / mock-1', JSON.stringify(modelBefore))
  const modelPut = await call('PUT', 'ingestModel', { provider: 'mock', model: 'mock-1', reasoningEffort: 'medium' })
  const modelAfter = await call('GET', 'ingestModel')
  check('PUT ingestModel 保存并回显清洗后的模型', modelPut.status === 200 && modelPut.ok === true
    && modelPut.model.provider === 'mock' && modelPut.model.model === 'mock-1' && modelPut.model.reasoningEffort === 'medium'
    && JSON.stringify(modelAfter.model) === JSON.stringify(modelPut.model)
    && JSON.parse(readFileSync(agentModelPath(cwd), 'utf8')).reasoningEffort === 'medium', JSON.stringify({ modelPut, modelAfter }))
  const modelBad = await call('PUT', 'ingestModel', { provider: 1, model: 'mock-1' })
  check('PUT ingestModel 字段类型非法返回 400 与可读错误', modelBad.status === 400 && modelBad.ok === false
    && /"provider" must be a string/.test(modelBad.error || ''), JSON.stringify(modelBad))

  // Cordis 反射代理 ctx：未 inject 的属性读取会抛错（宿主真实行为），只有 ctx.get 可用。
  const cordisLlm = {
    listProviders: async () => [{ id: 'deepseek', name: 'DeepSeek' }, { id: 'mock', name: 'Mock' }],
    listModels: async (provider) => (provider === 'deepseek'
      ? [{ provider: 'deepseek', id: 'deepseek-chat', name: 'DeepSeek Chat' }]
      : [{ provider: 'mock', id: 'mock-1', name: 'Mock One' }]),
    stream: async function* () { yield { type: 'text-delta', text: '[]' } },
  }
  const cordisCtx = new Proxy({ get(name) { return name === 'llm' ? cordisLlm : undefined } }, {
    get(target, prop) {
      if (prop === 'get') return target.get
      if (typeof prop === 'string' && prop !== 'then' && prop !== 'toJSON') {
        throw new Error(`cannot get property "${prop}" without inject`)
      }
      return undefined
    },
  })
  const modelsFromCordis = await listIngestModels(cordisCtx)
  check('Cordis 代理 ctx（未 inject）：listIngestModels 经 ctx.get(llm) 取到模型列表',
    modelsFromCordis.length === 2
    && modelsFromCordis[0].provider === 'deepseek' && modelsFromCordis[0].model === 'deepseek-chat'
    && modelsFromCordis[1].provider === 'mock' && modelsFromCordis[1].model === 'mock-1',
    JSON.stringify(modelsFromCordis))
  const cordisCall = resolveCallModel(cordisCtx, cwd)
  check('Cordis 代理 ctx（未 inject）：resolveCallModel 不抛错并回退到宿主 llm.stream',
    typeof cordisCall === 'function', String(cordisCall))

  // 真实宿主：原生 provider 走 modelController.catalog，llm.listProviders 可能为空。
  const catalogCtx = new Proxy({
    get(name) {
      if (name === 'modelController') {
        return {
          catalog: async () => ({
            default: { provider: 'deepseek-account', model: 'deepseek-chat', reasoningEffort: 'high' },
            routableProviders: ['deepseek-account'],
            groups: [
              { id: 'deepseek-account', name: 'DeepSeek Account', models: [
                { id: 'deepseek-chat', name: 'DeepSeek Chat', reasoning: { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' } },
                { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
              ] },
              { id: 'codebuddy-native', name: 'codebuddy-native', models: [
                { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
              ] },
            ],
            failures: [],
          }),
        }
      }
      if (name === 'llm') {
        return { listProviders: async () => [], listModels: async () => [], stream: async function* () {} }
      }
      return undefined
    },
  }, {
    get(target, prop) {
      if (prop === 'get') return target.get
      if (typeof prop === 'string' && prop !== 'then' && prop !== 'toJSON') {
        throw new Error(`cannot get property "${prop}" without inject`)
      }
      return undefined
    },
  })
  const catalogModels = await listIngestModels(catalogCtx)
  check('modelController.catalog 优先于空 llm.listProviders：group.id/model.id 展开为模型条目',
    catalogModels.length === 3
    && catalogModels[0].provider === 'deepseek-account' && catalogModels[0].model === 'deepseek-chat'
    && catalogModels[0].label === 'DeepSeek Account / DeepSeek Chat'
    && catalogModels[2].provider === 'codebuddy-native' && catalogModels[2].model === 'deepseek-v4.1-flash'
    && catalogModels[2].label === 'codebuddy-native:DeepSeek V4.1 Flash',
    JSON.stringify(catalogModels))
  const catalogCall = resolveCallModel(catalogCtx, cwd)
  check('modelController.catalog：resolveCallModel 仍回退到宿主 llm.stream', typeof catalogCall === 'function',
    String(catalogCall))

  // ingestState：未知会话为 red，带 sessions/active/state。
  const stateUnknown = await call('GET', 'ingestState?session=never-ingested')
  check('GET ingestState?session=未知会话 → red 且不抛错', stateUnknown.status === 200 && stateUnknown.ok === true
    && Array.isArray(stateUnknown.active) && Array.isArray(stateUnknown.sessions)
    && stateUnknown.state && stateUnknown.state.sessionId === 'never-ingested'
    && stateUnknown.state.color === 'red' && stateUnknown.state.status === 'red'
    && stateUnknown.state.active === false, JSON.stringify(stateUnknown))

  // ingestRun 缺 session → 400。
  const missingSession = await call('PUT', 'ingestRun', {})
  check('PUT ingestRun 缺 session → 400 与可读错误', missingSession.status === 400 && missingSession.ok === false
    && /缺少 session/.test(missingSession.error || ''), JSON.stringify(missingSession))

  // ingestRun 正常触发：第二个并发请求 reused；等待完成后规则写入、状态 green；新增事件后 yellow。
  const run1 = await call('PUT', 'ingestRun', { session: 's-route' })
  check('PUT ingestRun 正常触发：started:true / reused:false', run1.status === 200 && run1.ok === true
    && run1.started === true && run1.reused === false, JSON.stringify(run1))
  const run2 = await call('PUT', 'ingestRun', { session: 's-route' })
  check('同 session 并发第二次 ingestRun → 200 reused:true / started:false', run2.status === 200 && run2.ok === true
    && run2.reused === true && run2.started === false, JSON.stringify(run2))
  // 任务在首个 await（setPhase）之后才写 reading 阶段；轮询等到在途阶段出现再断言。
  let midState = await call('GET', 'ingestState?session=s-route')
  for (let i = 0; i < 100 && !(midState.state && midState.state.inProgress === true); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5))
    midState = await call('GET', 'ingestState?session=s-route')
  }
  check('在途时 ingestState 的 state.active=true 且 active 含会话', midState.ok === true
    && midState.active.includes('s-route') && midState.state.active === true && midState.state.inProgress === true
    && typeof midState.state.phase === 'string',
    JSON.stringify({ active: midState.active, state: midState.state }))
  releaseModelGate()
  const settled = await waitForTask('s-route')
  check('ingestRun 任务完成：ok:true，written 含写入节点', settled && settled.ok === true && settled.result
    && Array.isArray(settled.result.written) && settled.result.written.length === 1
    && settled.result.counts.refined === 1 && settled.result.counts.added === 1, JSON.stringify(settled))
  const rulesAfterRoute = (await loadBase(cwd, 'rules')).base
  const routeNode = rulesAfterRoute.nodes.find((node) => node.title === '路由入库规则')
  check('ingestRun 把候选项写入全局根 rules.json（by=session-ingest）', routeNode && routeNode.by === 'session-ingest'
    && routeNode.sourcePath === 's-route' && routeNode.type === 'memory' && routeNode.layer === 'project',
    JSON.stringify(routeNode))
  const routeStatus = await readSessionStatus(cwd, 's-route')
  check('ingestRun 完成后状态记 lastCursor/lastCounts/phase=done', routeStatus.phase === PHASES.DONE
    && routeStatus.lastCursor.seq === 2 && routeStatus.lastCursor.time === 1002
    && routeStatus.lastCounts.refined === 1 && routeStatus.lastCounts.added === 1 && routeStatus.inProgress === false,
    JSON.stringify(routeStatus))
  const stateGreen = await call('GET', 'ingestState?session=s-route')
  check('入库后无新事件：ingestState 为 green', stateGreen.ok === true && stateGreen.state
    && stateGreen.state.color === 'green' && stateGreen.state.status === 'green'
    && stateGreen.state.active === false && stateGreen.active.length === 0, JSON.stringify(stateGreen))
  routeEvents.push({ type: 'user/message', seq: 3, time: 1003, data: { id: 'u3', message: { content: [{ type: 'text', text: '入库之后的新对话' }] } } })
  const stateYellow = await call('GET', 'ingestState?session=s-route')
  check('入库后新增事件：ingestState 为 yellow', stateYellow.ok === true && stateYellow.state
    && stateYellow.state.color === 'yellow' && stateYellow.state.status === 'yellow', JSON.stringify(stateYellow))
  const stateAll = await call('GET', 'ingestState')
  check('GET ingestState 无 session：sessions 列表含三色会话信息', stateAll.status === 200 && stateAll.ok === true
    && Array.isArray(stateAll.active) && stateAll.sessions.some((s) => s.sessionId === 's-route'
      && s.color === 'yellow' && s.status === 'yellow' && s.active === false), JSON.stringify(stateAll.sessions))

  // ingestRun 失败记 failed，可重试成功。
  modelMode = 'throw'
  const failRun = await call('PUT', 'ingestRun', { session: 's-route-fail' })
  check('失败场景 ingestRun 仍立即返回 started:true', failRun.status === 200 && failRun.ok === true && failRun.started === true, JSON.stringify(failRun))
  const failSettled = await waitForTask('s-route-fail')
  const failState = await readSessionStatus(cwd, 's-route-fail')
  check('模型不可用时任务失败：记 failed/error，状态仍为 red', failSettled && failSettled.ok === false
    && failState.phase === PHASES.FAILED && /会话提炼失败/.test(failState.error || '') && failState.inProgress === false
    && !failState.lastIngestedAt, JSON.stringify(failState))
  const failColor = await call('GET', 'ingestState?session=s-route-fail')
  check('失败后 ingestState 仍报告 red（未成功入库）', failColor.ok === true && failColor.state.color === 'red', JSON.stringify(failColor.state))
  modelMode = 'retry-json'
  const retryStart = await call('PUT', 'ingestRun', { session: 's-route-fail' })
  check('失败后重试 ingestRun 可再次启动', retryStart.status === 200 && retryStart.ok === true
    && retryStart.started === true && retryStart.reused === false, JSON.stringify(retryStart))
  const retrySettled = await waitForTask('s-route-fail')
  const retryRouteState = await readSessionStatus(cwd, 's-route-fail')
  check('失败后重试成功：写重试候选项、清 error、状态变 green',
    retrySettled && retrySettled.ok === true && retryRouteState.phase === PHASES.DONE
    && retryRouteState.error === undefined && retryRouteState.lastCursor.seq === 3
    && retryRouteState.lastCursor.time === 1003
    && (await loadBase(cwd, 'rules')).base.nodes.some((node) => node.title === '重试后入库规则'),
    JSON.stringify({ retryRouteState, ok: retrySettled && retrySettled.ok }))
  const retryColor = await call('GET', 'ingestState?session=s-route-fail')
  check('重试成功后 ingestState 为 green', retryColor.ok === true && retryColor.state.color === 'green', JSON.stringify(retryColor.state))

  // ingestState 单次读取快照：另一会话并发 setPhase 写状态文件期间，已入库会话仍为 green/yellow 而非 red。
  await markIngested(cwd, 's-concurrent', { seq: 3, time: 1003 })
  const concurrentWrites = []
  const concurrentReads = []
  for (let i = 0; i < 12; i += 1) {
    concurrentWrites.push(setPhase(cwd, 's-writer-' + i, PHASES.READING))
    concurrentReads.push(call('GET', 'ingestState?session=s-concurrent'))
  }
  const [concurrentResults] = await Promise.all([Promise.all(concurrentReads), Promise.all(concurrentWrites)])
  const concurrentColors = concurrentResults.map((result) => result.state?.color)
  check('另一会话并发 setPhase 写状态期间，ingestState(已入库会话) 仍为 green/yellow 而非 red',
    concurrentResults.every((result) => result.status === 200 && result.ok === true
      && result.state?.sessionId === 's-concurrent'
      && (result.state.color === 'green' || result.state.color === 'yellow')),
    JSON.stringify(concurrentColors))

  // 带 ?session= 时只实时计算目标会话：其它会话的宿主读取挂起/抛错既不阻塞也不影响目标颜色。
  await markIngested(cwd, 's-host-target', { seq: 2, time: 1002 })
  await markIngested(cwd, 's-host-slow', { seq: 2, time: 1002 })
  const hostReads = []
  const hostCtx = {
    sessionQuery: {
      readSession: async (id) => {
        hostReads.push(id)
        if (id === 's-host-slow') return new Promise(() => {}) // 永不返回：旧实现会被它串行拖死
        return { session: { id, title: '目标会话' }, events: sampleEvents().map((event) => ({ ...event })) }
      },
    },
  }
  const startedAt = Date.now()
  const hostState = await Promise.race([
    ingestState(hostCtx, cwd, { session: 's-host-target' }),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 800)),
  ])
  const hostElapsed = Date.now() - startedAt
  check('ingestState?session= 只读目标会话：无关会话读取永不返回也不阻塞（<800ms）',
    hostState !== 'timeout' && hostElapsed < 800
      && hostState.ok === true && hostState.state?.sessionId === 's-host-target'
      && hostState.state.color === 'green' && hostState.state.status === 'green'
      && Array.isArray(hostState.sessions) && hostState.sessions.some((s) => s.sessionId === 's-host-target' && s.color === 'green'),
    JSON.stringify({ hostElapsed, hostReads, state: hostState === 'timeout' ? 'timeout' : hostState.state }))
  check('ingestState?session= 不读取其它已入库会话（旧实现会逐条 await 全部记录）',
    hostState !== 'timeout' && !hostReads.includes('s-host-slow')
      && hostReads.filter((id) => id === 's-host-target').length === 1 && hostReads.length === 1,
    JSON.stringify(hostReads))

  // 读取抛错也只影响本会话：目标会话成功，其它会话 reader 抛错不串到 state。
  const throwCtx = {
    sessionQuery: {
      readSession: async (id) => {
        if (id === 's-host-slow') throw new Error('宿主快照读取失败')
        return { session: { id, title: '目标会话' }, events: sampleEvents().map((event) => ({ ...event })) }
      },
    },
  }
  const throwState = await ingestState(throwCtx, cwd, { session: 's-host-target' })
  check('ingestState?session= 不受其它会话 reader 抛错影响，state 仍为 green',
    throwState.ok === true && throwState.state?.color === 'green', JSON.stringify(throwState.state))

  // 进度球即使空闲也轮询；冷缓存和重叠请求都不能解压历史会话。
  await markIngested(cwd, 's-par-a', { seq: 2, time: 1002 })
  await markIngested(cwd, 's-par-b', { seq: 2, time: 1002 })
  await markIngested(cwd, 's-par-c', { seq: 2, time: 1002 })
  const fullReads = []
  const metadataReads = []
  let latest = 3
  const parCtx = {
    sessionQuery: {
      readSession: async (id) => { fullReads.push(id); return { session: { id }, events: sampleEvents() } },
      readTitle: async (id) => { fullReads.push(id); return '标题' },
      listEvents: async (id) => {
        metadataReads.push(id)
        await new Promise((resolve) => setTimeout(resolve, 80))
        return [{ type: 'user/message', seq: latest, time: 1000 + latest }]
      },
    },
  }
  const polls = await Promise.all(Array.from({ length: 12 }, () => ingestState(parCtx, cwd)))
  check('ingestState 无 session：重叠轮询零宿主读取，保留入库状态与进度',
    fullReads.length === 0 && metadataReads.length === 0 && polls.every((poll) => poll.ok && !poll.state
      && poll.sessions.some((s) => s.sessionId === 's-par-a' && s.color === 'green' && s.status === 'green' && s.phase === PHASES.DONE)
      && poll.sessions.some((s) => s.sessionId === 's-writer-0' && s.color === 'red' && s.phase === PHASES.READING)),
    JSON.stringify({ fullReads: fullReads.length, metadataReads: metadataReads.length }))
  const target = () => ingestState(parCtx, cwd, { session: 's-par-a' })
  const targets = await Promise.all(Array.from({ length: 8 }, target))
  check('同会话并发菜单只查一次事件元数据，不读正文或标题，均返回 yellow',
    fullReads.length === 0 && metadataReads.length === 1 && metadataReads[0] === 's-par-a'
      && targets.every((result) => result.state?.color === 'yellow'),
    JSON.stringify({ fullReads: fullReads.length, metadataReads }))
  const warmPoll = await ingestState(parCtx, cwd)
  await markIngested(cwd, 's-par-a', { seq: 3, time: 1003 })
  const newPoll = await ingestState(parCtx, cwd)
  check('进度列表复用近期 yellow，重新入库后旧颜色失效且不读历史',
    warmPoll.sessions.find((s) => s.sessionId === 's-par-a')?.color === 'yellow'
      && newPoll.sessions.find((s) => s.sessionId === 's-par-a')?.color === 'green'
      && fullReads.length === 0 && metadataReads.length === 1)
  const caughtUp = await target()
  latest = 4
  const changed = await target()
  check('请求结束后菜单重新读取同一游标之后的变化，green → yellow',
    caughtUp.state?.color === 'green' && changed.state?.color === 'yellow' && metadataReads.length === 3)

  // colorCache 不跨 cwd 串、不返回过期值、不泄漏过大（MAX 256）。
  await markIngested(cwd, 's-cache-x', { seq: 2, time: 1002 })
  const otherCwd = isolation.tempDir('session-ingest-other-')
  await markIngested(otherCwd, 's-cache-x', { seq: 1, time: 1001 })
  const cacheCtxA = { sessionQuery: { readSession: async (id) => ({ session: { id, title: 'A' }, events: sampleEvents().map((event) => ({ ...event })) }) } }
  const cacheFirst = await ingestState(cacheCtxA, cwd, { session: 's-cache-x' })
  const cacheOther = await ingestState(cacheCtxA, otherCwd, { session: 's-cache-x' })
  check('colorCache key 含 cwd：其它 cwd 的同名会话不命中本 cwd 缓存（各自实时计算为 yellow）',
    cacheFirst.state.color === 'green' && cacheOther.state.color === 'yellow'
      && cacheOther.sessions.some((s) => s.sessionId === 's-cache-x' && s.color === 'yellow'),
    JSON.stringify({ first: cacheFirst.state.color, other: cacheOther.state.color }))
  const cacheList = await ingestState(cacheCtxA, cwd, {})
  check('colorCache：sessions 列表复用缓存但仍返回完整字段（ok/active/sessions/status）',
    cacheList.ok === true && Array.isArray(cacheList.active) && Array.isArray(cacheList.sessions)
      && cacheList.sessions.some((s) => s.sessionId === 's-cache-x' && s.color === 'green' && s.status === 'green'),
    JSON.stringify(cacheList.sessions.map((s) => [s.sessionId, s.color])))
  await markIngested(cwd, 's-cache-fresh', { seq: 2, time: 1002 })
  // 1) 实时算一次；2) 外部改状态为 yellow 条件（新事件）后立刻带 session 查询应实时重算目标会话，不被旧缓存掩盖。
  const freshFirst = await ingestState(cacheCtxA, cwd, { session: 's-cache-fresh' })
  await markIngested(cwd, 's-cache-fresh', { seq: 1, time: 1001 })
  const freshSecond = await ingestState(cacheCtxA, cwd, { session: 's-cache-fresh' })
  check('带 ?session= 时目标会话总是实时重算（新事件后由 green 变 yellow，不返回过期缓存）',
    freshFirst.state.color === 'green' && freshSecond.state.color === 'yellow',
    JSON.stringify({ first: freshFirst.state.color, second: freshSecond.state.color }))

  // 客户端源码层面：SessionIngestMenu 不再把加载中/失败伪装成 red，且有 loading/error 状态、
  // 菜单内状态文案与 refresh in-flight 去重（旧 bug 片段必须已消失，避免恒真断言）。
  const clientSource = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const menuStart = clientSource.indexOf('function SessionIngestMenu(props)')
  const menuEnd = clientSource.indexOf('function IngestBall()', menuStart)
  const menuSource = menuStart >= 0 && menuEnd > menuStart ? clientSource.slice(menuStart, menuEnd) : ''
  check('client.js：SessionIngestMenu 源码区段可定位（非恒真前提）',
    menuStart > 0 && menuEnd > menuStart && menuSource.includes('INGEST_HOLLOW')
      && menuSource.includes("'data-kb-ingest-color': color") && menuSource.length > 2000,
    JSON.stringify({ menuStart, menuEnd, length: menuSource.length }))
  check('client.js：旧 bug「info 为空/失败一律 red 且只藏在 title」已移除',
    !menuSource.includes("const color = info && INGEST_DOT[info.color] ? info.color : 'red';")
      && !menuSource.includes("info && INGEST_DOT[info.color] ? info.color : 'red'"),
    'old fallback red fragment still present')
  check('client.js：SessionIngestMenu 增加 loading/error/none 空心状态与菜单内状态文案',
    menuSource.includes("'none'") && menuSource.includes("'loading'") && menuSource.includes("'error'")
      && menuSource.includes('读取中…') && menuSource.includes('读取失败：')
      && menuSource.includes('拿不到会话 id，无法入库')
      && menuSource.includes('data-kb-ingest-status-text')
      && menuSource.includes('已入库') && menuSource.includes('有新对话，可更新') && menuSource.includes('未入库')
      && menuSource.includes('INGEST_HOLLOW'),
    'missing loading/error state or inline status text')
  check('client.js：refresh 有 in-flight 去重与卸载保护（finally 复位 + mountedRef）',
    menuSource.includes('inflightRef') && menuSource.includes('if (inflightRef.current) return;')
      && menuSource.includes('finally') && menuSource.includes('inflightRef.current = false;')
      && menuSource.includes('mountedRef') && menuSource.includes('if (!mountedRef.current'),
    'missing in-flight dedupe/unmount protection')
  check('client.js：加载中/读取失败时禁用点击，未入库（red）与有新对话（yellow）仍可点',
    menuSource.includes("if (!sid || busy || active || color === 'loading' || color === 'error') return;")
      && menuSource.includes("const disabled = !sid || busy || active || color === 'loading' || color === 'error';"),
    'loading/error must disable click without disabling red/yellow')
  check('client.js：run 成功后先校验已挂载/同一会话再复位 busy 并关闭菜单',
    /const run = async \(\) => \{[\s\S]*?await ingestFetch\('ingestRun', \{ session: sid \}\);[\s\S]*?if \(!mountedRef\.current \|\| sidRef\.current !== sid\) return;[\s\S]*?setBusy\(false\);[\s\S]*?closeMenu\(\);/.test(menuSource)
      || /await ingestFetch\('ingestRun', \{ session: sid \}\);\s*if \(!mountedRef\.current \|\| sidRef\.current !== sid\) return;\s*setBusy\(false\);\s*closeMenu\(\);/.test(menuSource),
    'run must check mount/session before setBusy/closeMenu')

  console.log('\nsession-ingest: ' + passed + ' checks passed, ' + failed + ' failed')
  process.exit(failed ? 1 : 0)
}

main().catch((error) => {
  console.error('session-ingest test crashed:', error)
  process.exit(1)
})
