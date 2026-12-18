// 分发前任务评估：评估子agent提示词、结构化输出 schema、强校验与最终 flow items 转换。
// 同时提供纯函数 computePlanBalance，基于规范化后的 packages 计算关键路径、并行宽度与合理率。
// 纯模块：只依赖 ./util.js 与标准库，不访问 ctx、不读写文件、不自动派单。
import {
  WorkflowError,
  requireText,
  normalizeId,
  normalizeScopes,
  isCDrivePath,
  formatError,
} from './util.js'

/** 原模块处理建议（modules[].recommendation）与最终包动作（packages[].recommendation）的可选值 */
export const RECOMMENDATIONS = Object.freeze(['keep', 'split', 'merge'])

/**
 * 阈值语义（均由评估子agent根据项目复杂度自适应给出，不固定为某一组数值）：
 * - splitMinutes：原模块 estimatedMinutes > splitMinutes 时必须拆分；最终包 estimatedMinutes 不得超过 maxPackageMinutes（<= splitMinutes）。
 * - maxPackageMinutes：单个最终包的预计工时上限；最终包 estimatedMinutes <= maxPackageMinutes。
 * - mergeMinutes：允许合并的小模块总工时上限；合并包成员原模块 estimatedMinutes 之和 <= mergeMinutes，且合并包 estimatedMinutes <= mergeMinutes。
 * - complexityMergeAt：原模块 complexity <= complexityMergeAt 才可参与合并（合并包成员工时之外的第二道门槛）。
 * - complexitySplitAt：原模块 complexity >= complexitySplitAt 时必须拆分；最终包 complexity 必须严格小于 complexitySplitAt。
 * 合理性约束：0 < mergeMinutes <= maxPackageMinutes <= splitMinutes；1 <= complexityMergeAt < complexitySplitAt <= 5。
 */
export const THRESHOLD_KEYS = Object.freeze([
  'splitMinutes',
  'mergeMinutes',
  'maxPackageMinutes',
  'complexitySplitAt',
  'complexityMergeAt',
])

/**
 * 评估子agent的 JSON Schema（满足 DSH ObjectJsonSchema 子集）。
 * 不使用 minimum/maximum/minItems 等数字或数组 bounds；范围与覆盖约束由 normalizeEvaluation 强校验。
 */
export const EVALUATION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['projectComplexity', 'thresholdReason', 'thresholds', 'modules', 'packages'],
  properties: {
    projectComplexity: {
      type: 'number',
      description: '项目整体复杂度评分，1-5 的整数（1 最简单，5 最复杂）',
    },
    thresholdReason: {
      type: 'string',
      description: '结合本项目规模、模块大小与依赖情况说明为什么选择这组自适应阈值',
    },
    thresholds: {
      type: 'object',
      additionalProperties: false,
      required: ['splitMinutes', 'mergeMinutes', 'maxPackageMinutes', 'complexitySplitAt', 'complexityMergeAt'],
      properties: {
        splitMinutes: {
          type: 'number',
          description: '拆分阈值：原模块预计工时超过该值必须拆分。须满足 maxPackageMinutes <= splitMinutes',
        },
        mergeMinutes: {
          type: 'number',
          description: '合并阈值：互不冲突的小模块总工时不超过该值时可合并为一个包。须满足 mergeMinutes <= maxPackageMinutes',
        },
        maxPackageMinutes: {
          type: 'number',
          description: '单包工时上限：每个最终包的预计工时不得超过该值。须满足 maxPackageMinutes <= splitMinutes',
        },
        complexitySplitAt: {
          type: 'number',
          description: '拆分复杂度阈值：原模块复杂度 >= 该值必须拆分；最终包复杂度必须小于该值。须满足 complexitySplitAt <= 5',
        },
        complexityMergeAt: {
          type: 'number',
          description: '合并复杂度阈值：只有复杂度 <= 该值的原模块才可参与合并。须满足 1 <= complexityMergeAt < complexitySplitAt',
        },
      },
    },
    modules: {
      type: 'array',
      description: '对每个原模块的评估；每个原模块 id 必须恰好评估一次',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'complexity', 'estimatedMinutes', 'recommendation', 'reason'],
        properties: {
          id: { type: 'string', description: '原模块 id（必须来自原始模块清单）' },
          complexity: { type: 'number', description: '原模块复杂度，1-5 的整数' },
          estimatedMinutes: { type: 'number', description: '原模块预计工时（分钟），必须大于 0' },
          recommendation: {
            type: 'string',
            enum: ['keep', 'split', 'merge'],
            description: '处理建议：keep 单独保留；split 拆成多个包；merge 与其他无冲突小模块合并成一个包',
          },
          reason: { type: 'string', description: '给出该复杂度、工时与建议的理由' },
        },
      },
    },
    packages: {
      type: 'array',
      description: '最终工作包列表（每个包对应一个团队任务、一个 owner）；包 id 唯一且不能与自依赖',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'title', 'module', 'description', 'writeScopes', 'dependsOn', 'originalIds', 'estimatedMinutes', 'complexity', 'recommendation', 'reason'],
        properties: {
          id: { type: 'string', description: '最终包 id（合法任务 id，唯一），dependsOn 引用该 id' },
          title: { type: 'string', description: '最终包标题' },
          module: { type: 'string', description: '所属模块名，可为空字符串' },
          description: { type: 'string', description: '最终包的任务说明，可为空字符串' },
          writeScopes: {
            type: 'array',
            description: '工作区相对路径或 glob；禁止 C 盘路径、绝对路径、~、.. 与空路径段；最终包之间不得重叠',
            items: { type: 'string' },
          },
          dependsOn: {
            type: 'array',
            description: '依赖的最终包 id 列表（只能引用 packages[].id，不能自依赖、不能成环）',
            items: { type: 'string' },
          },
          originalIds: {
            type: 'array',
            description: '该包覆盖的原模块 id 列表（必须存在于原始模块清单；合并包列出全部成员；所有原模块必须被覆盖）',
            items: { type: 'string' },
          },
          estimatedMinutes: { type: 'number', description: '该包预计工时（分钟），大于 0 且 <= maxPackageMinutes；合并包还需 <= mergeMinutes' },
          complexity: { type: 'number', description: '该包复杂度，1-5 的整数且必须小于 complexitySplitAt' },
          recommendation: {
            type: 'string',
            enum: ['keep', 'split', 'merge'],
            description: '该包动作：merge 表示合并了多个原模块；split 表示拆分原模块的一片；keep 表示单独保留一个原模块',
          },
          reason: { type: 'string', description: '拆分/合并/保留的理由与依赖说明' },
        },
      },
    },
  },
}

function describeValue(value) {
  if (value === undefined) return 'undefined'
  if (typeof value === 'string') return `"${value.slice(0, 80)}"`
  if (typeof value === 'number') return String(value)
  try {
    const text = JSON.stringify(value)
    if (typeof text === 'string') return text.slice(0, 120)
  } catch {
    // fall through
  }
  return String(value)
}

function requirePlainObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new WorkflowError(`${label} 必须是对象（当前值：${describeValue(value)}）`)
  }
  return value
}

function requireFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new WorkflowError(`${label} 必须是有限数字（当前值：${describeValue(value)}）`)
  }
  return value
}

function requirePositiveNumber(value, label) {
  const number = requireFiniteNumber(value, label)
  if (number <= 0) throw new WorkflowError(`${label} 必须是大于 0 的数字（当前值：${number}）`)
  return number
}

function requireComplexity(value, label) {
  const number = requireFiniteNumber(value, label)
  if (!Number.isInteger(number) || number < 1 || number > 5) {
    throw new WorkflowError(`${label} 必须是 1-5 的整数（当前值：${describeValue(value)}）`)
  }
  return number
}

function requireEnum(value, allowed, label) {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw new WorkflowError(`${label} 必须是 ${allowed.map((item) => `"${item}"`).join('、')} 之一（当前值：${describeValue(value)}）`)
  }
  return value
}

function optionalTextValue(value, label, max) {
  if (value === undefined || value === null || value === '') return ''
  return requireText(value, label, max)
}

function normalizeEvalId(value, label) {
  try {
    return normalizeId(value)
  } catch (error) {
    if (error instanceof WorkflowError) throw new WorkflowError(`${label} 非法：${error.message}`)
    throw error
  }
}

function assertRelativeScope(raw, label) {
  if (typeof raw !== 'string') {
    throw new WorkflowError(`${label} 必须是字符串路径（当前值：${describeValue(raw)}）`)
  }
  const text = raw.trim().replace(/^["']|["']$/g, '')
  if (text === '') throw new WorkflowError(`${label} 不能为空`)
  if (isCDrivePath(text)) {
    throw new WorkflowError(`[开发红线] ${label} 禁止使用 C 盘路径：${text}；writeScopes 必须是工作区内的相对路径`)
  }
  if (/^[A-Za-z]:/.test(text) || text.startsWith('/') || text.startsWith('\\') || text.startsWith('~')) {
    throw new WorkflowError(`${label} 必须是工作区内的相对路径，禁止绝对路径、网络路径或 ~：${text}`)
  }
}

function normalizeEvalScopes(value, label) {
  if (!Array.isArray(value) || value.length === 0) {
    throw new WorkflowError(`${label} 必须是非空数组，至少写一个模块负责的相对路径或 glob`)
  }
  for (const raw of value) assertRelativeScope(raw, label)
  try {
    return normalizeScopes(value)
  } catch (error) {
    if (error instanceof WorkflowError) throw new WorkflowError(`${label} 非法：${error.message}`)
    throw new WorkflowError(`${label} 非法：${formatError(error)}`)
  }
}

// ---------- 作用域（相对路径 + glob）重叠/包含判断 ----------
// 说明：writeScopes 是相对工作区路径或 glob（支持 *、?、**、简单字符类）。
// 比较时统一转为小写（Windows 工作区大小写不敏感，保守防止冲突）。
// glob 重叠为保守判断（宁可多报冲突也不漏报）；范围包含采用「子范围细化」语义：
// 最终包的 scope 必须落在其 originalIds 原模块的 scope 内；原模块每条 scope 至少被一个衍生包的子 scope 细化覆盖。

function segmentHasWildcard(segment) {
  return /[*?[]/.test(segment)
}

function globSegmentToRegExp(segment) {
  let pattern = '^'
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]
    if (ch === '*') {
      pattern += '[^/]*'
    } else if (ch === '?') {
      pattern += '[^/]'
    } else if (ch === '[') {
      const end = segment.indexOf(']', i + 1)
      if (end > i + 1) {
        let cls = segment.slice(i + 1, end)
        if (cls.startsWith('!') || cls.startsWith('^')) cls = `^${cls.slice(1)}`
        pattern += `[${cls.replace(/\\/g, '\\\\')}]`
        i = end
      } else {
        pattern += '\\['
      }
    } else {
      pattern += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    }
  }
  pattern += '$'
  return new RegExp(pattern, 'i')
}

function segmentMatchesLiteral(pattern, literal) {
  return globSegmentToRegExp(pattern).test(literal)
}

function fixedAffixes(segment) {
  let prefixEnd = 0
  while (prefixEnd < segment.length && !'*?['.includes(segment[prefixEnd])) prefixEnd += 1
  let suffixStart = segment.length
  while (suffixStart > 0 && !'*?]'.includes(segment[suffixStart - 1])) suffixStart -= 1
  return { prefix: segment.slice(0, prefixEnd), suffix: segment.slice(suffixStart) }
}

/** 两个 glob 路径段是否有公共匹配字符串（保守判断） */
function segmentCompatible(a, b) {
  const left = a.toLowerCase()
  const right = b.toLowerCase()
  const leftWild = segmentHasWildcard(left)
  const rightWild = segmentHasWildcard(right)
  if (!leftWild && !rightWild) return left === right
  if (!leftWild) return segmentMatchesLiteral(right, left)
  if (!rightWild) return segmentMatchesLiteral(left, right)
  const leftAffixes = fixedAffixes(left)
  const rightAffixes = fixedAffixes(right)
  if (!(leftAffixes.prefix.startsWith(rightAffixes.prefix) || rightAffixes.prefix.startsWith(leftAffixes.prefix))) return false
  if (!(leftAffixes.suffix.endsWith(rightAffixes.suffix) || rightAffixes.suffix.endsWith(leftAffixes.suffix))) return false
  return true
}

function splitSegments(scope) {
  return scope.toLowerCase().split('/')
}

/** 两个 scope（glob）是否可能匹配到同一个路径 */
function segmentsOverlap(aSegs, bSegs) {
  const memo = new Map()
  const go = (i, j) => {
    const key = `${i},${j}`
    if (memo.has(key)) return memo.get(key)
    let result
    if (i === aSegs.length && j === bSegs.length) {
      result = true
    } else if (i === aSegs.length) {
      result = bSegs.slice(j).every((seg) => seg === '**')
    } else if (j === bSegs.length) {
      result = aSegs.slice(i).every((seg) => seg === '**')
    } else if (aSegs[i] === '**') {
      // ** 匹配 0 段（跳过）或吸收 b 的一段
      result = go(i + 1, j) || go(i, j + 1)
    } else if (bSegs[j] === '**') {
      result = go(i, j + 1) || go(i + 1, j)
    } else {
      result = segmentCompatible(aSegs[i], bSegs[j]) && go(i + 1, j + 1)
    }
    memo.set(key, result)
    return result
  }
  return go(0, 0)
}

function scopesOverlap(a, b) {
  return segmentsOverlap(splitSegments(a), splitSegments(b))
}

function findScopeConflict(scopesA, scopesB) {
  for (const a of scopesA) {
    for (const b of scopesB) {
      if (scopesOverlap(a, b)) return [a, b]
    }
  }
  return null
}

/** 单个路径段：child 的语言是否包含于 parent 的语言（保守判断） */
function segmentSubset(child, parent) {
  const c = child.toLowerCase()
  const p = parent.toLowerCase()
  if (c === p) return true
  if (c === '**' || p === '**') return false
  if (p === '*') return true
  const childWild = segmentHasWildcard(c)
  const parentWild = segmentHasWildcard(p)
  if (!childWild) return segmentMatchesLiteral(p, c)
  if (!parentWild) return false
  if (p === '?') return c === '?'
  if (c.includes('*') && !p.includes('*')) return false
  const childAffixes = fixedAffixes(c)
  const parentAffixes = fixedAffixes(p)
  // 父模式固定前缀必须是子模式固定前缀的前缀；固定后缀同理
  if (!childAffixes.prefix.startsWith(parentAffixes.prefix)) return false
  if (!childAffixes.suffix.endsWith(parentAffixes.suffix)) return false
  return true
}

/** child scope 匹配的所有路径是否都被 parent scope 匹配（保守判断；** 可匹配 0 段或多段） */
function segmentsSubset(childSegs, parentSegs) {
  const c = childSegs.map((seg) => seg.toLowerCase())
  const p = parentSegs.map((seg) => seg.toLowerCase())
  if (c.length === p.length && c.every((seg, index) => seg === p[index])) return true
  if (p.length === 1 && p[0] === '**') return true
  const parentDoubleStarIndex = p.indexOf('**')
  if (parentDoubleStarIndex === -1) {
    if (c.includes('**')) return false
    if (c.length !== p.length) return false
    return c.every((seg, index) => segmentSubset(seg, p[index]))
  }
  // 父模式只有末尾一个 **（最常见：dir/**）
  if (parentDoubleStarIndex === p.length - 1 && p.lastIndexOf('**') === p.length - 1) {
    const base = p.slice(0, -1)
    if (base.includes('**')) return false
    if (c.length < base.length) return false
    for (let i = 0; i < base.length; i += 1) {
      if (!segmentSubset(c[i], base[i])) return false
    }
    return true
  }
  // 父模式是 开头/中间 **；子模式若也含 ** 则保守只接受完全相等（已在上面处理）
  if (c.includes('**')) return false
  const memo = new Map()
  const go = (ci, pi) => {
    const key = `${ci},${pi}`
    if (memo.has(key)) return memo.get(key)
    let result
    if (pi === p.length) {
      result = ci === c.length
    } else if (p[pi] === '**') {
      result = go(ci, pi + 1) || (ci < c.length && go(ci + 1, pi))
    } else if (ci === c.length) {
      result = false
    } else {
      result = segmentSubset(c[ci], p[pi]) && go(ci + 1, pi + 1)
    }
    memo.set(key, result)
    return result
  }
  return go(0, 0)
}

/** 是否 child scope 落在 parent scope 内（子范围细化语义） */
function isScopeSubset(child, parent) {
  return segmentsSubset(splitSegments(child), splitSegments(parent))
}

// ---------- 输入规范化 ----------

function normalizeMaxItems(maxItems) {
  if (maxItems === undefined || maxItems === null) return 50
  if (!Number.isInteger(maxItems) || maxItems < 1) {
    throw new WorkflowError(`maxItems 必须是正整数（当前值：${describeValue(maxItems)}）`)
  }
  return maxItems
}

/** 规范化原模块列表（用于提示词构建与评估校验）；不读写文件，也不访问 ctx */
export function normalizeSourceItems(sourceItems) {
  if (!Array.isArray(sourceItems) || sourceItems.length === 0) {
    throw new WorkflowError('原模块列表必须是非空数组（至少包含一个模块）')
  }
  const normalized = sourceItems.map((raw, index) => {
    const label = `sourceItems[${index}]`
    const item = requirePlainObject(raw, label)
    const id = normalizeEvalId(item.id, `${label}.id`)
    const title = requireText(item.title, `${label}.title`, 200)
    const moduleName = optionalTextValue(item.module, `${label}.module`, 100)
    const description = optionalTextValue(item.description, `${label}.description`, 2000)
    const writeScopes = normalizeEvalScopes(item.writeScopes, `${label}.writeScopes`)
    let dependsOn = []
    if (item.dependsOn !== undefined && item.dependsOn !== null) {
      if (!Array.isArray(item.dependsOn)) throw new WorkflowError(`${label}.dependsOn 必须是原模块 id 数组`)
      if (item.dependsOn.length > 20) throw new WorkflowError(`${label}.dependsOn 最多 20 项`)
      dependsOn = [...new Set(item.dependsOn.map((value, depIndex) => normalizeEvalId(value, `${label}.dependsOn[${depIndex}]`)))]
    }
    return { id, title, module: moduleName, description, writeScopes, dependsOn }
  })
  const seen = new Set()
  for (const item of normalized) {
    if (seen.has(item.id)) throw new WorkflowError(`原模块 id 重复：${item.id}`)
    seen.add(item.id)
  }
  return normalized
}

function normalizeThresholds(raw) {
  const value = requirePlainObject(raw, 'thresholds')
  const mergeMinutes = requirePositiveNumber(value.mergeMinutes, 'thresholds.mergeMinutes')
  const maxPackageMinutes = requirePositiveNumber(value.maxPackageMinutes, 'thresholds.maxPackageMinutes')
  const splitMinutes = requirePositiveNumber(value.splitMinutes, 'thresholds.splitMinutes')
  const complexityMergeAt = requireFiniteNumber(value.complexityMergeAt, 'thresholds.complexityMergeAt')
  const complexitySplitAt = requireFiniteNumber(value.complexitySplitAt, 'thresholds.complexitySplitAt')
  if (mergeMinutes > maxPackageMinutes) {
    throw new WorkflowError(`阈值不合理：mergeMinutes（${mergeMinutes}）不能大于 maxPackageMinutes（${maxPackageMinutes}）`)
  }
  if (maxPackageMinutes > splitMinutes) {
    throw new WorkflowError(`阈值不合理：maxPackageMinutes（${maxPackageMinutes}）不能大于 splitMinutes（${splitMinutes}）`)
  }
  if (complexityMergeAt < 1) {
    throw new WorkflowError(`阈值不合理：complexityMergeAt（${complexityMergeAt}）必须 >= 1（复杂度范围 1-5）`)
  }
  if (complexitySplitAt > 5) {
    throw new WorkflowError(`阈值不合理：complexitySplitAt（${complexitySplitAt}）不能超过 5（复杂度范围 1-5）`)
  }
  if (complexityMergeAt >= complexitySplitAt) {
    throw new WorkflowError(`阈值不合理：complexityMergeAt（${complexityMergeAt}）必须小于 complexitySplitAt（${complexitySplitAt}）`)
  }
  return {
    splitMinutes,
    mergeMinutes,
    maxPackageMinutes,
    complexitySplitAt,
    complexityMergeAt,
  }
}

/**
 * 校验并规范化评估子agent返回的原始评估结果。
 * @param {object|string} raw 评估结果对象（或 JSON 字符串），结构须符合 EVALUATION_SCHEMA
 * @param {Array} sourceItems 原始模块列表（来自 dev_plan items）
 * @param {number} [maxItems=50] 最终包数量上限
 * @returns {{projectComplexity:number, thresholdReason:string, thresholds:object, modules:Array, packages:Array, planBalance:object}}
 */
export function normalizeEvaluation(raw, sourceItems, maxItems) {
  const sources = normalizeSourceItems(sourceItems)
  const limit = normalizeMaxItems(maxItems)
  let data = raw
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data)
    } catch (error) {
      throw new WorkflowError(`评估结果不是合法 JSON：${formatError(error)}`)
    }
  }
  data = requirePlainObject(data, '评估结果')
  const projectComplexity = requireComplexity(data.projectComplexity, 'projectComplexity')
  const thresholdReason = requireText(data.thresholdReason, 'thresholdReason', 1000)
  const thresholds = normalizeThresholds(data.thresholds)
  const sourceById = new Map(sources.map((source) => [source.id, source]))

  if (!Array.isArray(data.modules)) throw new WorkflowError('modules 必须是模块评估数组')
  if (!Array.isArray(data.packages)) throw new WorkflowError('packages 必须是最终包数组')
  if (data.packages.length === 0) throw new WorkflowError('packages 至少包含一个最终包')
  if (data.packages.length > limit) {
    throw new WorkflowError(`最终包数量 ${data.packages.length} 超过上限 maxItems=${limit}`)
  }

  // 1) 每个原模块恰好评估一次
  const moduleById = new Map()
  for (const [index, rawModule] of data.modules.entries()) {
    const label = `modules[${index}]`
    const item = requirePlainObject(rawModule, label)
    const id = normalizeEvalId(item.id, `${label}.id`)
    if (!sourceById.has(id)) throw new WorkflowError(`${label}.id 不是已知的原模块 id：${id}`)
    if (moduleById.has(id)) throw new WorkflowError(`原模块 ${id} 在 modules 中重复评估`)
    const complexity = requireComplexity(item.complexity, `${label}.complexity`)
    const estimatedMinutes = requirePositiveNumber(item.estimatedMinutes, `${label}.estimatedMinutes`)
    const recommendation = requireEnum(item.recommendation, RECOMMENDATIONS, `${label}.recommendation`)
    const reason = requireText(item.reason, `${label}.reason`, 1000)
    if ((complexity >= thresholds.complexitySplitAt || estimatedMinutes > thresholds.splitMinutes) && recommendation !== 'split') {
      throw new WorkflowError(`原模块 ${id} 的复杂度/工时达到拆分阈值（complexity=${complexity}，complexitySplitAt=${thresholds.complexitySplitAt}；estimatedMinutes=${estimatedMinutes}，splitMinutes=${thresholds.splitMinutes}），recommendation 必须是 "split"`)
    }
    if (recommendation === 'merge' && (complexity > thresholds.complexityMergeAt || estimatedMinutes > thresholds.mergeMinutes)) {
      throw new WorkflowError(`原模块 ${id} 超过合并阈值（complexity=${complexity}，complexityMergeAt=${thresholds.complexityMergeAt}；estimatedMinutes=${estimatedMinutes}，mergeMinutes=${thresholds.mergeMinutes}），recommendation 不能是 "merge"`)
    }
    moduleById.set(id, { id, complexity, estimatedMinutes, recommendation, reason })
  }
  for (const source of sources) {
    if (!moduleById.has(source.id)) {
      throw new WorkflowError(`评估结果缺少原模块 ${source.id} 的评估（modules 必须为每个原模块给出 complexity、estimatedMinutes、recommendation 与 reason）`)
    }
  }
  const modules = sources.map((source) => moduleById.get(source.id))

  // 2) 规范化最终包
  const packages = []
  const packageById = new Map()
  for (const [index, rawPackage] of data.packages.entries()) {
    const label = `packages[${index}]`
    const item = requirePlainObject(rawPackage, label)
    const id = normalizeEvalId(item.id, `${label}.id`)
    if (packageById.has(id)) throw new WorkflowError(`最终包 id 重复：${id}`)
    const title = requireText(item.title, `${label}.title`, 200)
    const moduleName = optionalTextValue(item.module, `${label}.module`, 100)
    const description = optionalTextValue(item.description, `${label}.description`, 2000)
    const writeScopes = normalizeEvalScopes(item.writeScopes, `${label}.writeScopes`)
    if (!Array.isArray(item.originalIds) || item.originalIds.length === 0) {
      throw new WorkflowError(`${label}.originalIds 必须是非空数组，列出该包覆盖的原模块 id`)
    }
    const originalIds = item.originalIds.map((value, originalIndex) => normalizeEvalId(value, `${label}.originalIds[${originalIndex}]`))
    if (new Set(originalIds).size !== originalIds.length) {
      throw new WorkflowError(`包 ${id} 的 originalIds 不能重复`)
    }
    for (const originalId of originalIds) {
      if (!sourceById.has(originalId)) throw new WorkflowError(`包 ${id} 的 originalIds 引用了不存在的原模块：${originalId}`)
    }
    if (!Array.isArray(item.dependsOn)) {
      throw new WorkflowError(`${label}.dependsOn 必须是最终包 id 数组（没有依赖时传 []）`)
    }
    if (item.dependsOn.length > 20) throw new WorkflowError(`包 ${id} 的 dependsOn 最多 20 项`)
    const dependsOn = [...new Set(item.dependsOn.map((value, depIndex) => normalizeEvalId(value, `${label}.dependsOn[${depIndex}]`)))]
    const estimatedMinutes = requirePositiveNumber(item.estimatedMinutes, `${label}.estimatedMinutes`)
    const complexity = requireComplexity(item.complexity, `${label}.complexity`)
    const recommendation = requireEnum(item.recommendation, RECOMMENDATIONS, `${label}.recommendation`)
    const reason = requireText(item.reason, `${label}.reason`, 1000)
    const pkg = {
      id,
      title,
      module: moduleName,
      description,
      writeScopes,
      dependsOn,
      originalIds,
      estimatedMinutes,
      complexity,
      recommendation,
      reason,
    }
    packages.push(pkg)
    packageById.set(id, pkg)
  }

  // 3) 原模块覆盖：每个原模块 id 至少出现在一个最终包的 originalIds 中
  for (const source of sources) {
    if (!packages.some((pkg) => pkg.originalIds.includes(source.id))) {
      throw new WorkflowError(`最终包没有覆盖原模块 ${source.id}：每个原模块 id 至少要被一个最终包的 originalIds 覆盖`)
    }
  }

  // 4) 每个最终包不超阈值；合并包校验合并条件；单原模块包校验 recommendation 一致
  for (const pkg of packages) {
    if (pkg.complexity >= thresholds.complexitySplitAt) {
      throw new WorkflowError(`包 ${pkg.id} 的复杂度 ${pkg.complexity} 达到拆分阈值 complexitySplitAt=${thresholds.complexitySplitAt}，必须继续拆分为更小的包`)
    }
    if (pkg.estimatedMinutes > thresholds.maxPackageMinutes) {
      throw new WorkflowError(`包 ${pkg.id} 的预计工时 ${pkg.estimatedMinutes} 分钟超过单包上限 maxPackageMinutes=${thresholds.maxPackageMinutes}`)
    }
    if (pkg.originalIds.length > 1) {
      if (pkg.recommendation !== 'merge') {
        throw new WorkflowError(`包 ${pkg.id} 合并了多个原模块（originalIds=${pkg.originalIds.join(', ')}），recommendation 必须是 "merge"`)
      }
      let totalMinutes = 0
      for (const originalId of pkg.originalIds) {
        const assessment = moduleById.get(originalId)
        if (assessment.complexity > thresholds.complexityMergeAt) {
          throw new WorkflowError(`合并包 ${pkg.id} 中的原模块 ${originalId} 复杂度 ${assessment.complexity} 超过合并阈值 complexityMergeAt=${thresholds.complexityMergeAt}，不能参与合并`)
        }
        totalMinutes += assessment.estimatedMinutes
      }
      if (totalMinutes > thresholds.mergeMinutes) {
        throw new WorkflowError(`合并包 ${pkg.id} 的成员原模块总工时 ${totalMinutes} 分钟超过合并阈值 mergeMinutes=${thresholds.mergeMinutes}`)
      }
      if (pkg.estimatedMinutes > thresholds.mergeMinutes) {
        throw new WorkflowError(`合并包 ${pkg.id} 的预计工时 ${pkg.estimatedMinutes} 分钟超过合并阈值 mergeMinutes=${thresholds.mergeMinutes}`)
      }
      for (let i = 0; i < pkg.originalIds.length; i += 1) {
        for (let j = i + 1; j < pkg.originalIds.length; j += 1) {
          const a = sourceById.get(pkg.originalIds[i])
          const b = sourceById.get(pkg.originalIds[j])
          const conflict = findScopeConflict(a.writeScopes, b.writeScopes)
          if (conflict) {
            throw new WorkflowError(`合并包 ${pkg.id} 中的原模块 ${a.id} 与 ${b.id} 的 writeScopes 冲突（${conflict[0]} 与 ${conflict[1]} 重叠），不能合并`)
          }
        }
      }
    } else {
      const originalId = pkg.originalIds[0]
      const assessment = moduleById.get(originalId)
      if (assessment.recommendation === 'merge') {
        throw new WorkflowError(`包 ${pkg.id} 只包含原模块 ${originalId}，但该原模块的 recommendation 是 "merge"；合并模块必须与其他互不冲突的小模块合并在同一个包中`)
      }
      if (pkg.recommendation !== assessment.recommendation) {
        throw new WorkflowError(`包 ${pkg.id} 的 recommendation（${pkg.recommendation}）必须与原模块 ${originalId} 的 recommendation（${assessment.recommendation}）一致`)
      }
    }
  }

  // 5) 最终包 writeScopes 两两不重叠
  for (let i = 0; i < packages.length; i += 1) {
    for (let j = i + 1; j < packages.length; j += 1) {
      const conflict = findScopeConflict(packages[i].writeScopes, packages[j].writeScopes)
      if (conflict) {
        throw new WorkflowError(`最终包 ${packages[i].id} 与 ${packages[j].id} 的 writeScopes 冲突（${conflict[0]} 与 ${conflict[1]} 重叠），最终包之间不能有重叠范围`)
      }
    }
  }

  // 6) 最终包 scope 必须落在其 originalIds 原模块范围内；且原模块每条 scope 必须被衍生包覆盖
  for (const pkg of packages) {
    const memberSources = pkg.originalIds.map((id) => sourceById.get(id))
    const memberScopes = [...new Set(memberSources.flatMap((source) => source.writeScopes))]
    for (const scope of pkg.writeScopes) {
      const inside = memberSources.some((source) => source.writeScopes.some((parent) => isScopeSubset(scope, parent)))
      if (!inside) {
        throw new WorkflowError(`包 ${pkg.id} 的 writeScopes「${scope}」超出其 originalIds 原模块的负责范围（原模块范围：${memberScopes.join(', ')}）`)
      }
    }
  }
  for (const source of sources) {
    const derived = packages.filter((pkg) => pkg.originalIds.includes(source.id))
    for (const scope of source.writeScopes) {
      const covered = derived.some((pkg) => pkg.writeScopes.some((child) => isScopeSubset(child, scope)))
      if (!covered) {
        throw new WorkflowError(`原模块 ${source.id} 的 writeScopes「${scope}」没有被任何最终包覆盖；拆分/合并后的包必须覆盖原模块的每条 writeScopes`)
      }
    }
  }

  // 7) 原模块 recommendation 与包组合一致
  for (const source of sources) {
    const assessment = moduleById.get(source.id)
    const containing = packages.filter((pkg) => pkg.originalIds.includes(source.id))
    const packageIds = containing.map((pkg) => pkg.id).join(', ') || '无'
    if (assessment.recommendation === 'keep') {
      if (containing.length !== 1 || containing[0].originalIds.length !== 1) {
        throw new WorkflowError(`原模块 ${source.id} 的 recommendation 是 "keep"，必须恰好对应 1 个只含它自己的最终包（当前被 ${containing.length} 个包覆盖：${packageIds}）`)
      }
    } else if (assessment.recommendation === 'merge') {
      if (containing.length !== 1 || containing[0].originalIds.length <= 1) {
        throw new WorkflowError(`原模块 ${source.id} 的 recommendation 是 "merge"，必须恰好位于 1 个合并包（originalIds 多于 1 个）中（当前被 ${containing.length} 个包覆盖：${packageIds}）`)
      }
    } else if (assessment.recommendation === 'split') {
      if (containing.length < 2) {
        throw new WorkflowError(`原模块 ${source.id} 的 recommendation 是 "split"，必须拆分到至少 2 个最终包中（当前只有 ${containing.length} 个包包含它）`)
      }
    }
  }

  // 8) 依赖只引用最终包 id、无自依赖、无环
  for (const pkg of packages) {
    for (const dep of pkg.dependsOn) {
      if (dep === pkg.id) throw new WorkflowError(`最终包 ${pkg.id} 不能依赖自己`)
      if (!packageById.has(dep)) throw new WorkflowError(`最终包 ${pkg.id} 依赖了不存在的包 id：${dep}；dependsOn 只能引用最终包 id`)
    }
  }
  const visiting = new Set()
  const visited = new Set()
  const pathStack = []
  const visit = (id) => {
    if (visited.has(id)) return
    if (visiting.has(id)) {
      const start = pathStack.indexOf(id)
      const cycle = [...pathStack.slice(start), id].join(' -> ')
      throw new WorkflowError(`最终包依赖存在循环：${cycle}`)
    }
    visiting.add(id)
    pathStack.push(id)
    for (const dep of packageById.get(id).dependsOn) visit(dep)
    pathStack.pop()
    visiting.delete(id)
    visited.add(id)
  }
  for (const pkg of packages) visit(pkg.id)

  // 9) 计算计划并行性与合理率（仅写入返回值供展示/后续使用，不做硬拒绝）
  const planBalance = computePlanBalance(packages)

  return {
    projectComplexity,
    thresholdReason,
    thresholds,
    modules,
    packages,
    planBalance,
  }
}

/**
 * 计算最终包计划的并行性与合理率（纯函数，只做算术，不依赖 ctx、文件或外部库）。
 *
 * 口径（与 lib/metrics.js 的 createPredictedMetrics 一致）：
 * - makespanMinutes：依赖 DAG 的关键路径工时；每个包 ASAP 开工，finish(id) = estimatedMinutes + max(finish(dep))。
 * - busyMinutes：各包 estimatedMinutes 之和。
 * - totalWindowMinutes = n * makespanMinutes（n = 包数，每个包视为一个并行 agent 槽位）。
 * - idleRatio = clamp((n*makespan - busy) / (n*makespan), 0, 1)；
 *   reasonableRatio = 1 - idleRatio（合理率，取值夹在 0..1）。
 * - criticalPath：关键路径上的包 id，按执行顺序（被依赖的包在前、最终包在后）。
 * - parallelWidth：按最早开工时间排程后，同时处于执行中的包的最大数量（真实并行度：
 *   纯串行链为 1，n 个互不依赖的包为 n）。
 *
 * 容错：输入非法、未知依赖、自依赖、重复 id 或依赖环时不抛错，统一返回 { error: string }，
 * 避免异常评估结果在渲染/校验路径上崩溃；调用方必须先检查是否带 error 再读取指标。
 * 依赖环用三色 DFS 检测（与 normaliseEvaluation 的步骤 8 相同的路径格式），不会死循环。
 *
 * @param {Array<{ id: string, estimatedMinutes: number, dependsOn?: string[] }>} packages 规范化后的最终包数组
 * @returns {{ packageCount:number, makespanMinutes:number, busyMinutes:number, totalWindowMinutes:number,
 *   idleRatio:number, reasonableRatio:number, criticalPath:string[], criticalPathMinutes:number,
 *   parallelWidth:number } | { error: string }}
 */
export function computePlanBalance(packages) {
  if (!Array.isArray(packages)) return { error: 'computePlanBalance 输入必须是最终包数组' }
  if (packages.length === 0) return { error: 'computePlanBalance 至少需要 1 个最终包' }

  const byId = new Map()
  for (const [index, rawPkg] of packages.entries()) {
    if (!rawPkg || typeof rawPkg !== 'object' || Array.isArray(rawPkg)) {
      return { error: `computePlanBalance packages[${index}] 必须是对象` }
    }
    const id = typeof rawPkg.id === 'string' ? rawPkg.id.trim() : ''
    if (!id) return { error: `computePlanBalance packages[${index}].id 必须是非空字符串` }
    if (byId.has(id)) return { error: `最终包 id 重复：${id}` }
    const estimatedMinutes = rawPkg.estimatedMinutes
    if (typeof estimatedMinutes !== 'number' || !Number.isFinite(estimatedMinutes) || estimatedMinutes <= 0) {
      return { error: `包 ${id} 的 estimatedMinutes 必须是有限正数` }
    }
    const rawDeps = rawPkg.dependsOn === undefined ? [] : rawPkg.dependsOn
    if (!Array.isArray(rawDeps)) return { error: `包 ${id} 的 dependsOn 必须是包 id 数组` }
    const dependsOn = []
    for (const dep of rawDeps) {
      if (typeof dep !== 'string' || !dep) return { error: `包 ${id} 的 dependsOn 必须是包 id 字符串数组` }
      if (dep === id) return { error: `最终包 ${id} 不能依赖自己` }
      if (!dependsOn.includes(dep)) dependsOn.push(dep)
    }
    byId.set(id, { id, estimatedMinutes, dependsOn })
  }
  for (const pkg of byId.values()) {
    for (const dep of pkg.dependsOn) {
      if (!byId.has(dep)) return { error: `最终包 ${pkg.id} 依赖了不存在的包 id：${dep}` }
    }
  }

  // 三色 DFS：0 未访问 / 1 访问中 / 2 已完成；finish(id) = estimatedMinutes + max(finish(dep))
  const state = new Map()
  const finish = new Map()
  const nextDep = new Map()
  const stack = []
  const visit = (id) => {
    const current = state.get(id)
    if (current === 2) return finish.get(id)
    if (current === 1) {
      const start = stack.indexOf(id)
      const cycle = [...stack.slice(start), id].join(' -> ')
      const error = new Error(`最终包依赖存在循环：${cycle}`)
      error.isDependencyCycle = true
      throw error
    }
    state.set(id, 1)
    stack.push(id)
    const pkg = byId.get(id)
    let depsMax = 0
    let chosen = null
    for (const dep of pkg.dependsOn) {
      const depFinish = visit(dep)
      if (chosen === null || depFinish > depsMax) {
        depsMax = depFinish
        chosen = dep
      }
    }
    stack.pop()
    state.set(id, 2)
    const total = pkg.estimatedMinutes + depsMax
    finish.set(id, total)
    if (chosen !== null) nextDep.set(id, chosen)
    return total
  }

  let makespanMinutes = 0
  let criticalEnd = null
  try {
    for (const pkg of byId.values()) {
      const total = visit(pkg.id)
      if (total > makespanMinutes) {
        makespanMinutes = total
        criticalEnd = pkg.id
      }
    }
  } catch (error) {
    if (error && error.isDependencyCycle) return { error: error.message }
    throw error
  }

  // 从关键路径终点沿 nextDep 回溯，再反转为执行顺序（被依赖的包在前）
  const criticalPath = []
  for (let cursor = criticalEnd; cursor; cursor = nextDep.get(cursor)) criticalPath.push(cursor)
  criticalPath.reverse()

  const packageCount = byId.size
  const busyMinutes = [...byId.values()].reduce((sum, pkg) => sum + pkg.estimatedMinutes, 0)
  const totalWindowMinutes = packageCount * makespanMinutes
  const clampRatio = (value) => Math.min(1, Math.max(0, value))
  // 公式：idle = (n*makespan - busy) / (n*makespan)，reasonable = 1 - idle
  const idleRatio = clampRatio((totalWindowMinutes - busyMinutes) / totalWindowMinutes)
  const reasonableRatio = clampRatio(1 - idleRatio)

  // 最早开工时间 = finish(id) - estimatedMinutes；统计任意时刻同时执行中的包数峰值
  let parallelWidth = 0
  for (const pkg of byId.values()) {
    const startAt = finish.get(pkg.id) - pkg.estimatedMinutes
    let active = 0
    for (const other of byId.values()) {
      const otherEnd = finish.get(other.id)
      const otherStart = otherEnd - other.estimatedMinutes
      if (otherStart <= startAt && startAt < otherEnd) active += 1
    }
    if (active > parallelWidth) parallelWidth = active
  }

  return {
    packageCount,
    makespanMinutes,
    busyMinutes,
    totalWindowMinutes,
    idleRatio,
    reasonableRatio,
    criticalPath,
    criticalPathMinutes: makespanMinutes,
    parallelWidth,
  }
}

/**
 * 把（已校验/规范化的）评估结果转换为最终 flow items，可直接放入开发流程 items 并创建团队任务。
 * 保留 estimatedMinutes、complexity、originalIds、writeScopes、dependsOn、recommendation、reason。
 */
export function evaluationToFlowItems(evaluation) {
  const data = requirePlainObject(evaluation, '评估结果')
  if (!Array.isArray(data.packages) || data.packages.length === 0) {
    throw new WorkflowError('评估结果缺少非空 packages 数组，无法转换为 flow items')
  }
  const seen = new Set()
  return data.packages.map((rawPackage, index) => {
    const label = `packages[${index}]`
    const pkg = requirePlainObject(rawPackage, label)
    const id = normalizeEvalId(pkg.id, `${label}.id`)
    if (seen.has(id)) throw new WorkflowError(`最终包 id 重复：${id}`)
    seen.add(id)
    const title = requireText(pkg.title, `${label}.title`, 200)
    const moduleName = optionalTextValue(pkg.module, `${label}.module`, 100)
    const description = optionalTextValue(pkg.description, `${label}.description`, 2000)
    const writeScopes = normalizeEvalScopes(pkg.writeScopes, `${label}.writeScopes`)
    if (!Array.isArray(pkg.dependsOn)) throw new WorkflowError(`${label}.dependsOn 必须是最终包 id 数组`)
    const dependsOn = [...new Set(pkg.dependsOn.map((value, depIndex) => normalizeEvalId(value, `${label}.dependsOn[${depIndex}]`)))]
    if (!Array.isArray(pkg.originalIds) || pkg.originalIds.length === 0) {
      throw new WorkflowError(`${label}.originalIds 必须是非空数组，列出该包覆盖的原模块 id`)
    }
    const originalIds = pkg.originalIds.map((value, originalIndex) => normalizeEvalId(value, `${label}.originalIds[${originalIndex}]`))
    if (new Set(originalIds).size !== originalIds.length) {
      throw new WorkflowError(`包 ${id} 的 originalIds 不能重复`)
    }
    const estimatedMinutes = requirePositiveNumber(pkg.estimatedMinutes, `${label}.estimatedMinutes`)
    const complexity = requireComplexity(pkg.complexity, `${label}.complexity`)
    const recommendation = requireEnum(pkg.recommendation, RECOMMENDATIONS, `${label}.recommendation`)
    const reason = requireText(pkg.reason, `${label}.reason`, 1000)
    return {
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
      estimatedMinutes,
      complexity,
      originalIds,
      recommendation,
      reason,
    }
  })
}

function collectOutputTexts(output) {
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
  return texts.join('\n').trim()
}

function extractJsonFromOutput(output) {
  const text = collectOutputTexts(output)
  if (!text) return null
  const candidates = [text]
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence) candidates.unshift(fence[1].trim())
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch {
      // try next candidate
    }
  }
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(text.slice(start, end + 1))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch {
      // fall through
    }
  }
  return null
}

/**
 * 从评估子agent的 activation result（{ stopReason, diagnostic, structured, output }）中提取并校验评估结果。
 * 结构化结果优先；否则尝试从输出文本中解析 JSON；未正常结束或没有结构化结果时抛出 WorkflowError。
 */
export function normalizeEvaluationResult(result, sourceItems, maxItems) {
  const stopReason = result?.stopReason
  if (stopReason && stopReason !== 'completed') {
    const diagnostic = typeof result?.diagnostic === 'string' && result.diagnostic ? `，${result.diagnostic}` : ''
    throw new WorkflowError(`评估子agent未正常结束（stopReason=${stopReason}${diagnostic}），评估结果不可用`)
  }
  let data = result?.structured
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data)
    } catch {
      data = null
    }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) data = extractJsonFromOutput(result?.output)
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    const diagnostic = typeof result?.diagnostic === 'string' && result.diagnostic ? `，${result.diagnostic}` : ''
    throw new WorkflowError(`评估子agent没有返回结构化评估结果（stopReason=${stopReason ?? 'unknown'}${diagnostic}）；必须通过 structured_output 提交符合 EVALUATION_SCHEMA 的对象`)
  }
  return normalizeEvaluation(data, sourceItems, maxItems)
}

/**
 * 构建评估子agent的提示词。
 * @param {object} options
 * @param {string} options.goal 用户开发目标
 * @param {string} [options.description] 任务说明（也兼容传入 background）
 * @param {Array} options.items 原始模块列表
 * @param {number} [options.maxItems=50] 最终包数量上限
 * @param {string} [options.cwd] 工作区目录（仅展示给评估子agent）
 * @param {string} [options.projectContext] 项目背景补充（可选）
 */
export function buildEvaluationPrompt(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new WorkflowError('buildEvaluationPrompt 参数必须是对象')
  }
  const goal = requireText(options.goal, 'goal', 500)
  const rawDescription = options.description !== undefined ? options.description : options.background
  const description = optionalTextValue(rawDescription, 'description', 4000)
  const limit = normalizeMaxItems(options.maxItems)
  const sources = normalizeSourceItems(options.items)
  const cwd = typeof options.cwd === 'string' ? options.cwd.trim() : ''
  const projectContext = typeof options.projectContext === 'string' ? options.projectContext.trim() : ''

  const lines = []
  lines.push('你是独立的任务评估子agent，负责在开发任务派发前评估原始模块并给出最终工作包计划。')
  lines.push('你只做评估：不要修改任何文件、不要写代码、不要运行开发/构建/安装命令、不要创建子agent、不要在运行期自动派单或调用团队任务工具。只输出评估结果。')
  lines.push('')
  lines.push('## 只读与预算约束（必须遵守）')
  lines.push('1. 评估是只读任务：不得修改或创建任何项目文件（包括源码、配置、文档、状态文件），不得切换分支、不得提交或推送。')
  lines.push('2. 不得运行任何构建、测试、安装或包管理命令（例如 npm/pnpm install、node --test、构建脚本等），只输出评估结果，不产出运行副作用。')
  lines.push('3. 只读取理解项目复杂度所必需的最少信息（目录结构、关键文件片段、依赖声明）；不要通读整个插件源码，不要重复读取同一文件或同一段内容。')
  lines.push('4. 优先使用目录列举、grep/搜索等轻量操作定位，需要时再按精确行号读取少量片段；同一信息不要反复确认。')
  lines.push('5. 先根据已有输入与轻量探测给出评估结论，只有在结论确实依赖某个细节时才按需读取少量代码，读完即停止，不要为确认一个细节读十几个大文件。')
  lines.push('6. 不要创建子agent，也不要委派其他 agent 执行本评估。')
  lines.push('')
  lines.push(`工作区目录：${cwd || '（未提供）'}`)
  lines.push(`用户目标：${goal}`)
  if (description) lines.push(`任务说明：${description}`)
  lines.push(`最终包数量上限 maxItems=${limit}（最终 packages 数量必须在 1 到 ${limit} 之间）。`)
  if (projectContext) {
    lines.push('')
    lines.push('## 项目背景')
    lines.push(projectContext)
  }
  lines.push('')
  lines.push('## 原始模块清单（每个原模块都必须被评估，且最终被至少一个包覆盖）')
  for (const source of sources) {
    lines.push(`- ${source.id} — ${source.title}${source.module ? `（模块：${source.module}）` : ''}`)
    if (source.description) lines.push(`  说明：${source.description}`)
    lines.push(`  writeScopes：${source.writeScopes.join(', ')}`)
    lines.push(`  原依赖：${source.dependsOn.length ? source.dependsOn.join(', ') : '无'}`)
  }
  lines.push('')
  lines.push('## 用户要求（必须全部满足）')
  lines.push('1. 评估必须匹配项目复杂度：先判断项目整体复杂度 projectComplexity（1-5 的整数），再结合项目规模、典型模块体量、依赖数量给出本项目的自适应阈值。阈值没有绝对固定值，不要依赖绝对固定阈值或机械照搬一组数字；请在 thresholdReason 中说明这组阈值的依据。')
  lines.push('2. 对每个原模块给出 complexity（1-5 的整数）、estimatedMinutes（大于 0 的分钟数）、recommendation（keep/split/merge）和 reason，并确保每个原模块在 modules 中恰好出现一次。')
  lines.push('3. 大任务拆到单个子agent可控：当原模块 estimatedMinutes > splitMinutes 或 complexity >= complexitySplitAt 时，必须拆分成多个最终包（recommendation 必须为 "split"）；每个最终包 complexity 必须小于 complexitySplitAt，estimatedMinutes 必须 <= maxPackageMinutes；拆分后的每个包 writeScopes 必须落在原模块 writeScopes 范围内、彼此不重叠，并覆盖原模块的每条 writeScopes。只有能按互不重叠的 writeScopes 切分的大模块才可拆包，不能把同一个文件/目录同时分给多个包。')
  lines.push('4. 无冲突的小模块合并成一个团队任务：互不冲突且总工时不超过合并阈值的小模块应合并成一个最终包（一个包 = 一个团队任务 = 一个 owner）。合并包的 originalIds 必须列出全部成员原模块 id，recommendation 必须为 "merge"；成员原模块 complexity 必须 <= complexityMergeAt、estimatedMinutes 之和必须 <= mergeMinutes；合并包 estimatedMinutes 必须 <= maxPackageMinutes 且 <= mergeMinutes；合并包内原模块之间 writeScopes 不得冲突。')
  lines.push('5. 每个原模块 id 必须至少出现在一个最终包的 originalIds 中（originalIds 必须覆盖全部原模块 id），且 originalIds 不能引用不存在的原模块；每个原模块的每条 writeScopes 都必须被其衍生包覆盖。')
  lines.push('6. 不在运行期自动派单：评估只产出计划与建议，不要在运行期自动派单、不要创建/认领/完成团队任务、不要修改文件或配置；派单由主流程按评估结果执行。')
  lines.push('7. 依赖引用最终包 id：packages[].dependsOn 只能引用本次输出的最终包 id，不能自依赖、不能成环；拆分/合并后请把原模块之间的依赖重新映射到对应的最终包。')
  lines.push('8. 最终包之间 writeScopes 必须两两不重叠；每个最终包 writeScopes 只能落在其 originalIds 对应原模块的范围内；原模块每条 writeScopes 至少被衍生包的一个子 scope 细化覆盖（不要凭空扩大或遗漏范围）。')
  lines.push('9. 阈值必须合理：所有阈值必须是有限正数，并满足 mergeMinutes <= maxPackageMinutes <= splitMinutes，且 1 <= complexityMergeAt < complexitySplitAt <= 5；超过合并阈值的原模块不能标 "merge"。')
  lines.push('10. id 必须合法：只能使用字母、数字、下划线、点和连字符，以字母或数字开头，长度不超过 64；最终包 id 必须唯一。')
  lines.push('11. writeScopes 必须是工作区内的相对路径或 glob：禁止 C 盘路径、绝对路径、网络路径、~、.. 和空路径段。')
  lines.push('12. recommendation 语义必须与最终包一致：原模块 keep 表示只出现在 1 个仅含它自己的包（包 recommendation=keep）；原模块 split 表示拆分到至少 2 个最终包（其单片单原模块包 recommendation=split）；原模块 merge 表示只出现在 1 个合并包（originalIds 多于 1 个，包 recommendation=merge）；达到拆分阈值的原模块必须标 "split"。')
  lines.push('13. 最终 packages 数量必须在 1 到 maxItems 之间，且每个包应包含 id、title、module、description、writeScopes、dependsOn、originalIds、estimatedMinutes、complexity、recommendation、reason 字段，其中 reason 说明拆分/合并/保留理由。')
  lines.push('14. 合理率与并行性（硬性要求）：禁止为了刷合理率把任务塞成单包（合理率恒为 100% 但退化为单线程）；包数 n 越大越要求各包能同时开工、工时均衡。dependsOn 只表达真实的接口/数据前置，不表达「等对方完整实现」；无写冲突且可并行的包之间应删除非必要依赖。收尾专属包（tests、docs 等）应拆入各相关模块，最多只保留一个薄的集成验证包。输出前自算预估合理率 = 1 - busy/(n × makespan)（busy 为各包 estimatedMinutes 之和，makespan 为依赖图关键路径工时，n 为包数）：合理率 < 0.5 必须重排（合并强串行的小包、删除非必要依赖、拆分收尾包），并在 thresholdReason 或对应包 reason 中说明关键路径。estimatedMinutes 要贴近真实工时并接近阈值上限，不要为凑并行而虚报或压低。')
  lines.push('')
  lines.push('## 输出结构（必须严格符合 EVALUATION_SCHEMA，并通过 structured_output 提交）')
  lines.push('- 顶层：{ projectComplexity, thresholdReason, thresholds, modules, packages }')
  lines.push('- thresholds：{ splitMinutes, mergeMinutes, maxPackageMinutes, complexitySplitAt, complexityMergeAt }')
  lines.push('- modules[]：{ id, complexity, estimatedMinutes, recommendation, reason }')
  lines.push('- packages[]：{ id, title, module, description, writeScopes, dependsOn, originalIds, estimatedMinutes, complexity, recommendation, reason }')
  lines.push('')
  lines.push('最后必须调用 structured_output 工具一次，提交严格符合 EVALUATION_SCHEMA 的 JSON 对象；普通文本回复不算完成。originalIds 必须覆盖全部原模块 id，任何超出阈值、范围重叠、遗漏覆盖或非法依赖都会被拒绝。')
  return lines.join('\n')
}
