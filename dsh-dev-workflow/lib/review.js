import fs from 'node:fs'
import path from 'node:path'
import {
  WorkflowError,
  workspaceCwd,
  formatError,
  describeProviderCapability,
  classifyProviderError,
  providerHint,
} from './util.js'
import { normalizeKnownIssues, normalizeReviewMemory } from './state.js'

export const REVIEW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'summary', 'tests', 'screenshots', 'blockingIssues'],
  properties: {
    verdict: { type: 'string' },
    summary: { type: 'string' },
    tests: { type: 'string' },
    screenshots: { type: 'string' },
    blockingIssues: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'detail'],
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          detail: { type: 'string' },
          failureKind: { type: 'string', enum: ['code', 'document', 'environment'] },
        },
      },
    },
  },
}

function truncateText(value, max) {
  const text = String(value ?? '')
  return text.length > max ? `${text.slice(0, max)}…` : text
}

const FAILURE_KINDS = ['code', 'document', 'environment']

// 环境/工具限制类关键词：命中时保守归为 environment（不应算作代码缺陷）。
const ENVIRONMENT_PATTERNS = [
  /无法执行测试/,
  /无法运行测试/,
  /不能执行测试/,
  /命令无法运行/,
  /守卫拒绝/,
  /被守卫/,
  /守卫拦截/,
  /环境限制/,
  /环境问题/,
  /找不到命令/,
  /命令不存在/,
  /不是内部或外部命令/,
  /command not found/i,
  /not recognized as an internal or external command/i,
  /permission denied/i,
  /EACCES/,
  /EPERM/,
  /权限不足/,
  /无权限/,
  /沙箱/,
  /sandbox/i,
  /stopReason=aborted/,
]

// 文档不一致类关键词：命中时归为 document。
const DOCUMENT_PATTERNS = [
  /DESIGNER\.md/i,
  /DETAIL\.md/i,
  /\bREADME\b/i,
  /AGENTS\.md/i,
  /文档/,
  /说明与(?:实现|代码)不一致/,
  /文档(?:与|和)(?:实现|代码)不一致/,
  /(?:实现|代码)与(?:文档|说明)不一致/,
  /文档矛盾/,
  /文档过时/,
  /文档未更新/,
  /缺少文档/,
]

/**
 * 推断阻断项的 failureKind（'code' | 'document' | 'environment'）。
 * 显式给出合法的 failureKind 时直接保留；否则按标题/详情关键词保守推断，无法判断默认 'code'。
 */
export function inferFailureKind(input) {
  if (input && typeof input === 'object' && FAILURE_KINDS.includes(input.failureKind)) return input.failureKind
  const text = typeof input === 'string'
    ? input
    : `${input?.title ?? ''}\n${input?.detail ?? ''}`
  if (ENVIRONMENT_PATTERNS.some((pattern) => pattern.test(text))) return 'environment'
  if (DOCUMENT_PATTERNS.some((pattern) => pattern.test(text))) return 'document'
  return 'code'
}

function normalizeKnownIssueTitle(value) {
  return String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
}

function resolveKnownIssuesInput(context) {
  if (!context) return []
  if (Array.isArray(context)) return normalizeKnownIssues(context)
  if (typeof context === 'object') return normalizeKnownIssues(context.knownIssues)
  return []
}

/* ---------- 证据优先的审核输入构建 ---------- */

/** 从 flow.knownIssues 收集已知问题；缺失时从 dev_update 的 notes / 最近审核阻断项兜底。 */
function collectKnownIssues(flow) {
  const fromFlow = normalizeKnownIssues(flow?.knownIssues)
  if (fromFlow.length) return fromFlow
  const fallback = []
  for (const item of Array.isArray(flow?.items) ? flow.items : []) {
    const notes = String(item?.notes ?? '').trim()
    if (!notes) continue
    fallback.push({
      id: `note-${item.id}`,
      title: truncateText(notes, 200),
      detail: '',
      status: 'open',
      source: 'lead-notes',
      round: 0,
    })
  }
  const previous = flow?.review
  if (previous && Array.isArray(previous.blockingIssues)) {
    for (const raw of previous.blockingIssues) {
      if (!raw || typeof raw !== 'object' || !raw.title) continue
      fallback.push({
        id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `review-${fallback.length + 1}`,
        title: String(raw.title).slice(0, 200),
        detail: typeof raw.detail === 'string' ? raw.detail.slice(0, 2000) : '',
        status: 'unresolved',
        source: 'review',
        round: Number.isInteger(previous.round) ? previous.round : 0,
      })
    }
  }
  return fallback
}

function previousRoundEntry(flow) {
  const memory = normalizeReviewMemory(flow?.reviewMemory)
  const currentRound = Number.isInteger(flow?.round) ? flow.round : 0
  const fromMemory = memory.rounds
    .filter((entry) => entry.round < currentRound)
    .sort((a, b) => (b.round - a.round) || (b.revision - a.revision))[0]
  if (fromMemory) return { memory, entry: fromMemory }
  if (flow?.review && Number.isInteger(flow.review.round) && flow.review.round < currentRound) {
    return { memory, entry: flow.review }
  }
  return { memory, entry: null }
}

function itemSignature(item) {
  return JSON.stringify({
    status: item?.status ?? '',
    writeScopes: Array.isArray(item?.writeScopes) ? item.writeScopes : [],
    notes: String(item?.notes ?? ''),
    tests: (Array.isArray(item?.tests) ? item.tests : []).map((test) => ({
      command: test?.command ?? '',
      result: test?.result ?? '',
      evidence: test?.evidence ?? null,
    })),
  })
}

function describeRoundDelta(flow, previousEntry) {
  const lines = []
  const previousRevision = previousEntry && Number.isInteger(previousEntry.revision)
    ? previousEntry.revision
    : (Number.isInteger(flow?.reviewForRevision) ? flow.reviewForRevision : null)
  lines.push(`- 本轮 revision：${flow.revision}${previousRevision !== null ? `（上一轮审核 revision ${previousRevision}）` : ''}`)
  const snapshot = flow?.reviewInputSnapshot
  const items = Array.isArray(flow?.items) ? flow.items : []
  if (snapshot && Array.isArray(snapshot.items)) {
    const previousMap = new Map(snapshot.items.map((entry) => [entry.id, entry]))
    const added = []
    const changed = []
    for (const item of items) {
      const previous = previousMap.get(item.id)
      if (!previous) {
        added.push(item)
        continue
      }
      if (itemSignature(item) !== itemSignature(previous)) changed.push(item)
    }
    if (added.length) lines.push(`- 新增模块（newItems）：${added.map((item) => `${item.id}（${item.title}）`).join('、')}`)
    if (changed.length) lines.push(`- 有变更的模块：${changed.map((item) => item.id).join('、')}`)
    if (!added.length && !changed.length) lines.push('- 模块清单相对上一轮审核无变化')
  } else {
    lines.push('- 无上一轮输入快照，按当前模块清单与本轮 revision 变化核对（重点检查新增模块与改动文件）。')
  }
  return lines
}

function buildIncrementalSection(flow, knownIssues) {
  const lines = []
  const { memory, entry } = previousRoundEntry(flow)
  lines.push('')
  lines.push(`## 增量输入（第 ${flow.round} 轮：只传上一轮未解决阻断项与本轮变更，不重放全部历史）`)
  lines.push(`- 上一轮审核结论：${entry ? `第 ${entry.round} 轮（revision ${entry.revision}）${entry.verdict === 'pass' ? '通过' : '未通过'}` : '无记录'}`)
  const knownById = new Map(knownIssues.map((issue) => [String(issue.id).toLowerCase(), issue]))
  const knownByTitle = new Map()
  for (const issue of knownIssues) {
    const title = normalizeKnownIssueTitle(issue.title)
    if (title && !knownByTitle.has(title)) knownByTitle.set(title, issue)
  }
  const seen = new Set()
  const unresolvedLines = []
  const seenKeysFor = (id, title) => {
    const keys = []
    if (id) keys.push(`id:${String(id).toLowerCase()}`)
    const normalizedTitle = normalizeKnownIssueTitle(title)
    if (normalizedTitle) keys.push(`title:${normalizedTitle}`)
    return keys
  }
  const rememberKeys = (id, title) => {
    for (const key of seenKeysFor(id, title)) seen.add(key)
  }
  const alreadySeen = (id, title) => seenKeysFor(id, title).some((key) => seen.has(key))
  for (const rawId of memory.unresolved) {
    const id = String(rawId)
    const known = knownById.get(id.toLowerCase())
    if (alreadySeen(id, known?.title)) continue
    rememberKeys(id, known?.title)
    unresolvedLines.push(known
      ? `- [unresolved] ${known.id} ${known.title}${known.detail ? `：${truncateText(known.detail, 200)}` : ''}`
      : `- [unresolved] ${id}`)
  }
  for (const issue of Array.isArray(entry?.blockingIssues) ? entry.blockingIssues : []) {
    const title = String(issue?.title ?? '').trim()
    if (!title) continue
    const known = issue.id
      ? knownById.get(String(issue.id).toLowerCase())
      : knownByTitle.get(normalizeKnownIssueTitle(title))
    const id = issue.id || known?.id
    if (alreadySeen(id, title)) continue
    rememberKeys(id, title)
    unresolvedLines.push(`- [上轮阻断] ${id ? `${id} ` : ''}${title}${issue.detail ? `：${truncateText(issue.detail, 200)}` : ''}`)
  }
  if (unresolvedLines.length) lines.push('上一轮未解决阻断项：', ...unresolvedLines)
  else lines.push('上一轮未解决阻断项：无')
  lines.push(...describeRoundDelta(flow, entry))
  return lines
}

export function buildReviewPrompt({ flow, root, teamTasks, cwd }) {
  const lines = []
  const knownIssues = collectKnownIssues(flow)
  lines.push('你是独立的测试与审核子agent，负责验证主 agent 完成的开发任务。')
  lines.push('不要修改任何生产代码、测试文件或配置，也不要修复问题；你只负责独立测试、检查证据并给出审核结论。不要创建子agent。')
  lines.push('')
  lines.push('## 预算约束（必须遵守，避免无谓的 token 消耗）')
  lines.push('- 整个审核过程最多约 20 次工具调用，优先只读必要信息，不要做无关的探索。')
  lines.push('- 只读取与模块 writeScopes 相关的文件，不要通读整个插件源码。')
  lines.push('- 不要重复读取同一文件；需要再次查看时优先用 grep 搜索定位行号，而不是通读大文件。')
  lines.push('- git diff 使用限制：只允许 `git diff --stat`、`git diff -- <单个相关文件>` 或加 `--unified=2` 限制上下文行数；不要对 DESIGNER.md、docs/DETAIL.md 等文档做整文件 diff，避免一次输出数万字符。')
  lines.push('- 先给出结论再读代码；读不到或无法确认的问题直接写入 blockingIssues，不要继续遍历文件，也不要为了确认一个细节反复读十几个大文件。')
  lines.push('- 控制总读取量，避免不必要的长输出；已运行过的测试不要重复运行。')
  lines.push('')
  lines.push('## 证据优先（先读证据，再决定是否需要自己验证）')
  lines.push('- 先读取模块 tests 的 evidence 证据文件（相对工作区的路径，位于工作区目录下）以及截图证据；若证据文件存在、内容完整且可信，即予以认可，不要反复复跑测试。')
  lines.push('- 只有当证据缺失/不完整、或对结论有合理怀疑时，才运行声明的测试命令；tests 的证据文件已经足够可信时无需自己执行测试。')
  lines.push('- 若你执行测试时被守卫拒绝或受环境限制无法执行，将其记录为「证据/环境限制」，并按环境限制处理（failureKind 填 "environment"），不要计为代码缺陷。')
  lines.push('')
  lines.push(`工作区目录：${cwd}`)
  lines.push(`用户目标：${flow.goal}`)
  if (flow.description) lines.push(`任务说明：${flow.description}`)
  lines.push(`审核版本：revision ${flow.revision}；本次是第 ${flow.round} 轮审核（最多 3 轮）。`)
  lines.push(`需要 UI 截图证据：${flow.requiresScreenshots ? '是' : '否'}`)
  lines.push('')
  lines.push('## 模块清单')
  for (const item of flow.items) {
    lines.push(`- [${item.status}] ${item.id} — ${item.title}${item.module ? `（${item.module}）` : ''}`)
    lines.push(`  负责范围 writeScopes：${item.writeScopes.join(', ')}`)
    if (item.dependsOn.length) lines.push(`  依赖：${item.dependsOn.join(', ')}`)
    if (item.notes) lines.push(`  主 agent 备注（已知问题）：${truncateText(item.notes, 200)}`)
    if (item.tests.length) {
      for (const test of item.tests) {
        lines.push(`  声明的测试：\`${test.command}\` → ${test.result}${test.evidence ? `（证据文件：${test.evidence}）` : ''}`)
      }
    } else {
      lines.push('  声明的测试：无')
    }
  }
  lines.push('')
  lines.push('## 声明的截图证据')
  if (flow.screenshots.length) {
    for (const shot of flow.screenshots) lines.push(`- ${shot}`)
  } else {
    lines.push('- 无')
  }
  if (flow.summary) {
    lines.push('')
    lines.push('## 主 agent 的完成说明')
    lines.push(truncateText(flow.summary, 500))
  }
  if (Array.isArray(teamTasks) && teamTasks.length) {
    lines.push('')
    lines.push('## Team 任务板')
    for (const task of teamTasks) {
      if (task.status === 'deleted') continue
      lines.push(`- ${task.id} [${task.status}] ${task.subject}`)
    }
  }
  lines.push('')
  lines.push('## 已知问题清单（去重依据）')
  if (knownIssues.length) {
    lines.push('以下问题已由主 agent 或上一轮审核记录。不要重复报告 status=fixed 的已修复项；对未修复项逐项验证是否已闭环。')
    lines.push('若审核确认某个已知问题仍未修复，请在 blockingIssues 中复用它的 id 并标记 status:"unresolved"，不要另起新发现；只有确实不在清单中的问题才作为新问题报告。')
    for (const issue of knownIssues) {
      lines.push(`- [${issue.status}] ${issue.id} ${issue.title}${issue.round ? `（第 ${issue.round} 轮）` : ''}${issue.detail ? `：${truncateText(issue.detail, 200)}` : ''}`)
    }
  } else {
    lines.push('- 无已知问题记录。')
  }
  if (flow.round > 1) lines.push(...buildIncrementalSection(flow, knownIssues))
  lines.push('')
  lines.push('## 你必须完成的检查')
  lines.push('1. 证据优先：逐个模块检查声明的测试结果与 evidence 证据文件（相对工作区路径）；若证据文件存在、内容完整且可信，即认可通过，不要求自己复跑；只有证据缺失/不完整或结论存疑时，才运行声明的测试命令（以及必要的相关测试/构建）。若执行测试被守卫拒绝或受环境限制无法运行，记录为「证据/环境限制」（failureKind="environment"），不要计为代码缺陷；无法确认的问题记录为阻断问题。')
  lines.push('2. 检查代码改动：运行只读的 git 查看命令（如 git status、git diff）、阅读相关文件，确认实现完整、正确、没有明显回归、没有超出模块声明范围改动。')
  lines.push('3. 若有 UI 截图要求：确认列出的截图文件真实存在且不是伪造/占位图；用图片读取能力查看截图内容，确认它展示了模块对应的真实 UI 状态。缺少、打不开或不相关的截图都算阻断问题。')
  lines.push('4. 对照用户的开发目标和模块清单检查是否有遗漏；对已知问题清单中未修复项确认是否闭环。')
  lines.push(`5. 必须在一次审核中完整列出你发现的全部阻断项（blockingIssues），不要只报告第一个问题。${flow.round === 1 ? '本轮是第 1 轮审核：尤其要尽量在一次审核中列出所有阻断问题，避免后续轮次重复返工。' : '所有轮次都要求一次列全发现的阻断项，避免多轮重复审核。'}`)
  lines.push('')
  lines.push('只有全部测试/证据通过、证据充分且没有任何阻断问题时，verdict 才能是 "pass"；否则必须是 "fail"，并在 blockingIssues 中列出具体、可操作的问题（每条包含 title 和 detail，并给出 failureKind："code"、"document" 或 "environment"）。')
  lines.push('预算提醒：必须先提交 structured_output；若预算即将耗尽或即将被中断（例如收到中断/终止信号），立即停止读码并提交 structured_output。')
  lines.push('先提交结论：在输出前优先调用 structured_output；若因中断无法继续，先提交当前已有结论（已有结构化结果优先）。')
  lines.push('最后必须调用 structured_output 工具一次，提交一个对象：{"verdict":"pass"或"fail","summary":"总体结论","tests":"你实际运行的测试命令与结果（未运行则说明依据的证据文件）","screenshots":"截图核查结果","blockingIssues":[{"id":"可选，命中已知问题时复用其 id","title":"...","detail":"...","failureKind":"code|document|environment"}]}。普通文本回复不算完成审核。')
  return lines.join('\n')
}

function toText(value) {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return ''
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function tryParseObjectText(text) {
  const trimmed = String(text ?? '').trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function analyzeOpenJson(src) {
  let inString = false
  let escaped = false
  const stack = []
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === '{') stack.push('}')
    else if (ch === '[') stack.push(']')
    else if (ch === '}' || ch === ']') {
      if (stack.length && stack[stack.length - 1] === ch) stack.pop()
    }
  }
  return { inString, closers: [...stack].reverse() }
}

/** 尝试修复尾部被截断的 JSON 对象（字符串未闭合、括号未闭合、缺值属性等）。 */
function repairTruncatedObject(src) {
  if (!src) return null
  let candidate = src
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const state = analyzeOpenJson(candidate)
    let body = candidate
    if (state.inString) body += '"'
    body = body.replace(/[\s,]+$/, '')
    body = body.replace(/:\s*$/, ': null')
    const parsed = tryParseObjectText(body + state.closers.join(''))
    if (parsed) return parsed
    const comma = candidate.lastIndexOf(',')
    if (comma < 0) return null
    candidate = candidate.slice(0, comma)
  }
  return null
}

/** 在文本中找到第一个 `{` 的完整平衡区间（若存在）。 */
function findBalancedEnd(src) {
  let inString = false
  let escaped = false
  const stack = []
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === '{' || ch === '[') stack.push(ch === '{' ? '}' : ']')
    else if (ch === '}' || ch === ']') {
      if (!stack.length || stack[stack.length - 1] !== ch) return -1
      stack.pop()
      if (!stack.length) return i
    }
  }
  return -1
}

export function extractJsonFromOutput(output) {
  const texts = []
  const visit = (value) => {
    if (!value) return
    if (typeof value === 'string') {
      texts.push(value)
      return
    }
    if (Array.isArray(value)) {
      value.forEach(visit)
      return
    }
    if (typeof value === 'object') {
      if (typeof value.text === 'string') texts.push(value.text)
      else if (value.content !== undefined) visit(value.content)
    }
  }
  visit(output)
  const text = texts.join('\n').trim()
  if (!text) return null
  const direct = tryParseObjectText(text)
  if (direct) return direct
  // 兼容 ```json 代码块（可能多个，且代码块内也可能被截断）
  const fencePattern = /```(?:json)?\s*([\s\S]*?)```/gi
  let fenceMatch
  while ((fenceMatch = fencePattern.exec(text))) {
    const block = fenceMatch[1].trim()
    const parsed = tryParseObjectText(block)
    if (parsed) return parsed
    const open = block.indexOf('{')
    if (open >= 0) {
      const repaired = repairTruncatedObject(block.slice(open))
      if (repaired) return repaired
    }
  }
  // 文本中直接夹带 JSON（含尾部截断）：从每个 `{` 起尝试平衡解析或修复
  let cursor = text.indexOf('{')
  while (cursor >= 0) {
    const src = text.slice(cursor)
    const balancedEnd = findBalancedEnd(src)
    if (balancedEnd >= 0) {
      const parsed = tryParseObjectText(src.slice(0, balancedEnd + 1))
      if (parsed) return parsed
    }
    const repaired = repairTruncatedObject(src)
    if (repaired) return repaired
    cursor = text.indexOf('{', cursor + 1)
  }
  return null
}

function extractStructuredData(result) {
  let data = result?.structured
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data)
    } catch {
      data = null
    }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) data = extractJsonFromOutput(result?.output)
  return data && typeof data === 'object' && !Array.isArray(data) ? data : null
}

const STATUS_LABELS = {
  normal: '正常结束',
  tokenLimit: 'token上限结束',
  error: '异常结束',
}

/** 把子agent结束状态（normal / tokenLimit / error）转为中文标签；未知状态返回「未知」。 */
export function statusLabel(status) {
  if (!status) return '未知'
  return STATUS_LABELS[status] || String(status)
}

function normalizeBlockingIssueList(rawBlocking, knownIssues) {
  const list = normalizeKnownIssues(knownIssues)
  const byId = new Map()
  const byTitle = new Map()
  for (const issue of list) {
    byId.set(String(issue.id).toLowerCase(), issue)
    const title = normalizeKnownIssueTitle(issue.title)
    if (title && !byTitle.has(title)) byTitle.set(title, issue)
  }
  const seen = new Set()
  const out = []
  for (const entry of rawBlocking) {
    let title
    let detail
    let id
    let explicitKind
    let hasTitle = false
    if (typeof entry === 'string') {
      title = entry.slice(0, 200)
      detail = entry.slice(0, 2000)
      hasTitle = title.trim() !== ''
    } else if (entry && typeof entry === 'object') {
      hasTitle = typeof entry.title === 'string' && entry.title.trim() !== ''
      title = hasTitle ? String(entry.title).slice(0, 200) : '阻断问题'
      detail = String(entry.detail ?? '').slice(0, 2000)
      if (typeof entry.id === 'string' && entry.id.trim()) id = entry.id.trim().slice(0, 80)
      if (FAILURE_KINDS.includes(entry.failureKind)) explicitKind = entry.failureKind
    } else {
      title = '阻断问题'
      detail = String(entry).slice(0, 2000)
    }
    let failureKind = explicitKind
    if (!failureKind) failureKind = inferFailureKind({ title, detail })
    let matched = id ? byId.get(id.toLowerCase()) : null
    if (!matched) {
      const normalizedTitle = normalizeKnownIssueTitle(title)
      if (normalizedTitle) matched = byTitle.get(normalizedTitle) || null
    }
    const issue = { title, detail, failureKind }
    if (matched) {
      issue.id = matched.id
      issue.status = 'unresolved'
      if (!hasTitle) issue.title = matched.title
    } else if (id) {
      issue.id = id
    }
    // 同一 id 或同一标题的重复报告（例如审核重复上报已知问题）只保留一条，避免产生重复阻断/重复新问题。
    const keys = []
    if (issue.id) keys.push(`id:${String(issue.id).toLowerCase()}`)
    const normalizedTitle = normalizeKnownIssueTitle(issue.title)
    if (normalizedTitle) keys.push(`title:${normalizedTitle}`)
    if (keys.some((key) => seen.has(key))) continue
    for (const key of keys) seen.add(key)
    out.push(issue)
  }
  return out
}

export function normalizeReviewResult(result, guardStatus, context) {
  // 兼容旧调用：第二个参数传 guardStatus 字符串；也兼容只传 { knownIssues } / flow 作为上下文。
  if (guardStatus && typeof guardStatus === 'object') {
    context = guardStatus
    guardStatus = undefined
  }
  const knownIssues = resolveKnownIssuesInput(context)
  const stopReason = result?.stopReason
  // 结束状态：优先用 result 自带 status，其次显式传入的 guardStatus（如 token-guard.lastEnded().status）。
  const status = typeof result?.status === 'string' && result.status
    ? result.status
    : (typeof guardStatus === 'string' && guardStatus ? guardStatus : null)
  const statusText = status ? `结束状态：${statusLabel(status)}（${status === 'tokenLimit' ? 'tokenLimit' : status}）` : ''
  const artifactMeta = {}
  if (typeof result?.artifactPath === 'string') artifactMeta.artifactPath = result.artifactPath
  if (typeof result?.artifactWarning === 'string') artifactMeta.artifactWarning = result.artifactWarning
  if (typeof result?.retried === 'boolean') artifactMeta.retried = result.retried
  if (Number.isInteger(result?.attempts)) artifactMeta.attempts = result.attempts
  const data = extractStructuredData(result)
  if (!data) {
    if (status === 'tokenLimit') {
      return {
        verdict: 'fail',
        summary: `子agent达到 token 上限被终止，未返回结构化结果（stopReason=${stopReason ?? 'unknown'}，${statusText}${result?.diagnostic ? `，${result.diagnostic}` : ''}）；可重试或将 reviewTimeoutMs 调大`,
        tests: '',
        screenshots: '',
        blockingIssues: [{ title: '缺少结构化审核结果', detail: '子agent达到 token 上限被终止，未返回结构化结果；审核子agent必须调用 structured_output 工具返回 verdict/summary/tests/screenshots/blockingIssues。' }],
        status: status || 'error',
        statusLabel: statusLabel(status || 'error'),
        stopReason: stopReason ?? 'unknown',
        ...artifactMeta,
      }
    }
    const abortedHint = stopReason === 'aborted'
      ? '；可能已被 token-guard 按 killAt 阈值终止（可查看宿主日志中「达到终止阈值」的 token-guard 记录），或审核超时/被用户中断；可重试或将 reviewTimeoutMs 调大'
      : ''
    return {
      verdict: 'fail',
      summary: `审核子agent没有返回结构化结果（stopReason=${stopReason ?? 'unknown'}${statusText ? `，${statusText}` : ''}${result?.diagnostic ? `，${result.diagnostic}` : ''}）${abortedHint}`,
      tests: '',
      screenshots: '',
      blockingIssues: [{ title: '缺少结构化审核结果', detail: '审核子agent必须调用 structured_output 工具返回 verdict/summary/tests/screenshots/blockingIssues。' }],
      status: status || 'error',
      statusLabel: statusLabel(status || 'error'),
      stopReason: stopReason ?? 'unknown',
      ...artifactMeta,
    }
  }
  const rawBlocking = Array.isArray(data.blockingIssues) ? data.blockingIssues : []
  const blockingIssues = normalizeBlockingIssueList(rawBlocking, knownIssues)
  let verdict = data.verdict === 'pass' ? 'pass' : 'fail'
  let summary = typeof data.summary === 'string' && data.summary.trim() ? data.summary.trim() : (verdict === 'pass' ? '审核通过' : '审核未通过')
  if (verdict === 'pass' && blockingIssues.length > 0) {
    verdict = 'fail'
    summary = `${summary}（存在阻断问题，按未通过处理）`
  }
  if (stopReason && stopReason !== 'completed') {
    const diagnostic = typeof result.diagnostic === 'string' && result.diagnostic ? `：${result.diagnostic}` : ''
    const abnormalDetail = `stopReason=${stopReason}${statusText ? `，${statusText}` : ''}`
    return {
      verdict: 'fail',
      summary: `审核子agent未正常结束（stopReason=${stopReason}${statusText ? `，${statusText}` : ''}）${diagnostic}；${summary}`,
      tests: toText(data.tests),
      screenshots: toText(data.screenshots),
      blockingIssues: blockingIssues.length
        ? blockingIssues
        : [{ title: '审核未正常结束', detail: abnormalDetail, failureKind: inferFailureKind({ title: '审核未正常结束', detail: abnormalDetail }) }],
      status: status || 'error',
      statusLabel: statusLabel(status || 'error'),
      stopReason,
      ...artifactMeta,
    }
  }
  if (verdict === 'fail' && blockingIssues.length === 0) {
    blockingIssues.push({ title: '审核未通过', detail: summary, failureKind: inferFailureKind({ title: '审核未通过', detail: summary }) })
  }
  return {
    verdict,
    summary,
    tests: toText(data.tests),
    screenshots: toText(data.screenshots),
    blockingIssues,
    status: status || 'normal',
    statusLabel: statusLabel(status || 'normal'),
    ...(stopReason ? { stopReason } : {}),
    ...artifactMeta,
  }
}

/* ---------- 审核执行：中断重试一次 + 结果落盘 ---------- */

const REVIEW_RETRY_DELAY_MS = 25

/** 记录本轮审核输入快照，供下一轮计算 newItems / 变更模块（增量输入）。 */
function snapshotReviewInput(flow) {
  if (!flow || typeof flow !== 'object') return
  const items = Array.isArray(flow.items) ? flow.items : []
  flow.reviewInputSnapshot = {
    round: Number.isInteger(flow.round) ? flow.round : 0,
    revision: Number.isInteger(flow.revision) ? flow.revision : 0,
    items: items.map((item) => ({
      id: item.id,
      status: item.status ?? '',
      writeScopes: Array.isArray(item.writeScopes) ? [...item.writeScopes] : [],
      notes: String(item.notes ?? ''),
      tests: (Array.isArray(item.tests) ? item.tests : []).map((test) => ({
        command: test?.command ?? '',
        result: test?.result ?? '',
        evidence: test?.evidence ?? null,
      })),
    })),
  }
}

/** 把结构化审核结果落盘到工作区 test-artifacts/；失败不阻塞审核，只在结果中标注 artifactWarning。 */
function writeReviewArtifact({ cwd, flow, result, retried }) {
  try {
    const dir = path.join(cwd, 'test-artifacts')
    fs.mkdirSync(dir, { recursive: true })
    const normalized = normalizeReviewResult(result, undefined, flow)
    const file = path.join(dir, `review-${Number.isInteger(flow?.round) ? flow.round : 0}.json`)
    const payload = {
      round: Number.isInteger(flow?.round) ? flow.round : 0,
      revision: Number.isInteger(flow?.revision) ? flow.revision : 0,
      verdict: normalized.verdict,
      summary: normalized.summary,
      tests: normalized.tests,
      screenshots: normalized.screenshots,
      blockingIssues: normalized.blockingIssues,
      status: normalized.status,
      ...(normalized.statusLabel ? { statusLabel: normalized.statusLabel } : {}),
      stopReason: result?.stopReason ?? normalized.stopReason ?? 'unknown',
      retried: retried === true,
      at: new Date().toISOString(),
    }
    fs.writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    return { artifactPath: path.relative(cwd, file).replace(/\\/g, '/') }
  } catch (error) {
    return { artifactWarning: `审核结果落盘失败（不影响审核结论）：${formatError(error)}` }
  }
}

export async function runReview({ subagents, root, flow, teamTasks, signal, timeoutMs, agentPreset }) {
  const capability = describeProviderCapability(subagents)
  if (!capability.ok) {
    const kind = capability.kind === 'no-structured-output' ? '无法进行独立审核' : '无法创建独立测试审核子agent'
    throw new WorkflowError(`${capability.message}，${kind}（原因：${capability.kind}）`)
  }
  const provider = capability.provider
  const timeout = AbortSignal.timeout(timeoutMs)
  const reviewSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  const cwd = workspaceCwd(root)
  const prompt = buildReviewPrompt({ flow, root, teamTasks, cwd })
  // prompt 需要上一轮快照来计算增量，因此在构建 prompt 之后再记录本轮快照。
  snapshotReviewInput(flow)
  const baseName = `dev-review-${flow.round}-${Date.now().toString(36)}`.slice(0, 24)
  const runAttempt = async (attempt) => {
    let activation
    try {
      const activationSpec = {
        provider: 'spawn',
        label: '独立测试审核',
        name: `${baseName}${attempt > 1 ? `-r${attempt}` : ''}`.slice(0, 32),
        parent: root,
        prompt: [{ type: 'text', text: prompt }],
        signal: reviewSignal,
        outputSchema: REVIEW_SCHEMA,
        delivery: 'caller',
      }
      if (
        provider.capabilities
        && provider.capabilities.agentPreset === true
        && typeof agentPreset === 'string'
        && agentPreset.trim().length > 0
      ) {
        activationSpec.agentPreset = agentPreset
      }
      activation = await subagents.startActivation(activationSpec)
    } catch (error) {
      const reason = formatError(error)
      const diagnostic = classifyProviderError(reason)
      const hint = diagnostic === 'provider-unavailable' ? `；${providerHint(diagnostic)}` : ''
      throw new WorkflowError(`无法启动独立测试审核子agent：${reason}${hint}`)
    }
    try {
      return await activation.result
    } catch (error) {
      const reason = formatError(error)
      const diagnostic = classifyProviderError(reason)
      const hint = diagnostic === 'provider-unavailable' ? `；${providerHint(diagnostic)}` : ''
      throw new WorkflowError(`独立测试审核子agent执行失败：${reason}${hint}`)
    } finally {
      try {
        await activation.dispose()
      } catch {
        // disposal failure must not hide the review result
      }
    }
  }
  let result = await runAttempt(1)
  let attempts = 1
  let retried = false
  // 仅对 aborted 且无结构化结果（空结果/解析失败）的审核在同轮内去抖重试一次，不增加 round。
  const abortedWithoutResult = result?.stopReason === 'aborted' && !extractStructuredData(result)
  if (abortedWithoutResult && signal?.aborted !== true) {
    retried = true
    attempts = 2
    if (REVIEW_RETRY_DELAY_MS > 0) {
      await new Promise((resolve) => setTimeout(resolve, REVIEW_RETRY_DELAY_MS))
    }
    result = await runAttempt(2)
  }
  const artifact = writeReviewArtifact({ cwd, flow, result, retried })
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    result = { ...result, ...artifact, retried, attempts }
  }
  return result
}
