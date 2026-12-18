import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  WorkflowError,
  requireText,
  normalizeId,
  normalizeScopes,
  isFrontendScope,
  workspaceCwd,
  validateScreenshot,
  userMessage,
  formatError,
  isCDriveLocation,
  describeProviderCapability,
  classifyProviderError,
  providerHint,
} from './util.js'
import {
  WorkflowStore,
  normalizeFlowShape,
  normalizeKnownIssues,
  normalizeReviewMemory,
  normalizeBlockingIssues,
} from './state.js'
import {
  createSubagentHideStore,
  resolveSubagentHideConfig,
} from './subagent-hide-store.js'
import { normalizeReviewResult, runReview, statusLabel } from './review.js'
import { classifyStopReason } from './token-guard.js'
import {
  EVALUATION_SCHEMA,
  buildEvaluationPrompt,
  normalizeEvaluationResult,
  evaluationToFlowItems,
} from './evaluate.js'
import {
  createPredictedMetrics,
  createActualMetrics,
  formatIdlePercent,
  formatReasonablePercent,
  describeMetrics,
} from './metrics.js'

/** 超长文本截断：超出 max 时取前 max 字符并追加省略号（与 review.js 的预算口径一致），不抛错。 */
export const TEST_SUMMARY_MAX = 200
export const NOTES_MAX = 200
export const FLOW_SUMMARY_MAX = 500

/** quick 通道公共入口/依赖清单黑名单（scope 的字面 basename 或 glob 命中即拒绝）。 */
export const QUICK_PUBLIC_ENTRIES = [
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'yarn.lock',
  'cordis.patch.yml',
  'index.js',
  'tsconfig.json',
]

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/**
 * 判断插件源码文件是否晚于当前进程启动时间更新（纯函数，便于 mtime 正反样单测）。
 * @param {Array<{path: string, mtimeMs: number}>} entries
 * @param {number} startedAt 进程/manager 启动时间戳（ms）
 * @returns {{ stale: boolean, updatedFiles: string[] }}
 */
export function detectStaleCode(entries, startedAt) {
  if (!Array.isArray(entries) || typeof startedAt !== 'number' || !Number.isFinite(startedAt)) {
    return { stale: false, updatedFiles: [] }
  }
  const updatedFiles = []
  for (const entry of entries) {
    if (!entry || typeof entry.path !== 'string') continue
    if (typeof entry.mtimeMs === 'number' && Number.isFinite(entry.mtimeMs) && entry.mtimeMs > startedAt) {
      updatedFiles.push(entry.path)
    }
  }
  return { stale: updatedFiles.length > 0, updatedFiles }
}

/** 收集插件源码文件清单（index.js 与 lib/*.js）及其 mtime；文件缺失/读取失败时跳过。 */
export function collectPluginSourceEntries(pluginRoot = PLUGIN_ROOT) {
  const entries = []
  const candidates = [path.join(pluginRoot, 'index.js')]
  let libFiles = []
  try {
    libFiles = fs.readdirSync(path.join(pluginRoot, 'lib')).filter((name) => name.endsWith('.js'))
  } catch {
    libFiles = []
  }
  for (const name of libFiles) candidates.push(path.join(pluginRoot, 'lib', name))
  for (const file of candidates) {
    try {
      const stat = fs.statSync(file)
      if (stat.isFile()) entries.push({ path: path.relative(pluginRoot, file).replace(/\\/g, '/'), mtimeMs: stat.mtimeMs })
    } catch {
      // 文件缺失或不可读时跳过
    }
  }
  return entries
}

/**
 * 把一次审核结论写入 flow.reviewMemory，并据 blockingIssues 维护 flow.knownIssues：
 * - blockingIssues 按 id（若有）或 title 去重；重复项原地更新 detail/round；
 * - 审核未通过时本轮阻断项标记 unresolved；审核通过时把此前未解决项标记 fixed；
 * - reviewMemory.rounds 按 round+revision 覆盖/追加，reviewMemory.unresolved 为仍未解决的 id 列表。
 */
export function updateReviewMemory(flow, review, round, revision) {
  if (!flow || typeof flow !== 'object') return
  flow.knownIssues = normalizeKnownIssues(flow.knownIssues)
  flow.reviewMemory = normalizeReviewMemory(flow.reviewMemory)
  const verdict = review?.verdict === 'pass' ? 'pass' : 'fail'
  const blockingIssues = normalizeBlockingIssues(review?.blockingIssues)
  const roundNo = Number.isInteger(round) ? round : 0
  const revisionNo = Number.isInteger(revision) ? revision : 0
  const memory = flow.reviewMemory
  const entry = { round: roundNo, revision: revisionNo, verdict, blockingIssues }
  const existingIndex = memory.rounds.findIndex((item) => item.round === roundNo && item.revision === revisionNo)
  if (existingIndex >= 0) memory.rounds[existingIndex] = entry
  else memory.rounds.push(entry)

  const known = flow.knownIssues
  const findMatch = (issue) => {
    if (issue.id) {
      const byId = known.find((item) => item.id.toLowerCase() === issue.id.toLowerCase())
      if (byId) return byId
    }
    const title = String(issue.title ?? '').trim().toLowerCase()
    if (!title) return null
    return known.find((item) => item.title.toLowerCase() === title) || null
  }
  let nextIndex = known.length + 1
  const existingIds = new Set(known.map((item) => String(item.id).toLowerCase()))
  const nextGeneratedId = () => {
    while (existingIds.has(`ki-${nextIndex}`)) nextIndex += 1
    const id = `KI-${nextIndex}`
    existingIds.add(id.toLowerCase())
    nextIndex += 1
    return id
  }
  for (const issue of blockingIssues) {
    const existing = findMatch(issue)
    if (existing) {
      existing.detail = issue.detail || existing.detail
      existing.round = roundNo
      existing.status = verdict === 'pass' ? 'fixed' : 'unresolved'
    } else if (verdict === 'fail') {
      known.push({
        id: issue.id || nextGeneratedId(),
        title: issue.title || '阻断问题',
        detail: issue.detail || '',
        status: 'unresolved',
        source: 'review',
        round: roundNo,
      })
      if (issue.id) existingIds.add(issue.id.toLowerCase())
    }
  }
  if (verdict === 'pass') {
    for (const issue of known) {
      if (issue.status === 'unresolved' || issue.status === 'open') issue.status = 'fixed'
    }
  }
  memory.unresolved = known
    .filter((issue) => issue.status === 'unresolved' || issue.status === 'open')
    .map((issue) => issue.id)
}

function truncateText(value, max) {
  const text = String(value ?? '')
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function formatDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '暂无'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60 * 1000) return `${(ms / 1000).toFixed(1)}s`
  const minutes = Math.floor(ms / 60000)
  const seconds = Math.round((ms % 60000) / 1000)
  return seconds ? `${minutes}分${seconds}秒` : `${minutes}分`
}

function formatReviewUsage(usage) {
  if (!usage || typeof usage !== 'object') return '暂无'
  const tokens = typeof usage.tokens === 'number' && Number.isFinite(usage.tokens)
    ? `${usage.tokens} tokens`
    : '暂无'
  return `${tokens}，用时 ${formatDuration(usage.durationMs)}`
}

function normalizePlanItem(raw, label) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new WorkflowError(`${label} 必须是对象`)
  }
  const id = normalizeId(raw.id)
  const title = requireText(raw.title, `${label}.title`, 200)
  const moduleName = raw.module === undefined || raw.module === null || raw.module === ''
    ? ''
    : requireText(raw.module, `${label}.module`, 100)
  const description = raw.description === undefined || raw.description === null
    ? ''
    : requireText(raw.description, `${label}.description`, 2000)
  const writeScopes = normalizeScopes(raw.writeScopes)
  let dependsOn = []
  if (raw.dependsOn !== undefined) {
    if (!Array.isArray(raw.dependsOn)) throw new WorkflowError(`${label}.dependsOn 必须是任务 id 数组`)
    if (raw.dependsOn.length > 20) throw new WorkflowError(`${label}.dependsOn 最多 20 项`)
    dependsOn = [...new Set(raw.dependsOn.map(normalizeId))]
  }
  let estimatedMinutes
  if (raw.estimatedMinutes !== undefined && raw.estimatedMinutes !== null) {
    if (typeof raw.estimatedMinutes !== 'number' || !Number.isFinite(raw.estimatedMinutes) || raw.estimatedMinutes <= 0) {
      throw new WorkflowError(`${label}.estimatedMinutes 必须是大于 0 的有限数字`)
    }
    estimatedMinutes = raw.estimatedMinutes
  }
  const item = {
    id,
    title,
    module: moduleName,
    description,
    writeScopes,
    dependsOn,
    status: 'pending',
    tests: [],
    notes: '',
    teamTaskId: null,
  }
  if (estimatedMinutes !== undefined) item.estimatedMinutes = estimatedMinutes
  return item
}

function validateEvidencePath(cwd, raw, label) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new WorkflowError(`${label}.evidence 不能为空`)
  }
  const rawNormalized = raw.trim().replace(/\\/g, '/')
  if (path.isAbsolute(rawNormalized) || /^[A-Za-z]:/.test(rawNormalized) || rawNormalized.startsWith('/') || rawNormalized.startsWith('~')) {
    throw new WorkflowError(`${label}.evidence 必须是工作区内相对路径，不能是绝对路径：${raw.trim()}`)
  }
  const segments = rawNormalized.split('/')
  if (segments.some((segment) => segment === '..')) {
    throw new WorkflowError(`${label}.evidence 不能包含 ..（越出工作区）：${raw.trim()}`)
  }
  const base = path.resolve(cwd)
  const resolved = path.resolve(base, rawNormalized)
  const relative = path.relative(base, resolved)
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new WorkflowError(`${label}.evidence 越出工作区范围：${raw.trim()}`)
  }
  let stat
  try {
    stat = fs.statSync(resolved)
  } catch {
    throw new WorkflowError(`${label}.evidence 指向的证据文件不存在：${raw.trim()}`)
  }
  if (!stat.isFile()) {
    throw new WorkflowError(`${label}.evidence 指向的不是普通文件：${raw.trim()}`)
  }
  if (stat.size <= 0) {
    throw new WorkflowError(`${label}.evidence 指向的证据文件为空文件（size=0）：${raw.trim()}`)
  }
  try {
    fs.accessSync(resolved, fs.constants.R_OK)
  } catch {
    throw new WorkflowError(`${label}.evidence 指向的证据文件不可读：${raw.trim()}`)
  }
  return relative.replace(/\\/g, '/')
}

function normalizeTests(value, label, cwd) {
  if (!Array.isArray(value)) throw new WorkflowError(`${label} 必须是测试记录数组`)
  if (value.length > 50) throw new WorkflowError(`${label} 最多 50 条测试记录`)
  return value.map((test, index) => {
    if (!test || typeof test !== 'object' || Array.isArray(test)) {
      throw new WorkflowError(`${label}[${index}] 必须是对象`)
    }
    const command = requireText(test.command, `${label}[${index}].command`, 500)
    if (test.result !== 'pass' && test.result !== 'fail') {
      throw new WorkflowError(`${label}[${index}].result 必须是 "pass" 或 "fail"`)
    }
    let summary = ''
    if (test.summary !== undefined && test.summary !== null) {
      if (typeof test.summary !== 'string') throw new WorkflowError(`${label}[${index}].summary 必须是字符串`)
      summary = truncateText(test.summary.trim(), TEST_SUMMARY_MAX)
    }
    const record = { command, result: test.result, summary }
    if (test.evidence !== undefined && test.evidence !== null) {
      if (typeof test.evidence !== 'string' || test.evidence.trim() === '') {
        throw new WorkflowError(`${label}[${index}].evidence 必须是非空字符串路径`)
      }
      if (cwd === undefined || cwd === null) {
        throw new WorkflowError(`${label}[${index}].evidence 无法校验：缺少工作区目录（cwd）`)
      }
      record.evidence = validateEvidencePath(cwd, test.evidence, `${label}[${index}]`)
    }
    return record
  })
}

function resolveScreenshotPath(cwd, raw) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new WorkflowError('截图路径不能为空')
  }
  const trimmed = raw.trim()
  return path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(cwd, trimmed)
}

function topoOrder(items) {
  const remaining = new Set(items.map((item) => item.id))
  const ordered = []
  while (remaining.size > 0) {
    let progressed = false
    for (const item of items) {
      if (!remaining.has(item.id)) continue
      if (item.dependsOn.every((dep) => !remaining.has(dep))) {
        ordered.push(item)
        remaining.delete(item.id)
        progressed = true
      }
    }
    if (!progressed) throw new WorkflowError('任务依赖存在循环，请检查 dependsOn')
  }
  return ordered
}

function validateGraph(items) {
  const byId = new Map()
  for (const item of items) {
    if (byId.has(item.id)) throw new WorkflowError(`任务 id 重复：${item.id}`)
    byId.set(item.id, item)
  }
  for (const item of items) {
    for (const dep of item.dependsOn) {
      if (dep === item.id) throw new WorkflowError(`任务 ${item.id} 不能依赖自己`)
      if (!byId.has(dep)) throw new WorkflowError(`任务 ${item.id} 依赖了不存在的任务 id：${dep}`)
    }
  }
  topoOrder(items)
  return byId
}

function normalizePlanFlow(args, maxItems) {
  if (!args || typeof args !== 'object') throw new WorkflowError('dev_plan 参数必须是对象')
  const channel = args.channel === undefined || args.channel === null ? 'full' : args.channel
  if (channel !== 'full' && channel !== 'quick') {
    throw new WorkflowError('channel 必须是 "full"（默认）或 "quick"')
  }
  const goal = requireText(args.goal, 'goal', 500)
  const description = args.background === undefined || args.background === null
    ? ''
    : requireText(args.background, 'description', 4000)
  if (!Array.isArray(args.items) || args.items.length === 0) {
    throw new WorkflowError('items 至少包含一个任务模块')
  }
  if (args.items.length > maxItems) throw new WorkflowError(`items 最多 ${maxItems} 个模块`)
  const items = args.items.map((raw, index) => normalizePlanItem(raw, `items[${index}]`))
  validateGraph(items)
  const ui = args.ui === true
  const requiresScreenshots = ui || items.some((item) => item.writeScopes.some(isFrontendScope))
  const now = new Date().toISOString()
  return {
    goal,
    description,
    channel,
    ui,
    requiresScreenshots,
    items,
    screenshots: [],
    summary: '',
    status: 'active',
    revision: 1,
    round: 0,
    review: null,
    reviewForRevision: null,
    nudgedRevision: null,
    evidenceNudged: false,
    eligibility: null,
    knownIssues: [],
    reviewMemory: { rounds: [], unresolved: [] },
    createdAt: now,
    updatedAt: now,
  }
}

function hasGlobToken(scope) {
  return /[*?[\]{}]/.test(scope)
}

/** quick 通道文件数估算：字面路径算 1；glob 按通配符 token 数 + 1 估算（至少 2），偏保守。 */
export function estimateScopeFileCount(scope) {
  const text = String(scope ?? '')
  if (!hasGlobToken(text)) return 1
  const tokens = text.match(/\*\*|\*|\?|\[[^\]]*\]|\{[^}]*\}/g) || []
  return Math.min(100, Math.max(2, tokens.length + 1))
}

function globToRegExp(glob) {
  let out = ''
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i]
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        out += '.*'
        i += 1
      } else {
        out += '[^/]*'
      }
    } else if (ch === '?') {
      out += '[^/]'
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      out += `\\${ch}`
    } else {
      out += ch
    }
  }
  return new RegExp(`^${out}$`)
}

function scopeHitsPublicEntry(scope) {
  const normalized = String(scope ?? '').replace(/\\/g, '/')
  if (!hasGlobToken(normalized)) {
    const base = normalized.split('/').pop()
    return QUICK_PUBLIC_ENTRIES.includes(base) ? base : null
  }
  const regex = globToRegExp(normalized)
  for (const entry of QUICK_PUBLIC_ENTRIES) {
    const candidates = [entry, `a/${entry}`, `a/b/${entry}`, `a/b/c/${entry}`]
    if (candidates.some((candidate) => regex.test(candidate))) return entry
  }
  return null
}

/**
 * quick 通道准入评估（纯函数、可量化）：
 * - items 恰好 1 个；无 dependsOn
 * - writeScopes 估算文件数（字面路径 1，glob 按通配符 token 数 + 1）不超过 quickMaxFiles（默认 3）
 * - 必须显式提供 estimatedMinutes 且不超过 quickMaxMinutes（默认 20）；缺省视为不满足（无法量化确认是轻量改动）
 * - 无 UI：args.ui 不为 true 且无前端/UI scope
 * - 不涉及公共入口/依赖清单（QUICK_PUBLIC_ENTRIES）
 * 返回 { allowed, reasons, thresholds, estimatedFiles, estimatedMinutes }
 */
export function evaluateQuickEligibility(flow, thresholds = {}) {
  const quickMaxFiles = Number.isInteger(thresholds.quickMaxFiles) && thresholds.quickMaxFiles > 0
    ? thresholds.quickMaxFiles
    : 3
  const quickMaxMinutes = Number.isFinite(thresholds.quickMaxMinutes) && thresholds.quickMaxMinutes > 0
    ? thresholds.quickMaxMinutes
    : 20
  const items = Array.isArray(flow?.items) ? flow.items : []
  const reasons = []
  if (items.length !== 1) {
    reasons.push(`items 数量为 ${items.length}，quick 要求恰好 1 个工作包`)
  }
  let estimatedFiles = 0
  let estimatedMinutes = null
  const publicHits = new Set()
  for (const item of items) {
    if (Array.isArray(item.dependsOn) && item.dependsOn.length > 0) {
      reasons.push(`工作包 ${item.id} 存在 dependsOn（${item.dependsOn.join(', ')}），quick 不允许模块依赖`)
    }
    for (const scope of Array.isArray(item.writeScopes) ? item.writeScopes : []) {
      estimatedFiles += estimateScopeFileCount(scope)
      if (isFrontendScope(scope)) {
        reasons.push(`writeScopes 命中前端/UI 路径：${scope}（quick 不支持 UI 任务）`)
      }
      const hit = scopeHitsPublicEntry(scope)
      if (hit) publicHits.add(hit)
    }
  }
  if (items.length === 1 && typeof items[0].estimatedMinutes === 'number') {
    estimatedMinutes = items[0].estimatedMinutes
  }
  if (estimatedFiles > quickMaxFiles) {
    reasons.push(`writeScopes 估算文件数 ${estimatedFiles} 超过 quickMaxFiles=${quickMaxFiles}（字面路径算 1，glob 按通配符数+1 估算）`)
  }
  if (items.length === 1) {
    if (estimatedMinutes === null) {
      reasons.push(`未提供 estimatedMinutes：quick 要求显式提供且不超过 quickMaxMinutes=${quickMaxMinutes} 分钟`)
    } else if (estimatedMinutes > quickMaxMinutes) {
      reasons.push(`estimatedMinutes=${estimatedMinutes} 超过 quickMaxMinutes=${quickMaxMinutes}`)
    }
  }
  if (flow?.ui === true) {
    reasons.push('ui=true：quick 不支持 UI 任务（需要真实截图与独立审核）')
  }
  if (publicHits.size > 0) {
    reasons.push(`writeScopes 涉及公共入口/依赖清单：${[...publicHits].join(', ')}（quick 不覆盖公共入口与依赖变更）`)
  }
  return {
    allowed: reasons.length === 0,
    reasons,
    thresholds: { quickMaxFiles, quickMaxMinutes },
    estimatedFiles,
    estimatedMinutes,
  }
}

function formatItemLine(item) {
  const modulePart = item.module ? `（${item.module}）` : ''
  const deps = item.dependsOn.length ? `，依赖 ${item.dependsOn.join(', ')}` : ''
  return `- [${item.status}] ${item.id} ${item.title}${modulePart}${deps} — 范围 ${item.writeScopes.join(', ')}`
}

function createSignalWithTimeout(parentSignal, timeoutMs) {
  const controller = new AbortController()
  let timedOut = false
  let timer = null
  const onParentAbort = () => {
    if (controller.signal.aborted) return
    try {
      controller.abort(parentSignal.reason)
    } catch {
      controller.abort()
    }
  }
  if (parentSignal) {
    if (parentSignal.aborted) onParentAbort()
    else if (typeof parentSignal.addEventListener === 'function') {
      parentSignal.addEventListener('abort', onParentAbort, { once: true })
    }
  }
  if (Number.isFinite(timeoutMs) && timeoutMs > 0 && !controller.signal.aborted) {
    timer = setTimeout(() => {
      timedOut = true
      const error = new Error(`任务评估超时（${timeoutMs}ms）`)
      error.name = 'TimeoutError'
      try {
        controller.abort(error)
      } catch {
        controller.abort()
      }
    }, timeoutMs)
  }
  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    dispose() {
      if (timer) clearTimeout(timer)
      timer = null
      if (parentSignal && typeof parentSignal.removeEventListener === 'function') {
        parentSignal.removeEventListener('abort', onParentAbort)
      }
    },
  }
}

function abortReasonToError(signal, fallbackMessage) {
  if (signal?.reason instanceof Error) return signal.reason
  const error = new Error(fallbackMessage || '任务已取消')
  error.name = 'AbortError'
  return error
}

/** 等待 promise，同时响应 abort signal（不依赖子agent是否主动响应 signal 也能保证超时退出）。 */
function raceWithSignal(promise, signal, fallbackMessage) {
  if (!signal) return Promise.resolve(promise)
  if (signal.aborted) return Promise.reject(abortReasonToError(signal, fallbackMessage))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortReasonToError(signal, fallbackMessage))
    signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve(promise).then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

function formatThresholdSummary(thresholds) {
  if (!thresholds || typeof thresholds !== 'object') return '未记录'
  return `拆分：工时 > ${thresholds.splitMinutes} 分钟 或 复杂度 >= ${thresholds.complexitySplitAt}；`
    + `单包上限：${thresholds.maxPackageMinutes} 分钟；`
    + `合并：成员总工时 <= ${thresholds.mergeMinutes} 分钟 且 复杂度 <= ${thresholds.complexityMergeAt}`
}

function describeEvaluationChanges(evaluation, items) {
  const modules = Array.isArray(evaluation?.modules) ? evaluation.modules : []
  const packages = Array.isArray(items) ? items : []
  const splitLines = []
  for (const mod of modules) {
    if (!mod || mod.recommendation !== 'split') continue
    const owners = packages.filter((pkg) => Array.isArray(pkg.originalIds) && pkg.originalIds.includes(mod.id))
    const ownersText = owners.length
      ? owners.map((pkg) => `${pkg.id}（${pkg.estimatedMinutes} 分钟，复杂度 ${pkg.complexity}）`).join('、')
      : '无'
    splitLines.push(`原模块 ${mod.id}（复杂度 ${mod.complexity}，${mod.estimatedMinutes} 分钟）拆分为 ${owners.length} 个工作包：${ownersText}`)
  }
  const mergeLines = []
  for (const pkg of packages) {
    if (!Array.isArray(pkg.originalIds) || pkg.originalIds.length <= 1) continue
    mergeLines.push(`原模块 ${pkg.originalIds.join(' + ')} 合并为工作包 ${pkg.id}（${pkg.estimatedMinutes} 分钟，复杂度 ${pkg.complexity}）`)
  }
  const kept = modules.filter((mod) => mod && mod.recommendation === 'keep').map((mod) => mod.id)
  return {
    splitLines,
    mergeLines,
    kept,
    moduleCount: modules.length,
    packageCount: packages.length,
  }
}

function formatOriginalIdsPart(item) {
  const ids = Array.isArray(item.originalIds) ? item.originalIds : []
  if (ids.length === 0) return ''
  if (ids.length === 1 && ids[0] === item.id) return ''
  return `，originalIds=${ids.join(', ')}`
}

function formatPredictedMetrics(metrics) {
  if (!metrics) return '预估任务合理率：不可用（空转比例：不可用）；预估空转：暂无可用数据（缺少合法 estimatedMinutes 或依赖）'
  return `预估任务合理率 ${formatReasonablePercent(metrics)}（空转比例 ${formatIdlePercent(metrics)}）；${describeMetrics(metrics)}`
}

function formatBalanceMinutes(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  const rounded = Math.round(value * 1000) / 1000
  return String(rounded === 0 ? 0 : rounded)
}

/**
 * 解析评估观测（planBalance）：优先用 evaluation.planBalance；
 * 旧状态缺失或带 error 时，回退用 flow.metrics?.predicted 推导可用字段。
 */
function resolvePlanBalance(evaluation, metrics) {
  const balance = evaluation?.planBalance
  if (balance && typeof balance === 'object' && !balance.error && typeof balance.reasonableRatio === 'number') {
    return { source: 'evaluation', ...balance }
  }
  const predicted = metrics?.predicted
  if (predicted && typeof predicted === 'object' && typeof predicted.reasonableRatio === 'number') {
    return {
      source: 'predicted',
      reasonableRatio: predicted.reasonableRatio,
      makespanMinutes: predicted.makespanMinutes,
      criticalPathMinutes: predicted.makespanMinutes,
      criticalPath: [],
      parallelWidth: null,
    }
  }
  return null
}

function formatPlanBalance(evaluation, metrics) {
  const balance = resolvePlanBalance(evaluation, metrics)
  if (!balance) return null
  const parts = [`预估合理率 ${formatReasonablePercent(balance.reasonableRatio)}`]
  if (typeof balance.parallelWidth === 'number' && Number.isFinite(balance.parallelWidth)) {
    parts.push(`并行度 ${balance.parallelWidth}`)
  }
  const path = Array.isArray(balance.criticalPath) ? balance.criticalPath.filter((id) => typeof id === 'string' && id) : []
  if (path.length) {
    parts.push(`关键路径 ${path.join('→')}（${formatBalanceMinutes(balance.criticalPathMinutes)} 分钟）`)
  } else if (typeof balance.makespanMinutes === 'number' && Number.isFinite(balance.makespanMinutes)) {
    parts.push(`关键路径 ${formatBalanceMinutes(balance.makespanMinutes)} 分钟`)
  }
  const fallbackNote = balance.source === 'predicted' ? '（旧评估无 planBalance，由预估指标回退）' : ''
  const lowRatioNote = balance.reasonableRatio < 0.5
    ? '；提示：预估合理率低于 50%，评估 reason 应说明关键路径与重排方案'
    : ''
  return `评估观测：${parts.join(' · ')}${fallbackNote}${lowRatioNote}`
}

function formatActualMetrics(flow) {
  const metrics = flow?.metrics
  if (!metrics || typeof metrics !== 'object') return '实测任务合理率：不可用（空转比例：不可用）；实测空转：暂无空转指标（旧流程）'
  if (metrics.actualFrozen !== true) return '实测任务合理率：待全部模块完成后计算（空转比例：待全部模块完成后计算）；实测空转：待全部模块完成后计算'
  if (!metrics.actual) return '实测任务合理率：不可用（空转比例：不可用）；实测空转：暂无可用数据（未观察到执行子agent）'
  return `实测任务合理率 ${formatReasonablePercent(metrics.actual)}（空转比例 ${formatIdlePercent(metrics.actual)}）；${describeMetrics(metrics.actual)}`
}

function formatTests(item) {
  if (!item.tests.length) return '无'
  return item.tests.map((test) => `\`${test.command}\`→${test.result}${test.summary ? `（${test.summary}）` : ''}${test.evidence ? `；证据=${test.evidence}` : ''}`).join('；')
}

function formatPlanCreated(flow) {
  const lines = []
  lines.push(`开发流程已创建：${flow.goal}`)
  const channel = flow.channel === 'quick' ? 'quick' : 'full'
  lines.push(`通道：${channel}${channel === 'quick' ? '（轻量通道）' : '（完整通道）'}`)
  if (channel === 'quick' && flow.eligibility) {
    const eligibility = flow.eligibility
    lines.push(`准入：${eligibility.allowed ? '通过' : '未通过'}；阈值 quickMaxFiles=${eligibility.thresholds?.quickMaxFiles}、quickMaxMinutes=${eligibility.thresholds?.quickMaxMinutes}；估算文件数=${eligibility.estimatedFiles}、estimatedMinutes=${eligibility.estimatedMinutes ?? '未提供'}`)
    if (Array.isArray(eligibility.reasons) && eligibility.reasons.length) {
      for (const reason of eligibility.reasons) lines.push(`- 未通过原因：${reason}`)
    }
    lines.push('quick 通道已跳过独立评估子agent与 Team 创建：无需委派队友，lead 可直接在登记工作包的 writeScopes 范围内修改代码并运行测试。')
    lines.push(`任务栏已同步：`)
    lines.push(...flow.items.map(formatItemLine))
    lines.push(`- 截图要求：${flow.requiresScreenshots ? '需要（至少一张真实截图）' : '不需要'}`)
    lines.push('完成后用 dev_update 把模块标记 completed 并提供 tests（至少一条 result=pass，可附 evidence）；quick 完成后不触发独立审核。')
    return lines.join('\n')
  }
  if (flow.evaluation && typeof flow.evaluation === 'object') {
    const evaluation = flow.evaluation
    const changes = describeEvaluationChanges(evaluation, flow.items)
    lines.push(`任务评估：原模块 ${changes.moduleCount} 个 → 最终工作包 ${changes.packageCount} 个（项目复杂度 ${evaluation.projectComplexity}/5，由独立评估子agent完成）。`)
    if (evaluation.thresholds) lines.push(`评估阈值：${formatThresholdSummary(evaluation.thresholds)}`)
    if (evaluation.thresholdReason) lines.push(`阈值理由：${evaluation.thresholdReason}`)
    if (changes.splitLines.length || changes.mergeLines.length) {
      for (const line of changes.splitLines) lines.push(`- 拆分：${line}`)
      for (const line of changes.mergeLines) lines.push(`- 合并：${line}`)
      if (changes.kept.length) lines.push(`- 保留：${changes.kept.join(', ')}`)
    } else {
      lines.push('- 拆分/合并：本次未拆分或合并，所有原模块各自保留为独立工作包。')
    }
    lines.push('- 最终工作包评估：')
    for (const item of flow.items) {
      if (typeof item.estimatedMinutes !== 'number' && typeof item.complexity !== 'number') continue
      const action = item.recommendation === 'split' ? '拆分' : item.recommendation === 'merge' ? '合并' : '保留'
      const originalPart = formatOriginalIdsPart(item)
      const reasonPart = item.reason ? `；理由：${item.reason}` : ''
      lines.push(`  - ${item.id}：预计 ${item.estimatedMinutes ?? '未知'} 分钟，复杂度 ${item.complexity ?? '未知'}/5，动作=${action}${originalPart}${reasonPart}`)
    }
    lines.push(formatPredictedMetrics(flow.metrics?.predicted))
    const balanceLine = formatPlanBalance(evaluation, flow.metrics)
    if (balanceLine) lines.push(balanceLine)
  } else {
    lines.push('任务评估：暂无评估数据（旧流程）')
  }
  lines.push(`任务栏已同步（任务完成会自动更新为绿色完成）：`)
  lines.push(...flow.items.map(formatItemLine))
  lines.push(`- 团队模式：已开启；已为 ${flow.items.length} 个工作包创建团队任务。`)
  lines.push(`- 截图要求：${flow.requiresScreenshots ? '需要（至少一张真实截图）' : '不需要'}`)
  lines.push('请按依赖顺序用 subagent/subagent_fork 委派每个模块（队友认领并完成对应 team_task），每完成一个模块立即调用 dev_update 标记 completed 并提供该模块的测试记录与必要截图。全部模块完成后结束本轮，插件会自动创建独立子agent测试与审核。')
  return lines.join('\n')
}

function formatPlanUpdated(flow) {
  const completed = flow.items.filter((item) => item.status === 'completed').length
  const quick = flow.channel === 'quick'
  const lines = []
  lines.push(`已更新开发流程「${flow.goal}」（revision ${flow.revision}，任务栏已同步）。`)
  if (quick) lines.push('通道：quick')
  lines.push(`进度：${completed}/${flow.items.length} 个模块完成。`)
  for (const item of flow.items) {
    lines.push(`- [${item.status}] ${item.id} ${item.title}${item.module ? `（${item.module}）` : ''}；测试：${formatTests(item)}${item.teamTaskId ? `；teamTask=${item.teamTaskId}` : ''}`)
  }
  if (flow.requiresScreenshots && flow.screenshots.length === 0) {
    lines.push('注意：这是 UI 任务，还需通过 dev_update 的 screenshots 提供至少一张真实运行截图路径。')
  }
  if (flow.metrics && typeof flow.metrics === 'object' && flow.metrics.actualFrozen === true) {
    lines.push(`空转指标已冻结：${formatPredictedMetrics(flow.metrics.predicted)}；${formatActualMetrics(flow)}`)
  }
  if (completed === flow.items.length) {
    if (quick) {
      lines.push('全部模块已完成。quick 通道不触发独立审核：结束本轮后流程会直接标记为完成。')
    } else {
      lines.push('全部模块已完成。现在结束本轮，插件会自动运行独立测试审核（最多 3 轮）。')
    }
  } else {
    lines.push(quick
      ? '仍有未完成模块：继续在 writeScopes 范围内完成，每完成一个立即调用 dev_update。'
      : '仍有未完成模块：继续委派队友完成，每完成一个立即调用 dev_update。')
  }
  return lines.join('\n')
}

function formatBlockingIssues(review) {
  if (!review) return ''
  const lines = [`审核结论：${review.summary}`]
  if (review.status || review.statusLabel) {
    lines.push(`结束状态：${review.statusLabel || statusLabel(review.status)}${review.status ? `（${review.status}）` : ''}`)
  }
  const issues = Array.isArray(review.blockingIssues) ? review.blockingIssues : []
  if (issues.length) {
    lines.push('阻断问题：')
    issues.forEach((issue, index) => {
      const kind = issue && issue.failureKind ? ` [${issue.failureKind}]` : ''
      lines.push(`${index + 1}. ${issue?.title ?? ''}${kind}：${issue?.detail ?? ''}`)
    })
  }
  if (review.tests) lines.push(`测试核查：${review.tests}`)
  if (review.screenshots) lines.push(`截图核查：${review.screenshots}`)
  return lines.join('\n')
}

export class DevWorkflowManager {
  constructor(ctx, config = {}) {
    this.ctx = ctx
    this.processStartTime = Date.now()
    this.config = {
      maxItems: Number.isInteger(config.maxItems) ? Math.min(Math.max(config.maxItems, 1), 100) : 50,
      maxReviewRounds: Number.isInteger(config.maxReviewRounds) ? Math.min(Math.max(config.maxReviewRounds, 1), 10) : 3,
      reviewTimeoutMs: Number.isFinite(config.reviewTimeoutMs) ? Math.max(config.reviewTimeoutMs, 30000) : 10 * 60 * 1000,
      evalTimeoutMs: Number.isFinite(config.evalTimeoutMs) && config.evalTimeoutMs > 0 ? config.evalTimeoutMs : 10 * 60 * 1000,
      quickMaxFiles: Number.isInteger(config.quickMaxFiles) && config.quickMaxFiles > 0
        ? Math.min(config.quickMaxFiles, 100)
        : 3,
      quickMaxMinutes: Number.isFinite(config.quickMaxMinutes) && config.quickMaxMinutes > 0
        ? config.quickMaxMinutes
        : 20,
      // 审核子agent可选的 agentPreset 名称；仅非空字符串生效（透传给 runReview，由 runReview 再校验 provider 能力）
      reviewAgentPreset: typeof config.reviewAgentPreset === 'string' && config.reviewAgentPreset.trim() !== ''
        ? config.reviewAgentPreset.trim()
        : undefined,
      // 评估子agent可选的 agentPreset 名称；仅非空字符串生效（透传给 evaluatePlan 的激活参数，由 evaluatePlan 再校验 provider 能力）
      evaluateAgentPreset: typeof config.evaluateAgentPreset === 'string' && config.evaluateAgentPreset.trim() !== ''
        ? config.evaluateAgentPreset.trim()
        : undefined,
      team: config.team !== false,
    }
    this.store = new WorkflowStore(config.stateDir)
    // 子智能体隐藏集合的持久化存储（独立文件，默认 <插件目录>/.state/subagent-hide.json）。
    // 构造失败（如路径落在 C 盘）不应阻断流程：记录为 null，按需懒创建。
    this.subagentHideConfig = resolveSubagentHideConfig(config)
    this.subagentHideStore = null
    this.subagentHideError = null
    try {
      this.subagentHideStore = createSubagentHideStore(this.subagentHideConfig)
    } catch (error) {
      this.subagentHideError = error
    }
    this.reviews = new Set()
    this.evalSequence = 0
    // token 守护实例（registerTokenGuard 返回值或 guard 对象），由 index.js 注入，用于展示子agent累计用量与审核用量
    this.tokenGuard = null
    // 观察到的子agent父子链：child session id -> parentSessionId（含评估/审核子agent，用于向上回溯树根）
    this.parentById = new Map()
    // 已记录到某个根 flow 的 runId -> root session id（仅内存加速；持久化记录在 flow.subagentRuns）
    this.rootByRunId = new Map()
  }

  /** 保存 token 守护实例（可传 registerTokenGuard 的返回值或 guard 对象；无 totals() 时忽略）。 */
  setTokenGuard(guard) {
    if (guard && typeof guard.totals === 'function') {
      this.tokenGuard = guard
      return true
    }
    if (guard && guard.guard && typeof guard.guard.totals === 'function') {
      this.tokenGuard = guard.guard
      return true
    }
    this.tokenGuard = null
    return false
  }

  /** 读取 token 守护累计用量；无 guard 或 totals() 抛错时返回 null（不阻断流程）。 */
  readTokenTotals() {
    if (!this.tokenGuard || typeof this.tokenGuard.totals !== 'function') return null
    try {
      const totals = this.tokenGuard.totals()
      return totals && typeof totals === 'object' ? totals : null
    } catch (error) {
      this.log('warn', `读取 token 累计用量失败：${formatError(error)}`)
      return null
    }
  }

  /** 读取 token 守护的最近结束会话摘要（含 status）；无 guard 或抛错时返回 null。 */
  readLastEnded() {
    if (!this.tokenGuard || typeof this.tokenGuard.lastEnded !== 'function') return null
    try {
      const summary = this.tokenGuard.lastEnded()
      return summary && typeof summary === 'object' ? summary : null
    } catch (error) {
      this.log('warn', `读取 token 结束状态失败：${formatError(error)}`)
      return null
    }
  }

  /** 检测插件源码（index.js、lib/*.js）是否晚于本进程/manager 启动时间更新；返回提示文本或 null。 */
  detectStaleCode() {
    const startedAt = typeof this.processStartTime === 'number' ? this.processStartTime : null
    if (startedAt === null) return null
    const { stale } = detectStaleCode(collectPluginSourceEntries(), startedAt)
    if (!stale) return null
    return '检测到插件源码更新晚于当前进程启动，可能仍运行旧代码；请重载插件（plugin_manager）后再验证'
  }

  /**
   * 计算一次子agent结束的状态（normal/tokenLimit/error），并附中文标签。
   * 优先用 tokenGuard.lastEnded()（精确知道 notified/killed），并检查 sessionId 是否匹配；
   * 不匹配或没有 guard 时回退到 classifyStopReason(info, {})。
   */
  resolveRunStatus(info, fallback) {
    const stopReason = typeof info?.stopReason === 'string' ? info.stopReason : null
    const lastEnded = this.readLastEnded()
    if (lastEnded && typeof lastEnded.status === 'string' && lastEnded.status
      && (!lastEnded.sessionId || !info?.id || lastEnded.sessionId === info.id)) {
      return { status: lastEnded.status, statusLabel: statusLabel(lastEnded.status) }
    }
    if (fallback && typeof fallback.status === 'string' && fallback.status) {
      return { status: fallback.status, statusLabel: statusLabel(fallback.status) }
    }
    const status = classifyStopReason({ stopReason }, {})
    return { status, statusLabel: statusLabel(status) }
  }

  log(level, message) {
    try {
      const logger = this.ctx.logger?.('dsh-dev-workflow')
      if (logger && typeof logger[level] === 'function') logger[level](message)
    } catch {
      // logging must never break the workflow
    }
  }

  /** 获取子智能体隐藏集合存储；若构造阶段失败则尝试懒创建一次，仍失败返回 null。 */
  getSubagentHideStore() {
    if (this.subagentHideStore) return this.subagentHideStore
    if (this.subagentHideError) return null
    try {
      this.subagentHideStore = createSubagentHideStore(this.subagentHideConfig)
    } catch (error) {
      this.subagentHideError = error
      this.log('warn', `subagent-hide 存储初始化失败：${formatError(error)}`)
    }
    return this.subagentHideStore
  }

  /** 子智能体隐藏集合存储的存储目录（未初始化/失败时返回配置中的值）。 */
  getSubagentHideStateDir() {
    return this.subagentHideConfig?.stateDir
  }

  rootOf(agent) {
    return this.ctx.subagents.rootOf(agent)
  }

  requireRoot(agent) {
    if (!agent) throw new WorkflowError('缺少 agent 上下文')
    let root
    try {
      root = this.rootOf(agent)
    } catch {
      root = agent
    }
    if (!root || root.id !== agent.id) {
      throw new WorkflowError('开发流程只能由主 agent（lead/根会话）操作；子agent请使用团队任务板完成自己的 team_task')
    }
    return root
  }

  teamEnabled(root) {
    try {
      return this.ctx.agentTeams.isEnabled(root) === true
    } catch {
      return false
    }
  }

  async ensureTeam(root, signal) {
    if (!this.ctx.agentTeams) throw new WorkflowError('Team 服务不可用，无法开启智能团队协作')
    try {
      if (!this.ctx.agentTeams.isEnabled(root)) await this.ctx.agentTeams.setEnabled(root, true, signal)
    } catch (error) {
      throw new WorkflowError(`无法开启 Team 模式：${formatError(error)}`)
    }
    if (!this.ctx.agentTeams.isEnabled(root)) throw new WorkflowError('Team 模式未成功开启，无法创建团队任务')
  }

  async getTeamTasks(root) {
    if (!this.ctx.agentTeams) return null
    try {
      const tasks = await this.ctx.agentTeams.listTasks(root)
      return Array.isArray(tasks) ? tasks : []
    } catch (error) {
      this.log('warn', `读取团队任务板失败：${formatError(error)}`)
      return null
    }
  }

  async createTeamTasks(root, allItems, itemsToCreate, signal) {
    if (itemsToCreate.length === 0) return []
    await this.ensureTeam(root, signal)
    const idMap = new Map()
    for (const item of allItems) {
      if (item.teamTaskId) idMap.set(item.id, item.teamTaskId)
    }
    const created = []
    const wanted = new Set(itemsToCreate)
    const ordered = topoOrder(allItems).filter((item) => wanted.has(item))
    try {
      for (const item of ordered) {
        const blockedBy = item.dependsOn.map((dep) => idMap.get(dep)).filter(Boolean)
        const request = {
          subject: `[${item.id}] ${item.title}`.slice(0, 200),
          description: `开发任务模块 ${item.id}：${item.title}\n${item.description || ''}\n负责范围（writeScopes）：${item.writeScopes.join(', ')}\n要求：在任务板上认领本任务（claim），按范围完成实现、运行测试，验证通过后将该团队任务标记为 completed（complete）。`,
          writeScopes: item.writeScopes,
        }
        if (blockedBy.length) request.blockedBy = blockedBy
        const view = await this.ctx.agentTeams.createTask(root, request, signal)
        if (!view || !view.id) throw new WorkflowError('Team 创建任务未返回任务 id')
        item.teamTaskId = view.id
        idMap.set(item.id, view.id)
        created.push(view)
      }
      return created
    } catch (error) {
      for (const view of created.reverse()) {
        try {
          await this.ctx.agentTeams.updateTask(root, {
            taskId: view.id,
            expectedRevision: view.revision,
            action: 'delete',
          })
        } catch {
          // best-effort rollback
        }
      }
      throw new WorkflowError(`创建团队任务失败：${formatError(error)}`)
    }
  }

  syncTodo(root, flow) {
    const todos = flow.items.map((item) => ({
      content: `${item.id} · ${item.title}`,
      status: item.status,
    }))
    try {
      root.session.append('todo/write', { todos })
    } catch (error) {
      throw new WorkflowError(`同步任务栏失败：${formatError(error)}`)
    }
  }

  /**
   * 运行独立评估子agent：按项目复杂度给出自适应阈值、拆分/合并后的最终工作包。
   * 评估失败、超时或结果校验失败一律抛出 WorkflowError（fail-closed：调用方此时尚未建 Team 任务/写 state）。
   */
  async evaluatePlan(root, flow, sourceItems, signal) {
    const subagents = this.ctx.subagents
    const capability = describeProviderCapability(subagents)
    if (!capability.ok) {
      throw new WorkflowError(`${capability.message}，无法启动独立任务评估子agent（原因：${capability.kind}）`)
    }
    const provider = capability.provider
    const cwd = workspaceCwd(root)
    let promptText
    try {
      promptText = buildEvaluationPrompt({
        goal: flow.goal,
        description: flow.description,
        items: sourceItems,
        maxItems: this.config.maxItems,
        cwd,
      })
    } catch (error) {
      if (error instanceof WorkflowError) throw error
      throw new WorkflowError(`构建任务评估提示词失败：${formatError(error)}`)
    }
    const timeoutMs = this.config.evalTimeoutMs
    const combo = createSignalWithTimeout(signal, timeoutMs)
    this.evalSequence += 1
    const name = `dev-eval-${Date.now().toString(36)}-${this.evalSequence}`.slice(0, 32)
    let activation
    try {
      try {
        const activationSpec = {
          provider: 'spawn',
          label: '任务评估',
          name,
          parent: root,
          prompt: [{ type: 'text', text: promptText }],
          outputSchema: EVALUATION_SCHEMA,
          delivery: 'caller',
          signal: combo.signal,
        }
        if (
          provider.capabilities
          && provider.capabilities.agentPreset === true
          && typeof this.config.evaluateAgentPreset === 'string'
          && this.config.evaluateAgentPreset.trim().length > 0
        ) {
          activationSpec.agentPreset = this.config.evaluateAgentPreset
        }
        activation = await subagents.startActivation(activationSpec)
      } catch (error) {
        if (combo.didTimeout()) {
          throw new WorkflowError(`任务评估超时（${timeoutMs}ms），无法启动独立任务评估子agent：${formatError(error)}`)
        }
        throw new WorkflowError(`无法启动独立任务评估子agent：${formatError(error)}`)
      }
      let result
      try {
        result = await raceWithSignal(activation.result, combo.signal, '任务评估被取消')
      } catch (error) {
        if (combo.didTimeout()) {
          throw new WorkflowError(`任务评估超时（${timeoutMs}ms）：${formatError(error)}`)
        }
        throw new WorkflowError(`独立任务评估子agent执行失败：${formatError(error)}`)
      }
      try {
        return normalizeEvaluationResult(result, sourceItems, this.config.maxItems)
      } catch (error) {
        const evalStatus = result?.status || (this.readLastEnded()?.status) || classifyStopReason({ stopReason: result?.stopReason }, {})
        const evalTag = `结束状态：${statusLabel(evalStatus)}（${evalStatus}）`
        if (error instanceof WorkflowError) {
          if (String(error.message).includes('结束状态')) throw error
          throw new WorkflowError(`${error.message}；${evalTag}`)
        }
        throw new WorkflowError(`评估结果校验失败（${evalTag}）：${formatError(error)}`)
      }
    } finally {
      combo.dispose()
      if (activation && typeof activation.dispose === 'function') {
        try {
          await activation.dispose()
        } catch (error) {
          this.log('warn', `释放任务评估子agent失败：${formatError(error)}`)
        }
      }
    }
  }

  async createPlan(agent, args, signal) {
    const root = this.requireRoot(agent)
    const cwd = workspaceCwd(root)
    if (isCDriveLocation(cwd)) {
      throw new WorkflowError(`[开发红线] 当前工作区在 C 盘（${cwd}），禁止在 C 盘进行任何开发。请把项目放在非 C 盘目录后再开始开发流程。`)
    }
    const existing = this.store.load(root.id)
    if (existing?.flow && (existing.flow.status === 'active' || existing.flow.status === 'reviewing')) {
      throw new WorkflowError(`已存在进行中的开发流程「${existing.flow.goal}」；请用 dev_update 更新进度，或用 dev_status 查看状态。不要在开发流程中直接改代码。`)
    }
    const flow = normalizePlanFlow(args, this.config.maxItems)
    if (flow.channel === 'quick') {
      const thresholds = { quickMaxFiles: this.config.quickMaxFiles, quickMaxMinutes: this.config.quickMaxMinutes }
      const eligibility = evaluateQuickEligibility(flow, thresholds)
      flow.eligibility = {
        allowed: eligibility.allowed,
        reasons: eligibility.reasons,
        thresholds: eligibility.thresholds,
        estimatedFiles: eligibility.estimatedFiles,
        estimatedMinutes: eligibility.estimatedMinutes,
      }
      if (!eligibility.allowed) {
        const reasonText = eligibility.reasons.map((reason, index) => `${index + 1}. ${reason}`).join('；')
        throw new WorkflowError(`quick 通道准入未通过，已拒绝创建流程（未写入状态、未开启 Team、未创建团队任务）。不满足的原因：${reasonText}。请按完整流程改用 channel="full"（或省略 channel），或把任务缩减到满足 quick 阈值后重试。`)
      }
      // quick 通道：跳过独立评估子agent与 Team 创建，直接保存并同步任务栏。
      flow.subagentRuns = []
      flow.evaluation = null
      flow.metrics = null
      const state = this.store.ensure(root.id)
      state.rootId = root.id
      state.flow = flow
      this.store.save(root.id, state)
      this.syncTodo(root, flow)
      return formatPlanCreated(flow)
    }
    const sourceItems = flow.items.map((item) => ({
      id: item.id,
      title: item.title,
      module: item.module,
      description: item.description,
      writeScopes: [...item.writeScopes],
      dependsOn: [...item.dependsOn],
    }))
    // 独立评估子agent：失败时直接抛错，不创建 Team 任务、不写 state、不写 todo（fail-closed）
    let evaluation
    try {
      evaluation = await this.evaluatePlan(root, flow, sourceItems, signal)
    } catch (error) {
      const message = formatError(error)
      const diagnostic = classifyProviderError(message)
      throw new WorkflowError(`${message}。评估失败未写入任何状态（fail-closed）；${providerHint(diagnostic)}`)
    }
    let finalItems
    try {
      finalItems = evaluationToFlowItems(evaluation)
      validateGraph(finalItems)
    } catch (error) {
      if (error instanceof WorkflowError) throw new WorkflowError(`评估结果转换为工作包失败：${error.message}`)
      throw new WorkflowError(`评估结果转换为工作包失败：${formatError(error)}`)
    }
    flow.items = finalItems
    flow.requiresScreenshots = flow.ui || finalItems.some((item) => item.writeScopes.some(isFrontendScope))
    flow.evaluation = {
      projectComplexity: evaluation.projectComplexity,
      thresholdReason: evaluation.thresholdReason,
      thresholds: evaluation.thresholds,
      modules: evaluation.modules,
      planBalance: evaluation.planBalance && typeof evaluation.planBalance === 'object' ? evaluation.planBalance : null,
    }
    try {
      flow.metrics = {
        predicted: createPredictedMetrics(flow.items),
        actual: null,
        actualFrozen: false,
        updatedAt: Date.now(),
      }
    } catch (error) {
      throw new WorkflowError(`计算预估空转指标失败：${formatError(error)}`)
    }
    flow.subagentRuns = []
    if (this.config.team) {
      await this.ensureTeam(root, signal)
      await this.createTeamTasks(root, flow.items, flow.items, signal)
    }
    const state = this.store.ensure(root.id)
    state.rootId = root.id
    state.flow = flow
    this.store.save(root.id, state)
    this.syncTodo(root, flow)
    return formatPlanCreated(flow)
  }

  async assertTeamDone(root, item) {
    if (!item.teamTaskId) {
      throw new WorkflowError(`模块 ${item.id} 缺少团队任务（teamTaskId 为空）；请让子agent在 Team 任务板完成对应任务`)
    }
    let view
    try {
      view = await this.ctx.agentTeams.getTask(root, item.teamTaskId)
    } catch (error) {
      throw new WorkflowError(`读取团队任务 ${item.teamTaskId} 失败：${formatError(error)}`)
    }
    if (!view) throw new WorkflowError(`模块 ${item.id} 的团队任务 ${item.teamTaskId} 不存在`)
    if (view.status !== 'completed') {
      throw new WorkflowError(`模块 ${item.id} 尚未在 Team 任务板上完成（任务 ${item.teamTaskId} 状态=${view.status}）。请让子agent完成并标记该团队任务 completed 后，再调用 dev_update 将模块标记 completed`)
    }
    if (!view.ownerId || String(view.ownerId) === String(root.id)) {
      throw new WorkflowError(`模块 ${item.id} 的团队任务 ${item.teamTaskId} 必须由子agent（非 lead）认领并完成，当前 owner 是 ${view.ownerId ? 'lead/主agent' : '未认领'}`)
    }
  }

  /**
   * 动态增项后尝试重算预估空转；所有 items 都有合法 estimatedMinutes 且依赖有效才更新，
   * 否则保留原 predicted（旧流程或缺少工时字段时不报错、不破坏流程）。
   */
  refreshPredictedMetrics(flow) {
    if (!Array.isArray(flow.items) || flow.items.length === 0) return
    if (flow.metrics && typeof flow.metrics === 'object') {
      try {
        flow.metrics.predicted = createPredictedMetrics(flow.items)
        flow.metrics.updatedAt = Date.now()
      } catch {
        // 保留原预估指标
      }
      return
    }
    try {
      const predicted = createPredictedMetrics(flow.items)
      flow.metrics = { predicted, actual: null, actualFrozen: false, updatedAt: Date.now() }
    } catch {
      // 旧流程或缺少 estimatedMinutes：保持无 metrics
    }
  }

  /**
   * 最后一项完成时冻结实测空转：基于已观察到的执行子agent runs 计算，缺失/非法数据原样体现为 complete:false。
   * 冻结后不再重算（除非 metrics 不存在，首次补建）。
   */
  freezeActualMetrics(flow) {
    if (!flow.metrics || typeof flow.metrics !== 'object') {
      let predicted = null
      try {
        predicted = createPredictedMetrics(flow.items)
      } catch {
        predicted = null
      }
      flow.metrics = { predicted, actual: null, actualFrozen: false, updatedAt: Date.now() }
    }
    if (flow.metrics.actualFrozen === true) return
    const runs = Array.isArray(flow.subagentRuns) ? flow.subagentRuns : []
    let actual
    try {
      actual = createActualMetrics(runs.map((run) => ({
        runId: run.runId,
        agentId: run.agentId,
        startedAt: run.startedAt,
        endedAt: run.endedAt,
        complete: run.complete,
      })))
    } catch (error) {
      actual = {
        kind: 'actual',
        idleRatio: null,
        reasonableRatio: null,
        agentCount: 0,
        runCount: runs.length,
        makespanMs: null,
        busyMs: null,
        totalWindowMs: null,
        complete: false,
        missingCount: runs.length,
        invalidCount: 0,
        reason: `实测数据无法解析：${formatError(error)}`,
      }
    }
    flow.metrics.actual = actual
    flow.metrics.actualFrozen = true
    flow.metrics.updatedAt = Date.now()
  }

  async updatePlan(agent, args, signal) {
    const root = this.requireRoot(agent)
    const cwd = workspaceCwd(root)
    const state = this.store.load(root.id)
    const flow = state?.flow
    if (!state || !flow) throw new WorkflowError('当前没有开发流程；请先调用 dev_plan')
    if (flow.status === 'reviewing') throw new WorkflowError('独立测试审核正在进行中，请等待审核结果，不要修改任务状态')
    if (flow.status !== 'active') {
      throw new WorkflowError(`当前开发流程已结束（状态=${flow.status}）；如需继续开发或开始新的开发任务，请调用 dev_plan 创建新流程`)
    }
    if (!args || typeof args !== 'object') throw new WorkflowError('dev_update 参数必须是对象')
    const draft = structuredClone(flow)
    normalizeFlowShape(draft)
    const quick = draft.channel === 'quick'
    let changed = false
    if (args.items !== undefined) {
      if (!Array.isArray(args.items)) throw new WorkflowError('items 必须是数组')
      for (const [index, patch] of args.items.entries()) {
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
          throw new WorkflowError(`items[${index}] 必须是对象`)
        }
        const id = normalizeId(patch.id)
        const item = draft.items.find((entry) => entry.id === id)
        if (!item) throw new WorkflowError(`找不到任务模块：${id}`)
        let itemChanged = false
        if (patch.status !== undefined) {
          if (!['pending', 'in_progress', 'completed'].includes(patch.status)) {
            throw new WorkflowError(`items[${index}].status 必须是 pending、in_progress 或 completed`)
          }
          if (item.status !== patch.status) {
            item.status = patch.status
            itemChanged = true
          }
        }
        if (patch.tests !== undefined) {
          const tests = normalizeTests(patch.tests, `items[${index}].tests`, cwd)
          if (JSON.stringify(tests) !== JSON.stringify(item.tests)) {
            item.tests = tests
            itemChanged = true
          }
        }
        if (patch.notes !== undefined) {
          if (typeof patch.notes !== 'string') throw new WorkflowError(`items[${index}].notes 必须是字符串`)
          const notes = truncateText(patch.notes.trim(), NOTES_MAX)
          if (notes !== item.notes) {
            item.notes = notes
            itemChanged = true
          }
        }
        if (itemChanged) changed = true
      }
    }
    const newItems = []
    if (args.newItems !== undefined) {
      if (!Array.isArray(args.newItems)) throw new WorkflowError('newItems 必须是数组')
      if (quick && args.newItems.length > 0) {
        throw new WorkflowError('quick 通道不允许追加新工作包（quick 要求恰好 1 个工作包）；如需新增工作包，请用 channel="full" 新建流程')
      }
      if (draft.items.length + args.newItems.length > this.config.maxItems) {
        throw new WorkflowError(`任务模块总数最多 ${this.config.maxItems} 个`)
      }
      for (const [index, raw] of args.newItems.entries()) {
        const item = normalizePlanItem(raw, `newItems[${index}]`)
        if (draft.items.some((entry) => entry.id === item.id)) {
          throw new WorkflowError(`任务 id 已存在：${item.id}`)
        }
        draft.items.push(item)
        newItems.push(item)
        changed = true
      }
      if (newItems.length) validateGraph(draft.items)
    }
    if (args.screenshots !== undefined) {
      if (!Array.isArray(args.screenshots)) throw new WorkflowError('screenshots 必须是路径数组')
      if (args.screenshots.length > 20) throw new WorkflowError('screenshots 一次最多 20 张')
      for (const raw of args.screenshots) {
        const resolved = resolveScreenshotPath(cwd, raw)
        // 路径当前不存在：视为清理已删除截图的残留路径，不抛错；只从列表中移除，不在列表则忽略。
        if (!fs.existsSync(resolved)) {
          const index = draft.screenshots.indexOf(resolved)
          if (index !== -1) {
            draft.screenshots.splice(index, 1)
            changed = true
          }
          continue
        }
        const valid = validateScreenshot(cwd, raw)
        if (!draft.screenshots.includes(valid)) {
          draft.screenshots.push(valid)
          changed = true
        }
      }
    }
    if (args.summary !== undefined) {
      if (typeof args.summary !== 'string') throw new WorkflowError('summary 必须是字符串')
      const summary = truncateText(args.summary.trim(), FLOW_SUMMARY_MAX)
      if (summary !== draft.summary) {
        draft.summary = summary
        changed = true
      }
    }
    if (!changed) throw new WorkflowError('没有可应用的变更：请提供与当前状态不同的 status/tests/notes/screenshots/summary，或提供 newItems')
    for (const item of draft.items) {
      if (item.status !== 'completed') continue
      if (!item.tests.length) {
        throw new WorkflowError(`模块 ${item.id} 标记 completed 前必须提供至少一条测试记录（items[].tests），且全部 result=pass`)
      }
      if (item.tests.some((test) => test.result !== 'pass')) {
        throw new WorkflowError(`模块 ${item.id} 存在未通过的测试；修复并重新验证通过后才能标记 completed`)
      }
      if (this.config.team && !quick) await this.assertTeamDone(root, item)
    }
    if (newItems.length && !quick) await this.createTeamTasks(root, draft.items, newItems, signal)
    if (newItems.length) this.refreshPredictedMetrics(draft)
    const allCompleted = draft.items.length > 0 && draft.items.every((item) => item.status === 'completed')
    if (allCompleted) this.freezeActualMetrics(draft)
    draft.revision = flow.revision + 1
    draft.updatedAt = new Date().toISOString()
    state.flow = draft
    this.store.save(root.id, state)
    this.syncTodo(root, draft)
    return formatPlanUpdated(draft)
  }

  async status(agent) {
    const root = this.requireRoot(agent)
    const state = this.store.load(root.id)
    const flow = state?.flow
    if (!flow) return '当前没有开发流程。开发任务请先调用 dev_plan；纯问答不需要。'
    normalizeFlowShape(flow)
    const teamEnabled = this.teamEnabled(root)
    const tasks = await this.getTeamTasks(root)
    const lines = []
    lines.push(`开发流程：${flow.goal}`)
    if (flow.description) lines.push(`说明：${flow.description}`)
    const channel = flow.channel === 'quick' ? 'quick' : 'full'
    lines.push(`通道：${channel}${channel === 'quick' ? '（轻量通道，未开启 Team、不触发独立审核）' : '（完整通道）'}`)
    if (channel === 'quick' && flow.eligibility) {
      const eligibility = flow.eligibility
      lines.push(`quick 准入：${eligibility.allowed ? '通过' : '未通过'}；阈值 quickMaxFiles=${eligibility.thresholds?.quickMaxFiles}、quickMaxMinutes=${eligibility.thresholds?.quickMaxMinutes}；估算文件数=${eligibility.estimatedFiles}、estimatedMinutes=${eligibility.estimatedMinutes ?? '未提供'}`)
      if (Array.isArray(eligibility.reasons) && eligibility.reasons.length) {
        for (const reason of eligibility.reasons) lines.push(`- 未通过原因：${reason}`)
      }
    }
    lines.push(`状态：${flow.status}；审核轮次：${flow.round}/${this.config.maxReviewRounds}；revision：${flow.revision}`)
    lines.push(`需要截图：${flow.requiresScreenshots ? '是' : '否'}；已提供截图：${flow.screenshots.length}`)
    if (flow.screenshots.length) {
      for (const shot of flow.screenshots) lines.push(`- 截图：${shot}`)
    }
    const completed = flow.items.filter((item) => item.status === 'completed').length
    lines.push(`进度：${completed}/${flow.items.length}`)
    for (const item of flow.items) {
      lines.push(`- [${item.status}] ${item.id} ${item.title}${item.module ? `（${item.module}）` : ''}；依赖=${item.dependsOn.join(',') || '无'}；范围=${item.writeScopes.join(', ')}；teamTask=${item.teamTaskId || '无'}；测试=${formatTests(item)}${item.notes ? `；备注=${item.notes}` : ''}`)
    }
    lines.push('任务评估：')
    if (channel === 'quick') {
      lines.push('- quick 通道跳过独立评估子agent（不拆分/合并工作包）')
    } else if (flow.evaluation && typeof flow.evaluation === 'object') {
      const evaluation = flow.evaluation
      const changes = describeEvaluationChanges(evaluation, flow.items)
      lines.push(`- 原模块 ${changes.moduleCount} 个 → 最终工作包 ${changes.packageCount} 个；项目复杂度 ${evaluation.projectComplexity}/5`)
      if (evaluation.thresholdReason) lines.push(`- 阈值理由：${evaluation.thresholdReason}`)
      if (evaluation.thresholds) lines.push(`- 阈值：${formatThresholdSummary(evaluation.thresholds)}`)
      for (const line of changes.splitLines) lines.push(`- 拆分：${line}`)
      for (const line of changes.mergeLines) lines.push(`- 合并：${line}`)
      if (!changes.splitLines.length && !changes.mergeLines.length) {
        lines.push('- 拆分/合并：未拆分或合并，原模块各自保留为工作包')
      }
      for (const item of flow.items) {
        if (typeof item.estimatedMinutes !== 'number' && typeof item.complexity !== 'number') continue
        const action = item.recommendation === 'split' ? '拆分' : item.recommendation === 'merge' ? '合并' : item.recommendation === 'keep' ? '保留' : '未标注'
        const originalPart = formatOriginalIdsPart(item)
        const reasonPart = item.reason ? `；理由：${item.reason}` : ''
        const depsPart = `；依赖=${item.dependsOn.join(',') || '无'}`
        lines.push(`  - ${item.id}：预计 ${item.estimatedMinutes ?? '未知'} 分钟，复杂度 ${item.complexity ?? '未知'}/5，动作=${action}${originalPart}${reasonPart}${depsPart}`)
      }
      const balanceLine = formatPlanBalance(evaluation, flow.metrics)
      if (balanceLine) lines.push(`- ${balanceLine}`)
    } else {
      lines.push('- 暂无评估数据（旧流程）或评估子agent未运行/失败；用 dev_plan 重新创建流程可重试评估')
    }
    lines.push('任务合理率与空转比例：')
    if (flow.metrics && typeof flow.metrics === 'object') {
      lines.push(`- ${formatPredictedMetrics(flow.metrics.predicted)}`)
      const actualSuffix = flow.metrics.actualFrozen === true && flow.metrics.actual
        ? '（仅统计观察到的执行子agent；评估与审核子agent不计入）'
        : ''
      lines.push(`- ${formatActualMetrics(flow)}${actualSuffix}`)
    } else {
      lines.push('- 预估任务合理率：不可用（空转比例：不可用）；暂无空转指标（旧流程）')
      lines.push('- 实测任务合理率：不可用（空转比例：不可用）；实测空转：暂无空转指标（旧流程）')
    }
    if (flow.summary) lines.push(`完成说明：${flow.summary}`)
    lines.push(`Team 模式：${teamEnabled ? '已开启' : '未开启'}；团队任务板：`)
    if (tasks === null) {
      lines.push('- 读取失败或服务不可用')
    } else if (tasks.length === 0) {
      lines.push('- （空）')
    } else {
      for (const task of tasks) {
        if (task.status === 'deleted') continue
        lines.push(`- ${task.id} [${task.status}] ${task.subject}；owner=${task.ownerName || task.ownerId || '未认领'}；blockedBy=${(task.blockedBy || []).join(',') || '无'}`)
      }
    }
    if (flow.review && !(channel === 'quick' && flow.review.quick === true)) {
      lines.push(`最近审核（第 ${flow.review.round} 轮，revision ${flow.review.revision}）：${flow.review.verdict === 'pass' ? '通过' : '未通过'}`)
      if (flow.review.failureTag === 'review-execution-error') {
        lines.push(`- 审核执行失败（failureTag=review-execution-error）：${flow.review.reason || flow.review.summary}`)
        const failureStatus = flow.review.status || flow.review.statusLabel
          ? `${flow.review.statusLabel || statusLabel(flow.review.status)}（${flow.review.status || 'unknown'}）`
          : '未知'
        lines.push(`- 结束状态：${failureStatus}；注意：执行失败时该状态可能来自 token-guard 的 env 判定，不代表审核意见`)
      } else {
        const reviewStatus = flow.review.status || flow.review.statusLabel
          ? `${flow.review.statusLabel || statusLabel(flow.review.status)}（${flow.review.status || 'unknown'}）`
          : '未知'
        lines.push(`- 结束状态：${reviewStatus}`)
      }
      lines.push(`- 上次审核用量：${formatReviewUsage(flow.review.usage)}`)
      lines.push(formatBlockingIssues(flow.review))
    } else if (channel === 'quick' && flow.review && flow.review.quick === true) {
      lines.push('最近审核：无（quick 通道不触发独立审核，完成即通过）')
    } else {
      lines.push('最近审核：无')
    }
    lines.push('已知问题与轮次记忆：')
    const knownIssues = flow.knownIssues || []
    if (knownIssues.length === 0) {
      lines.push('- 已知问题：无')
    } else {
      lines.push(`- 已知问题：${knownIssues.length} 条（未解决 ${knownIssues.filter((issue) => issue.status !== 'fixed').length} 条）`)
      for (const issue of knownIssues) {
        lines.push(`  - [${issue.status}] ${issue.id} ${issue.title}${issue.round ? `（第 ${issue.round} 轮）` : ''}`)
      }
    }
    const reviewMemory = flow.reviewMemory || { rounds: [], unresolved: [] }
    if (reviewMemory.rounds.length === 0) {
      lines.push('- 审核轮次记忆：无')
    } else {
      lines.push(`- 审核轮次记忆：${reviewMemory.rounds.length} 轮；未解决 ${reviewMemory.unresolved.length} 项${reviewMemory.unresolved.length ? `（${reviewMemory.unresolved.join(', ')}）` : ''}`)
      for (const entry of reviewMemory.rounds) {
        lines.push(`  - 第 ${entry.round} 轮（revision ${entry.revision}）：${entry.verdict === 'pass' ? '通过' : '未通过'}，阻断 ${entry.blockingIssues.length} 项`)
      }
    }
    if (flow.subagentRuns && Array.isArray(flow.subagentRuns)) {
      const endedRuns = flow.subagentRuns.filter((run) => run && typeof run.status === 'string' && run.status)
      if (endedRuns.length) {
        const lastRun = endedRuns[endedRuns.length - 1]
        lines.push(`最近结束：${lastRun.statusLabel || statusLabel(lastRun.status)}（${lastRun.status}）`)
      }
    }
    const stale = this.detectStaleCode()
    if (stale) {
      lines.push(`- 代码新鲜度：${stale}`)
    }
    lines.push('子agent累计 token 用量：')
    const totals = this.readTokenTotals()
    if (!totals) {
      lines.push('- 暂无（token 守护未启用）')
    } else {
      const last = totals.last && typeof totals.last === 'object' ? totals.last : null
      const lastStatus = last && typeof last.status === 'string' && last.status
        ? `，结束状态：${statusLabel(last.status)}（${last.status}）`
        : ''
      const lastText = last
        ? `${last.sessionId ?? '未知'}（${last.tokens ?? 0} tokens，用时 ${formatDuration(last.durationMs)}${lastStatus}）`
        : '暂无'
      lines.push(`- 会话 ${totals.sessions ?? 0} 个（活跃 ${totals.active ?? 0}，已结束 ${totals.completed ?? 0}）；累计 ${totals.tokens ?? 0} tokens；最近会话：${lastText}`)
      const lastEnded = this.readLastEnded()
      if (lastEnded && typeof lastEnded.status === 'string' && lastEnded.status) {
        lines.push(`- 最近结束会话：${lastEnded.sessionId ?? '未知'}，结束状态：${statusLabel(lastEnded.status)}（${lastEnded.status}）`)
      }
    }
    return lines.join('\n')
  }

  steer(root, text) {
    try {
      root.steer(userMessage(text))
    } catch (error) {
      this.log('warn', `无法向主agent注入流程消息：${formatError(error)}`)
    }
  }

  /** 根据观测到的父子链向上回溯到树根 session id（未出现在 parentById 的最顶父节点）。 */
  resolveTreeRoot(sessionId) {
    let current = sessionId
    const visited = new Set()
    while (current && this.parentById.has(current)) {
      if (visited.has(current)) break
      visited.add(current)
      const parent = this.parentById.get(current)
      if (!parent || parent === current) break
      current = parent
    }
    return current
  }

  peekState(sessionId) {
    if (!sessionId) return null
    if (typeof this.store.peek === 'function') return this.store.peek(sessionId)
    return this.store.load(sessionId)
  }

  /**
   * 全局 subagent/start 监听：把执行子agent的 run 归属到根 session 的进行中开发流程。
   * 评估子agent启动时流程尚未保存、审核子agent启动时 actualFrozen 已为 true，均自然不记录。
   */
  onSubagentStart(info) {
    try {
      if (!info || typeof info !== 'object') return
      const childId = typeof info.id === 'string' ? info.id : null
      const parentId = typeof info.parentSessionId === 'string' ? info.parentSessionId : null
      const runId = typeof info.runId === 'string' && info.runId ? info.runId : null
      if (childId && parentId) this.parentById.set(childId, parentId)
      if (!childId || !parentId || !runId) return
      const rootId = this.resolveTreeRoot(parentId)
      if (!rootId) return
      if (this.rootByRunId.has(runId)) return
      const state = this.peekState(rootId)
      const flow = state?.flow
      if (!flow) return
      if (flow.status !== 'active') return
      if (flow.metrics && flow.metrics.actualFrozen === true) return
      if (!Array.isArray(flow.subagentRuns)) flow.subagentRuns = []
      if (flow.subagentRuns.some((run) => run && run.runId === runId)) {
        this.rootByRunId.set(runId, rootId)
        return
      }
      flow.subagentRuns.push({
        runId,
        agentId: childId,
        parentSessionId: parentId,
        startedAt: Date.now(),
        endedAt: null,
        complete: false,
        stopReason: null,
        status: null,
        statusLabel: '',
      })
      this.rootByRunId.set(runId, rootId)
      this.store.save(rootId, state)
    } catch (error) {
      this.log('warn', `记录子agent启动事件失败：${formatError(error)}`)
    }
  }

  /** 全局 subagent/end 监听：补齐对应 run 的结束时间与完成状态；找不到的 end 直接忽略。 */
  onSubagentEnd(info) {
    try {
      if (!info || typeof info !== 'object') return
      const childId = typeof info.id === 'string' ? info.id : null
      const parentId = typeof info.parentSessionId === 'string' ? info.parentSessionId : null
      const runId = typeof info.runId === 'string' && info.runId ? info.runId : null
      if (childId && parentId) this.parentById.set(childId, parentId)
      if (!runId) return
      let rootId = this.rootByRunId.get(runId) || null
      if (!rootId && parentId) rootId = this.resolveTreeRoot(parentId)
      if (!rootId) return
      const state = this.peekState(rootId)
      const flow = state?.flow
      if (!flow) return
      if (flow.metrics && flow.metrics.actualFrozen === true) return
      if (!Array.isArray(flow.subagentRuns)) return
      const run = flow.subagentRuns.find((entry) => entry && entry.runId === runId)
      if (!run || run.endedAt !== null && run.endedAt !== undefined) return
      run.endedAt = Date.now()
      run.complete = info.stopReason === 'completed'
      run.stopReason = typeof info.stopReason === 'string' ? info.stopReason : null
      const resolved = this.resolveRunStatus(info, info)
      run.status = resolved.status
      run.statusLabel = resolved.statusLabel
      this.store.save(rootId, state)
    } catch (error) {
      this.log('warn', `记录子agent结束事件失败：${formatError(error)}`)
    }
  }

  async collectEvidenceIssue(root, flow) {
    const issues = []
    const cwd = workspaceCwd(root)
    for (const item of flow.items) {
      if (!item.tests.length) {
        issues.push(`模块 ${item.id} 缺少测试记录`)
      } else if (item.tests.some((test) => test.result !== 'pass')) {
        issues.push(`模块 ${item.id} 有未通过的测试`)
      }
      if (this.config.team && flow.channel !== 'quick') {
        try {
          const view = await this.ctx.agentTeams.getTask(root, item.teamTaskId)
          if (!view) issues.push(`模块 ${item.id} 的团队任务不存在`)
          else if (view.status !== 'completed') issues.push(`模块 ${item.id} 的团队任务状态为 ${view.status}，尚未由子agent完成`)
          else if (!view.ownerId || String(view.ownerId) === String(root.id)) issues.push(`模块 ${item.id} 的团队任务未由子agent认领完成`)
        } catch (error) {
          issues.push(`模块 ${item.id} 的团队任务读取失败：${formatError(error)}`)
        }
      }
    }
    if (flow.requiresScreenshots) {
      if (!flow.screenshots.length) {
        issues.push('UI 任务缺少至少一张真实截图')
      } else {
        for (const shot of flow.screenshots) {
          try {
            validateScreenshot(cwd, shot)
          } catch (error) {
            issues.push(formatError(error))
          }
        }
      }
    }
    return issues.length ? issues.join('；') : null
  }

  async onTurnStopping(payload) {
    try {
      const agent = payload?.agent
      if (!agent) return
      let root
      try {
        root = this.rootOf(agent)
      } catch {
        return
      }
      if (!root || root.id !== agent.id) return
      if (this.reviews.has(root.id)) return
      const state = this.store.load(root.id)
      const flow = state?.flow
      if (!flow || flow.status !== 'active') return
      if (flow.items.some((item) => item.status !== 'completed')) return
      const evidenceIssue = await this.collectEvidenceIssue(root, flow)
      if (evidenceIssue) {
        if (!flow.evidenceNudged) {
          flow.evidenceNudged = true
          flow.nudgedRevision = flow.revision
          flow.updatedAt = new Date().toISOString()
          this.store.save(root.id, state)
          const nextStep = flow.channel === 'quick'
            ? '然后结束本轮完成 quick 流程'
            : '然后结束本轮触发独立测试审核'
          this.steer(root, `[开发流程] 所有模块已标记完成，但还缺少完成证据：${evidenceIssue}。请用 dev_update 补齐证据（状态仍为 active），${nextStep}。`)
        } else {
          const now = new Date().toISOString()
          flow.status = 'exhausted'
          flow.review = {
            verdict: 'fail',
            summary: `停轮后仍未补齐完成证据：${evidenceIssue}`,
            tests: '',
            screenshots: '',
            blockingIssues: [{ title: '完成证据不足', detail: evidenceIssue }],
            round: flow.round,
            revision: flow.revision,
            at: now,
          }
          flow.reviewForRevision = flow.revision
          flow.updatedAt = now
          this.store.save(root.id, state)
          this.steer(root, `[开发流程] 再次停轮后仍缺少完成证据：${evidenceIssue}。流程已结束（未通过）。请如实向用户汇报未完成的证据项与原因，不要声称已通过。`)
        }
        return
      }
      if (flow.review && flow.reviewForRevision === flow.revision) {
        const previous = flow.review
        const now = new Date().toISOString()
        flow.status = 'exhausted'
          flow.review = {
            ...previous,
            summary: `审核未通过后未修改任务证据（revision ${flow.revision} 未变化），流程终止：${previous.summary}`,
            at: now,
          }
          updateReviewMemory(flow, flow.review, flow.round, flow.revision)
          flow.updatedAt = now
        this.store.save(root.id, state)
        this.steer(root, `[开发流程] 上一轮独立审核未通过，且本轮停轮前任务证据没有变化（revision ${flow.revision}）。流程已终止（未通过）。请停止修改与重试，如实向用户汇报审核阻断问题；若修复需要新工作，请通过 dev_plan 新建流程。`)
        return
      }
      if (flow.channel === 'quick') {
        // quick 通道：全部模块 completed 且测试全 pass 即直接完成，不触发独立审核。
        const now = new Date().toISOString()
        flow.status = 'passed'
        flow.review = flow.review && typeof flow.review === 'object'
          ? flow.review
          : {
            quick: true,
            verdict: 'pass',
            summary: 'quick 通道：全部模块已完成且测试通过，未触发独立审核',
            tests: '',
            screenshots: '',
            blockingIssues: [],
            round: flow.round || 0,
            revision: flow.revision,
            at: now,
          }
        flow.updatedAt = now
        this.store.save(root.id, state)
        this.steer(root, '[开发流程] quick 通道：全部模块已完成且测试通过，流程已直接完成（不触发独立审核）。请向用户汇报完成的模块、测试记录与证据路径。')
        return
      }
      flow.status = 'reviewing'
      flow.round += 1
      flow.nudgedRevision = null
      flow.evidenceNudged = false
      flow.updatedAt = new Date().toISOString()
      this.store.save(root.id, state)
      this.reviews.add(root.id)
      const reviewStartedAt = Date.now()
      const tokensBeforeReview = this.readTokenTotals()?.tokens
      try {
        const teamTasks = this.config.team ? await this.getTeamTasks(root) : []
        const result = await runReview({
          subagents: this.ctx.subagents,
          root,
          flow,
          teamTasks: teamTasks ?? [],
          signal: payload?.signal,
          timeoutMs: this.config.reviewTimeoutMs,
          agentPreset: this.config.reviewAgentPreset,
        })
        const normalized = normalizeReviewResult(result, this.readLastEnded()?.status)
        const now = new Date().toISOString()
        const tokensAfterReview = this.readTokenTotals()?.tokens
        const usage = this.buildReviewUsage(reviewStartedAt, tokensBeforeReview, tokensAfterReview)
        flow.review = { ...normalized, round: flow.round, revision: flow.revision, at: now, usage }
        updateReviewMemory(flow, normalized, flow.round, flow.revision)
        flow.reviewForRevision = flow.revision
        flow.updatedAt = now
        if (normalized.verdict === 'pass') {
          flow.status = 'passed'
          this.store.save(root.id, state)
          this.steer(root, `[开发流程] 第 ${flow.round}/${this.config.maxReviewRounds} 轮独立测试审核通过。${formatBlockingIssues(normalized)}\n请向用户做最终汇报：列出完成的模块、测试结果、截图证据路径和审核结论；不要继续修改代码。`)
        } else if (flow.round >= this.config.maxReviewRounds) {
          flow.status = 'exhausted'
          this.store.save(root.id, state)
          this.steer(root, `[开发流程] 第 ${flow.round}/${this.config.maxReviewRounds} 轮独立测试审核未通过，已达到最多 ${this.config.maxReviewRounds} 轮上限，流程终止。\n${formatBlockingIssues(normalized)}\n请停止修改与重试，如实向用户汇报以上未通过原因与阻断问题，不要把失败说成成功。`)
        } else {
          flow.status = 'active'
          this.store.save(root.id, state)
          this.steer(root, `[开发流程] 第 ${flow.round}/${this.config.maxReviewRounds} 轮独立测试审核未通过。\n${formatBlockingIssues(normalized)}\n请修复以上阻断问题，用 dev_update 更新模块状态、测试记录与必要截图（revision 必须变化），然后结束本轮以触发下一轮独立测试审核。不要要求用户充当 QA。`)
        }
      } catch (error) {
        const now = new Date().toISOString()
        if (payload?.signal?.aborted) {
          flow.status = 'active'
          if (flow.round > 0) flow.round -= 1
          flow.updatedAt = now
          this.store.save(root.id, state)
          return
        }
        const rawReason = formatError(error)
        const diagnostic = classifyProviderError(rawReason)
        const recoveryHint = providerHint(diagnostic)
        const message = `独立测试审核执行失败：${rawReason}；${recoveryHint}`
        const tokensAfterReview = this.readTokenTotals()?.tokens
        const usage = this.buildReviewUsage(reviewStartedAt, tokensBeforeReview, tokensAfterReview)
        const endedStatus = this.readLastEnded()?.status
        const failureStatus = endedStatus || 'error'
        flow.review = {
          verdict: 'fail',
          summary: message,
          tests: '',
          screenshots: '',
          blockingIssues: [{
            title: '独立审核执行失败',
            detail: message,
            failureKind: 'environment',
          }],
          round: flow.round,
          revision: flow.revision,
          at: now,
          usage,
          status: failureStatus,
          statusLabel: statusLabel(failureStatus),
          failureTag: 'review-execution-error',
          reason: rawReason,
        }
        updateReviewMemory(flow, flow.review, flow.round, flow.revision)
        flow.reviewForRevision = flow.revision
        flow.updatedAt = now
        if (flow.round >= this.config.maxReviewRounds) {
          flow.status = 'exhausted'
          this.store.save(root.id, state)
          this.steer(root, `[开发流程] ${message}，已用完 ${this.config.maxReviewRounds} 轮，流程终止。请如实向用户汇报该错误和未完成情况，不要谎报通过。`)
        } else {
          flow.status = 'active'
          this.store.save(root.id, state)
          this.steer(root, `[开发流程] ${message}（第 ${flow.round}/${this.config.maxReviewRounds} 轮）。请检查并修复流程/环境问题后再次结束本轮重试；若无法继续，请如实告知用户。`)
        }
      } finally {
        this.reviews.delete(root.id)
      }
    } catch (error) {
      this.log('warn', `agent/turn-stopping 处理失败：${formatError(error)}`)
    }
  }

  /** 审核耗时与 token 差值（token 守护不可用/读取失败时 tokens 为 undefined，不抛错）。 */
  buildReviewUsage(startedAt, tokensBefore, tokensAfter) {
    const durationMs = Math.max(0, Date.now() - (Number.isFinite(startedAt) ? startedAt : Date.now()))
    let tokens
    if (typeof tokensBefore === 'number' && Number.isFinite(tokensBefore)
      && typeof tokensAfter === 'number' && Number.isFinite(tokensAfter)) {
      tokens = Math.max(0, tokensAfter - tokensBefore)
    }
    return { durationMs, tokens }
  }
}
