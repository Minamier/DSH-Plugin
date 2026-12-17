import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const STORE_VERSION = 1

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export const KNOWN_ISSUE_STATUSES = ['open', 'fixed', 'unresolved']

function normalizeBlockingIssueEntry(raw) {
  if (typeof raw === 'string') {
    const title = raw.trim().slice(0, 200)
    return title ? { title, detail: '' } : null
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const title = String(raw.title ?? '').trim().slice(0, 200) || '阻断问题'
  const detail = String(raw.detail ?? '').slice(0, 2000)
  const entry = { title, detail }
  if (typeof raw.id === 'string' && raw.id.trim()) entry.id = raw.id.trim().slice(0, 80)
  return entry
}

/**
 * 归一化 blockingIssues 快照（用于 reviewMemory.rounds[].blockingIssues）。
 */
export function normalizeBlockingIssues(value) {
  if (!Array.isArray(value)) return []
  return value.map(normalizeBlockingIssueEntry).filter(Boolean)
}

/**
 * 归一化已知问题列表（flow.knownIssues）。
 * 结构：[{ id, title, detail, status: 'open'|'fixed'|'unresolved', source, round }]
 * 缺失/非法输入一律回退为空数组，保证旧流程兼容。
 */
export function normalizeKnownIssues(value) {
  if (!Array.isArray(value)) return []
  const out = []
  const seen = new Set()
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim().slice(0, 200) : ''
    let id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 80) : ''
    if (!id && !title) continue
    if (!id) id = `KI-${out.length + 1}`
    const key = id.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      id,
      title: title || id,
      detail: typeof raw.detail === 'string' ? raw.detail.slice(0, 2000) : '',
      status: KNOWN_ISSUE_STATUSES.includes(raw.status) ? raw.status : 'open',
      source: typeof raw.source === 'string' && raw.source.trim() ? raw.source.trim().slice(0, 60) : 'review',
      round: Number.isInteger(raw.round) && raw.round >= 0 ? raw.round : 0,
    })
  }
  return out
}

/**
 * 归一化审核轮次记忆（flow.reviewMemory）。
 * 结构：{ rounds: [{ round, revision, verdict, blockingIssues }], unresolved: string[] }
 */
export function normalizeReviewMemory(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const rounds = Array.isArray(source.rounds)
    ? source.rounds
      .filter((entry) => entry && typeof entry === 'object' && !Array.isArray(entry))
      .map((entry) => ({
        round: Number.isInteger(entry.round) && entry.round >= 0 ? entry.round : 0,
        revision: Number.isInteger(entry.revision) && entry.revision >= 0 ? entry.revision : 0,
        verdict: entry.verdict === 'pass' ? 'pass' : 'fail',
        blockingIssues: normalizeBlockingIssues(entry.blockingIssues),
      }))
    : []
  const rawUnresolved = Array.isArray(source.unresolved) ? source.unresolved : []
  const unresolved = [...new Set(
    rawUnresolved
      .map((entry) => (typeof entry === 'string'
        ? entry.trim()
        : (entry && typeof entry === 'object' && typeof entry.id === 'string' ? entry.id.trim() : '')))
      .filter(Boolean),
  )]
  return { rounds, unresolved }
}

/**
 * 旧流程状态加载时的形状归一化：channel 缺失视为 full，knownIssues/reviewMemory 缺失补默认值。
 * 原地修改并返回同一个 flow；不会改动既有合法字段的语义。
 */
export function normalizeFlowShape(flow) {
  if (!flow || typeof flow !== 'object') return flow
  flow.channel = flow.channel === 'quick' ? 'quick' : 'full'
  flow.knownIssues = normalizeKnownIssues(flow.knownIssues)
  flow.reviewMemory = normalizeReviewMemory(flow.reviewMemory)
  return flow
}

export function defaultStateDir() {
  return process.env.DSH_DEV_WORKFLOW_STATE_DIR || path.join(PLUGIN_ROOT, '.state')
}

export class WorkflowStore {
  constructor(stateDir = defaultStateDir()) {
    this.stateDir = stateDir
    this.cache = new Map()
  }

  fileFor(sessionId) {
    const safe = Buffer.from(String(sessionId), 'utf8').toString('base64url')
    return path.join(this.stateDir, `${safe}.json`)
  }

  load(sessionId) {
    const key = String(sessionId)
    if (this.cache.has(key)) return this.cache.get(key)
    let state = null
    const file = this.fileFor(key)
    try {
      const raw = fs.readFileSync(file, 'utf8')
      const parsed = JSON.parse(raw)
      if (parsed && parsed.version === STORE_VERSION && parsed.flow) {
        normalizeFlowShape(parsed.flow)
        state = parsed
        if (state.flow.status === 'reviewing') {
          state.flow.status = 'active'
          state.flow.updatedAt = new Date().toISOString()
          try {
            this.write(key, state)
          } catch {
            // A stale reviewing state is recovered in memory even if the file cannot be rewritten.
          }
        }
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        state = null
      }
    }
    this.cache.set(key, state)
    return state
  }

  /**
   * 只读查看状态：不触发 reviewing 状态的恢复写盘，也不会创建任何 state 文件。
   * 用于 subagent 事件监听等不应产生副作用（尤其不能打断进行中的审核）的场景。
   */
  peek(sessionId) {
    const key = String(sessionId)
    if (this.cache.has(key)) return this.cache.get(key)
    let state = null
    try {
      const raw = fs.readFileSync(this.fileFor(key), 'utf8')
      const parsed = JSON.parse(raw)
      if (parsed && parsed.version === STORE_VERSION && parsed.flow) {
        normalizeFlowShape(parsed.flow)
        state = parsed
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') state = null
    }
    this.cache.set(key, state)
    return state
  }

  ensure(sessionId) {
    const existing = this.load(sessionId)
    if (existing) return existing
    const state = { version: STORE_VERSION, rootId: String(sessionId), flow: null }
    this.cache.set(String(sessionId), state)
    return state
  }

  save(sessionId, state) {
    const key = String(sessionId)
    this.cache.set(key, state)
    this.write(key, state)
  }

  clear(sessionId) {
    const key = String(sessionId)
    this.cache.delete(key)
    try {
      fs.unlinkSync(this.fileFor(key))
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }

  write(key, state) {
    fs.mkdirSync(this.stateDir, { recursive: true })
    const file = this.fileFor(key)
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
    fs.renameSync(tmp, file)
  }
}
