import { WorkflowError, workspaceCwd, formatError } from './util.js'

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
          title: { type: 'string' },
          detail: { type: 'string' },
        },
      },
    },
  },
}

export function buildReviewPrompt({ flow, root, teamTasks, cwd }) {
  const lines = []
  lines.push('你是独立的测试与审核子agent，负责验证主 agent 完成的开发任务。')
  lines.push('不要修改任何生产代码、测试文件或配置，也不要修复问题；你只负责独立测试、检查证据并给出审核结论。不要创建子agent。')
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
    if (item.notes) lines.push(`  主 agent 备注：${item.notes}`)
    if (item.teamTaskId) lines.push(`  Team 任务：${item.teamTaskId}`)
    if (item.tests.length) {
      for (const test of item.tests) {
        lines.push(`  声明的测试：\`${test.command}\` → ${test.result}${test.summary ? `（${test.summary}）` : ''}`)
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
    lines.push(flow.summary)
  }
  if (Array.isArray(teamTasks) && teamTasks.length) {
    lines.push('')
    lines.push('## Team 任务板')
    for (const task of teamTasks) {
      if (task.status === 'deleted') continue
      lines.push(`- ${task.id} [${task.status}] ${task.subject}（owner: ${task.ownerName || task.ownerId || '未认领'}）`)
    }
  }
  lines.push('')
  lines.push('## 你必须完成的检查')
  lines.push('1. 不要相信主 agent 的转述：逐个模块重新运行其声明的测试命令（以及必要的相关测试/构建），确认全部通过；如命令无法运行，记录为阻断问题。')
  lines.push('2. 检查代码改动：运行只读的 git 查看命令（如 git status、git diff）、阅读相关文件，确认实现完整、正确、没有明显回归、没有超出模块声明范围改动。')
  lines.push('3. 若有 UI 截图要求：确认列出的截图文件真实存在且不是伪造/占位图；用图片读取能力查看截图内容，确认它展示了模块对应的真实 UI 状态。缺少、打不开或不相关的截图都算阻断问题。')
  lines.push('4. 对照用户的开发目标和模块清单检查是否有遗漏。')
  lines.push('')
  lines.push('只有全部测试通过、证据充分且没有任何阻断问题时，verdict 才能是 "pass"；否则必须是 "fail"，并在 blockingIssues 中列出具体、可操作的问题（每条包含 title 和 detail）。')
  lines.push('最后必须调用 structured_output 工具一次，提交一个对象：{"verdict":"pass"或"fail","summary":"总体结论","tests":"你实际运行的测试命令与结果","screenshots":"截图核查结果","blockingIssues":[{"title":"...","detail":"..."}]}。普通文本回复不算完成审核。')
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

function extractJsonFromOutput(output) {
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
  const candidates = [text]
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence) candidates.unshift(fence[1].trim())
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate)
      if (parsed && typeof parsed === 'object') return parsed
    } catch {
      // try next candidate
    }
  }
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(text.slice(start, end + 1))
      if (parsed && typeof parsed === 'object') return parsed
    } catch {
      // fall through
    }
  }
  return null
}

export function normalizeReviewResult(result) {
  const stopReason = result?.stopReason
  let data = result?.structured
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data)
    } catch {
      data = null
    }
  }
  if (!data || typeof data !== 'object') data = extractJsonFromOutput(result?.output)
  if (!data || typeof data !== 'object') {
    return {
      verdict: 'fail',
      summary: `审核子agent没有返回结构化结果（stopReason=${stopReason ?? 'unknown'}${result?.diagnostic ? `，${result.diagnostic}` : ''}）`,
      tests: '',
      screenshots: '',
      blockingIssues: [{ title: '缺少结构化审核结果', detail: '审核子agent必须调用 structured_output 工具返回 verdict/summary/tests/screenshots/blockingIssues。' }],
    }
  }
  const rawBlocking = Array.isArray(data.blockingIssues) ? data.blockingIssues : []
  const blockingIssues = rawBlocking.map((entry) => {
    if (typeof entry === 'string') return { title: entry.slice(0, 200), detail: entry.slice(0, 2000) }
    if (entry && typeof entry === 'object') {
      return {
        title: String(entry.title ?? '阻断问题').slice(0, 200),
        detail: String(entry.detail ?? '').slice(0, 2000),
      }
    }
    return { title: '阻断问题', detail: String(entry) }
  })
  let verdict = data.verdict === 'pass' ? 'pass' : 'fail'
  let summary = typeof data.summary === 'string' && data.summary.trim() ? data.summary.trim() : (verdict === 'pass' ? '审核通过' : '审核未通过')
  if (verdict === 'pass' && blockingIssues.length > 0) {
    verdict = 'fail'
    summary = `${summary}（存在阻断问题，按未通过处理）`
  }
  if (stopReason && stopReason !== 'completed') {
    const diagnostic = typeof result.diagnostic === 'string' && result.diagnostic ? `：${result.diagnostic}` : ''
    return {
      verdict: 'fail',
      summary: `审核子agent未正常结束（stopReason=${stopReason}）${diagnostic}；${summary}`,
      tests: toText(data.tests),
      screenshots: toText(data.screenshots),
      blockingIssues: blockingIssues.length ? blockingIssues : [{ title: '审核未正常结束', detail: `stopReason=${stopReason}` }],
    }
  }
  if (verdict === 'fail' && blockingIssues.length === 0) blockingIssues.push({ title: '审核未通过', detail: summary })
  return {
    verdict,
    summary,
    tests: toText(data.tests),
    screenshots: toText(data.screenshots),
    blockingIssues,
  }
}

export async function runReview({ subagents, root, flow, teamTasks, signal, timeoutMs }) {
  if (!subagents || typeof subagents.getProvider !== 'function' || typeof subagents.startActivation !== 'function') {
    throw new WorkflowError('子agent服务不可用，无法创建独立测试审核子agent')
  }
  const provider = subagents.getProvider('spawn')
  if (!provider) throw new WorkflowError('spawn 子agent provider 不可用，无法创建独立测试审核子agent')
  if (provider.capabilities && provider.capabilities.outputSchema !== true) {
    throw new WorkflowError('spawn 子agent provider 不支持结构化输出（outputSchema），无法进行独立审核')
  }
  const timeout = AbortSignal.timeout(timeoutMs)
  const reviewSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  const cwd = workspaceCwd(root)
  const prompt = buildReviewPrompt({ flow, root, teamTasks, cwd })
  let activation
  try {
    activation = await subagents.startActivation({
      provider: 'spawn',
      label: '独立测试审核',
      name: `dev-review-${flow.round}-${Date.now().toString(36)}`.slice(0, 32),
      parent: root,
      prompt: [{ type: 'text', text: prompt }],
      signal: reviewSignal,
      outputSchema: REVIEW_SCHEMA,
      delivery: 'caller',
    })
  } catch (error) {
    throw new WorkflowError(`无法启动独立测试审核子agent：${formatError(error)}`)
  }
  try {
    return await activation.result
  } catch (error) {
    throw new WorkflowError(`独立测试审核子agent执行失败：${formatError(error)}`)
  } finally {
    try {
      await activation.dispose()
    } catch {
      // disposal failure must not hide the review result
    }
  }
}
