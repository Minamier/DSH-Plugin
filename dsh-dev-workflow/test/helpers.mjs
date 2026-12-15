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
  const provider = { capabilities: { outputSchema: true } }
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
        const activation = {
          childId: `child-${activations.length}`,
          name: spec.name,
          result: Promise.resolve(reviewState.result),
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
    ctx,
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
