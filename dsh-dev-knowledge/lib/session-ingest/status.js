/**
 * 会话入库·状态与进度追踪（task-18）。
 *
 * 状态文件：<cwd>/.dsh-dev-knowledge/session-ingest-status.json（cwd 缺省 knowledgeRoot()，遵守 DSH_DEV_KNOWLEDGE_ROOT）。
 * 结构 { version:1, sessions:{ [sessionId]: { lastCursor, lastIngestedAt, inProgress, phase, error?, startedAt?, failedAt?, updatedAt?, lastCounts? } } }；
 * 顶层故意不含 id，避免被 store.listBases 当成知识库。
 * 游标对齐 session-reader#cursorOf：{seq,time}，空游标为 CURSOR_ZERO {seq:-1,time:0}。
 * 三色：从未入库='red'；已入库且无新对话='green'；入库后有新对话='yellow'。
 *
 * 导出：
 * - STATUS_FILE, PHASES, statusPath(cwd?)
 * - readStatus(cwd?) / writeStatus(cwd,status) / readSessionStatus(cwd,id) / setSessionStatus(cwd,id,patchOrUpdater)
 *   / removeSessionStatus(cwd,id) / listSessionStatuses(cwd?)
 * - compareCursor(a,b), hasNewActivity(record,currentCursor), statusOf(sessionId,statusRecord,currentCursor), colorOf
 * - setPhase / markIngested / markFailed
 * - runIngest(cwd,sessionId,task,options?)：进程内按 sessionId 去重（重入返回 {started:false,reused:true,busy:true,promise}）；
 *   task=async (ctx)=>{ cursor?, counts?, written?, skipped?, errors? }，ctx={sessionId,cwd,setPhase}；失败写 markFailed 并清理在途表可重试。
 * - isBusy / activeSessions / activeTask / waitForTask
 * - currentCursor(sessionId, options?)：source/snapshot 为事件数组或宿主快照（不是 sessionId）；按 sessionId 读需传
 *   reader（如 createHostReader(sessionQuery) 的 {read,snapshot}）或 readCursor；读不到返回 {ok:false}，不误判黄。
 * - sessionColor(cwd,sessionId,options?)：options.currentCursor 可直接给游标；可传 reader/source；可选 hasNewEvents/readerModule 优先用 session-reader#hasNewEvents。
 *   可传 options.status（已读的整份 status 快照）时直接使用该快照，不再读盘。
 * - clearStatusCache(cwd?)：清理进程内 last-known-good 缓存（测试/运维用）。
 * - cursorFromReaderResult(result) / cursorFromEvents(events)
 */

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { DIRNAME } from '../store.js'
import { knowledgeRoot } from '../home.js'

export const STATUS_FILE = 'session-ingest-status.json'
export const PHASES = { IDLE: 'idle', STARTING: 'starting', READING: 'reading', REFINING: 'refining', WRITING: 'writing', DONE: 'done', FAILED: 'failed' }

/** 状态文件路径；cwd 缺省取 knowledgeRoot()。 */
export function statusPath(cwd) {
  return join(cwd || knowledgeRoot(), DIRNAME, STATUS_FILE)
}

const emptyStatus = () => ({ version: 1, sessions: {} })

function cleanStatus(raw) {
  const out = emptyStatus()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  const sessions = raw.sessions
  if (!sessions || typeof sessions !== 'object' || Array.isArray(sessions)) return out
  for (const [id, record] of Object.entries(sessions)) {
    if (id && record && typeof record === 'object' && !Array.isArray(record)) out.sessions[id] = { ...record }
  }
  return out
}

/** 读状态；不存在或损坏回退空结构。 */
// 进程内 last-known-good 缓存（按 statusPath 键）：瞬时读失败时回退，避免会话误判为未入库（red）。
const lastKnownGood = new Map()
// 读取失败重试：2 次短退避（共 3 次尝试），仅针对瞬时错误与 JSON 解析失败。
const READ_RETRY_DELAYS_MS = [15, 40]

function rememberStatus(path, status) {
  lastKnownGood.set(path, cleanStatus(status))
}

/** 清理进程内状态缓存；不传 cwd 时清空全部。 */
export function clearStatusCache(cwd) {
  if (cwd === undefined || cwd === null) lastKnownGood.clear()
  else lastKnownGood.delete(statusPath(cwd))
}

/**
 * 读状态：
 * - 文件不存在（ENOENT）→ 空结构（不改动缓存）；
 * - 其它读取错误（EPERM/EACCES/EBUSY/EMFILE 等）或 JSON 解析失败 → 短退避重试，
 *   仍失败则回退该 path 的 last-known-good 缓存，无缓存才返回空结构（不污染缓存）。
 */
export async function readStatus(cwd) {
  const path = statusPath(cwd)
  for (let attempt = 0; ; attempt += 1) {
    try {
      const status = cleanStatus(JSON.parse(await readFile(path, 'utf8')))
      rememberStatus(path, status)
      return status
    } catch (error) {
      if (error?.code === 'ENOENT') return emptyStatus()
      if (attempt >= READ_RETRY_DELAYS_MS.length) break
      await setTimeout(READ_RETRY_DELAYS_MS[attempt])
    }
  }
  const cached = lastKnownGood.get(path)
  return cached ? cleanStatus(cached) : emptyStatus()
}

let tempSeq = 0
/** 原子写：临时文件（不以点开头）+ rename；Windows 下短暂 EPERM/EBUSY 重试。 */
async function writeJsonAtomic(path, value) {
  await mkdir(dirname(path), { recursive: true })
  tempSeq += 1
  const temp = `${path}.${process.pid}.${tempSeq}.tmp`
  try {
    await writeFile(temp, JSON.stringify(value, null, 2) + '\n', 'utf8')
    for (let attempt = 0; ; attempt += 1) {
      try { await rename(temp, path); break }
      catch (error) {
        if (attempt >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) throw error
        await setTimeout(10 * 2 ** attempt)
      }
    }
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

/** 同一状态文件按路径串行，避免并发读改写丢更新。 */
const queues = new Map()
function serialize(key, job) {
  const next = (queues.get(key) || Promise.resolve()).then(job, job)
  queues.set(key, next.then(() => undefined, () => undefined))
  return next
}

/** 整体写状态文件（原子写、串行）。 */
export async function writeStatus(cwd, status) {
  const path = statusPath(cwd)
  const cleaned = cleanStatus(status)
  return serialize(path, async () => {
    await writeJsonAtomic(path, cleaned)
    rememberStatus(path, cleaned)
    return cleaned
  })
}

export async function readSessionStatus(cwd, sessionId) {
  const record = (await readStatus(cwd)).sessions[String(sessionId ?? '')]
  return record && typeof record === 'object' ? record : null
}

export async function listSessionStatuses(cwd) {
  return Object.entries((await readStatus(cwd)).sessions).map(([sessionId, record]) => ({ sessionId, ...record }))
}

/** 读改写一个会话：patchOrUpdater 可为对象（浅合并）或 (prev)=>next。 */
export async function setSessionStatus(cwd, sessionId, patchOrUpdater) {
  const id = String(sessionId ?? '').trim()
  if (!id) throw new Error('setSessionStatus 需要 sessionId')
  const path = statusPath(cwd)
  return serialize(path, async () => {
    const status = await readStatus(cwd)
    const prev = status.sessions[id] && typeof status.sessions[id] === 'object' ? status.sessions[id] : {}
    const next = typeof patchOrUpdater === 'function' ? patchOrUpdater({ ...prev }) : { ...prev, ...patchOrUpdater }
    if (!next || typeof next !== 'object' || Array.isArray(next)) throw new Error('setSessionStatus 的更新结果必须是对象')
    const clean = { ...next, updatedAt: new Date().toISOString() }
    for (const key of Object.keys(clean)) if (clean[key] === undefined) delete clean[key]
    status.sessions[id] = clean
    await writeJsonAtomic(path, status)
    rememberStatus(path, status)
    return clean
  })
}

export async function removeSessionStatus(cwd, sessionId) {
  const id = String(sessionId ?? '').trim()
  if (!id) return false
  const path = statusPath(cwd)
  return serialize(path, async () => {
    const status = await readStatus(cwd)
    if (!Object.hasOwn(status.sessions, id)) return false
    delete status.sessions[id]
    await writeJsonAtomic(path, status)
    rememberStatus(path, status)
    return true
  })
}

/* ----------------------------- 游标比较（纯函数） ----------------------------- */

const SEQ_KEYS = ['seq', 'index', 'eventSeq', 'offset', 'count', 'position', 'lastSeq', 'lastEventSeq', 'eventIndex', 'order']
const TIME_KEYS = ['time', 'at', 'timestamp', 'ts', 'lastAt', 'updatedAt', 'createdAt', 'date', 'lastTimestamp']

function toFiniteNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value.trim())) return Number(value.trim())
  return null
}

/** 时间统一为毫秒数：number 原样（与 session-reader time=Date.now() 一致），ISO 字符串用 Date.parse。 */
function toTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value !== 'string' || !value.trim()) return null
  const n = toFiniteNumber(value)
  if (n !== null) return n
  const t = Date.parse(value)
  return Number.isNaN(t) ? null : t
}

/** 规范为 {seq,time}：number/数字串视为 seq，其它字符串视为 time。 */
function parseCursor(cursor) {
  if (cursor === null || cursor === undefined || cursor === '') return { seq: null, time: null }
  const direct = toFiniteNumber(cursor)
  if (direct !== null) return { seq: direct, time: null }
  if (typeof cursor === 'string') return { seq: null, time: toTimestamp(cursor) }
  if (typeof cursor !== 'object' || Array.isArray(cursor)) return { seq: null, time: null }
  let seq = null
  let time = null
  for (const key of SEQ_KEYS) {
    if (cursor[key] === undefined || cursor[key] === null) continue
    const n = toFiniteNumber(cursor[key])
    if (n !== null) { seq = n; break }
  }
  for (const key of TIME_KEYS) {
    if (cursor[key] === undefined || cursor[key] === null) continue
    const t = toTimestamp(cursor[key])
    if (t !== null) { time = t; break }
  }
  return { seq, time }
}

/** >0 表示 a 更新；先 seq 后 time；空游标按 {seq:-1,time:0}；不可靠比较返回 0（宁不误判）。 */
export function compareCursor(a, b) {
  if (a === b) return 0
  const isEmpty = (c) => c === null || c === undefined || c === ''
  if (isEmpty(a) && isEmpty(b)) return 0
  const pa = isEmpty(a) ? { seq: -1, time: 0 } : parseCursor(a)
  const pb = isEmpty(b) ? { seq: -1, time: 0 } : parseCursor(b)
  if (pa.seq !== null && pb.seq !== null) {
    if (pa.seq !== pb.seq) return pa.seq > pb.seq ? 1 : -1
    if (pa.time !== null && pb.time !== null && pa.time !== pb.time) return pa.time > pb.time ? 1 : -1
    return 0
  }
  if (pa.time !== null && pb.time !== null) return pa.time === pb.time ? 0 : (pa.time > pb.time ? 1 : -1)
  if (pa.seq === null && pa.time === null && pb.seq === null && pb.time === null) {
    try {
      const sa = typeof a === 'string' ? a : JSON.stringify(a)
      const sb = typeof b === 'string' ? b : JSON.stringify(b)
      if (sa === sb) return 0
      return sa > sb ? 1 : -1
    } catch { return 0 }
  }
  return 0
}

/** 入库之后是否又有新对话。 */
export function hasNewActivity(record, currentCursor) {
  if (!record || typeof record !== 'object') return false
  if (currentCursor === null || currentCursor === undefined || currentCursor === '') return false
  if (record.lastCursor === null || record.lastCursor === undefined || record.lastCursor === '') {
    return Boolean(record.lastIngestedAt)
  }
  return compareCursor(currentCursor, record.lastCursor) > 0
}

/** 兼容传整份 status 或单条 record。 */
function recordOf(sessionId, statusRecord) {
  if (!statusRecord || typeof statusRecord !== 'object') return null
  if (statusRecord.sessions && typeof statusRecord.sessions === 'object'
    && !('lastCursor' in statusRecord) && !('lastIngestedAt' in statusRecord)) {
    const rec = statusRecord.sessions[String(sessionId ?? '')]
    return rec && typeof rec === 'object' ? rec : null
  }
  return statusRecord
}

/** 三色判定（纯函数）；currentCursor 缺省/空时已入库即 green。 */
export function statusOf(sessionId, statusRecord, currentCursor) {
  const record = recordOf(sessionId, statusRecord)
  const ingested = Boolean(record && (record.lastIngestedAt || (record.lastCursor !== null && record.lastCursor !== undefined)))
  if (!ingested) return 'red'
  return hasNewActivity(record, currentCursor) ? 'yellow' : 'green'
}

export const colorOf = statusOf

/* ----------------------------- 进度与并发去重 ----------------------------- */

const active = new Map()
export function isBusy(sessionId) { return active.has(String(sessionId ?? '')) }
export function activeSessions() { return [...active.keys()] }
export function activeTask(sessionId) { return active.get(String(sessionId ?? '')) || null }

/** 等某个会话在途任务结束（没有返回 null）。 */
export async function waitForTask(sessionId) {
  const task = activeTask(sessionId)
  if (!task) return null
  try { return await task } catch { return null }
}

/** 阶段推进：非终态 inProgress=true（首次记 startedAt）；done/failed 置 false。 */
export async function setPhase(cwd, sessionId, phase, extra = {}) {
  const value = String(phase || '').trim() || PHASES.STARTING
  const terminal = value === PHASES.DONE || value === PHASES.FAILED
  return setSessionStatus(cwd, sessionId, (prev) => ({
    ...prev, ...extra, phase: value, inProgress: !terminal,
    ...(!terminal && !prev.startedAt ? { startedAt: new Date().toISOString() } : {}),
  }))
}

/** 成功收尾：写游标与时间，清 error，结束入库中。 */
export async function markIngested(cwd, sessionId, cursor, options = {}) {
  const counts = options.counts && typeof options.counts === 'object' ? { ...options.counts } : undefined
  return setSessionStatus(cwd, sessionId, (prev) => ({
    ...prev,
    lastIngestedAt: options.at || new Date().toISOString(),
    inProgress: false,
    phase: PHASES.DONE,
    startedAt: undefined,
    error: undefined,
    ...(cursor !== undefined ? { lastCursor: cursor } : {}),
    ...(counts ? { lastCounts: counts } : {}),
  }))
}

/** 失败收尾：清 inProgress，保留失败信息与旧游标，允许重试。 */
export async function markFailed(cwd, sessionId, error, options = {}) {
  const message = typeof error === 'string' ? error : (error?.message || String(error ?? '未知错误'))
  return setSessionStatus(cwd, sessionId, (prev) => ({
    ...prev,
    inProgress: false,
    phase: PHASES.FAILED,
    error: message,
    startedAt: undefined,
    failedAt: options.at || new Date().toISOString(),
  }))
}

function countsOf(result) {
  if (!result || typeof result !== 'object') return undefined
  if (result.counts && typeof result.counts === 'object') return result.counts
  if (!Array.isArray(result.written) && !Array.isArray(result.skipped) && !Array.isArray(result.errors)) return undefined
  return {
    written: Array.isArray(result.written) ? result.written.length : undefined,
    skipped: Array.isArray(result.skipped) ? result.skipped.length : undefined,
    errors: Array.isArray(result.errors) ? result.errors.length : undefined,
  }
}

/**
 * 触发一次入库并做进程内去重（同一 sessionId 并发触发只执行一次）。
 * @returns 首次：{started:true,reused:false,ok,result?,error?,record?}；重入：{started:false,reused:true,busy:true,promise}。
 */
export async function runIngest(cwd, sessionId, task, options = {}) {
  const id = String(sessionId ?? '').trim()
  if (!id) throw new Error('runIngest 需要 sessionId')
  if (typeof task !== 'function') throw new Error('runIngest 需要 task 函数')
  const existing = active.get(id)
  if (existing) return { started: false, reused: true, busy: true, promise: existing }

  const context = { sessionId: id, cwd, setPhase: (phase, extra) => setPhase(cwd, id, phase, extra).catch(() => null) }
  const run = (async () => {
    try {
      await setPhase(cwd, id, PHASES.STARTING, { error: undefined })
      const result = await task(context)
      const cursor = result && typeof result === 'object' && 'cursor' in result
        ? result.cursor
        : (result && typeof result === 'object' && 'lastCursor' in result ? result.lastCursor : options.cursor)
      const record = await markIngested(cwd, id, cursor, { counts: countsOf(result) })
      if (typeof options.onSuccess === 'function') {
        try { await options.onSuccess(result, record) } catch { /* 回调失败不影响入库结果 */ }
      }
      return { started: true, reused: false, ok: true, result, record }
    } catch (error) {
      const message = error?.message || String(error)
      const record = await markFailed(cwd, id, message)
      if (typeof options.onError === 'function') {
        try { await options.onError(error, record) } catch { /* ignore */ }
      }
      return { started: true, reused: false, ok: false, error: message, record }
    } finally {
      active.delete(id)
    }
  })()
  active.set(id, run)
  return run
}

/* ----------------------------- session-reader 适配 ----------------------------- */

/** 从 readSessionEvents 结果 / 快照 / 事件数组取游标。 */
export function cursorFromReaderResult(result) {
  if (result === null || result === undefined) return null
  if (typeof result === 'number' || typeof result === 'string') return result
  if (typeof result !== 'object') return null
  if (Array.isArray(result)) return cursorFromEvents(result)
  for (const key of ['cursor', 'nextCursor', 'lastCursor', 'cursorAfter']) {
    if (result[key] !== undefined && result[key] !== null) return result[key]
  }
  const events = Array.isArray(result.events) ? result.events : (Array.isArray(result.messages) ? result.messages : null)
  return events ? cursorFromEvents(events) : null
}

/** 与 session-reader#cursorOf 同语义：取 max seq 与 max time；空列表为 CURSOR_ZERO {seq:-1,time:0}。 */
export function cursorFromEvents(events) {
  if (!Array.isArray(events)) return null
  if (events.length === 0) return { seq: -1, time: 0 }
  let seq = -1
  let time = 0
  let sawField = false
  for (const event of events) {
    if (!event || typeof event !== 'object') continue
    for (const key of ['seq', 'index', 'eventSeq', 'offset']) {
      const n = toFiniteNumber(event[key])
      if (n !== null) { seq = Math.max(seq, n); sawField = true; break }
    }
    for (const key of ['time', 'at', 'timestamp', 'ts']) {
      const t = toTimestamp(event[key])
      if (t !== null) { time = Math.max(time, t); sawField = true; break }
    }
  }
  return sawField ? { seq, time } : { seq: events.length, time: 0 }
}

let readerModulePromise = null
async function loadReaderModule() {
  if (!readerModulePromise) readerModulePromise = import('./session-reader.js').catch(() => null)
  return readerModulePromise
}

async function resolveReadEvents(options) {
  if (typeof options.readSessionEvents === 'function') return options.readSessionEvents
  const mod = await loadReaderModule()
  return mod && typeof mod.readSessionEvents === 'function' ? (s, o) => mod.readSessionEvents(s, o) : null
}

/**
 * 计算会话当前游标 {seq,time}。source 是事件数组或宿主快照（不是 sessionId）；按 sessionId 读传 reader。
 * 失败不抛错：{ok:false,cursor:null,reason}。
 */
export async function currentCursor(sessionId, options = {}) {
  const id = String(sessionId ?? '').trim()
  if (!id) return { ok: false, cursor: null, reason: '缺少 sessionId' }
  const passthrough = options.readerOptions && typeof options.readerOptions === 'object' ? options.readerOptions : {}
  try {
    if (typeof options.readCursor === 'function') return { ok: true, cursor: await options.readCursor(id, passthrough) }
    const readEvents = await resolveReadEvents(options)
    const source = options.source ?? options.snapshot
    if (source !== undefined && source !== null) {
      if (!Array.isArray(source) && typeof source === 'object' && source.cursor !== undefined) return { ok: true, cursor: source.cursor }
      if (readEvents) return { ok: true, cursor: cursorFromReaderResult(await readEvents(source, { ...passthrough })) }
      return { ok: true, cursor: cursorFromEvents(Array.isArray(source) ? source : (source.events || [])) }
    }
    const reader = options.reader && typeof options.reader === 'object' ? options.reader : null
    if (reader) {
      if (typeof reader.read === 'function') {
        const result = await reader.read(id, { ...passthrough })
        // hostReader 对不存在会话返回 session:null+空事件+CURSOR_ZERO，视为读不到。
        if (result && typeof result === 'object' && result.session === null
          && (!Array.isArray(result.events) || result.events.length === 0)) {
          return { ok: false, cursor: null, reason: '会话不存在或无快照' }
        }
        return { ok: true, cursor: cursorFromReaderResult(result) }
      }
      if (typeof reader.snapshot === 'function') {
        const snap = await reader.snapshot(id)
        if (snap === null || snap === undefined) return { ok: false, cursor: null, reason: '会话不存在或无快照' }
        if (readEvents) return { ok: true, cursor: cursorFromReaderResult(await readEvents(snap, { ...passthrough })) }
        return { ok: true, cursor: cursorFromEvents(snap.events || []) }
      }
    }
    return { ok: false, cursor: null, reason: '未提供会话快照来源（reader/source/readCursor）' }
  } catch (error) {
    return { ok: false, cursor: null, reason: error?.message || String(error) }
  }
}

/**
 * 某会话三色（读状态 + 当前游标）。options.currentCursor 可直接给游标；其余透传 currentCursor。
 * 有 currentCursor 但不可得时返回 green（不误判黄）；未知会话 red。
 */
export async function sessionColor(cwd, sessionId, options = {}) {
  const status = options && options.status && typeof options.status === 'object'
    ? options.status
    : await readStatus(cwd)
  const record = recordOf(sessionId, status)
  if (!record) return 'red'
  const ingested = Boolean(record.lastIngestedAt || (record.lastCursor !== null && record.lastCursor !== undefined))
  if (!ingested) return 'red'

  let cursor = null
  if (Object.hasOwn(options, 'currentCursor')) cursor = options.currentCursor
  else {
    const got = await currentCursor(sessionId, options)
    cursor = got.ok ? got.cursor : null
  }
  // 有 session-reader#hasNewEvents 时优先用它（对截断/seq 回退更安全）。
  const hasNew = typeof options.hasNewEvents === 'function'
    ? options.hasNewEvents
    : (options.readerModule && typeof options.readerModule.hasNewEvents === 'function' ? options.readerModule.hasNewEvents : null)
  if (hasNew) {
    try {
      if (options.source !== undefined && options.source !== null) return hasNew(options.source, record.lastCursor ?? null) ? 'yellow' : 'green'
      if (options.reader && typeof options.reader.snapshot === 'function') {
        const snap = await options.reader.snapshot(String(sessionId))
        if (snap !== null && snap !== undefined) return hasNew(snap, record.lastCursor ?? null) ? 'yellow' : 'green'
      }
    } catch { /* 回退到游标比较 */ }
  }
  if (cursor === null || cursor === undefined) return 'green'
  return hasNewActivity(record, cursor) ? 'yellow' : 'green'
}

export default {
  STATUS_FILE, PHASES, statusPath, readStatus, writeStatus, readSessionStatus, setSessionStatus,
  removeSessionStatus, listSessionStatuses, compareCursor, hasNewActivity, statusOf, colorOf,
  isBusy, activeSessions, activeTask, waitForTask, setPhase, markIngested, markFailed, runIngest,
  currentCursor, sessionColor, cursorFromReaderResult, cursorFromEvents, clearStatusCache,
}
