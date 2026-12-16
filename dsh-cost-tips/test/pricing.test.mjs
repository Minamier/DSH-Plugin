// pricing.test.mjs — src/pricing.js 单元测试（node:test + node:assert/strict，ESM）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path, { join } from 'node:path'

import {
  DEFAULT_PRICES_FILE,
  DEFAULT_CURRENCY,
  resolvePrice,
  computeCost,
  formatCny,
  createQuote,
  normalizePrices,
  loadPrices,
  loadPricesSync,
} from '../src/pricing.js'

const ENTRY = { input: 2.0, cacheRead: 0.04, cacheWrite: 2.0, output: 8.0 }

function withTempFile(content) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-cost-tips-test-'))
  const file = join(dir, 'prices.json')
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content), 'utf8')
  return { file, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

test('DEFAULT_PRICES_FILE 指向 config/prices.json，币种 CNY', () => {
  assert.equal(path.basename(DEFAULT_PRICES_FILE), 'prices.json')
  assert.equal(path.basename(path.dirname(DEFAULT_PRICES_FILE)), 'config')
  assert.equal(DEFAULT_CURRENCY, 'CNY')
})

test('resolvePrice: 完整键、大小写、通配、default、default:null', () => {
  const prices = {
    currency: 'CNY',
    prices: {
      'codebuddy-native/deepseek-v4.1-flash': ENTRY,
      'CodeBuddy-Native/*': { input: 1, cacheRead: 0.01, cacheWrite: 1, output: 4 },
      '*/deepseek-v4.1-flash': { input: 3, cacheRead: 0.03, cacheWrite: 3, output: 9 },
      '*/*': { input: 5, cacheRead: 0.05, cacheWrite: 5, output: 10 },
      default: { input: 7, cacheRead: 0.07, cacheWrite: 7, output: 14, placeholder: true },
    },
  }
  // 完整键（不区分大小写）
  const exact = resolvePrice(prices, 'CodeBuddy-Native', 'DeepSeek-V4.1-Flash')
  assert.equal(exact.matchedKey, 'codebuddy-native/deepseek-v4.1-flash')
  assert.equal(exact.input, 2)
  assert.deepEqual({ ...exact, matchedKey: undefined }, { ...ENTRY, matchedKey: undefined })
  // 去掉完整键的表，验证通配优先级
  const wildPrices = {
    prices: {
      'codebuddy-native/*': { input: 1, cacheRead: 0.01, cacheWrite: 1, output: 4 },
      '*/deepseek-v4.1-flash': { input: 3, cacheRead: 0.03, cacheWrite: 3, output: 9 },
      '*/*': { input: 5, cacheRead: 0.05, cacheWrite: 5, output: 10 },
      default: { input: 7, cacheRead: 0.07, cacheWrite: 7, output: 14, placeholder: true },
    },
  }
  // provider/* 通配（比 */* 更具体）——注意通配键 provider 部分大小写敏感（globMatch 对无通配符的 pattern 返回 false）
  const providerWild = resolvePrice(wildPrices, 'codebuddy-native', 'other-model')
  assert.equal(providerWild.matchedKey, 'codebuddy-native/*')
  assert.equal(providerWild.input, 1)
  // provider 大小写不同时 provider/* 不命中，落回 */*（已记录为限制）
  const providerWildCase = resolvePrice(wildPrices, 'CodeBuddy-Native', 'other-model')
  assert.equal(providerWildCase.matchedKey, '*/*')
  // */model 通配（provider 不匹配 provider/*，按通配命中）
  const modelWild = resolvePrice(wildPrices, 'other-provider', 'deepseek-v4.1-flash')
  assert.equal(modelWild.matchedKey, '*/deepseek-v4.1-flash')
  assert.equal(modelWild.input, 3)
  // provider/*（priority 2）优先于 */model（priority 3）与 */*（priority 4）
  const bothWild = resolvePrice(wildPrices, 'codebuddy-native', 'deepseek-v4.1-flash')
  assert.equal(bothWild.matchedKey, 'codebuddy-native/*')
  assert.equal(bothWild.input, 1)
  // */* 兜底
  const starStar = resolvePrice(wildPrices, 'unknown-provider', 'unknown-model')
  assert.equal(starStar.matchedKey, '*/*')
  assert.equal(starStar.input, 5)
  // 空 provider/model：跳过通配，直接 default
  const def = resolvePrice(prices, '', '')
  assert.equal(def.matchedKey, 'default')
  assert.equal(def.input, 7)
  assert.equal(def.placeholder, true)
  // default 显式 null → 无价格返回 null
  assert.equal(resolvePrice({ prices: { default: null } }, 'a', 'b'), null)
  // 空表 / 非法表 → null
  assert.equal(resolvePrice({ prices: {} }, 'a', 'b'), null)
  assert.equal(resolvePrice({}, 'a', 'b'), null)
  assert.equal(resolvePrice(null, 'a', 'b'), null)
  // 直接条目对象布局（不含 prices 包装）
  const flat = resolvePrice({ 'a/b': ENTRY }, 'a', 'b')
  assert.equal(flat.input, 2)
  assert.equal(flat.matchedKey, 'a/b')
})

test('resolvePrice: 不完整或非法的条目被跳过，回退到通配/default', () => {
  const prices = {
    prices: {
      'a/b': { input: 1, output: 2 }, // 缺 cacheRead/cacheWrite → 无效
      'a/*': { input: -1, cacheRead: 0, cacheWrite: 0, output: 0 }, // 负价无效
      default: { input: 4, cacheRead: 0.4, cacheWrite: 4, output: 16 },
    },
  }
  const hit = resolvePrice(prices, 'a', 'b')
  assert.equal(hit.matchedKey, 'default')
  assert.equal(hit.input, 4)
})

test('computeCost: 四个桶公式、缺省桶按 0、price=null 返回 null、inputTokens 别名', () => {
  // 1704*2 + 0*2 + 137088*0.04 + 705*8 = 3408 + 5483.52 + 5640 = 14531.52 → /1e6
  const usage = { uncachedInputTokens: 1704, cacheReadTokens: 137088, cacheWriteTokens: 0, outputTokens: 705 }
  const expected = (1704 * 2 + 0 * 2 + 137088 * 0.04 + 705 * 8) / 1_000_000
  const cost = computeCost(usage, ENTRY)
  assert.ok(Math.abs(cost - expected) < 1e-12, `cost ${cost} != ${expected}`)
  // 缺省桶按 0
  assert.equal(computeCost({ uncachedInputTokens: 1_000_000 }, ENTRY), 2)
  // 分桶均按对应单价：cacheWrite 用 cacheWrite 价，cacheRead 用 cacheRead 价
  const price = { input: 10, cacheRead: 1, cacheWrite: 5, output: 20 }
  const perBucket = computeCost({ uncachedInputTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000, outputTokens: 1_000_000 }, price)
  assert.equal(perBucket, 36)
  // 别名 inputTokens 作为 uncachedInputTokens
  assert.equal(computeCost({ inputTokens: 500_000 }, price), 5)
  // 非正数/NaN 桶按 0
  assert.equal(computeCost({ uncachedInputTokens: -5, outputTokens: Number.NaN, cacheReadTokens: 1_000_000 }, price), 1)
  // price=null / undefined → null，绝不返回 0
  assert.equal(computeCost(usage, null), null)
  assert.equal(computeCost(usage, undefined), null)
  assert.equal(computeCost(null, ENTRY), null)
  assert.equal(computeCost(undefined, ENTRY), null)
})

test('formatCny: 4 位小数、<¥0.0001、¥0.0000、null/NaN/负数返回 null', () => {
  assert.equal(formatCny(0.0145), '¥0.0145')
  assert.equal(formatCny(0.01234), '¥0.0123')
  assert.equal(formatCny(0.01236), '¥0.0124')
  assert.equal(formatCny(1.2345), '¥1.2345')
  assert.equal(formatCny(0.0053), '¥0.0053')
  assert.equal(formatCny(0.00001), '<¥0.0001')
  assert.equal(formatCny(0.0000999), '<¥0.0001')
  assert.equal(formatCny(0.0001), '¥0.0001')
  assert.equal(formatCny(0), '¥0.0000')
  assert.equal(formatCny(null), null)
  assert.equal(formatCny(undefined), null)
  assert.equal(formatCny(Number.NaN), null)
  assert.equal(formatCny(Number.POSITIVE_INFINITY), null)
  assert.equal(formatCny(-1), null)
})

test('createQuote: 组合查价与计价，未知价格 text=null', () => {
  const prices = { prices: { 'a/b': ENTRY, default: null } }
  const quote = createQuote(prices)
  const usage = { uncachedInputTokens: 1704, cacheReadTokens: 137088, cacheWriteTokens: 0, outputTokens: 705 }
  const ok = quote('a', 'b', usage)
  assert.equal(ok.price.matchedKey, 'a/b')
  assert.ok(Math.abs(ok.amount - (1704 * 2 + 137088 * 0.04 + 705 * 8) / 1_000_000) < 1e-12)
  assert.equal(ok.text, '¥0.0145')
  const unknown = quote('x', 'y', usage)
  assert.equal(unknown.price, null)
  assert.equal(unknown.amount, null)
  assert.equal(unknown.text, null)
})

test('normalizePrices: 过滤非法条目并报告 invalidKeys，保留 default:null', () => {
  const normalized = normalizePrices({
    currency: 'CNY',
    prices: {
      'a/b': { input: 1, cacheRead: 0.1, cacheWrite: 1, output: 2 },
      'bad/missing': { input: 1, output: 2 },
      'bad/negative': { input: -1, cacheRead: 0, cacheWrite: 0, output: 0 },
      'bad/string': 'not-an-object',
      default: null,
    },
  })
  assert.equal(normalized.ok, true)
  assert.equal(normalized.currency, 'CNY')
  assert.ok('a/b' in normalized.prices)
  assert.equal(normalized.prices.default, null)
  assert.deepEqual(normalized.invalidKeys.sort(), ['bad/missing', 'bad/negative', 'bad/string'])
})

test('loadPrices / loadPricesSync: 读取临时 prices 文件并按表计价', async () => {
  const tmp = withTempFile({ currency: 'CNY', prices: { 'p/m': ENTRY, 'bad/key': { input: 1 } } })
  try {
    const loaded = await loadPrices(tmp.file)
    assert.equal(loaded.ok, true)
    assert.equal(loaded.currency, 'CNY')
    assert.ok(loaded.prices['p/m'])
    assert.deepEqual(loaded.invalidKeys, ['bad/key'])
    // 能直接喂给 resolvePrice 计价
    assert.equal(resolvePrice(loaded, 'p', 'm').input, 2)
    const sync = loadPricesSync(tmp.file)
    assert.equal(sync.prices['p/m'].output, 8)
  } finally {
    tmp.cleanup()
  }
})

test('loadPrices: 非法 JSON / 不存在的文件会抛错', async () => {
  const tmp = withTempFile('{ not json')
  try {
    await assert.rejects(() => loadPrices(tmp.file), /不是合法 JSON/)
  } finally {
    tmp.cleanup()
  }
  await assert.rejects(() => loadPrices(path.join(tmpdir(), 'dsh-cost-tips-missing-' + Date.now() + '.json')))
})

test('坏样本：resolvePrice 遇到非法条目不会伪装成 0，而是回退或 null', () => {
  // 故意构造一个把 input 写成字符串 "abc" 的坏条目；若检查失效会把 NaN 当有效价。
  const prices = { prices: { 'a/b': { input: 'abc', cacheRead: 0, cacheWrite: 0, output: 0 }, default: null } }
  assert.equal(resolvePrice(prices, 'a', 'b'), null)
  // 非法条目 + 有 default 时回退 default
  const withDefault = { prices: { 'a/b': { input: 'abc', cacheRead: 0, cacheWrite: 0, output: 0 }, default: ENTRY } }
  assert.equal(resolvePrice(withDefault, 'a', 'b').matchedKey, 'default')
})

test('真实 config/prices.json 可加载且含 deepseek/deepseek-flash 条目', async () => {
  const loaded = await loadPrices()
  assert.equal(loaded.ok, true)
  assert.equal(loaded.currency, 'CNY')
  assert.ok(loaded.prices['deepseek/deepseek-flash'], '缺少 deepseek/deepseek-flash 条目')
  const q = createQuote(loaded)
  const r = q('codebuddy-native', 'deepseek-v4.1-flash', { uncachedInputTokens: 1704, cacheReadTokens: 137088, outputTokens: 705 })
  assert.equal(r.text, '¥0.0145')
})
