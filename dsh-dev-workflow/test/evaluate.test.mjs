import test from 'node:test'
import assert from 'node:assert/strict'
import { WorkflowError } from '../lib/util.js'
import {
  RECOMMENDATIONS,
  THRESHOLD_KEYS,
  EVALUATION_SCHEMA,
  normalizeSourceItems,
  normalizeEvaluation,
  evaluationToFlowItems,
  normalizeEvaluationResult,
  buildEvaluationPrompt,
  computePlanBalance,
} from '../lib/evaluate.js'

// ---------- 测试辅助（不写文件、不访问 ctx、不依赖 C 盘） ----------

const clone = (value) => JSON.parse(JSON.stringify(value))

function expectError(fn, substring) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof WorkflowError, `应抛出 WorkflowError，实际：${error}`)
    if (substring !== undefined) {
      assert.ok(
        error.message.includes(substring),
        `错误信息应包含「${substring}」，实际：${error.message}`,
      )
    }
    return true
  })
}

function makeSources() {
  return [
    { id: 's1', title: '基础工具', module: '工具', description: '工具函数', writeScopes: ['lib/util.js'], dependsOn: [] },
    { id: 's2', title: '工作流', module: '工作流', description: '流程管理', writeScopes: ['lib/workflow.js'], dependsOn: ['s1'] },
    { id: 's3', title: '小修复', module: '界面', description: '样式修复', writeScopes: ['web/app.css'], dependsOn: [] },
  ]
}

/** 合法基线：s1 与 s3 合并为 p-ui（merge），s2 单独保留为 p-flow（keep，依赖 p-ui） */
function makeBaseline() {
  return {
    projectComplexity: 2,
    thresholdReason: '项目规模小、两个模块互不冲突，采用较低合并阈值',
    thresholds: {
      splitMinutes: 60,
      mergeMinutes: 30,
      maxPackageMinutes: 45,
      complexitySplitAt: 4,
      complexityMergeAt: 2,
    },
    modules: [
      { id: 's1', complexity: 1, estimatedMinutes: 10, recommendation: 'merge', reason: '工具函数小且无冲突，适合与样式修复合并' },
      { id: 's2', complexity: 2, estimatedMinutes: 15, recommendation: 'keep', reason: '工作流模块独立，单独成包' },
      { id: 's3', complexity: 1, estimatedMinutes: 8, recommendation: 'merge', reason: '样式修复小且与工具函数无冲突' },
    ],
    packages: [
      {
        id: 'p-ui',
        title: '工具与样式小修',
        module: '工具',
        description: '合并处理 util 工具与样式修复',
        writeScopes: ['lib/util.js', 'web/app.css'],
        dependsOn: [],
        originalIds: ['s1', 's3'],
        estimatedMinutes: 16,
        complexity: 1,
        recommendation: 'merge',
        reason: '两个小模块互不冲突，合并为一个团队任务',
      },
      {
        id: 'p-flow',
        title: '工作流模块',
        module: '工作流',
        description: '实现工作流管理',
        writeScopes: ['lib/workflow.js'],
        dependsOn: ['p-ui'],
        originalIds: ['s2'],
        estimatedMinutes: 15,
        complexity: 2,
        recommendation: 'keep',
        reason: '工作流模块独立保留，依赖工具包',
      },
    ],
  }
}

/** 合法拆分场景：单个大原模块拆成两个不重叠的子包 */
function makeSplitScenario() {
  const sources = [
    { id: 'big', title: '大模块', module: '核心', writeScopes: ['lib/work/**'], dependsOn: [] },
  ]
  const evaluation = {
    projectComplexity: 4,
    thresholdReason: '核心模块复杂度高、覆盖范围大，按子目录拆分',
    thresholds: {
      splitMinutes: 90,
      mergeMinutes: 15,
      maxPackageMinutes: 60,
      complexitySplitAt: 3,
      complexityMergeAt: 1,
    },
    modules: [
      { id: 'big', complexity: 4, estimatedMinutes: 90, recommendation: 'split', reason: '复杂度达到拆分阈值，需要拆成两个可控子包' },
    ],
    packages: [
      {
        id: 'p-a',
        title: '核心主流程',
        module: '核心',
        description: '实现核心主流程',
        writeScopes: ['lib/work/a.js'],
        dependsOn: [],
        originalIds: ['big'],
        estimatedMinutes: 45,
        complexity: 2,
        recommendation: 'split',
        reason: '拆分主流程，范围 lib/work/a.js',
      },
      {
        id: 'p-b',
        title: '核心子模块',
        module: '核心',
        description: '实现核心子模块',
        writeScopes: ['lib/work/sub'],
        dependsOn: ['p-a'],
        originalIds: ['big'],
        estimatedMinutes: 40,
        complexity: 2,
        recommendation: 'split',
        reason: '拆分 sub 子目录，与主流程范围不重叠',
      },
    ],
  }
  return { sources, evaluation }
}

function makeSingleKeep() {
  const sources = [
    { id: 's1', title: '基础工具', module: '工具', writeScopes: ['lib/util.js'], dependsOn: [] },
  ]
  const evaluation = {
    projectComplexity: 1,
    thresholdReason: '单模块小项目',
    thresholds: { splitMinutes: 60, mergeMinutes: 30, maxPackageMinutes: 45, complexitySplitAt: 4, complexityMergeAt: 2 },
    modules: [{ id: 's1', complexity: 1, estimatedMinutes: 10, recommendation: 'keep', reason: '单模块直接保留' }],
    packages: [
      {
        id: 'p1',
        title: '基础工具',
        module: '工具',
        description: '',
        writeScopes: ['lib/util.js'],
        dependsOn: [],
        originalIds: ['s1'],
        estimatedMinutes: 10,
        complexity: 1,
        recommendation: 'keep',
        reason: '单模块直接保留',
      },
    ],
  }
  return { sources, evaluation }
}

// ---------- Schema 基础合法性 ----------

const ALLOWED_SCHEMA_KEYS = new Set(['type', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'description'])
const FORBIDDEN_SCHEMA_KEYS = ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'minItems', 'maxItems', 'minLength', 'maxLength', 'pattern', 'format', 'oneOf', 'anyOf', 'allOf']

function assertValidObjectJsonSchema(schema, path = 'EVALUATION_SCHEMA') {
  assert.ok(schema && typeof schema === 'object' && !Array.isArray(schema), `${path} 必须是对象`)
  for (const key of Object.keys(schema)) {
    assert.ok(ALLOWED_SCHEMA_KEYS.has(key), `${path} 使用了不允许的 schema 关键字：${key}`)
    assert.ok(!FORBIDDEN_SCHEMA_KEYS.includes(key), `${path} 不应包含数字/边界关键字：${key}`)
  }
  assert.ok(['object', 'array', 'string', 'number', 'boolean'].includes(schema.type), `${path}.type 必须合法，实际：${schema.type}`)
  if (schema.description !== undefined) assert.equal(typeof schema.description, 'string', `${path}.description 必须是字符串`)
  if (schema.enum !== undefined) {
    assert.ok(Array.isArray(schema.enum) && schema.enum.length > 0, `${path}.enum 必须是非空数组`)
    for (const value of schema.enum) assert.equal(typeof value, schema.type === 'number' ? 'number' : 'string', `${path}.enum 值类型应与 type 一致`)
  }
  if (schema.type === 'object') {
    assert.ok(schema.required !== undefined, `${path}.required 必须是数组`)
    assert.ok(Array.isArray(schema.required), `${path}.required 必须是数组，不能是布尔或其他类型`)
    assert.ok(schema.required.every((item) => typeof item === 'string'), `${path}.required 元素必须是字符串`)
    assert.equal(new Set(schema.required).size, schema.required.length, `${path}.required 不能有重复项`)
    assert.ok(schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties), `${path}.properties 必须是非数组对象`)
    for (const key of schema.required) {
      assert.ok(Object.hasOwn(schema.properties, key), `${path}.required 引用的 ${key} 必须存在于 properties`)
    }
    assert.equal(typeof schema.additionalProperties, 'boolean', `${path}.additionalProperties 必须是布尔值`)
    for (const [key, child] of Object.entries(schema.properties)) {
      assertValidObjectJsonSchema(child, `${path}.properties.${key}`)
    }
  }
  if (schema.type === 'array') {
    assert.ok(schema.items && typeof schema.items === 'object' && !Array.isArray(schema.items), `${path}.items 必须是对象 schema`)
    assertValidObjectJsonSchema(schema.items, `${path}.items`)
  }
}

test('EVALUATION_SCHEMA 符合 DSH ObjectJsonSchema 子集（递归检查 required/properties/items/enum）', () => {
  assert.equal(EVALUATION_SCHEMA.type, 'object')
  assertValidObjectJsonSchema(EVALUATION_SCHEMA)
  assert.ok(Array.isArray(EVALUATION_SCHEMA.required))
  for (const key of ['projectComplexity', 'thresholdReason', 'thresholds', 'modules', 'packages']) {
    assert.ok(EVALUATION_SCHEMA.required.includes(key), `顶层 required 应包含 ${key}`)
  }
  const thresholds = EVALUATION_SCHEMA.properties.thresholds
  assert.equal(thresholds.type, 'object')
  assert.deepEqual([...thresholds.required].sort(), [...THRESHOLD_KEYS].sort())
  const moduleSchema = EVALUATION_SCHEMA.properties.modules.items
  assert.equal(moduleSchema.type, 'object')
  assert.deepEqual([...moduleSchema.required].sort(), ['complexity', 'estimatedMinutes', 'id', 'reason', 'recommendation'])
  assert.deepEqual(moduleSchema.properties.recommendation.enum, [...RECOMMENDATIONS])
  const packageSchema = EVALUATION_SCHEMA.properties.packages.items
  assert.equal(packageSchema.type, 'object')
  assert.deepEqual(
    [...packageSchema.required].sort(),
    ['complexity', 'dependsOn', 'description', 'estimatedMinutes', 'id', 'module', 'originalIds', 'reason', 'recommendation', 'title', 'writeScopes'].sort(),
  )
  assert.equal(packageSchema.properties.writeScopes.type, 'array')
  assert.equal(packageSchema.properties.writeScopes.items.type, 'string')
  assert.equal(packageSchema.properties.dependsOn.items.type, 'string')
  assert.equal(packageSchema.properties.originalIds.items.type, 'string')
  assert.equal(packageSchema.properties.estimatedMinutes.type, 'number')
  assert.equal(packageSchema.properties.complexity.type, 'number')
  assert.doesNotThrow(() => JSON.stringify(EVALUATION_SCHEMA), 'schema 必须可 JSON 序列化')
})

// ---------- 正常路径：保留 / 拆分 / 合并 ----------

test('基线评估（合并 + 保留）可通过校验，并转换出最终 flow items', () => {
  const { sources, evaluation } = { sources: makeSources(), evaluation: makeBaseline() }
  const normalized = normalizeEvaluation(evaluation, sources, 4)
  assert.equal(normalized.projectComplexity, 2)
  assert.equal(normalized.thresholdReason, evaluation.thresholdReason)
  assert.deepEqual(normalized.thresholds, evaluation.thresholds)
  assert.equal(normalized.modules.length, 3)
  assert.equal(normalized.packages.length, 2)
  assert.equal(normalized.modules[0].id, 's1')
  assert.equal(normalized.modules[1].recommendation, 'keep')
  // planBalance：n=2，makespan=16+15=31，busy=31，totalWindow=62，idle=0.5
  assert.deepEqual(normalized.planBalance, {
    packageCount: 2,
    makespanMinutes: 31,
    busyMinutes: 31,
    totalWindowMinutes: 62,
    idleRatio: 0.5,
    reasonableRatio: 0.5,
    criticalPath: ['p-ui', 'p-flow'],
    criticalPathMinutes: 31,
    parallelWidth: 1,
  })

  const items = evaluationToFlowItems(normalized)
  assert.equal(items.length, 2)
  assert.deepEqual(items.map((item) => item.id), ['p-ui', 'p-flow'])
  assert.deepEqual(items[0].originalIds, ['s1', 's3'])
  assert.deepEqual(items[0].writeScopes, ['lib/util.js', 'web/app.css'])
  assert.equal(items[0].recommendation, 'merge')
  assert.equal(items[0].estimatedMinutes, 16)
  assert.equal(items[0].complexity, 1)
  assert.equal(items[0].status, 'pending')
  assert.deepEqual(items[0].tests, [])
  assert.equal(items[0].notes, '')
  assert.equal(items[0].teamTaskId, null)
  assert.deepEqual(items[1].dependsOn, ['p-ui'])
  assert.equal(items[1].reason, evaluation.packages[1].reason)
})

test('拆分场景：原模块拆成两个子包，doc 内 scope 覆盖与不重叠均通过', () => {
  const { sources, evaluation } = makeSplitScenario()
  const normalized = normalizeEvaluation(evaluation, sources)
  assert.equal(normalized.packages.length, 2)
  assert.equal(normalized.modules[0].recommendation, 'split')
  assert.equal(normalized.packages[0].originalIds[0], 'big')
  assert.equal(normalized.packages[1].originalIds[0], 'big')
  const items = evaluationToFlowItems(normalized)
  assert.deepEqual(items.map((item) => item.id), ['p-a', 'p-b'])
  // p-a 45 无依赖、p-b 40 依赖 p-a → 串行链，合理率 0.5
  assert.equal(normalized.planBalance.packageCount, 2)
  assert.equal(normalized.planBalance.makespanMinutes, 85)
  assert.equal(normalized.planBalance.busyMinutes, 85)
  assert.equal(normalized.planBalance.reasonableRatio, 0.5)
  assert.deepEqual(normalized.planBalance.criticalPath, ['p-a', 'p-b'])
  assert.equal(normalized.planBalance.parallelWidth, 1)
})

test('自适应阈值：不同项目使用不同阈值均可通过，不依赖绝对固定值', () => {
  const sources = makeSources()
  const evaluation = makeBaseline()
  evaluation.projectComplexity = 2
  evaluation.thresholds = {
    splitMinutes: 30,
    mergeMinutes: 18,
    maxPackageMinutes: 20,
    complexitySplitAt: 3,
    complexityMergeAt: 2,
  }
  const normalized = normalizeEvaluation(evaluation, sources, 5)
  assert.equal(normalized.thresholds.mergeMinutes, 18)
  assert.equal(normalized.thresholds.splitMinutes, 30)
  assert.equal(normalized.packages.length, 2)

  const other = makeBaseline()
  other.thresholds = {
    splitMinutes: 180,
    mergeMinutes: 60,
    maxPackageMinutes: 120,
    complexitySplitAt: 5,
    complexityMergeAt: 3,
  }
  other.projectComplexity = 5
  const normalizedOther = normalizeEvaluation(other, sources, 5)
  assert.equal(normalizedOther.thresholds.splitMinutes, 180)
})

test('单个模块保留（keep）场景正常通过', () => {
  const { sources, evaluation } = makeSingleKeep()
  const normalized = normalizeEvaluation(evaluation, sources, 1)
  assert.equal(normalized.packages.length, 1)
  assert.equal(normalized.packages[0].recommendation, 'keep')
  // 单包：合理率 1、并行度 1、关键路径 [p1]
  assert.equal(normalized.planBalance.packageCount, 1)
  assert.equal(normalized.planBalance.reasonableRatio, 1)
  assert.equal(normalized.planBalance.idleRatio, 0)
  assert.equal(normalized.planBalance.makespanMinutes, 10)
  assert.equal(normalized.planBalance.parallelWidth, 1)
  assert.deepEqual(normalized.planBalance.criticalPath, ['p1'])
})

test('raw 可以是合法 JSON 字符串；writeScopes 反斜杠与首尾空白被规范化', () => {
  const sources = makeSources()
  const evaluation = makeBaseline()
  evaluation.packages[0].writeScopes = ['lib\\util.js', ' web/app.css ']
  const normalized = normalizeEvaluation(JSON.stringify(evaluation), sources, 5)
  assert.deepEqual(normalized.packages[0].writeScopes, ['lib/util.js', 'web/app.css'])
})

test('dependsOn 重复值会去重；module/description 允许省略', () => {
  const sources = makeSources()
  const evaluation = makeBaseline()
  evaluation.packages[1].dependsOn = ['p-ui', 'p-ui']
  delete evaluation.packages[0].module
  delete evaluation.packages[0].description
  const normalized = normalizeEvaluation(evaluation, sources, 5)
  assert.deepEqual(normalized.packages[1].dependsOn, ['p-ui'])
  assert.equal(normalized.packages[0].module, '')
  assert.equal(normalized.packages[0].description, '')
})

test('normalizeSourceItems 规范化原模块并校验依赖数组', () => {
  const sources = makeSources()
  sources[0].writeScopes = ['lib\\util.js']
  const normalized = normalizeSourceItems(sources)
  assert.equal(normalized[0].writeScopes[0], 'lib/util.js')
  assert.deepEqual(normalized[1].dependsOn, ['s1'])
  expectError(() => normalizeSourceItems([]), '原模块列表必须是非空数组')
  const dup = makeSources()
  dup[1].id = 's1'
  expectError(() => normalizeSourceItems(dup), '原模块 id 重复：s1')
  const badDeps = makeSources()
  badDeps[0].dependsOn = 's1'
  expectError(() => normalizeSourceItems(badDeps), 'sourceItems[0].dependsOn 必须是原模块 id 数组')
})

// ---------- 覆盖类校验 ----------

test('漏覆盖原模块会被拒绝', () => {
  const sources = makeSources()
  const evaluation = makeBaseline()
  evaluation.packages[0].originalIds = ['s1']
  expectError(() => normalizeEvaluation(evaluation, sources), '最终包没有覆盖原模块 s3')
})

test('评估结果漏掉某原模块的 modules 条目会被拒绝', () => {
  const sources = makeSources()
  const evaluation = makeBaseline()
  evaluation.modules = evaluation.modules.filter((item) => item.id !== 's2')
  expectError(() => normalizeEvaluation(evaluation, sources), '评估结果缺少原模块 s2 的评估')
})

test('原模块在 modules 中重复评估或被评估了未知 id 会被拒绝', () => {
  const sources = makeSources()
  const duplicate = makeBaseline()
  duplicate.modules.push(clone(duplicate.modules[0]))
  expectError(() => normalizeEvaluation(duplicate, sources), '原模块 s1 在 modules 中重复评估')

  const unknown = makeBaseline()
  unknown.modules[0].id = 'ghost'
  expectError(() => normalizeEvaluation(unknown, sources), 'modules[0].id 不是已知的原模块 id：ghost')
})

test('originalIds 引用不存在的原模块或重复会被拒绝', () => {
  const sources = makeSources()
  const unknown = makeBaseline()
  unknown.packages[0].originalIds = ['s1', 'ghost']
  expectError(() => normalizeEvaluation(unknown, sources), 'originalIds 引用了不存在的原模块：ghost')

  const duplicate = makeBaseline()
  duplicate.packages[0].originalIds = ['s1', 's1']
  expectError(() => normalizeEvaluation(duplicate, sources), 'originalIds 不能重复')
})

test('拆分后原模块的某条 writeScopes 未被任何包覆盖会被拒绝', () => {
  const { sources, evaluation } = makeSplitScenario()
  sources[0].writeScopes = ['lib/work/a.js', 'lib/work/b.js', 'lib/work/c.js']
  evaluation.packages[1].writeScopes = ['lib/work/b.js']
  expectError(() => normalizeEvaluation(evaluation, sources), '原模块 big 的 writeScopes「lib/work/c.js」没有被任何最终包覆盖')
})

// ---------- 合并类校验 ----------

test('合并包中原模块 writeScopes 冲突（含 glob **）会被拒绝', () => {
  const sources = [
    { id: 'a', title: '大范围', writeScopes: ['lib/**'], dependsOn: [] },
    { id: 'b', title: '具体文件', writeScopes: ['lib/work.js'], dependsOn: [] },
  ]
  const evaluation = {
    projectComplexity: 1,
    thresholdReason: '测试冲突',
    thresholds: { splitMinutes: 60, mergeMinutes: 20, maxPackageMinutes: 30, complexitySplitAt: 4, complexityMergeAt: 2 },
    modules: [
      { id: 'a', complexity: 1, estimatedMinutes: 5, recommendation: 'merge', reason: '小模块' },
      { id: 'b', complexity: 1, estimatedMinutes: 5, recommendation: 'merge', reason: '小模块' },
    ],
    packages: [
      {
        id: 'p-ab',
        title: '合并包',
        module: '',
        description: '',
        writeScopes: ['lib/**', 'lib/work.js'],
        dependsOn: [],
        originalIds: ['a', 'b'],
        estimatedMinutes: 10,
        complexity: 1,
        recommendation: 'merge',
        reason: '试图合并冲突范围',
      },
    ],
  }
  expectError(() => normalizeEvaluation(evaluation, sources), '合并包 p-ab 中的原模块 a 与 b 的 writeScopes 冲突')
})

test('合并包 recommendation 不是 merge 会被拒绝', () => {
  const sources = makeSources()
  const evaluation = makeBaseline()
  evaluation.packages[0].recommendation = 'keep'
  expectError(() => normalizeEvaluation(evaluation, sources), '包 p-ui 合并了多个原模块（originalIds=s1, s3），recommendation 必须是 "merge"')
})

test('合并包成员原模块复杂度超过 complexityMergeAt 会被拒绝', () => {
  const sources = makeSources()
  const evaluation = makeBaseline()
  evaluation.modules[2].complexity = 3
  expectError(() => normalizeEvaluation(evaluation, sources), '原模块 s3 超过合并阈值（complexity=3，complexityMergeAt=2')
})

test('合并包成员原模块总工时超过 mergeMinutes 会被拒绝', () => {
  const sources = makeSources()
  const evaluation = makeBaseline()
  evaluation.modules[0].estimatedMinutes = 20
  evaluation.modules[2].estimatedMinutes = 15
  evaluation.packages[0].estimatedMinutes = 35
  expectError(() => normalizeEvaluation(evaluation, sources), '合并包 p-ui 的成员原模块总工时 35 分钟超过合并阈值 mergeMinutes=30')
})

test('合并包自身预计工时超过 mergeMinutes 会被拒绝', () => {
  const sources = makeSources()
  const evaluation = makeBaseline()
  evaluation.packages[0].estimatedMinutes = 31
  expectError(() => normalizeEvaluation(evaluation, sources), '合并包 p-ui 的预计工时 31 分钟超过合并阈值 mergeMinutes=30')
})

test('recommendation 语义与最终包组合不一致会被拒绝', () => {
  // keep 的原模块被并入合并包
  const sources = makeSources()
  sources.push({ id: 's4', title: '额外模块', writeScopes: ['extra/x.js'], dependsOn: [] })
  const keepMismatch = makeBaseline()
  keepMismatch.modules[0].recommendation = 'keep'
  keepMismatch.modules.push({ id: 's4', complexity: 1, estimatedMinutes: 5, recommendation: 'keep', reason: '单独保留' })
  keepMismatch.packages[0].originalIds = ['s1', 's3']
  keepMismatch.packages.push({
    id: 'p-extra',
    title: '额外模块',
    module: '',
    description: '',
    writeScopes: ['extra/x.js'],
    dependsOn: [],
    originalIds: ['s4'],
    estimatedMinutes: 5,
    complexity: 1,
    recommendation: 'keep',
    reason: '单独保留',
  })
  expectError(() => normalizeEvaluation(keepMismatch, sources), '原模块 s1 的 recommendation 是 "keep"')

  // merge 的原模块单独成包
  const single = makeSingleKeep()
  single.evaluation.modules[0].recommendation = 'merge'
  single.evaluation.packages[0].recommendation = 'merge'
  expectError(() => normalizeEvaluation(single.evaluation, single.sources), '包 p1 只包含原模块 s1，但该原模块的 recommendation 是 "merge"')

  // split 的原模块只出现在一个包中
  const split = makeSplitScenario()
  split.evaluation.packages = [split.evaluation.packages[0]]
  expectError(() => normalizeEvaluation(split.evaluation, split.sources), '原模块 big 的 recommendation 是 "split"，必须拆分到至少 2 个最终包中')
})

// ---------- 最终包 scope 校验 ----------

test('最终包 writeScopes 两两重叠（含 glob）会被拒绝', () => {
  const sources = [
    { id: 'a', title: 'A', writeScopes: ['lib/a.js'], dependsOn: [] },
    { id: 'b', title: 'B', writeScopes: ['lib/b.js'], dependsOn: [] },
  ]
  const evaluation = {
    projectComplexity: 1,
    thresholdReason: '测试重叠',
    thresholds: { splitMinutes: 60, mergeMinutes: 20, maxPackageMinutes: 30, complexitySplitAt: 4, complexityMergeAt: 2 },
    modules: [
      { id: 'a', complexity: 1, estimatedMinutes: 5, recommendation: 'keep', reason: '单独' },
      { id: 'b', complexity: 1, estimatedMinutes: 5, recommendation: 'keep', reason: '单独' },
    ],
    packages: [
      {
        id: 'p1',
        title: 'A',
        module: '',
        description: '',
        writeScopes: ['lib/a.js'],
        dependsOn: [],
        originalIds: ['a'],
        estimatedMinutes: 5,
        complexity: 1,
        recommendation: 'keep',
        reason: 'a',
      },
      {
        id: 'p2',
        title: 'B',
        module: '',
        description: '',
        writeScopes: ['lib/**'],
        dependsOn: [],
        originalIds: ['b'],
        estimatedMinutes: 5,
        complexity: 1,
        recommendation: 'keep',
        reason: 'b',
      },
    ],
  }
  expectError(() => normalizeEvaluation(evaluation, sources), '最终包 p1 与 p2 的 writeScopes 冲突（lib/a.js 与 lib/** 重叠）')

  // 完全相同的 scope 也算重叠
  const same = clone(evaluation)
  same.packages[1].writeScopes = ['lib/a.js']
  const sameSources = [
    { id: 'a', title: 'A', writeScopes: ['lib/a.js'], dependsOn: [] },
    { id: 'b', title: 'B', writeScopes: ['lib/a.js'], dependsOn: [] },
  ]
  expectError(() => normalizeEvaluation(same, sameSources), '最终包 p1 与 p2 的 writeScopes 冲突')
})

test('最终包 writeScopes 超出其 originalIds 原模块负责范围会被拒绝', () => {
  const sources = makeSources()
  const evaluation = makeBaseline()
  evaluation.packages[1].writeScopes = ['lib/other.js']
  expectError(() => normalizeEvaluation(evaluation, sources), '包 p-flow 的 writeScopes「lib/other.js」超出其 originalIds 原模块的负责范围')
})

test('拆分时把原模块同一文件重复分给两个包会被判定为重叠', () => {
  const { sources, evaluation } = makeSplitScenario()
  evaluation.packages[1].writeScopes = ['lib/work/a.js']
  expectError(() => normalizeEvaluation(evaluation, sources), '最终包 p-a 与 p-b 的 writeScopes 冲突（lib/work/a.js 与 lib/work/a.js 重叠）')
})

// ---------- 阈值与包上限校验 ----------

test('最终包预计工时超过 maxPackageMinutes 会被拒绝', () => {
  const sources = makeSources()
  const evaluation = makeBaseline()
  evaluation.packages[1].estimatedMinutes = 70
  expectError(() => normalizeEvaluation(evaluation, sources), '包 p-flow 的预计工时 70 分钟超过单包上限 maxPackageMinutes=45')
})

test('最终包复杂度达到 complexitySplitAt 会被拒绝', () => {
  const sources = makeSources()
  const evaluation = makeBaseline()
  evaluation.packages[1].complexity = 4
  expectError(() => normalizeEvaluation(evaluation, sources), '包 p-flow 的复杂度 4 达到拆分阈值 complexitySplitAt=4')
})

test('原模块达到拆分阈值时 recommendation 必须为 split', () => {
  const byComplexity = makeSingleKeep()
  byComplexity.evaluation.modules[0].complexity = 4
  expectError(() => normalizeEvaluation(byComplexity.evaluation, byComplexity.sources), 'recommendation 必须是 "split"')

  const byMinutes = makeSingleKeep()
  byMinutes.evaluation.modules[0].estimatedMinutes = 61
  expectError(() => normalizeEvaluation(byMinutes.evaluation, byMinutes.sources), 'recommendation 必须是 "split"')
})

test('阈值不合理（NaN、非正数、顺序倒置、复杂度越界）会被拒绝', () => {
  const sources = makeSources()
  const cases = [
    ['thresholds.mergeMinutes 必须是有限数字', (t) => { t.mergeMinutes = NaN }],
    ['thresholds.mergeMinutes 必须是大于 0 的数字', (t) => { t.mergeMinutes = 0 }],
    ['thresholds.maxPackageMinutes 必须是大于 0 的数字', (t) => { t.maxPackageMinutes = -5 }],
    ['thresholds.splitMinutes 必须是有限数字', (t) => { t.splitMinutes = Infinity }],
    ['mergeMinutes（50）不能大于 maxPackageMinutes（45）', (t) => { t.mergeMinutes = 50 }],
    ['maxPackageMinutes（70）不能大于 splitMinutes（60）', (t) => { t.maxPackageMinutes = 70 }],
    ['complexityMergeAt（0）必须 >= 1', (t) => { t.complexityMergeAt = 0 }],
    ['complexitySplitAt（6）不能超过 5', (t) => { t.complexitySplitAt = 6 }],
    ['complexityMergeAt（4）必须小于 complexitySplitAt（4）', (t) => { t.complexityMergeAt = 4 }],
  ]
  for (const [expected, mutate] of cases) {
    const evaluation = makeBaseline()
    mutate(evaluation.thresholds)
    expectError(() => normalizeEvaluation(evaluation, sources), expected)
  }
  const notObject = makeBaseline()
  notObject.thresholds = null
  expectError(() => normalizeEvaluation(notObject, sources), 'thresholds 必须是对象')
  const missing = makeBaseline()
  delete missing.thresholds.complexitySplitAt
  expectError(() => normalizeEvaluation(missing, sources), 'thresholds.complexitySplitAt 必须是有限数字')
})

test('最终包数量必须在 1..maxItems 之间，maxItems 必须为正整数', () => {
  const sources = makeSources()
  const evaluation = makeBaseline()
  expectError(() => normalizeEvaluation(evaluation, sources, 1), '最终包数量 2 超过上限 maxItems=1')
  expectError(() => normalizeEvaluation(evaluation, sources, 0), 'maxItems 必须是正整数')
  expectError(() => normalizeEvaluation(evaluation, sources, 1.5), 'maxItems 必须是正整数')
  assert.equal(normalizeEvaluation(evaluation, sources, 2).packages.length, 2)

  const empty = makeBaseline()
  empty.packages = []
  expectError(() => normalizeEvaluation(empty, sources), 'packages 至少包含一个最终包')
})

// ---------- 依赖校验 ----------

test('dependsOn 引用不存在的包 id / 自依赖 / 成环会被拒绝', () => {
  const sources = makeSources()
  const unknown = makeBaseline()
  unknown.packages[1].dependsOn = ['ghost']
  expectError(() => normalizeEvaluation(unknown, sources), '最终包 p-flow 依赖了不存在的包 id：ghost')

  const self = makeBaseline()
  self.packages[1].dependsOn = ['p-flow']
  expectError(() => normalizeEvaluation(self, sources), '最终包 p-flow 不能依赖自己')

  const cycle = makeBaseline()
  cycle.packages[0].dependsOn = ['p-flow']
  expectError(() => normalizeEvaluation(cycle, sources), '最终包依赖存在循环：p-ui -> p-flow -> p-ui')

  const badType = makeBaseline()
  badType.packages[1].dependsOn = 'p-ui'
  expectError(() => normalizeEvaluation(badType, sources), 'packages[1].dependsOn 必须是最终包 id 数组')
})

// ---------- id 与 scope 合法性 ----------

test('非法 id（非法字符/包 id 重复）会被拒绝', () => {
  const sources = makeSources()
  const badPackageId = makeBaseline()
  badPackageId.packages[0].id = 'bad id'
  expectError(() => normalizeEvaluation(badPackageId, sources), 'packages[0].id 非法')

  const duplicatePackage = makeBaseline()
  duplicatePackage.packages[1].id = 'p-ui'
  expectError(() => normalizeEvaluation(duplicatePackage, sources), '最终包 id 重复：p-ui')

  const badSourceId = makeSources()
  badSourceId[0].id = '-bad'
  expectError(() => normalizeEvaluation(makeBaseline(), badSourceId), 'sourceItems[0].id 非法')
})

test('非法 writeScopes（空数组/空串/相对路径逃逸/绝对路径/盘符/C 盘/非字符串）会被拒绝', () => {
  const sources = makeSources()

  const mutatePackageScope = (scope) => {
    const evaluation = makeBaseline()
    evaluation.packages[1].writeScopes = [scope]
    return evaluation
  }
  expectError(() => normalizeEvaluation(mutatePackageScope(''), sources), '不能为空')
  expectError(() => normalizeEvaluation(mutatePackageScope('lib/../x.js'), sources), 'packages[1].writeScopes 非法')
  expectError(() => normalizeEvaluation(mutatePackageScope('/abs/x.js'), sources), '禁止绝对路径、网络路径或 ~')
  expectError(() => normalizeEvaluation(mutatePackageScope('D:/proj/x.js'), sources), '禁止绝对路径、网络路径或 ~')
  expectError(() => normalizeEvaluation(mutatePackageScope('~rel'), sources), '禁止绝对路径、网络路径或 ~')
  expectError(() => normalizeEvaluation(mutatePackageScope('C:/proj/x.js'), sources), '[开发红线] packages[1].writeScopes 禁止使用 C 盘路径')
  expectError(() => normalizeEvaluation(mutatePackageScope('c:\\proj\\x.js'), sources), '[开发红线] packages[1].writeScopes 禁止使用 C 盘路径')
  expectError(() => normalizeEvaluation(mutatePackageScope(123), sources), 'packages[1].writeScopes 必须是字符串路径')

  const emptyScopes = makeBaseline()
  emptyScopes.packages[1].writeScopes = []
  expectError(() => normalizeEvaluation(emptyScopes, sources), 'packages[1].writeScopes 必须是非空数组')

  const badSourceScope = makeSources()
  badSourceScope[0].writeScopes = ['C:/proj/lib.js']
  expectError(() => normalizeEvaluation(makeBaseline(), badSourceScope), '[开发红线] sourceItems[0].writeScopes 禁止使用 C 盘路径')

  const absSourceScope = makeSources()
  absSourceScope[0].writeScopes = ['/abs/lib.js']
  expectError(() => normalizeEvaluation(makeBaseline(), absSourceScope), 'sourceItems[0].writeScopes 必须是工作区内的相对路径')

  const escapeSourceScope = makeSources()
  escapeSourceScope[0].writeScopes = ['lib/../lib.js']
  expectError(() => normalizeEvaluation(makeBaseline(), escapeSourceScope), 'sourceItems[0].writeScopes 非法')
})

// ---------- raw 形状错误不崩溃，转为清晰中文错误 ----------

test('raw 不是对象 / 不是合法 JSON / 缺字段或字段类型错误时给出清晰中文错误', () => {
  const sources = makeSources()
  expectError(() => normalizeEvaluation(null, sources), '评估结果 必须是对象')
  expectError(() => normalizeEvaluation([], sources), '评估结果 必须是对象')
  expectError(() => normalizeEvaluation('{bad json', sources), '评估结果不是合法 JSON')

  const shapeCases = [
    [(e) => { e.projectComplexity = 'high' }, 'projectComplexity 必须是有限数字'],
    [(e) => { e.projectComplexity = 2.5 }, 'projectComplexity 必须是 1-5 的整数'],
    [(e) => { e.thresholdReason = '' }, 'thresholdReason'],
    [(e) => { e.modules = 'none' }, 'modules 必须是模块评估数组'],
    [(e) => { e.modules[0] = null }, 'modules[0] 必须是对象'],
    [(e) => { e.modules[0].complexity = 0 }, 'modules[0].complexity 必须是 1-5 的整数'],
    [(e) => { e.modules[0].complexity = 1.5 }, 'modules[0].complexity 必须是 1-5 的整数'],
    [(e) => { e.modules[0].complexity = 6 }, 'modules[0].complexity 必须是 1-5 的整数'],
    [(e) => { e.modules[0].estimatedMinutes = 0 }, 'modules[0].estimatedMinutes 必须是大于 0 的数字'],
    [(e) => { e.modules[0].estimatedMinutes = '10' }, 'modules[0].estimatedMinutes 必须是有限数字'],
    [(e) => { e.modules[0].recommendation = 'other' }, 'modules[0].recommendation 必须是 "keep"、"split"、"merge" 之一'],
    [(e) => { e.modules[0].reason = '' }, 'modules[0].reason'],
    [(e) => { e.packages = 'none' }, 'packages 必须是最终包数组'],
    [(e) => { e.packages[0] = 'pkg' }, 'packages[0] 必须是对象'],
    [(e) => { delete e.packages[0].title }, 'packages[0].title'],
    [(e) => { e.packages[0].originalIds = [] }, 'packages[0].originalIds 必须是非空数组'],
    [(e) => { e.packages[0].estimatedMinutes = -1 }, 'packages[0].estimatedMinutes 必须是大于 0 的数字'],
    [(e) => { e.packages[0].complexity = 9 }, 'packages[0].complexity 必须是 1-5 的整数'],
    [(e) => { e.packages[0].recommendation = 'maybe' }, 'packages[0].recommendation 必须是 "keep"、"split"、"merge" 之一'],
    [(e) => { e.packages[0].reason = '' }, 'packages[0].reason'],
    [(e) => { e.packages[0].writeScopes = 'lib/util.js' }, 'packages[0].writeScopes 必须是非空数组'],
  ]
  for (const [mutate, expected] of shapeCases) {
    const evaluation = makeBaseline()
    mutate(evaluation)
    expectError(() => normalizeEvaluation(evaluation, sources), expected)
  }
})

test('原模块列表非法（空数组/非对象/缺 title）会被拒绝', () => {
  const evaluation = makeBaseline()
  expectError(() => normalizeEvaluation(evaluation, []), '原模块列表必须是非空数组')
  expectError(() => normalizeEvaluation(evaluation, [null]), 'sourceItems[0] 必须是对象')
  const sources = makeSources()
  delete sources[0].title
  expectError(() => normalizeEvaluation(evaluation, sources), 'sourceItems[0].title')
})

// ---------- 评估子agent输出解析 normalizeEvaluationResult ----------

test('normalizeEvaluationResult：structured 对象/JSON 字符串/输出文本围栏 JSON 均可解析', () => {
  const sources = makeSources()
  const evaluation = makeBaseline()

  const direct = normalizeEvaluationResult({ stopReason: 'completed', structured: evaluation, output: '' }, sources, 5)
  assert.equal(direct.packages.length, 2)

  const asString = normalizeEvaluationResult({ stopReason: 'completed', structured: JSON.stringify(evaluation), output: '' }, sources, 5)
  assert.equal(asString.packages.length, 2)

  const fenced = normalizeEvaluationResult(
    {
      stopReason: 'completed',
      structured: undefined,
      output: [{ type: 'text', text: '评估完成：\n```json\n' + JSON.stringify(evaluation) + '\n```' }],
    },
    sources,
    5,
  )
  assert.equal(fenced.packages.length, 2)

  const interspersed = normalizeEvaluationResult(
    { stopReason: 'completed', output: [{ text: '说明文字\n' + JSON.stringify(evaluation) + '\n结束' }] },
    sources,
    5,
  )
  assert.equal(interspersed.projectComplexity, 2)
})

test('normalizeEvaluationResult：异常结束或没有结构化结果会给出明确错误', () => {
  const sources = makeSources()
  const evaluation = makeBaseline()
  expectError(
    () => normalizeEvaluationResult({ stopReason: 'max_steps', structured: evaluation, output: '' }, sources, 5),
    '评估子agent未正常结束（stopReason=max_steps）',
  )
  expectError(
    () => normalizeEvaluationResult({ stopReason: 'failed', diagnostic: '模型失败', output: '' }, sources, 5),
    '评估子agent未正常结束（stopReason=failed，模型失败）',
  )
  expectError(
    () => normalizeEvaluationResult({ stopReason: 'completed', output: [{ text: '普通文字回复，没有 JSON' }] }, sources, 5),
    '没有返回结构化评估结果',
  )
  expectError(() => normalizeEvaluationResult(null, sources, 5), '没有返回结构化评估结果')
  expectError(
    () => normalizeEvaluationResult({ stopReason: 'completed', structured: {} }, sources, 5),
    'projectComplexity 必须是有限数字',
  )
  // 形状错误（数组）不算结构化结果，若没有输出文本则明确报错
  expectError(
    () => normalizeEvaluationResult({ stopReason: 'completed', structured: [], output: '' }, sources, 5),
    '没有返回结构化评估结果',
  )
})

// ---------- 提示词构建 ----------

test('buildEvaluationPrompt 包含用户要求、原模块信息与 schema 约束', () => {
  const sources = makeSources()
  const prompt = buildEvaluationPrompt({
    goal: '实现一个可视化配置面板',
    description: '需要支持拖拽排序',
    items: sources,
    maxItems: 12,
    cwd: 'F:\\DeepseekHarness\\dsh-dev-workflow',
    projectContext: '现有项目是 Node.js 插件',
  })
  for (const expected of [
    '实现一个可视化配置面板',
    '需要支持拖拽排序',
    'F:\\DeepseekHarness\\dsh-dev-workflow',
    '现有项目是 Node.js 插件',
    'maxItems=12',
    's1',
    's2',
    's3',
    'lib/util.js',
    'lib/workflow.js',
    'web/app.css',
    '原依赖：s1',
    '不在运行期自动派单',
    'originalIds 必须覆盖全部原模块 id',
    'writeScopes',
    'dependsOn',
    '自适应阈值',
    'thresholdReason',
    'complexitySplitAt',
    'EVALUATION_SCHEMA',
    'structured_output',
    '一个包 = 一个团队任务 = 一个 owner',
  ]) {
    assert.ok(prompt.includes(expected), `提示词应包含「${expected}」`)
  }
  assert.ok(!prompt.includes('estimateMinutes'), '提示词不应出现拼写错误的字段名 estimateMinutes')
  // 明确写出所有原模块 id 必须覆盖
  assert.ok(prompt.includes('每个原模块 id 必须至少出现在一个最终包的 originalIds 中'))
  // 大任务拆分、小模块合并、不依赖绝对固定阈值
  assert.ok(prompt.includes('大任务拆到单个子agent可控'))
  assert.ok(prompt.includes('无冲突的小模块合并成一个团队任务'))
  assert.ok(prompt.includes('阈值没有绝对固定值'))
  // 第 14 条：合理率与并行性硬性要求
  for (const expected of [
    '合理率与并行性（硬性要求）',
    '禁止为了刷合理率把任务塞成单包',
    '单线程',
    '包数 n 越大越要求各包能同时开工、工时均衡',
    'dependsOn 只表达真实的接口/数据前置',
    '无写冲突且可并行的包之间应删除非必要依赖',
    '收尾专属包',
    '输出前自算预估合理率 = 1 - busy/(n × makespan)',
    '合理率 < 0.5 必须重排（合并强串行的小包、删除非必要依赖、拆分收尾包）',
    '说明关键路径',
    'estimatedMinutes 要贴近真实工时并接近阈值上限',
  ]) {
    assert.ok(prompt.includes(expected), `提示词应包含合理率/并行性条款「${expected}」`)
  }
})

test('buildEvaluationPrompt：包含评估子agent只读与预算约束条款', () => {
  const sources = makeSources()
  const prompt = buildEvaluationPrompt({ goal: '目标', items: sources })
  for (const expected of [
    '只读与预算约束',
    '只读任务：不得修改或创建任何项目文件',
    '不得运行任何构建、测试、安装或包管理命令',
    '只读取理解项目复杂度所必需的最少信息',
    '不要通读整个插件源码',
    '不要重复读取同一文件',
    '优先使用目录列举、grep/搜索等轻量操作',
    '先根据已有输入与轻量探测给出评估结论',
    '不要创建子agent',
  ]) {
    assert.ok(prompt.includes(expected), `提示词应包含预算约束「${expected}」`)
  }
  // 原有只读说明保持不变
  assert.ok(prompt.includes('不要修改任何文件、不要写代码、不要运行开发/构建/安装命令'))
})

test('buildEvaluationPrompt：description 可回退到 background，cwd 可省略，非法参数报错', () => {
  const sources = makeSources()
  const fallback = buildEvaluationPrompt({ goal: '目标', background: '来自 background', items: sources })
  assert.ok(fallback.includes('来自 background'))
  assert.ok(fallback.includes('（未提供）'))
  assert.ok(fallback.includes('maxItems=50'))

  expectError(() => buildEvaluationPrompt(null), 'buildEvaluationPrompt 参数必须是对象')
  expectError(() => buildEvaluationPrompt({ items: sources }), 'goal')
  expectError(() => buildEvaluationPrompt({ goal: '', items: sources }), 'goal')
  expectError(() => buildEvaluationPrompt({ goal: '目标', items: [] }), '原模块列表必须是非空数组')
  expectError(() => buildEvaluationPrompt({ goal: '目标', items: sources, maxItems: 0 }), 'maxItems 必须是正整数')
})

// ---------- computePlanBalance（计划并行性与合理率纯函数） ----------

test('computePlanBalance：单包合理率 1、并行度 1，关键路径为自身', () => {
  assert.deepEqual(computePlanBalance([{ id: 'only', estimatedMinutes: 30 }]), {
    packageCount: 1,
    makespanMinutes: 30,
    busyMinutes: 30,
    totalWindowMinutes: 30,
    idleRatio: 0,
    reasonableRatio: 1,
    criticalPath: ['only'],
    criticalPathMinutes: 30,
    parallelWidth: 1,
  })
  // dependsOn 省略视为无依赖
  assert.equal(computePlanBalance([{ id: 'x', estimatedMinutes: 5 }]).reasonableRatio, 1)
})

test('computePlanBalance：n 个互不依赖的并行包合理率 1、并行度 n，关键路径取最长单包', () => {
  const balance = computePlanBalance([
    { id: 'a', estimatedMinutes: 10 },
    { id: 'b', estimatedMinutes: 10 },
    { id: 'c', estimatedMinutes: 10 },
  ])
  assert.equal(balance.packageCount, 3)
  assert.equal(balance.makespanMinutes, 10)
  assert.equal(balance.busyMinutes, 30)
  assert.equal(balance.totalWindowMinutes, 30)
  assert.equal(balance.idleRatio, 0)
  assert.equal(balance.reasonableRatio, 1)
  assert.equal(balance.parallelWidth, 3)
  assert.deepEqual(balance.criticalPath, ['a'])
  assert.equal(balance.criticalPathMinutes, 10)

  // 并行宽度只统计真正同时在执行的包：两个独立包 + 一个依赖链尾包
  const mixed = computePlanBalance([
    { id: 'big-a', estimatedMinutes: 50 },
    { id: 'big-b', estimatedMinutes: 50 },
    { id: 'util', estimatedMinutes: 17, dependsOn: ['big-a'] },
  ])
  assert.equal(mixed.parallelWidth, 2)
  assert.deepEqual(mixed.criticalPath, ['big-a', 'util'])
  assert.equal(mixed.makespanMinutes, 67)
  assert.ok(Math.abs(mixed.reasonableRatio - 117 / 201) < 1e-12)
})

test('computePlanBalance：串行链合理率 0.5、并行度 1，关键路径按执行顺序', () => {
  const balance = computePlanBalance([
    { id: 'p1', estimatedMinutes: 10 },
    { id: 'p2', estimatedMinutes: 10, dependsOn: ['p1'] },
  ])
  assert.equal(balance.packageCount, 2)
  assert.equal(balance.makespanMinutes, 20)
  assert.equal(balance.busyMinutes, 20)
  assert.equal(balance.totalWindowMinutes, 40)
  assert.equal(balance.idleRatio, 0.5)
  assert.equal(balance.reasonableRatio, 0.5)
  assert.equal(balance.criticalPathMinutes, 20)
  assert.deepEqual(balance.criticalPath, ['p1', 'p2'])
  assert.equal(balance.parallelWidth, 1)
})

test('computePlanBalance：4 包 DAG（a→c→d 链 + 独立 b）合理率与关键路径', () => {
  // a(10) → c(20) → d(20) 关键路径 50；b(10) 独立；busy=60，n=4，totalWindow=200，idle=140/200=0.7
  const balance = computePlanBalance([
    { id: 'a', estimatedMinutes: 10 },
    { id: 'b', estimatedMinutes: 10 },
    { id: 'c', estimatedMinutes: 20, dependsOn: ['a'] },
    { id: 'd', estimatedMinutes: 20, dependsOn: ['c'] },
  ])
  assert.equal(balance.packageCount, 4)
  assert.equal(balance.makespanMinutes, 50)
  assert.equal(balance.busyMinutes, 60)
  assert.equal(balance.totalWindowMinutes, 200)
  assert.equal(balance.idleRatio, 0.7)
  assert.ok(Math.abs(balance.reasonableRatio - 0.3) < 1e-12)
  assert.deepEqual(balance.criticalPath, ['a', 'c', 'd'])
  assert.equal(balance.criticalPathMinutes, 50)
  assert.equal(balance.parallelWidth, 2)
})

test('computePlanBalance 坏样本：环、未知依赖、重复 id、自依赖、非法输入/工时均返回 { error }', () => {
  const cycle = computePlanBalance([
    { id: 'a', estimatedMinutes: 10, dependsOn: ['b'] },
    { id: 'b', estimatedMinutes: 10, dependsOn: ['a'] },
  ])
  assert.match(cycle.error, /循环：a -> b -> a/)

  const selfCycle = computePlanBalance([{ id: 'a', estimatedMinutes: 10, dependsOn: ['b'] }, { id: 'b', estimatedMinutes: 10, dependsOn: ['b'] }])
  assert.ok(typeof selfCycle.error === 'string')

  assert.match(computePlanBalance([{ id: 'a', estimatedMinutes: 10, dependsOn: ['ghost'] }]).error, /不存在的包 id：ghost/)
  assert.match(computePlanBalance([{ id: 'a', estimatedMinutes: 10 }, { id: 'a', estimatedMinutes: 5 }]).error, /id 重复：a/)
  assert.match(computePlanBalance([{ id: 'a', estimatedMinutes: 10, dependsOn: ['a'] }]).error, /不能依赖自己/)
  assert.match(computePlanBalance([]).error, /至少需要 1 个最终包/)
  assert.match(computePlanBalance('x').error, /必须是最终包数组/)
  assert.match(computePlanBalance([{ id: 'a', estimatedMinutes: 0 }]).error, /estimatedMinutes 必须是有限正数/)
  assert.match(computePlanBalance([{ id: 'a', estimatedMinutes: 10, dependsOn: 'a' }]).error, /dependsOn 必须是包 id 数组/)
  assert.match(computePlanBalance([{ id: '', estimatedMinutes: 10 }]).error, /id 必须是非空字符串/)
  assert.match(computePlanBalance([null]).error, /必须是对象/)
})

// ---------- evaluationToFlowItems ----------

test('evaluationToFlowItems 校验重复包 id 与非法 scope，拒绝空 packages', () => {
  const { sources, evaluation } = makeSingleKeep()
  const normalized = normalizeEvaluation(evaluation, sources, 1)

  const duplicate = clone(normalized)
  duplicate.packages.push(clone(duplicate.packages[0]))
  expectError(() => evaluationToFlowItems(duplicate), '最终包 id 重复：p1')

  const badScope = clone(normalized)
  badScope.packages[0].writeScopes = ['C:/proj/x.js']
  expectError(() => evaluationToFlowItems(badScope), '[开发红线] packages[0].writeScopes 禁止使用 C 盘路径')

  expectError(() => evaluationToFlowItems({}), '评估结果缺少非空 packages 数组')
  expectError(() => evaluationToFlowItems({ packages: [] }), '评估结果缺少非空 packages 数组')
  expectError(() => evaluationToFlowItems(null), '评估结果 必须是对象')
})

test('evaluationToFlowItems 输出可直接作为 flow items：字段齐全且为独立副本', () => {
  const { sources, evaluation } = makeSplitScenario()
  const normalized = normalizeEvaluation(evaluation, sources, 3)
  const items = evaluationToFlowItems(normalized)
  for (const item of items) {
    for (const key of ['id', 'title', 'module', 'description', 'writeScopes', 'dependsOn', 'status', 'tests', 'notes', 'teamTaskId', 'estimatedMinutes', 'complexity', 'originalIds', 'recommendation', 'reason']) {
      assert.ok(Object.hasOwn(item, key), `flow item 应包含字段 ${key}`)
    }
  }
  // 修改转换结果不影响原评估对象
  items[0].writeScopes.push('lib/work/extra.js')
  items[0].originalIds.push('ghost')
  assert.deepEqual(normalized.packages[0].writeScopes, ['lib/work/a.js'])
  assert.deepEqual(normalized.packages[0].originalIds, ['big'])
})
