/**
 * 会话提炼：把会话文本交给注入的模型，得到可写入知识库的结构化候选项。
 *
 * 本模块不 import 宿主服务，也不依赖任何其它插件：模型调用通过调用方注入的 `callModel` 完成
 * （签名 `callModel({ provider, model, system, prompt, sessionId, attempt }) → Promise<string|{text}>`）；
 * 未显式传 `model` 时读取 `model-config.js` 的全局「知识库 Agent 模型」配置。
 *
 * 输出约定：`[{ category: 'rules'|'solutions'|'apps', title, body, keywords: string[], subcategory? }]`
 * - 只保留可复用的规则 / 方案 / 应用类知识，忽略业务功能流水账（prompt 里明确要求）；
 * - JSON 解析稳健：剥离 ```json 围栏、提取首个 `[...]` 或 `{...}`、认 `{candidates:[...]}` 等外壳；
 * - 非法项过滤（类别不在三类、缺标题/正文、关键词非字符串等都丢弃并计数），失败自动重试。
 */

import { readFileSync } from 'node:fs'
import { normalizeAgentModel, readAgentModel } from './model-config.js'
import { readSessionEvents, formatTranscript } from './session-reader.js'

/** 允许写入知识库的三个大类。 */
export const CATEGORIES = Object.freeze(['rules', 'solutions', 'apps'])

/** 缺省重试次数（不含首次调用）。 */
export const DEFAULT_MAX_RETRIES = 2
/** 送入模型的会话文本上限。 */
export const DEFAULT_REFINE_MAX_CHARS = 16000
/** 单次最多保留的候选项数量，防止模型失控输出撑爆写入管线。 */
export const MAX_CANDIDATES = 20
/** 标题 / 正文长度上限。 */
export const MAX_TITLE_CHARS = 80
export const MAX_BODY_CHARS = 6000
/** 每项关键词数量上限。 */
export const MAX_KEYWORDS = 12

function loadPanelConfig() {
  try {
    const parsed = JSON.parse(readFileSync(new URL('../panel-config.json', import.meta.url), 'utf8'))
    return {
      homeCategories: Array.isArray(parsed.homeCategories) ? parsed.homeCategories : [...CATEGORIES],
      fixedSubcategories: parsed.fixedSubcategories && typeof parsed.fixedSubcategories === 'object'
        ? parsed.fixedSubcategories
        : {},
    }
  } catch {
    return {
      homeCategories: [...CATEGORIES],
      fixedSubcategories: {
        rules: ['r-agent', 'r-project', 'r-collab'],
        solutions: ['s-tools', 's-method', 's-formula'],
        apps: ['a-guide', 'a-plugin', 'a-api'],
      },
    }
  }
}

const PANEL_CONFIG = loadPanelConfig()

/** 固定子分类：`{ rules: ['r-agent', ...], ... }`（来自 lib/panel-config.json）。 */
export const FIXED_SUBCATEGORIES = PANEL_CONFIG.fixedSubcategories

/** 提炼系统提示词：明确只保留可复用知识，忽略业务功能流水账。 */
export const REFINE_SYSTEM_PROMPT = [
  '你是「中枢苏达」知识库的整理助手。你的任务是从一段开发会话中提炼出**下次还会用到**的可复用知识，供 Agent 的长期记忆使用。',
  '',
  '只保留三类可复用知识，每项归入最合适的一类：',
  '- rules（规则）：约束 Agent 言行的规矩、项目约定、踩过的坑、禁止事项、可复用的检查/验证规范。',
  '- solutions（方案）：奏效的做法、排查思路、工具/插件的用法与技巧、可迁移的方法与公式。',
  '- apps（应用）：已有系统、工具、接口、插件、项目的说明文档，或对现有事物的清晰解释。',
  '',
  '必须忽略：业务功能的需求描述与开发流水账（实现了什么页面/按钮/接口、改了哪些文件、跑了什么命令、一次性的排障过程、寒暄与进度汇报）。不要复述会话，不要把过程当知识。',
  '每条只讲一件事；标题是提炼后的关键短语（不是整句或原始摘录）；正文讲清事实/做法，并尽量以「什么时候该想起它：……」收尾说明适用情境。',
  '若这段会话没有可复用的知识，输出空数组 `[]`。',
  '',
  '只输出一个 JSON 数组，不要解释、不要 Markdown 代码块。数组元素结构：',
  '{"category":"rules|solutions|apps","title":"关键短语","body":"正文（Markdown，可含要点）","keywords":["关键词"],"subcategory":"可选，固定子分类 id"}',
  '固定子分类（按所属大类选择，拿不准可省略 subcategory）：',
  JSON.stringify(FIXED_SUBCATEGORIES, null, 2),
].join('\n')

/** 构造单次提炼的用户 prompt。 */
export function buildRefinePrompt(transcript, options = {}) {
  const text = typeof transcript === 'string' ? transcript.trim() : ''
  const maxChars = Number.isFinite(options.maxChars) && options.maxChars > 0
    ? Math.trunc(options.maxChars)
    : DEFAULT_REFINE_MAX_CHARS
  const clipped = text.length > maxChars ? text.slice(text.length - maxChars) : text
  const intro = text.length > maxChars ? '（以下为会话最近的内容，前文已截断）\n' : ''
  return [
    '请从下面这段会话中提炼可写入知识库的候选项：',
    '',
    intro + clipped,
    '',
    '只返回 JSON 数组。若无值得保留的规则/方案/应用类知识，返回 []。',
  ].join('\n')
}

/**
 * 宽松 JSON 解析：依次尝试原文、```json 围栏内容、整段里的首个平衡 `[...]` / `{...}`。
 * 全失败抛 Error（message 可读）。
 */
export function parseJsonLoose(text) {
  const source = typeof text === 'string' ? text.replace(/^\uFEFF/, '').trim() : ''
  if (!source) throw new Error('模型返回为空，无法解析 JSON')
  const candidates = []
  candidates.push(source)
  // ```json ... ``` 或 ``` ... ``` 围栏（取所有围栏块）
  const fenceRegex = /```(?:json|JSON)?\s*\n?([\s\S]*?)```/g
  for (const match of source.matchAll(fenceRegex)) {
    const inner = match[1].trim()
    if (inner) candidates.push(inner)
  }
  // 首个平衡的数组或对象（扫描时跳过字符串里的括号）
  for (const opener of ['[', '{']) {
    const close = opener === '[' ? ']' : '}'
    let depth = 0
    let start = -1
    let inString = false
    let quote = ''
    let escaped = false
    for (let i = 0; i < source.length; i += 1) {
      const ch = source[i]
      if (inString) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === quote) inString = false
        continue
      }
      if (ch === '"' || ch === "'") { inString = true; quote = ch; continue }
      if (ch === opener) {
        if (depth === 0) start = i
        depth += 1
      } else if (ch === close && depth > 0) {
        depth -= 1
        if (depth === 0 && start >= 0) {
          candidates.push(source.slice(start, i + 1))
          start = -1
        }
      }
    }
  }
  let lastError = null
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate)
    } catch (error) {
      lastError = error
    }
  }
  const preview = source.slice(0, 120).replace(/\s+/g, ' ')
  throw new Error(`无法解析模型输出的 JSON（已尝试原文/代码围栏/括号提取）：${lastError ? lastError.message : '未知错误'}；输出开头：${preview}`)
}

function stringList(value) {
  if (Array.isArray(value)) {
    return value
      .map((item) => (typeof item === 'string' ? item.trim() : ''))
      .filter(Boolean)
  }
  if (typeof value === 'string') {
    return value.split(/[,，、;；\n]+/).map((item) => item.trim()).filter(Boolean)
  }
  return []
}

function cleanText(value, maxLength) {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  return text.length > maxLength ? text.slice(0, maxLength).trim() : text
}

function normalizeCategory(value) {
  if (typeof value !== 'string') return ''
  const raw = value.trim().toLowerCase()
  if (CATEGORIES.includes(raw)) return raw
  // 常见中文/近义写法归一
  const aliases = { rule: 'rules', 规则: 'rules', solution: 'solutions', 方案: 'solutions', app: 'apps', 应用: 'apps' }
  return aliases[raw] || ''
}

function normalizeSubcategory(category, value) {
  if (typeof value !== 'string') return ''
  const raw = value.trim()
  if (!raw) return ''
  const allowed = Array.isArray(FIXED_SUBCATEGORIES[category]) ? FIXED_SUBCATEGORIES[category] : []
  if (allowed.includes(raw)) return raw
  // 模型偶尔把中文名当 subcategory 返回：按 panel-config 固定 id 做一步归一
  const zhToId = {
    'Agent 规范': 'r-agent', '项目规范': 'r-project', '协作规范': 'r-collab',
    '插件与工具': 's-tools', '方法与工作流': 's-method', '公式与模板': 's-formula',
    '使用说明': 'a-guide', '插件文档': 'a-plugin', '项目与 API': 'a-api',
  }
  const mapped = zhToId[raw]
  return mapped && allowed.includes(mapped) ? mapped : ''
}

function unwrapList(parsed) {
  if (Array.isArray(parsed)) return parsed
  if (parsed && typeof parsed === 'object') {
    for (const key of ['candidates', 'items', 'knowledge', 'results', 'list']) {
      if (Array.isArray(parsed[key])) return parsed[key]
    }
    // 单个候选项对象
    if ('category' in parsed || 'title' in parsed) return [parsed]
    return []
  }
  return []
}

/**
 * 过滤/归一化候选项列表。
 * @returns `{ candidates, dropped }`：dropped 是 [{ index, reason }]
 */
export function normalizeCandidates(rawList, options = {}) {
  const limit = Number.isFinite(options.maxCandidates) && options.maxCandidates >= 0
    ? Math.trunc(options.maxCandidates)
    : MAX_CANDIDATES
  const candidates = []
  const dropped = []
  const seen = new Set()
  const list = Array.isArray(rawList) ? rawList : []
  list.forEach((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      dropped.push({ index, reason: '不是对象' })
      return
    }
    const category = normalizeCategory(raw.category)
    if (!category) {
      dropped.push({ index, reason: `category 非法：${String(raw.category ?? '')}` })
      return
    }
    const title = cleanText(raw.title, MAX_TITLE_CHARS)
    if (!title) {
      dropped.push({ index, reason: '缺少 title' })
      return
    }
    const body = cleanText(raw.body, MAX_BODY_CHARS)
    if (!body) {
      dropped.push({ index, reason: '缺少 body' })
      return
    }
    const keywords = [...new Set(stringList(raw.keywords))].slice(0, MAX_KEYWORDS)
    const subcategory = normalizeSubcategory(category, raw.subcategory)
    const dedupeKey = `${category}\u0000${title.toLowerCase()}`
    if (seen.has(dedupeKey)) {
      dropped.push({ index, reason: '与前面的候选项重复（同类同标题）' })
      return
    }
    if (candidates.length >= limit) {
      dropped.push({ index, reason: `超过上限 ${limit} 条` })
      return
    }
    seen.add(dedupeKey)
    const candidate = { category, title, body, keywords }
    if (subcategory) candidate.subcategory = subcategory
    candidates.push(candidate)
  })
  return { candidates, dropped }
}

/**
 * 解析模型输出文本 → 过滤后的候选项。
 * 解析成功但外壳里没有数组/对象时抛错（视为输出不合格，触发重试）。
 * @returns `{ candidates, dropped }`
 */
export function parseRefineOutput(text, options = {}) {
  const parsed = parseJsonLoose(text)
  const list = unwrapList(parsed)
  if (parsed === null || typeof parsed !== 'object') {
    throw new Error('模型输出不是 JSON 数组或候选对象')
  }
  if (!Array.isArray(parsed) && list.length === 0) {
    const keys = Object.keys(parsed)
    throw new Error(`模型输出的 JSON 没有候选项数组（字段：${keys.slice(0, 5).join(', ') || '空对象'}）`)
  }
  if (Array.isArray(parsed) && parsed.length === 0) {
    return { candidates: [], dropped: [] }
  }
  return normalizeCandidates(list, options)
}

/** 把 refineSession 的输入归一成会话文本：字符串 / 消息数组 / readSessionEvents 结果 / 事件数组 / 快照。 */
export function transcriptOf(input, options = {}) {
  if (typeof input === 'string') return input
  if (Array.isArray(input)) {
    // 消息数组（含 role/text/core）或事件数组：统一交给 readSessionEvents / formatTranscript
    if (input.length > 0 && input.every((item) => item && typeof item === 'object' && typeof item.role === 'string' && typeof item.text === 'string')) {
      return formatTranscript(input, { maxChars: options.maxChars })
    }
    return readSessionEvents(input, { maxChars: options.maxChars }).transcript
  }
  if (input && typeof input === 'object') {
    if (typeof input.transcript === 'string') return input.transcript
    if (typeof input.text === 'string' && !input.events && !input.messages) return input.text
    if (Array.isArray(input.messages)) {
      return formatTranscript(input.messages, { maxChars: options.maxChars })
    }
    if (Array.isArray(input.events)) return readSessionEvents(input, { maxChars: options.maxChars }).transcript
    if (input.source && (Array.isArray(input.source.events) || Array.isArray(input.source))) {
      return readSessionEvents(input.source, { maxChars: options.maxChars }).transcript
    }
  }
  return ''
}

function textOfModelResult(result) {
  if (typeof result === 'string') return result
  if (result && typeof result === 'object') {
    if (typeof result.text === 'string') return result.text
    if (typeof result.content === 'string') return result.content
    if (Array.isArray(result.content)) {
      return result.content.filter((b) => b && typeof b.text === 'string').map((b) => b.text).join('')
    }
  }
  if (result === undefined || result === null) return ''
  return String(result)
}

/**
 * 提炼会话内容为知识库候选项。失败自动重试（默认最多重试 2 次 = 共 3 次尝试）。
 *
 * @param input 会话文本 / 消息数组 / readSessionEvents 结果 / 事件数组 / 快照 / `{ transcript }`
 * @param options `{ callModel, model?, root?, maxRetries?=2, maxChars?=16000, maxCandidates?, system?, sessionId?, onRetry? }`
 *   - callModel：必填，`({ provider, model, system, prompt, sessionId, attempt }) → string | { text }`
 *   - model：可省略（读 model-config.js 的全局配置）；可传 `{provider, model}` 或 `'provider:model'`
 *   - root：传透给 readAgentModel 的 knowledgeRoot 覆盖（测试隔离）
 *   - onRetry：`({ attempt, error }) => void`，可选
 * @returns `{ ok, skipped, candidates, dropped, attempts, model, raw }`
 *   - 空会话不调用模型：`{ ok:true, skipped:true, candidates:[], dropped:[], attempts:0, ... }`
 *   - 重试耗尽抛 Error，message 含尝试次数与每次失败原因；error.attempts / error.lastRaw 可查
 */
export async function refineSession(input, options = {}) {
  const callModel = options.callModel
  if (typeof callModel !== 'function') {
    throw new Error('提炼会话需要注入 callModel 函数（({provider, model, system, prompt}) → 文本）')
  }
  const transcript = transcriptOf(input, options).trim()
  let model
  if (options.model !== undefined && options.model !== null && options.model !== '') {
    model = normalizeAgentModel(options.model)
  } else {
    model = await readAgentModel(options.root)
  }
  if (!transcript) {
    return {
      ok: true,
      skipped: true,
      candidates: [],
      dropped: [],
      attempts: 0,
      model,
      raw: '',
    }
  }
  const maxRetries = Number.isFinite(options.maxRetries) && options.maxRetries >= 0
    ? Math.trunc(options.maxRetries)
    : DEFAULT_MAX_RETRIES
  const totalAttempts = maxRetries + 1
  const system = typeof options.system === 'string' && options.system.trim() ? options.system : REFINE_SYSTEM_PROMPT
  const prompt = buildRefinePrompt(transcript, { maxChars: options.maxChars })
  const failures = []
  let lastRaw = ''
  for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
    try {
      const result = await callModel({
        provider: model.provider,
        model: model.model,
        system,
        prompt,
        sessionId: options.sessionId,
        attempt,
      })
      const raw = textOfModelResult(result)
      lastRaw = raw
      const { candidates, dropped } = parseRefineOutput(raw, { maxCandidates: options.maxCandidates })
      // 解析成功但所有条目都被过滤掉（模型确实给了内容却全非法）：视为失败并重试
      if (candidates.length === 0 && dropped.length > 0) {
        throw new Error(`模型返回了 ${dropped.length} 条候选项但全部不合法：${dropped.slice(0, 3).map((item) => item.reason).join('；')}`)
      }
      return {
        ok: true,
        skipped: false,
        candidates,
        dropped,
        attempts: attempt,
        model,
        raw,
      }
    } catch (error) {
      const message = (error && error.message) || String(error)
      failures.push(`第 ${attempt} 次：${message}`)
      if (attempt < totalAttempts && typeof options.onRetry === 'function') {
        try { options.onRetry({ attempt, error }) } catch { /* 回调失败不影响重试 */ }
      }
    }
  }
  const finalError = new Error(
    `会话提炼失败（共尝试 ${totalAttempts} 次）：${failures.join(' | ')}` +
    (model.provider || model.model ? `；模型：${model.provider || '(默认)'}/${model.model || '(默认)'}` : '；未配置知识库 Agent 模型，已按默认模型尝试')
  )
  finalError.attempts = totalAttempts
  finalError.failures = failures
  finalError.lastRaw = lastRaw
  finalError.model = model
  throw finalError
}

/**
 * 解析本次提炼应使用的模型：显式 options.model 优先，否则读全局配置。
 * 供 routes.js 在调 refineSession 前单独读取用。
 */
export async function resolveRefineModel(options = {}) {
  if (options.model !== undefined && options.model !== null && options.model !== '') {
    return normalizeAgentModel(options.model)
  }
  return readAgentModel(options.root)
}

export default {
  CATEGORIES,
  FIXED_SUBCATEGORIES,
  REFINE_SYSTEM_PROMPT,
  DEFAULT_MAX_RETRIES,
  DEFAULT_REFINE_MAX_CHARS,
  MAX_CANDIDATES,
  buildRefinePrompt,
  parseJsonLoose,
  normalizeCandidates,
  parseRefineOutput,
  transcriptOf,
  refineSession,
  resolveRefineModel,
}
