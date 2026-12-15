import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const STORE_VERSION = 1

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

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
      if (parsed && parsed.version === STORE_VERSION && parsed.flow) state = parsed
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
