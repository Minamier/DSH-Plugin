/**
 * dsh-cost-tips 计价核心（纯计算，ESM，无第三方依赖）。
 *
 * 口径（来自 trace.md §2/§5）：
 *   cost = uncachedInputTokens × input
 *        + cacheWriteTokens    × cacheWrite
 *        + cacheReadTokens     × cacheRead
 *        + outputTokens        × output
 * 单价表单位是「元 / 百万 tokens」，所以每个桶都要乘以 tokens / 1e6。
 * outputTokens 已经包含 reasoningTokens，不要重复相加；totalTokens 已含 cacheRead/cacheWrite，不要拿它当输入。
 *
 * 价格表查找顺序：
 *   1) 完整键 "provider/model"（不区分大小写）
 *   2) 通配键，按具体度从高到低：精确 provider + 通配 model（provider/*）→
 *      通配 provider + 精确 model（*\/model）→ 全通配（* / *）。
 *   3) 默认回退：价格的 default 项；如果 default 显式为 null，或整张表为空，则返回 null（界面显示「未知」）
 * 找不到任何匹配项时返回 null，调用方必须显示「未知费用」，绝不能假装为 0。
 */

import { readFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/** 默认价格表路径：本插件目录下的 config/prices.json。 */
export const DEFAULT_PRICES_FILE = fileURLToPath(new URL('../config/prices.json', import.meta.url))

/** 单价表默认币种。 */
export const DEFAULT_CURRENCY = 'CNY'

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * 把数字或数字字符串解析成有限的非负数；非法返回 null。
 * @param {unknown} value
 * @returns {number | null}
 */
function toPrice(value) {
  if (value === null || value === undefined || value === '') return null
  const number = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(number) && number >= 0 ? number : null
}

/**
 * 规范化一条价格条目。允许条目自带 default/fallback 字段在解析后仍保留。
 * 四个计费桶必须齐全，缺一个就视为无效条目（返回 null）。
 * @param {Record<string, unknown>} entry
 * @returns {{input:number, cacheRead:number, cacheWrite:number, output:number, source?:string, placeholder?:boolean} | null}
 */
function normalizeEntry(entry) {
  if (!isObject(entry)) return null
  const input = toPrice(entry.input)
  const cacheRead = toPrice(entry.cacheRead)
  const cacheWrite = toPrice(entry.cacheWrite)
  const output = toPrice(entry.output)
  if (input === null || cacheRead === null || cacheWrite === null || output === null) return null
  return {
    input,
    cacheRead,
    cacheWrite,
    output,
    ...(typeof entry.source === 'string' ? { source: entry.source } : {}),
    ...(entry.placeholder === true ? { placeholder: true } : {}),
  }
}

/**
 * 从价格 JSON 对象里取出条目表（兼容 { prices: {...} } 与直接条目对象两种布局）。
 * @param {unknown} raw
 * @returns {Record<string, unknown>}
 */
function entriesOf(raw) {
  if (!isObject(raw)) return {}
  const prices = isObject(raw.prices) ? raw.prices : raw
  return prices
}

/** 找出价格表里的默认回退条目：键名 default（不区分大小写）或 '$default'。 */
function defaultEntryOf(entries) {
  for (const key of Object.keys(entries)) {
    const lower = key.toLowerCase()
    if (lower === 'default' || lower === '$default') return entries[key]
  }
  return undefined
}

/** 通配符匹配：pattern 中只有 * 和 ? 是通配符，其余字符按字面比较。 */
function globMatch(pattern, value) {
  if (!pattern.includes('*') && !pattern.includes('?')) return false
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  try {
    return new RegExp(`^${escaped}$`, 'i').test(value)
  } catch {
    return false
  }
}

/** 按通配键匹配的优先级给键排序：provider 更具体的在前，然后是 model 更具体的。 */
function wildcardPriority(key) {
  const slash = key.indexOf('/')
  const hasProviderWild = slash <= 0 || /[*?]/.test(key.slice(0, slash))
  const modelPart = slash >= 0 ? key.slice(slash + 1) : key
  const hasModelWild = /[*?]/.test(modelPart)
  if (hasProviderWild && hasModelWild) return 4 // */* 最弱
  if (hasProviderWild) return 3 // */model
  return 2 // provider/*
}

/**
 * 在价格表里为 (provider, model) 找价格条目。
 * 找不到返回 null。
 * @param {unknown} prices 价格 JSON 对象（或已加载的 prices 表）
 * @param {string | null | undefined} provider 例如 'codebuddy-native'
 * @param {string | null | undefined} model 例如 'deepseek-v4.1-flash'
 * @returns {{input:number, cacheRead:number, cacheWrite:number, output:number, source?:string, placeholder?:boolean, matchedKey?:string} | null}
 */
export function resolvePrice(prices, provider, model) {
  const entries = entriesOf(prices)
  const rawProvider = typeof provider === 'string' ? provider.trim() : ''
  const rawModel = typeof model === 'string' ? model.trim() : ''
  const full = rawProvider && rawModel ? `${rawProvider}/${rawModel}` : ''
  const fullLower = full.toLowerCase()

  // 1) 完整键（不区分大小写）
  for (const key of Object.keys(entries)) {
    if (key.toLowerCase() === fullLower && fullLower !== '') {
      const entry = normalizeEntry(entries[key])
      if (entry) return { ...entry, matchedKey: key }
      break
    }
  }

  // 2) 通配键
  if (rawProvider && rawModel) {
    const candidates = []
    for (const key of Object.keys(entries)) {
      const lower = key.toLowerCase()
      if (lower === 'default' || lower === '$default') continue
      const slash = key.indexOf('/')
      if (slash <= 0) continue
      const keyProvider = key.slice(0, slash)
      const keyModel = key.slice(slash + 1)
      const providerHit = keyProvider === rawProvider || globMatch(keyProvider, rawProvider)
      const modelHit = keyModel === rawModel || globMatch(keyModel, rawModel)
      if (!providerHit || !modelHit) continue
      // 两边都必须是「精确」或「通配命中」；通配键至少要含一个通配符（上面的 globMatch 只对带通配符的 pattern 为 true）。
      candidates.push({ key, priority: wildcardPriority(key), literalLength: keyProvider.length + keyModel.length })
    }
    candidates.sort((a, b) => a.priority - b.priority || b.literalLength - a.literalLength)
    for (const candidate of candidates) {
      const entry = normalizeEntry(entries[candidate.key])
      if (entry) return { ...entry, matchedKey: candidate.key }
    }
  }

  // 3) 默认回退：default 显式 null 表示「未配置就显示未知」。
  const fallback = defaultEntryOf(entries)
  if (fallback === null) return null
  const entry = normalizeEntry(fallback)
  return entry ? { ...entry, matchedKey: 'default' } : null
}
/**
 * 把 token 用量换算成人民币金额（元）。
 * @param {object} usage 形如 { uncachedInputTokens, cacheReadTokens, cacheWriteTokens, outputTokens }；
 *   缺省桶按 0。也接受 { inputTokens } 作为 uncachedInputTokens 的别名。
 * @param {{input:number, cacheRead:number, cacheWrite:number, output:number} | null | undefined} price
 * @returns {number | null} 元；没有价格（price 为 null/undefined）时返回 null，绝不返回 0 冒充已知费用
 */
export function computeCost(usage, price) {
  if (!price || !isObject(usage)) return null
  const pick = (value) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0)
  const uncachedInput = pick(usage.uncachedInputTokens ?? usage.inputTokens)
  const cacheRead = pick(usage.cacheReadTokens)
  const cacheWrite = pick(usage.cacheWriteTokens)
  const output = pick(usage.outputTokens)
  // 某个桶的单价没给（例如用户只写了 input/output 而漏了 cacheWrite），按 input 兜底，
  // 避免 NaN 或悄悄少算；四个桶齐全时不会触发这里。
  const priceOf = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : price.input)
  const total = uncachedInput * priceOf(price.input)
    + cacheWrite * priceOf(price.cacheWrite)
    + cacheRead * priceOf(price.cacheRead)
    + output * priceOf(price.output)
  return total / 1_000_000
}

/** 把非负金额四舍五入到指定小数位，返回字符串（避免浮点尾差）。 */
function roundFixed(amount, digits) {
  // 用整数缩放避免 0.1+0.2 这类浮点尾差在 toFixed 前后翻车。
  const scale = 10 ** digits
  const rounded = Math.round((amount + Number.EPSILON) * scale) / scale
  return rounded.toFixed(digits)
}

/**
 * 把人民币金额格式化成界面文本。
 * 规则：
 *   - 常规：`¥0.0123`（固定 4 位小数，tabular-nums 友好）
 *   - 金额非常小但非零（0 < amount < 0.0001）：显示 `<¥0.0001`，不直接显示 ¥0.0000
 *   - 恰好为 0：`¥0.0000`
 *   - 传入 null/undefined/NaN：返回 null，调用方显示「未知费用」
 * @param {number | null | undefined} amount 元
 * @returns {string | null}
 */
export function formatCny(amount) {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) return null
  if (amount === 0) return '¥0.0000'
  if (amount < 0.0001) return '<¥0.0001'
  return `¥${roundFixed(amount, 4)}`
}

/**
 * 从一个 prices 响应对象构造计价函数，便于客户端拿到价格表后直接算。
 * @param {unknown} prices
 * @returns {(provider:string, model:string, usage:object) => {amount:number|null, text:string|null, price:object|null}}
 */
export function createQuote(prices) {
  return function quote(provider, model, usage) {
    const price = resolvePrice(prices, provider, model)
    const amount = computeCost(usage, price)
    return { amount, text: formatCny(amount), price }
  }
}

/**
 * 规范化整张价格表：保留原始条目、过滤掉非法值（不改写用户文件）。
 * 供路由和测试共用。
 * @param {unknown} raw
 * @returns {{ok:boolean, currency:string, prices:Record<string, unknown>, invalidKeys:string[]}}
 */
export function normalizePrices(raw) {
  const entries = entriesOf(raw)
  const prices = {}
  const invalidKeys = []
  for (const [key, value] of Object.entries(entries)) {
    if (key.toLowerCase() === 'default' || key.toLowerCase() === '$default') {
      if (value === null) {
        prices[key] = null
        continue
      }
      const entry = normalizeEntry(value)
      if (entry) prices[key] = { ...value, ...entry }
      else invalidKeys.push(key)
      continue
    }
    const entry = normalizeEntry(value)
    if (entry) prices[key] = { ...value, ...entry }
    else invalidKeys.push(key)
  }
  const currency = isObject(raw) && typeof raw.currency === 'string' && raw.currency ? raw.currency : DEFAULT_CURRENCY
  return { ok: true, currency, prices, invalidKeys }
}

/**
 * 读取并规范化价格表文件。读取失败或 JSON 非法时抛出带原始原因的 Error；
 * 调用方（路由）会把它变成 { ok:false, error } 而不是让插件崩掉。
 * @param {string} [file] 价格表路径，默认 config/prices.json
 * @returns {Promise<{ok:boolean, currency:string, prices:Record<string, unknown>, invalidKeys:string[]}>}
 */
export async function loadPrices(file = DEFAULT_PRICES_FILE) {
  const text = await readFile(file, 'utf8')
  let raw
  try {
    raw = JSON.parse(text)
  } catch (error) {
    throw new Error(`价格表不是合法 JSON（${file}）: ${error && error.message ? error.message : error}`)
  }
  return normalizePrices(raw)
}

/**
 * 同步版本，供宿主在启动时打日志或测试用。
 * @param {string} [file]
 */
export function loadPricesSync(file = DEFAULT_PRICES_FILE) {
  return normalizePrices(JSON.parse(readFileSync(file, 'utf8')))
}
