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
} from './util.js'
import { WorkflowStore } from './state.js'
import {
  createSubagentHideStore,
  resolveSubagentHideConfig,
} from './subagent-hide-store.js'
import { normalizeReviewResult, runReview } from './review.js'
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

function normalizeTests(value, label) {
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
      if (test.summary.length > 1000) throw new WorkflowError(`${label}[${index}].summary 最长 1000 字符`)
      summary = test.summary.trim()
    }
    return { command, result: test.result, summary }
  })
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
    createdAt: now,
    updatedAt: now,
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

function formatActualMetrics(flow) {
  const metrics = flow?.metrics
  if (!metrics || typeof metrics !== 'object') return '实测任务合理率：不可用（空转比例：不可用）；实测空转：暂无空转指标（旧流程）'
  if (metrics.actualFrozen !== true) return '实测任务合理率：待全部模块完成后计算（空转比例：待全部模块完成后计算）；实测空转：待全部模块完成后计算'
  if (!metrics.actual) return '实测任务合理率：不可用（空转比例：不可用）；实测空转：暂无可用数据（未观察到执行子agent）'
  return `实测任务合理率 ${formatReasonablePercent(metrics.actual)}（空转比例 ${formatIdlePercent(metrics.actual)}）；${describeMetrics(metrics.actual)}`
}

function formatTests(item) {
  if (!item.tests.length) return '无'
  return item.tests.map((test) => `\`${test.command}\`→${test.result}${test.summary ? `（${test.summary}）` : ''}`).join('；')
}

function formatPlanCreated(flow) {
  const lines = []
  lines.push(`开发流程已创建：${flow.goal}`)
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
  const lines = []
  lines.push(`已更新开发流程「${flow.goal}」（revision ${flow.revision}，任务栏已同步）。`)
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
    lines.push('全部模块已完成。现在结束本轮，插件会自动运行独立测试审核（最多 3 轮）。')
  } else {
    lines.push('仍有未完成模块：继续委派队友完成，每完成一个立即调用 dev_update。')
  }
  return lines.join('\n')
}

function formatBlockingIssues(review) {
  if (!review) return ''
  const lines = [`审核结论：${review.summary}`]
  const issues = Array.isArray(review.blockingIssues) ? review.blockingIssues : []
  if (issues.length) {
    lines.push('阻断问题：')
    issues.forEach((issue, index) => lines.push(`${index + 1}. ${issue.title}：${issue.detail}`))
  }
  if (review.tests) lines.push(`测试核查：${review.tests}`)
  if (review.screenshots) lines.push(`截图核查：${review.screenshots}`)
  return lines.join('\n')
}

export class DevWorkflowManager {
  constructor(ctx, config = {}) {
    this.ctx = ctx
    this.config = {
      maxItems: Number.isInteger(config.maxItems) ? Math.min(Math.max(config.maxItems, 1), 100) : 50,
      maxReviewRounds: Number.isInteger(config.maxReviewRounds) ? Math.min(Math.max(config.maxReviewRounds, 1), 10) : 3,
      reviewTimeoutMs: Number.isFinite(config.reviewTimeoutMs) ? Math.max(config.reviewTimeoutMs, 30000) : 10 * 60 * 1000,
      evalTimeoutMs: Number.isFinite(config.evalTimeoutMs) && config.evalTimeoutMs > 0 ? config.evalTimeoutMs : 10 * 60 * 1000,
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
    // 观察到的子agent父子链：child session id -> parentSessionId（含评估/审核子agent，用于向上回溯树根）
    this.parentById = new Map()
    // 已记录到某个根 flow 的 runId -> root session id（仅内存加速；持久化记录在 flow.subagentRuns）
    this.rootByRunId = new Map()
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
    if (!subagents || typeof subagents.getProvider !== 'function' || typeof subagents.startActivation !== 'function') {
      throw new WorkflowError('子agent服务不可用，无法启动独立任务评估子agent')
    }
    const provider = subagents.getProvider('spawn')
    if (!provider) {
      throw new WorkflowError('spawn 子agent provider 不可用，无法启动独立任务评估子agent')
    }
    if (provider.capabilities?.outputSchema !== true) {
      throw new WorkflowError('spawn 子agent provider 不支持结构化输出（outputSchema），无法启动独立任务评估子agent')
    }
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
        activation = await subagents.startActivation({
          provider: 'spawn',
          label: '任务评估',
          name,
          parent: root,
          prompt: [{ type: 'text', text: promptText }],
          outputSchema: EVALUATION_SCHEMA,
          delivery: 'caller',
          signal: combo.signal,
        })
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
        if (error instanceof WorkflowError) throw error
        throw new WorkflowError(`评估结果校验失败：${formatError(error)}`)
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
    const sourceItems = flow.items.map((item) => ({
      id: item.id,
      title: item.title,
      module: item.module,
      description: item.description,
      writeScopes: [...item.writeScopes],
      dependsOn: [...item.dependsOn],
    }))
    // 独立评估子agent：失败时直接抛错，不创建 Team 任务、不写 state、不写 todo（fail-closed）
    const evaluation = await this.evaluatePlan(root, flow, sourceItems, signal)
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
    const state = this.store.load(root.id)
    const flow = state?.flow
    if (!state || !flow) throw new WorkflowError('当前没有开发流程；请先调用 dev_plan')
    if (flow.status === 'reviewing') throw new WorkflowError('独立测试审核正在进行中，请等待审核结果，不要修改任务状态')
    if (flow.status !== 'active') {
      throw new WorkflowError(`当前开发流程已结束（状态=${flow.status}）；如需继续开发或开始新的开发任务，请调用 dev_plan 创建新流程`)
    }
    if (!args || typeof args !== 'object') throw new WorkflowError('dev_update 参数必须是对象')
    const draft = structuredClone(flow)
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
          const tests = normalizeTests(patch.tests, `items[${index}].tests`)
          if (JSON.stringify(tests) !== JSON.stringify(item.tests)) {
            item.tests = tests
            itemChanged = true
          }
        }
        if (patch.notes !== undefined) {
          if (typeof patch.notes !== 'string') throw new WorkflowError(`items[${index}].notes 必须是字符串`)
          const notes = patch.notes.trim()
          if (notes.length > 4000) throw new WorkflowError(`items[${index}].notes 最长 4000 字符`)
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
      const cwd = workspaceCwd(root)
      for (const raw of args.screenshots) {
        const resolved = validateScreenshot(cwd, raw)
        if (!draft.screenshots.includes(resolved)) {
          draft.screenshots.push(resolved)
          changed = true
        }
      }
    }
    if (args.summary !== undefined) {
      if (typeof args.summary !== 'string') throw new WorkflowError('summary 必须是字符串')
      const summary = args.summary.trim()
      if (summary.length > 4000) throw new WorkflowError('summary 最长 4000 字符')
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
      if (this.config.team) await this.assertTeamDone(root, item)
    }
    if (newItems.length) await this.createTeamTasks(root, draft.items, newItems, signal)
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
    const teamEnabled = this.teamEnabled(root)
    const tasks = await this.getTeamTasks(root)
    const lines = []
    lines.push(`开发流程：${flow.goal}`)
    if (flow.description) lines.push(`说明：${flow.description}`)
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
    if (flow.evaluation && typeof flow.evaluation === 'object') {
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
    } else {
      lines.push('- 暂无评估数据（旧流程）')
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
    if (flow.review) {
      lines.push(`最近审核（第 ${flow.review.round} 轮，revision ${flow.review.revision}）：${flow.review.verdict === 'pass' ? '通过' : '未通过'}`)
      lines.push(formatBlockingIssues(flow.review))
    } else {
      lines.push('最近审核：无')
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
      if (this.config.team) {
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
          this.steer(root, `[开发流程] 所有模块已标记完成，但还缺少完成证据：${evidenceIssue}。请用 dev_update 补齐证据（状态仍为 active），然后结束本轮触发独立测试审核。`)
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
        flow.updatedAt = now
        this.store.save(root.id, state)
        this.steer(root, `[开发流程] 上一轮独立审核未通过，且本轮停轮前任务证据没有变化（revision ${flow.revision}）。流程已终止（未通过）。请停止修改与重试，如实向用户汇报审核阻断问题；若修复需要新工作，请通过 dev_plan 新建流程。`)
        return
      }
      flow.status = 'reviewing'
      flow.round += 1
      flow.nudgedRevision = null
      flow.evidenceNudged = false
      flow.updatedAt = new Date().toISOString()
      this.store.save(root.id, state)
      this.reviews.add(root.id)
      try {
        const teamTasks = this.config.team ? await this.getTeamTasks(root) : []
        const result = await runReview({
          subagents: this.ctx.subagents,
          root,
          flow,
          teamTasks: teamTasks ?? [],
          signal: payload?.signal,
          timeoutMs: this.config.reviewTimeoutMs,
        })
        const normalized = normalizeReviewResult(result)
        const now = new Date().toISOString()
        flow.review = { ...normalized, round: flow.round, revision: flow.revision, at: now }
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
        const message = `独立测试审核执行失败：${formatError(error)}`
        flow.review = {
          verdict: 'fail',
          summary: message,
          tests: '',
          screenshots: '',
          blockingIssues: [{ title: '独立审核执行失败', detail: message }],
          round: flow.round,
          revision: flow.revision,
          at: now,
        }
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
}
