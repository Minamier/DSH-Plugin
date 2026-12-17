import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  buildReviewPrompt,
  runReview,
  REVIEW_SCHEMA,
  normalizeReviewResult,
  inferFailureKind,
  extractJsonFromOutput,
} from '../lib/review.js'
import { makeTmp } from './helpers.mjs'

function makeFlow(overrides = {}) {
  return {
    goal: '优化审核提示词',
    description: '减少审核子agent token 消耗',
    revision: 3,
    round: 1,
    requiresScreenshots: false,
    summary: '',
    screenshots: [],
    items: [
      {
        id: 'review',
        title: '审核模块',
        module: 'core',
        status: 'completed',
        writeScopes: ['lib/review.js'],
        dependsOn: [],
        notes: '',
        teamTaskId: 'task-99',
        tests: [{ command: 'node --test test/review.test.mjs', result: 'pass', summary: 'SECRET_SUMMARY_DETAIL' }],
      },
    ],
    ...overrides,
  }
}

function makeRoot(cwd = 'H:\\DSH\\github\\dsh-dev-workflow') {
  return { session: { header: { cwd } } }
}

test('buildReviewPrompt 包含预算条款关键词', () => {
  const prompt = buildReviewPrompt({
    flow: makeFlow(),
    root: makeRoot(),
    teamTasks: [],
    cwd: 'H:\\DSH\\github\\dsh-dev-workflow',
  })
  assert.match(prompt, /预算/)
  assert.match(prompt, /writeScopes/)
  assert.match(prompt, /只读取与模块 writeScopes 相关的文件/)
  assert.match(prompt, /grep/)
  assert.match(prompt, /不重复读取|不要重复读取/)
  assert.match(prompt, /blockingIssues/)
  assert.match(prompt, /先给出结论再读代码/)
  assert.match(prompt, /控制总读取量/)
  assert.match(prompt, /最多约 20 次工具调用/)
  assert.match(prompt, /git diff --stat/)
  assert.match(prompt, /git diff -- <单个相关文件>/)
  assert.match(prompt, /--unified=2/)
  assert.match(prompt, /不要对 DESIGNER\.md、docs\/DETAIL\.md 等文档做整文件 diff/)
  assert.match(prompt, /读不到或无法确认的问题直接写入 blockingIssues，不要继续遍历文件/)
  assert.match(prompt, /必须先提交 structured_output/)
  assert.match(prompt, /若预算即将耗尽或即将被中断（例如收到中断\/终止信号），立即停止读码并提交 structured_output/)
})

test('normalizeReviewResult：aborted 且无结构化结果时 summary 附加 token-guard 提示，blockingIssues 结构不变', () => {
  const aborted = normalizeReviewResult({ stopReason: 'aborted', output: null })
  assert.equal(aborted.verdict, 'fail')
  assert.equal(aborted.tests, '')
  assert.equal(aborted.screenshots, '')
  assert.equal(aborted.blockingIssues.length, 1)
  assert.deepEqual(aborted.blockingIssues[0], {
    title: '缺少结构化审核结果',
    detail: '审核子agent必须调用 structured_output 工具返回 verdict/summary/tests/screenshots/blockingIssues。',
  })
  assert.match(aborted.summary, /stopReason=aborted/)
  assert.match(aborted.summary, /token-guard 按 killAt 阈值终止/)
  assert.match(aborted.summary, /达到终止阈值/)
  assert.match(aborted.summary, /审核超时\/被用户中断/)
  assert.match(aborted.summary, /可重试或将 reviewTimeoutMs 调大/)
  // 带 diagnostic 时仍保留原有诊断信息
  const withDiag = normalizeReviewResult({ stopReason: 'aborted', diagnostic: 'interrupted', output: null })
  assert.match(withDiag.summary, /stopReason=aborted，interrupted/)
  assert.match(withDiag.summary, /token-guard 按 killAt 阈值终止/)
})

test('normalizeReviewResult：其他 stopReason 无结构化结果时不带 token-guard 提示文案', () => {
  for (const stopReason of [undefined, 'completed', 'max_tokens', 'error']) {
    const result = normalizeReviewResult({ stopReason, output: null })
    assert.equal(result.verdict, 'fail')
    assert.equal(result.summary, `审核子agent没有返回结构化结果（stopReason=${stopReason ?? 'unknown'}）`)
    assert.equal(result.summary.includes('token-guard'), false)
    assert.equal(result.summary.includes('reviewTimeoutMs'), false)
    assert.equal(result.blockingIssues.length, 1)
    assert.equal(result.blockingIssues[0].title, '缺少结构化审核结果')
  }
})

test('buildReviewPrompt 输入瘦身：不输出 test.summary、teamTaskId，notes 截断到 200', () => {
  const longNotes = '已修复问题'.repeat(100)
  const flow = makeFlow({
    items: [
      {
        id: 'review',
        title: '审核模块',
        module: 'core',
        status: 'completed',
        writeScopes: ['lib/review.js'],
        dependsOn: [],
        notes: longNotes,
        teamTaskId: 'task-secret-123',
        tests: [
          { command: 'node --test test/review.test.mjs', result: 'pass', summary: 'SECRET_SUMMARY_DETAIL' },
          { command: 'pnpm test', result: 'fail', summary: 'ANOTHER_SECRET_SUMMARY' },
        ],
      },
    ],
  })
  const prompt = buildReviewPrompt({ flow, root: makeRoot(), teamTasks: [], cwd: 'H:\\DSH\\github\\dsh-dev-workflow' })
  assert.equal(prompt.includes('SECRET_SUMMARY_DETAIL'), false)
  assert.equal(prompt.includes('ANOTHER_SECRET_SUMMARY'), false)
  assert.equal(prompt.includes('task-secret-123'), false)
  assert.match(prompt, /声明的测试：`node --test test\/review\.test\.mjs` → pass/)
  assert.match(prompt, /声明的测试：`pnpm test` → fail/)
  // notes 截断为前 200 字符 + …
  const expectedNotes = `${longNotes.slice(0, 200)}…`
  assert.equal(prompt.includes(expectedNotes), true)
  assert.equal(prompt.includes(longNotes), false)
  const notesLine = prompt.split('\n').find((line) => line.includes('主 agent 备注（已知问题）：'))
  assert.ok(notesLine)
  const shown = notesLine.split('主 agent 备注（已知问题）：')[1]
  assert.equal(shown, expectedNotes)
  assert.equal(shown.endsWith('…'), true)
  assert.ok(shown.length <= 201)
  // 保留 writeScopes 信息
  assert.match(prompt, /负责范围 writeScopes：lib\/review\.js/)
})

test('buildReviewPrompt 截断 flow.summary 且 teamTasks 精简输出', () => {
  const longSummary = '完成说明'.repeat(300)
  const flow = makeFlow({ summary: longSummary, round: 1 })
  const teamTasks = [
    { id: 'task-1', status: 'completed', subject: '审核模块任务', ownerName: 'worker-a', ownerId: 'worker-a-id' },
    { id: 'task-2', status: 'deleted', subject: '已删除任务' },
  ]
  const prompt = buildReviewPrompt({ flow, root: makeRoot(), teamTasks, cwd: 'H:\\DSH\\github\\dsh-dev-workflow' })
  assert.equal(prompt.includes(longSummary), false)
  assert.equal(prompt.includes(`${longSummary.slice(0, 500)}…`), true)
  assert.match(prompt, /- task-1 \[completed\] 审核模块任务/)
  assert.equal(prompt.includes('owner:'), false)
  assert.equal(prompt.includes('worker-a'), false)
  assert.equal(prompt.includes('task-2'), false)
})

test('buildReviewPrompt 第一轮必须要求一次列全所有阻断项', () => {
  const first = buildReviewPrompt({ flow: makeFlow({ round: 1 }), root: makeRoot(), teamTasks: [], cwd: 'H:\\DSH\\github' })
  assert.match(first, /必须在一次审核中完整列出你发现的全部阻断项/)
  assert.match(first, /本轮是第 1 轮审核/)
  const second = buildReviewPrompt({ flow: makeFlow({ round: 2 }), root: makeRoot(), teamTasks: [], cwd: 'H:\\DSH\\github' })
  assert.match(second, /所有轮次都要求一次列全发现的阻断项/)
  assert.equal(second.includes('本轮是第 1 轮审核'), false)
})

function makeFakeSubagents({ providerCapabilities, result, results } = {}) {
  const calls = []
  const provider = {}
  if (providerCapabilities !== undefined) provider.capabilities = providerCapabilities
  const defaultResult = result ?? {
    stopReason: 'completed',
    structured: {
      verdict: 'pass',
      summary: '全部通过',
      tests: 'node --test passed',
      screenshots: '无',
      blockingIssues: [],
    },
  }
  const queue = Array.isArray(results) ? [...results] : null
  let index = 0
  const subagents = {
    calls,
    disposed: [],
    provider,
    getProvider(name) {
      return name === 'spawn' ? provider : undefined
    },
    async startActivation(spec) {
      calls.push(spec)
      const current = queue ? queue[Math.min(index, queue.length - 1)] : defaultResult
      index += 1
      const activation = {
        name: spec.name,
        result: Promise.resolve(typeof current === 'function' ? current(spec) : current),
        dispose: async () => {
          subagents.disposed.push(activation)
        },
      }
      return activation
    },
  }
  return subagents
}

const baseReviewArgs = () => ({
  root: makeRoot(),
  flow: makeFlow(),
  teamTasks: [],
  timeoutMs: 5000,
})

test('runReview 在 capabilities.agentPreset===true 且传入时透传 agentPreset，并返回结构化结果', async () => {
  const subagents = makeFakeSubagents({ providerCapabilities: { outputSchema: true, agentPreset: true } })
  const result = await runReview({ ...baseReviewArgs(), subagents, agentPreset: 'review-lite' })
  assert.equal(subagents.calls.length, 1)
  assert.equal(subagents.calls[0].agentPreset, 'review-lite')
  assert.equal(subagents.calls[0].provider, 'spawn')
  assert.equal(subagents.calls[0].delivery, 'caller')
  assert.deepEqual(subagents.calls[0].outputSchema, REVIEW_SCHEMA)
  const normalized = normalizeReviewResult(result)
  assert.equal(normalized.verdict, 'pass')
  assert.equal(normalized.summary, '全部通过')
  assert.equal(subagents.disposed.length, 1)
})

test('runReview 不传 agentPreset 时 activation 参数不含 agentPreset 键', async () => {
  const subagents = makeFakeSubagents({ providerCapabilities: { outputSchema: true, agentPreset: true } })
  await runReview({ ...baseReviewArgs(), subagents })
  assert.equal('agentPreset' in subagents.calls[0], false)
  assert.deepEqual(Object.keys(subagents.calls[0]).sort(), [
    'delivery', 'label', 'name', 'outputSchema', 'parent', 'prompt', 'provider', 'signal',
  ])
})

test('runReview capabilities 缺失或不支持 agentPreset 时不带 agentPreset 键', async () => {
  const cases = [
    { outputSchema: true }, // 缺 agentPreset
    { outputSchema: true, agentPreset: false },
    undefined, // 无 capabilities
  ]
  for (const providerCapabilities of cases) {
    const subagents = makeFakeSubagents({ providerCapabilities })
    await runReview({ ...baseReviewArgs(), subagents, agentPreset: 'review-lite' })
    assert.equal('agentPreset' in subagents.calls[0], false)
  }
})

test('runReview 传入空白 agentPreset 时不带该键', async () => {
  const subagents = makeFakeSubagents({ providerCapabilities: { outputSchema: true, agentPreset: true } })
  await runReview({ ...baseReviewArgs(), subagents, agentPreset: '   ' })
  assert.equal('agentPreset' in subagents.calls[0], false)
})

/* ---------- 证据优先、已知问题与增量输入 ---------- */

test('buildReviewPrompt：证据优先语句与 evidence 路径出现，knownIssues 单列', () => {
  const flow = makeFlow({
    round: 1,
    knownIssues: [
      { id: 'KI-1', title: '单元测试失败', detail: 'node --test 存在失败用例', status: 'unresolved', round: 1 },
      { id: 'KI-2', title: '文档过时', detail: 'DESIGNER 未更新', status: 'fixed', round: 1 },
    ],
    items: [
      {
        id: 'review',
        title: '审核模块',
        module: 'core',
        status: 'completed',
        writeScopes: ['lib/review.js'],
        dependsOn: [],
        notes: '',
        tests: [
          {
            command: 'node --test test/review.test.mjs',
            result: 'pass',
            evidence: 'test-artifacts/task-3-test.txt',
          },
        ],
      },
    ],
  })
  const prompt = buildReviewPrompt({ flow, root: makeRoot(), teamTasks: [], cwd: 'H:\\DSH\\github\\dsh-dev-workflow' })
  assert.match(prompt, /证据优先/)
  assert.match(prompt, /先读取模块 tests 的 evidence 证据文件/)
  assert.match(prompt, /内容完整且可信，即予以认可/)
  assert.match(prompt, /不(?:要反复复跑|要求自己复跑)/)
  assert.match(prompt, /被守卫拒绝或受环境限制无法执行/)
  assert.match(prompt, /evidence 证据文件.*内容完整且可信，即予以认可/)
  assert.match(prompt, /failureKind[^\n]*environment/)
  assert.match(prompt, /证据文件：test-artifacts\/task-3-test\.txt/)
  assert.match(prompt, /## 已知问题清单（去重依据）/)
  assert.match(prompt, /\[unresolved\] KI-1 单元测试失败/)
  assert.match(prompt, /\[fixed\] KI-2 文档过时/)
  assert.match(prompt, /复用它的 id/)
  // 第 1 轮没有增量段
  assert.equal(prompt.includes('## 增量输入'), false)
  // 先提交结论 / 中断前优先 structured_output
  assert.match(prompt, /先提交结论/)
  assert.match(prompt, /若预算即将耗尽或即将被中断.*立即停止读码并提交 structured_output/)
})

test('buildReviewPrompt 第 2 轮起含增量段：上轮未解决阻断 + 本轮新增/变更模块，不重放全部历史', () => {
  const flow = makeFlow({
    round: 2,
    revision: 5,
    knownIssues: [
      { id: 'KI-1', title: '单元测试失败', detail: '失败用例 review.test.mjs', status: 'unresolved', round: 1 },
      { id: 'KI-2', title: '旧的文档矛盾问题', detail: 'DESIGNER 与实现不符', status: 'fixed', round: 1 },
    ],
    reviewMemory: {
      rounds: [
        {
          round: 1,
          revision: 3,
          verdict: 'fail',
          blockingIssues: [
            { id: 'KI-1', title: '单元测试失败', detail: '失败用例 review.test.mjs' },
          ],
        },
      ],
      unresolved: ['KI-1'],
    },
    reviewInputSnapshot: {
      round: 1,
      revision: 3,
      items: [
        { id: 'review', status: 'completed', writeScopes: ['lib/review.js'], notes: '', tests: [] },
      ],
    },
    items: [
      {
        id: 'review',
        title: '审核模块',
        module: 'core',
        status: 'completed',
        writeScopes: ['lib/review.js'],
        dependsOn: [],
        notes: '已按上一轮意见修改',
        tests: [{ command: 'node --test test/review.test.mjs', result: 'pass' }],
      },
      {
        id: 'docs',
        title: '文档同步',
        module: 'docs',
        status: 'completed',
        writeScopes: ['DESIGNER.md'],
        dependsOn: [],
        notes: '',
        tests: [{ command: 'npm test', result: 'pass' }],
      },
    ],
  })
  const prompt = buildReviewPrompt({ flow, root: makeRoot(), teamTasks: [], cwd: 'H:\\DSH\\github\\dsh-dev-workflow' })
  const start = prompt.indexOf('## 增量输入')
  assert.ok(start >= 0, '第 2 轮应包含增量段')
  const incremental = prompt.slice(start)
  assert.match(incremental, /第 2 轮：只传上一轮未解决阻断项与本轮变更，不重放全部历史/)
  assert.match(incremental, /上一轮审核结论：第 1 轮（revision 3）未通过/)
  assert.match(incremental, /上一轮未解决阻断项：/)
  assert.ok(incremental.includes('- [unresolved] KI-1 单元测试失败'), '增量段应带上轮未解决阻断')
  assert.equal(incremental.includes('KI-2'), false, '增量段不应重放已修复的历史问题')
  assert.match(incremental, /本轮 revision：5（上一轮审核 revision 3）/)
  assert.match(incremental, /新增模块（newItems）：docs（文档同步）/)
  assert.match(incremental, /有变更的模块：review/)
})

/* ---------- normalizeReviewResult：新字段 / failureKind / 已知问题去重 ---------- */

test('normalizeReviewResult：保留 retried/attempts/artifactPath/artifactWarning 字段', () => {
  const passResult = {
    stopReason: 'completed',
    retried: true,
    attempts: 2,
    artifactPath: 'test-artifacts/review-1.json',
    structured: {
      verdict: 'pass',
      summary: '通过',
      tests: '已核对证据',
      screenshots: '无',
      blockingIssues: [],
    },
  }
  const normalized = normalizeReviewResult(passResult)
  assert.equal(normalized.retried, true)
  assert.equal(normalized.attempts, 2)
  assert.equal(normalized.artifactPath, 'test-artifacts/review-1.json')
  assert.equal(normalized.verdict, 'pass')
  // 不重试时显式保留 retried=false / attempts=1
  const once = normalizeReviewResult({ ...passResult, retried: false, attempts: 1, artifactWarning: '落盘失败' })
  assert.equal(once.retried, false)
  assert.equal(once.attempts, 1)
  assert.equal(once.artifactWarning, '落盘失败')
  // 旧结果无这些字段时不凭空补字段
  const legacy = normalizeReviewResult({ stopReason: 'completed', structured: { verdict: 'pass', summary: 'ok', tests: '', screenshots: '', blockingIssues: [] } })
  assert.equal('retried' in legacy, false)
  assert.equal('attempts' in legacy, false)
  assert.equal('artifactPath' in legacy, false)
})

test('normalizeReviewResult：failureKind 显式保留 + 关键词推断（environment/document/code）', () => {
  assert.equal(inferFailureKind({ failureKind: 'environment', title: '空指针', detail: '代码错误' }), 'environment')
  assert.equal(inferFailureKind({ failureKind: 'document', title: '空指针', detail: '代码错误' }), 'document')
  assert.equal(inferFailureKind({ failureKind: 'unknown', title: '空指针', detail: '代码错误' }), 'code')
  for (const text of ['无法执行测试', '无法运行测试', '守卫拒绝执行', '环境限制无法验证', '找不到命令 npm']) {
    assert.equal(inferFailureKind({ title: '阻断', detail: text }), 'environment', `应推断为 environment：${text}`)
  }
  for (const text of ['文档矛盾：DESIGNER 与实现不一致', 'README 未更新', '文档过时']) {
    assert.equal(inferFailureKind({ title: '阻断', detail: text }), 'document', `应推断为 document：${text}`)
  }
  assert.equal(inferFailureKind({ title: '空指针异常', detail: 'review.js 第 10 行未判空' }), 'code')

  const normalized = normalizeReviewResult({
    stopReason: 'completed',
    structured: {
      verdict: 'fail',
      summary: '存在阻断',
      tests: '',
      screenshots: '无',
      blockingIssues: [
        { title: '显式环境', detail: '守卫拒绝', failureKind: 'document' },
        { title: '推断环境', detail: '无法执行测试：权限不足' },
        { title: '推断文档', detail: '文档矛盾' },
        { title: '默认代码', detail: '逻辑错误' },
        { title: '非法类型', detail: '守卫拒绝执行', failureKind: 'weird' },
      ],
    },
  })
  assert.deepEqual(normalized.blockingIssues.map((issue) => issue.failureKind), [
    'document', 'environment', 'document', 'code', 'environment',
  ])
})

test('normalizeReviewResult：已知问题去重坏样本（重复上报不产生重复新阻断、复用已知 id 并标 unresolved）', () => {
  const flow = {
    knownIssues: [
      { id: 'KI-1', title: '单元测试失败', detail: '旧详情', status: 'unresolved', round: 1 },
      { id: 'KI-2', title: '文档过时', detail: '旧文档详情', status: 'fixed', round: 1 },
    ],
  }
  // 坏样本：审核重复上报同一已知问题（id 大小写不同 / 只给标题 / 重复多次），同时报一个新问题
  const normalized = normalizeReviewResult({
    stopReason: 'completed',
    structured: {
      verdict: 'fail',
      summary: '仍有问题',
      tests: 'npm test',
      screenshots: '无',
      blockingIssues: [
        { id: 'ki-1', title: '测试仍然失败', detail: '重跑失败', failureKind: 'code' },
        { title: '  单元测试失败  ', detail: '按标题命中已知问题' },
        { id: 'KI-1', title: '单元测试失败', detail: '完全重复' },
        { title: '新发现的代码缺陷', detail: 'review.js 越界', failureKind: 'code' },
        { title: '新发现的代码缺陷', detail: '同一新问题的重复条目' },
      ],
    },
  }, flow)
  assert.equal(normalized.verdict, 'fail')
  assert.equal(normalized.blockingIssues.length, 2, '重复上报不应产生重复阻断项')
  const known = normalized.blockingIssues[0]
  assert.equal(known.id, 'KI-1')
  assert.equal(known.status, 'unresolved')
  const fresh = normalized.blockingIssues[1]
  assert.equal(fresh.id, undefined)
  assert.equal(fresh.status, undefined)
  assert.equal(fresh.title, '新发现的代码缺陷')

  // 审核只上报新问题时，不会把已修复的已知问题重新变成新阻断
  const onlyNew = normalizeReviewResult({
    stopReason: 'completed',
    structured: {
      verdict: 'fail',
      summary: '新问题',
      tests: '',
      screenshots: '',
      blockingIssues: [{ title: '另一个新问题', detail: '范围外改动' }],
    },
  }, { knownIssues: flow.knownIssues })
  assert.equal(onlyNew.blockingIssues.length, 1)
  assert.equal(onlyNew.blockingIssues[0].id, undefined)

  // 旧调用兼容：第二个参数传字符串 guardStatus，仍正常归一化
  const legacy = normalizeReviewResult(
    {
      stopReason: 'completed',
      structured: {
        verdict: 'fail',
        summary: '失败',
        tests: 't',
        screenshots: '',
        blockingIssues: [{ title: 'x', detail: 'y' }],
      },
    },
    'normal',
  )
  assert.equal(legacy.verdict, 'fail')
  assert.equal(legacy.status, 'normal')
  assert.equal(legacy.statusLabel, '正常结束')
  assert.equal(legacy.blockingIssues[0].failureKind, 'code')
  // 第二参数传已知问题上下文对象（无 guardStatus 字符串）也兼容
  const viaContext = normalizeReviewResult(
    {
      stopReason: 'completed',
      structured: {
        verdict: 'fail',
        summary: '失败',
        tests: '',
        screenshots: '',
        blockingIssues: [{ title: '单元测试失败', detail: 'd' }],
      },
    },
    { knownIssues: flow.knownIssues },
  )
  assert.equal(viaContext.blockingIssues[0].id, 'KI-1')
  assert.equal(viaContext.blockingIssues[0].status, 'unresolved')
  // 第三参数传 { knownIssues } 与旧第二参数 guardStatus 字符串同时生效
  const withBoth = normalizeReviewResult(
    {
      stopReason: 'completed',
      structured: {
        verdict: 'fail',
        summary: '失败',
        tests: '',
        screenshots: '',
        blockingIssues: [{ id: 'KI-1', detail: '无标题' }],
      },
    },
    'tokenLimit',
    { knownIssues: flow.knownIssues },
  )
  assert.equal(withBoth.status, 'tokenLimit')
  assert.deepEqual(withBoth.blockingIssues, [{ id: 'KI-1', title: '单元测试失败', detail: '无标题', failureKind: 'code', status: 'unresolved' }])
})

/* ---------- extractJsonFromOutput 部分文本解析 ---------- */

test('extractJsonFromOutput：```json 包裹、前后夹杂文本、尾部截断都能解析', () => {
  const expected = {
    verdict: 'pass',
    summary: '通过',
    tests: 'ok',
    screenshots: '无',
    blockingIssues: [],
  }
  // 纯 JSON
  assert.deepEqual(extractJsonFromOutput(JSON.stringify(expected)), expected)
  // ```json 代码块包裹，前后有说明文字
  const fenced = `先给出结论：\n\`\`\`json\n${JSON.stringify(expected, null, 2)}\n\`\`\`\n以上。`
  assert.deepEqual(extractJsonFromOutput(fenced), expected)
  // 无语言标记代码块
  assert.deepEqual(extractJsonFromOutput(`\`\`\`\n${JSON.stringify(expected)}\n\`\`\``), expected)
  // 前后夹杂普通文本与无关花括号
  const noisy = `日志：{not json} 开始\n结果如下 ${JSON.stringify(expected)} 结束 {also not json}`
  assert.deepEqual(extractJsonFromOutput(noisy), expected)
  // output 为内容块数组
  assert.deepEqual(extractJsonFromOutput([{ type: 'text', text: '说明' }, { type: 'text', text: JSON.stringify(expected) }]), expected)

  // 尾部截断（字符串未闭合、对象未闭合、缺值属性）
  const truncated = '审核结论如下：\n{"verdict":"fail","summary":"未通过","tests":"npm test","screenshots":"无","blockingIssues":[{"title":"单元测试失败","detail":"用例 review.test.mjs 断言'
  const repaired = extractJsonFromOutput(truncated)
  assert.ok(repaired, '尾部截断的 JSON 应能修复解析')
  assert.equal(repaired.verdict, 'fail')
  assert.equal(repaired.summary, '未通过')
  assert.equal(repaired.blockingIssues.length, 1)
  assert.equal(repaired.blockingIssues[0].title, '单元测试失败')
  assert.match(repaired.blockingIssues[0].detail, /用例 review\.test\.mjs 断言/)

  // 代码块内部尾部截断
  const fencedTruncated = '结论：\n```json\n{"verdict":"fail","summary":"未通过","blockingIssues":[{"title":"问题","detail":"细节'
  const repairedFence = extractJsonFromOutput(fencedTruncated)
  assert.equal(repairedFence.verdict, 'fail')
  assert.equal(repairedFence.blockingIssues[0].title, '问题')

  // 截断到属性名后（缺值）
  const truncatedKey = '{"verdict":"fail","summary":"x","tests":"t","screenshots":"s","blockingIssues":'
  const repairedKey = extractJsonFromOutput(truncatedKey)
  assert.equal(repairedKey.verdict, 'fail')
  // 完全没有 JSON
  assert.equal(extractJsonFromOutput('没有任何结构化结果'), null)
  assert.equal(extractJsonFromOutput(null), null)
})

/* ---------- runReview：aborted 同轮重试一次 + 结果落盘 ---------- */

const abortedNoOutput = { stopReason: 'aborted', output: null }
const passStructured = {
  stopReason: 'completed',
  structured: {
    verdict: 'pass',
    summary: '重试后通过',
    tests: '核对证据',
    screenshots: '无',
    blockingIssues: [],
  },
}

test('runReview：首次 aborted 且无结构化结果，同轮重试一次成功，round 不变且返回 retried/attempts/artifactPath', async (t) => {
  const cwd = makeTmp(t, 'review-retry-')
  const subagents = makeFakeSubagents({
    providerCapabilities: { outputSchema: true },
    results: [abortedNoOutput, passStructured],
  })
  const flow = makeFlow({ round: 1, revision: 3 })
  const result = await runReview({ root: makeRoot(cwd), flow, teamTasks: [], timeoutMs: 5000, subagents })
  assert.equal(subagents.calls.length, 2, 'aborted 空结果应同轮重试一次')
  assert.equal(subagents.disposed.length, 2)
  assert.equal(result.retried, true)
  assert.equal(result.attempts, 2)
  assert.equal(result.artifactPath, 'test-artifacts/review-1.json')
  const normalized = normalizeReviewResult(result)
  assert.equal(normalized.verdict, 'pass')
  assert.equal(normalized.summary, '重试后通过')
  assert.equal(normalized.retried, true)
  assert.equal(normalized.attempts, 2)
  assert.equal(normalized.artifactPath, 'test-artifacts/review-1.json')
  // round 不变
  assert.equal(flow.round, 1)
  // artifact 文件真实存在且内容是结构化结果
  const artifactFile = path.join(cwd, 'test-artifacts', `review-${flow.round}.json`)
  assert.equal(fs.existsSync(artifactFile), true)
  const artifact = JSON.parse(fs.readFileSync(artifactFile, 'utf8'))
  assert.equal(artifact.round, 1)
  assert.equal(artifact.verdict, 'pass')
  assert.equal(artifact.summary, '重试后通过')
  assert.equal(artifact.retried, true)
  assert.equal(artifact.stopReason, 'completed')
  assert.deepEqual(artifact.blockingIssues, [])
})

test('runReview：正常完成不重试，retried=false、attempts=1，artifact 落盘', async (t) => {
  const cwd = makeTmp(t, 'review-normal-')
  const subagents = makeFakeSubagents({
    providerCapabilities: { outputSchema: true },
    results: [passStructured],
  })
  const flow = makeFlow({ round: 2, revision: 4 })
  const result = await runReview({ root: makeRoot(cwd), flow, teamTasks: [], timeoutMs: 5000, subagents })
  assert.equal(subagents.calls.length, 1)
  assert.equal(result.retried, false)
  assert.equal(result.attempts, 1)
  assert.equal(result.artifactPath, 'test-artifacts/review-2.json')
  const artifactFile = path.join(cwd, 'test-artifacts', 'review-2.json')
  assert.equal(fs.existsSync(artifactFile), true)
  const artifact = JSON.parse(fs.readFileSync(artifactFile, 'utf8'))
  assert.equal(artifact.round, 2)
  assert.equal(artifact.revision, 4)
  assert.equal(artifact.retried, false)
  assert.equal(artifact.verdict, 'pass')
})

test('runReview：aborted 但已有结构化结果时不重试', async (t) => {
  const cwd = makeTmp(t, 'review-aborted-structured-')
  const subagents = makeFakeSubagents({
    providerCapabilities: { outputSchema: true },
    results: [{
      stopReason: 'aborted',
      structured: {
        verdict: 'fail',
        summary: '中断前的结论',
        tests: '部分测试',
        screenshots: '无',
        blockingIssues: [{ title: '问题', detail: '细节' }],
      },
    }],
  })
  const result = await runReview({ root: makeRoot(cwd), flow: makeFlow({ round: 1 }), teamTasks: [], timeoutMs: 5000, subagents })
  assert.equal(subagents.calls.length, 1, '已有结构化结果不应重试')
  assert.equal(result.retried, false)
  assert.equal(result.attempts, 1)
  const normalized = normalizeReviewResult(result)
  assert.equal(normalized.verdict, 'fail')
  assert.match(normalized.summary, /审核子agent未正常结束（stopReason=aborted）/)
  const artifact = JSON.parse(fs.readFileSync(path.join(cwd, 'test-artifacts', 'review-1.json'), 'utf8'))
  assert.equal(artifact.verdict, 'fail')
  assert.equal(artifact.stopReason, 'aborted')
})

test('runReview：两次都 aborted 空结果时按原规则 fail，不无限重试', async (t) => {
  const cwd = makeTmp(t, 'review-aborted-twice-')
  const subagents = makeFakeSubagents({
    providerCapabilities: { outputSchema: true },
    results: [abortedNoOutput, { stopReason: 'aborted', output: null, diagnostic: 'interrupted' }],
  })
  const flow = makeFlow({ round: 1, revision: 3 })
  const result = await runReview({ root: makeRoot(cwd), flow, teamTasks: [], timeoutMs: 5000, subagents })
  assert.equal(subagents.calls.length, 2, '只重试一次')
  assert.equal(result.retried, true)
  assert.equal(result.attempts, 2)
  const normalized = normalizeReviewResult(result)
  assert.equal(normalized.verdict, 'fail')
  assert.match(normalized.summary, /stopReason=aborted/)
  assert.match(normalized.summary, /token-guard 按 killAt 阈值终止/)
  assert.equal(normalized.blockingIssues[0].title, '缺少结构化审核结果')
  assert.equal(result.artifactPath, 'test-artifacts/review-1.json')
  const artifact = JSON.parse(fs.readFileSync(path.join(cwd, 'test-artifacts', 'review-1.json'), 'utf8'))
  assert.equal(artifact.verdict, 'fail')
  assert.equal(artifact.retried, true)
  assert.equal(artifact.blockingIssues[0].title, '缺少结构化审核结果')
})

test('runReview：结果落盘失败不阻塞审核，返回 artifactWarning', async (t) => {
  const dir = makeTmp(t, 'review-artifact-fail-')
  // 让 cwd 指向一个普通文件，创建 test-artifacts 子目录必然失败
  const notDir = path.join(dir, 'not-a-dir')
  fs.writeFileSync(notDir, 'x')
  const subagents = makeFakeSubagents({
    providerCapabilities: { outputSchema: true },
    results: [passStructured],
  })
  const result = await runReview({ root: makeRoot(notDir), flow: makeFlow({ round: 1 }), teamTasks: [], timeoutMs: 5000, subagents })
  assert.equal(subagents.calls.length, 1)
  assert.equal(result.retried, false)
  assert.equal(result.attempts, 1)
  assert.equal('artifactPath' in result, false)
  assert.equal(typeof result.artifactWarning, 'string')
  assert.match(result.artifactWarning, /落盘失败（不影响审核结论）/)
  const normalized = normalizeReviewResult(result)
  assert.equal(normalized.verdict, 'pass')
  assert.equal(normalized.summary, '重试后通过')
  assert.equal(typeof normalized.artifactWarning, 'string')
})
