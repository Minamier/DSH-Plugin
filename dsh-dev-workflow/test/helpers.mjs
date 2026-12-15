import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TEST_TMP_ROOT = path.join(PLUGIN_ROOT, '.tmp')

export function makeTmp(t, prefix = 'dsh-dev-workflow-') {
  fs.mkdirSync(TEST_TMP_ROOT, { recursive: true })
  const dir = fs.mkdtempSync(path.join(TEST_TMP_ROOT, prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

export class FakeTeamService {
  constructor() {
    this.enabled = new Map()
    this.tasks = new Map()
    this.sequence = 0
  }

  isEnabled(agent) {
    return this.enabled.get('root1') === true
  }

  async setEnabled(agent, enabled) {
    this.enabled.set('root1', enabled === true)
  }

  view(task) {
    return {
      id: task.id,
      revision: task.revision,
      subject: task.subject,
      description: task.description,
      status: task.status,
      blockedBy: [...task.blockedBy],
      writeScopes: [...task.writeScopes],
      ownerId: task.ownerId,
      ownerName: task.ownerId,
      ready: true,
      writeScopeWarnings: [],
    }
  }

  async createTask(caller, request) {
    const task = {
      id: `task-${++this.sequence}`,
      revision: 0,
      subject: request.subject,
      description: request.description || '',
      status: 'pending',
      blockedBy: request.blockedBy ? [...request.blockedBy] : [],
      writeScopes: request.writeScopes ? [...request.writeScopes] : [],
      ownerId: undefined,
    }
    this.tasks.set(task.id, task)
    return this.view(task)
  }

  async getTask(caller, id) {
    const task = this.tasks.get(id)
    if (!task) throw new Error(`team task not found: ${id}`)
    return this.view(task)
  }

  async listTasks() {
    return [...this.tasks.values()].map((task) => this.view(task))
  }

  async updateTask(caller, request) {
    const task = this.tasks.get(request.taskId)
    if (!task) throw new Error(`team task not found: ${request.taskId}`)
    if (task.revision !== request.expectedRevision) throw new Error('team task revision conflict')
    if (request.action === 'delete') {
      task.status = 'deleted'
      task.revision += 1
    } else if (request.action === 'claim') {
      task.ownerId = caller.id
      task.status = 'in_progress'
      task.revision += 1
    } else if (request.action === 'complete') {
      task.status = 'completed'
      task.ownerId = caller.id
      task.revision += 1
    } else if (request.action === 'reopen') {
      task.status = 'in_progress'
      task.revision += 1
    }
    return this.view(task)
  }

  completeBy(taskId, ownerId = 'sub1') {
    const task = this.tasks.get(taskId)
    if (!task) throw new Error(`team task not found: ${taskId}`)
    task.status = 'completed'
    task.ownerId = ownerId
    task.revision += 1
  }
}

function parsePromptItems(promptText) {
  const lines = String(promptText || '').split(/\r?\n/)
  const items = []
  let inList = false
  let current = null
  for (const line of lines) {
    if (line.startsWith('## 原始模块清单')) {
      inList = true
      continue
    }
    if (!inList) continue
    if (line.startsWith('## ')) break
    const head = line.match(/^- (\S+) — (.+?)(?:（模块：(.+)）)?$/)
    if (head) {
      current = {
        id: head[1],
        title: head[2],
        module: head[3] || '',
        description: '',
        writeScopes: [],
        dependsOn: [],
      }
      items.push(current)
      continue
    }
    if (!current) continue
    const description = line.match(/^ {2}说明：(.+)$/)
    if (description) {
      current.description = description[1]
      continue
    }
    const scopes = line.match(/^ {2}writeScopes：(.+)$/)
    if (scopes) {
      current.writeScopes = scopes[1].split(/\s*,\s*/).map((value) => value.trim()).filter(Boolean)
      continue
    }
    const deps = line.match(/^ {2}原依赖：(.*)$/)
    if (deps) {
      const value = deps[1].trim()
      current.dependsOn = value && value !== '无' ? value.split(/\s*,\s*/).map((entry) => entry.trim()).filter(Boolean) : []
    }
  }
  return items
}

/** 由评估提示词中的原始模块清单生成合法的 identity 评估结果（不拆分、不合并）。 */
export function buildIdentityEvaluation(promptText) {
  const sources = parsePromptItems(promptText)
  if (sources.length === 0) throw new Error('无法从评估提示词中解析原始模块清单')
  const thresholds = {
    splitMinutes: 120,
    mergeMinutes: 20,
    maxPackageMinutes: 60,
    complexitySplitAt: 4,
    complexityMergeAt: 2,
  }
  const modules = sources.map((source) => ({
    id: source.id,
    complexity: 2,
    estimatedMinutes: 10,
    recommendation: 'keep',
    reason: '测试默认评估：模块规模适中且独立，无需拆分或合并',
  }))
  const packages = sources.map((source) => ({
    id: source.id,
    title: source.title,
    module: source.module || undefined,
    description: source.description || undefined,
    writeScopes: [...source.writeScopes],
    dependsOn: [...source.dependsOn],
    originalIds: [source.id],
    estimatedMinutes: 10,
    complexity: 2,
    recommendation: 'keep',
    reason: '测试默认评估：保持原模块为独立工作包',
  }))
  return {
    projectComplexity: 2,
    thresholdReason: '测试默认阈值：中等复杂度项目，按标准工时与复杂度阈值评估',
    thresholds,
    modules,
    packages,
  }
}

export function makeWorld(t) {
  const cwd = makeTmp(t, 'dsh-dev-workflow-cwd-')
  const stateDir = makeTmp(t, 'dsh-dev-workflow-state-')
  const events = []
  const session = {
    header: { cwd },
    events,
    append(type, data) {
      events.push({ type, data: structuredClone(data) })
    },
  }
  const root = {
    id: 'root1',
    isRoot: true,
    session,
    steered: [],
    steer(message) {
      this.steered.push(message)
    },
  }
  const sub = {
    id: 'sub1',
    isRoot: false,
    session,
    steered: [],
    steer(message) {
      this.steered.push(message)
    },
  }
  const team = new FakeTeamService()
  const tools = []
  const guards = []
  const sections = []
  const listeners = []
  const activations = []
  const disposed = []
  const logs = []
  const reviewState = {
    result: {
      stopReason: 'completed',
      structured: {
        verdict: 'pass',
        summary: 'all good',
        tests: 'npm test passed',
        screenshots: 'ok',
        blockingIssues: [],
      },
    },
  }
  const evaluationState = {
    // null 表示按评估提示词自动生成 identity 评估；可设为合法评估对象、完整 result，或 (spec) => result/Promise
    value: null,
  }
  const provider = { capabilities: { outputSchema: true } }
  const isEvaluationSpec = (spec) => spec?.label === '任务评估' || spec?.outputSchema?.properties?.projectComplexity !== undefined
  const ctx = {
    tools: {
      register(tool) {
        tools.push(tool)
        return () => {}
      },
      guard(fn) {
        guards.push(fn)
        return () => {}
      },
    },
    systemPrompt: {
      section(section) {
        sections.push(section)
        return () => {}
      },
    },
    on(event, fn) {
      listeners.push({ event, fn })
      return () => {}
    },
    logger() {
      return {
        warn: (message) => logs.push(message),
        info: (message) => logs.push(message),
      }
    },
    subagents: {
      rootOf(agent) {
        return agent.isRoot ? agent : root
      },
      getProvider(providerName) {
        return providerName === 'spawn' ? provider : undefined
      },
      async startActivation(spec) {
        activations.push(spec)
        let resultPromise
        if (isEvaluationSpec(spec)) {
          const override = evaluationState.value
          let produced
          if (typeof override === 'function') {
            try {
              produced = override(spec)
            } catch (error) {
              produced = Promise.reject(error)
            }
          } else if (override && typeof override === 'object') {
            produced = override
          } else {
            const promptText = (spec.prompt || []).map((block) => block.text || '').join('\n')
            produced = { stopReason: 'completed', structured: buildIdentityEvaluation(promptText) }
          }
          const settle = (value) => {
            if (value && typeof value === 'object' && ('structured' in value || 'stopReason' in value || 'output' in value)) return value
            return { stopReason: 'completed', structured: value }
          }
          if (produced && typeof produced === 'object' && typeof produced.then !== 'function'
            && ('structured' in produced || 'stopReason' in produced || 'output' in produced)) {
            resultPromise = Promise.resolve(produced)
          } else if (typeof produced === 'string') {
            resultPromise = Promise.resolve({ stopReason: 'completed', output: produced })
          } else {
            resultPromise = Promise.resolve(produced).then(settle)
          }
        } else {
          resultPromise = Promise.resolve(reviewState.result)
        }
        const activation = {
          childId: `child-${activations.length}`,
          name: spec.name,
          result: resultPromise,
          dispose: async () => {
            disposed.push(activation)
          },
        }
        return activation
      },
    },
    agentTeams: team,
  }
  return {
    cwd,
    stateDir,
    session,
    events,
    root,
    sub,
    team,
    tools,
    guards,
    sections,
    listeners,
    activations,
    disposed,
    logs,
    reviewState,
    evaluationState,
    setEvaluation(value) {
      evaluationState.value = value
    },
    provider,
    ctx,
    emit(event, payload) {
      for (const listener of listeners) {
        if (listener.event === event) listener.fn(payload)
      }
    },
  }
}

export function passReview(overrides = {}) {
  return {
    stopReason: 'completed',
    structured: {
      verdict: 'pass',
      summary: 'all good',
      tests: 'npm test passed',
      screenshots: 'ok',
      blockingIssues: [],
      ...overrides,
    },
  }
}

export function failReview(issue = 'unit test broken') {
  return {
    stopReason: 'completed',
    structured: {
      verdict: 'fail',
      summary: 'review failed',
      tests: 'npm test failed',
      screenshots: '',
      blockingIssues: [{ title: 'test', detail: issue }],
    },
  }
}

export function steerText(world) {
  const last = world.root.steered.at(-1)
  if (!last) return ''
  return last.content.map((block) => block.text || '').join('\n')
}
