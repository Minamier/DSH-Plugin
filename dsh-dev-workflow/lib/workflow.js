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
import { normalizeReviewResult, runReview } from './review.js'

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
  }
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

function formatTests(item) {
  if (!item.tests.length) return '无'
  return item.tests.map((test) => `\`${test.command}\`→${test.result}${test.summary ? `（${test.summary}）` : ''}`).join('；')
}

function formatPlanCreated(flow) {
  const lines = []
  lines.push(`开发流程已创建：${flow.goal}`)
  lines.push(`任务栏已同步（任务完成会自动更新为绿色完成）：`)
  lines.push(...flow.items.map(formatItemLine))
  lines.push(`- 团队模式：已开启；已为 ${flow.items.length} 个模块创建团队任务。`)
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
      team: config.team !== false,
    }
    this.store = new WorkflowStore(config.stateDir)
    this.reviews = new Set()
  }

  log(level, message) {
    try {
      const logger = this.ctx.logger?.('dsh-dev-workflow')
      if (logger && typeof logger[level] === 'function') logger[level](message)
    } catch {
      // logging must never break the workflow
    }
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

  async createPlan(agent, args, signal) {
    const root = this.requireRoot(agent)
    const cwd = workspaceCwd(root)
    if (isCDriveLocation(cwd)) {
      throw new WorkflowError(`[开发红线] 当前工作区在 C 盘（${cwd}），禁止在 C 盘进行任何开发。请把项目放在非 C 盘目录后再开始开发流程。`)
    }
    const state = this.store.ensure(root.id)
    if (state.flow && (state.flow.status === 'active' || state.flow.status === 'reviewing')) {
      throw new WorkflowError(`已存在进行中的开发流程「${state.flow.goal}」；请用 dev_update 更新进度，或用 dev_status 查看状态。不要在开发流程中直接改代码。`)
    }
    const flow = normalizePlanFlow(args, this.config.maxItems)
    if (this.config.team) {
      await this.ensureTeam(root, signal)
      await this.createTeamTasks(root, flow.items, flow.items, signal)
    }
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
