/**
 * 会话入库 · 会话读取（task-17）。
 *
 * 两类能力：
 * 1. 纯函数（不依赖宿主、不落盘、不抛难懂异常）：处理事件数组或宿主快照
 *    `{ session?, events }`，产出游标 `{ seq, time }`、筛选新事件、提炼模型可读消息。
 *    - 游标形状固定为 `{ seq: number|null, time: number }`（与 status.js 的 compareCursor 对齐：
 *      先比 seq 再比 time；number/纯数字字符串视为 seq，ISO 时间字符串视为 time）。
 *    - 空事件集游标为 `CURSOR_ZERO = { seq: -1, time: 0 }`（与 status.js cursorFromEvents 一致）。
 * 2. 宿主读取：通过 `ctx.sessionQuery`（`readSession` / `listEvents` / `readTitle`）按
 *    sessionId 读取快照，再交给上面的纯函数。`ctx.sessionQuery` 缺失或为假对象、
 *    会话不存在、事件为空时返回可读错误或空结果，不抛出。
 *
 * 导出接口：
 * - CURSOR_ZERO
 * - normalizeCursor(cursor) → { seq, time } | null
 * - cursorOf(events, previous?) → { seq, time }（取 max seq/max time，不回退到 previous 之前）
 * - compareCursors(a, b) → -1 | 0 | 1（先 seq 后 time，与 status.compareCursor 语义一致）
 * - isCursorNewer(a, b) → boolean
 * - eventsAfterCursor(source, cursor) → 游标之后的事件数组（忽略 type='session' 头行）
 * - hasNewEvents(source, cursor) → boolean
 * - extractMessages(events, options?) → [{ role, text, seq, time }]（按消息 id 去重，含 agent/inbox/spliced）
 * - formatMessages(messages) → string（角色 + 文本，供模型 prompt 使用）
 * - formatTranscript(messages, options?) → string（`[用户] 文本` 形式，maxChars 时保留尾部并标注省略）
 * - readSessionEvents(source, options?)                 // 同步：source 为事件数组或快照
 *   readSessionEvents(ctxOrService, sessionId, options?) // 异步：按 sessionId 经宿主读取
 * - readSessionFromHost(ctxOrService, sessionId, options?) → Promise<result>（不抛错）
 * - createHostReader(ctxOrService) → { snapshot(sessionId), read(sessionId, options?), query }
 *   （宿主错误在这里抛出可读 Error，供 status.currentCursor 捕获为 reason）
 * - resolveSessionQuery(ctxOrService) → sessionQuery | null
 *
 * readSessionEvents 返回：
 *   { ok, sessionId, title, session, events, messages, formatted, transcript, cursor,
 *     previousCursor, sinceCursor, hasNew, totalEvents, error? }
 * - events / messages 只包含 sinceCursor（options.sinceCursor 或 options.cursor）之后的新内容；
 * - cursor 始终是整段会话的最新游标（没有新内容时保持不变），可直接持久化到
 *   status.lastCursor，下一轮作为 sinceCursor 传回；
 * - options：{ sinceCursor?, cursor?, includeTools?, includeSystem?, maxMessageChars?, maxChars? }
 */

export const CURSOR_ZERO = Object.freeze({ seq: -1, time: 0 })

/** 与 status.js cursorFromEvents 保持一致：事件里的 `id` 不是游标。 */
const SEQ_KEYS = ['seq', 'index', 'eventSeq', 'offset']
const TIME_KEYS = ['time', 'at', 'timestamp', 'ts']

function toFiniteNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value.trim())) {
    const n = Number(value.trim())
    return Number.isFinite(n) ? n : null
  }
  return null
}

function toTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const n = toFiniteNumber(value)
    if (n !== null) return n
    const t = Date.parse(value)
    return Number.isNaN(t) ? null : t
  }
  return null
}

function parts(cursor) {
  if (cursor === null || cursor === undefined || cursor === '') return { seq: null, time: null }
  if (typeof cursor === 'string') {
    const trimmed = cursor.trim()
    if (!trimmed) return { seq: null, time: null }
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try { return parts(JSON.parse(trimmed)) } catch { /* 继续按时间串解析 */ }
    }
  }
  const direct = toFiniteNumber(cursor)
  if (direct !== null) return { seq: direct, time: null }
  if (typeof cursor === 'string') return { seq: null, time: toTimestamp(cursor) }
  if (typeof cursor === 'object' && !Array.isArray(cursor)) {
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
  return { seq: null, time: null }
}

/** 游标规范成 { seq, time }；null / 空串 / 无法识别时返回 null。 */
export function normalizeCursor(cursor) {
  const { seq, time } = parts(cursor)
  if (seq === null && time === null) return null
  return { seq: seq ?? null, time: time ?? 0 }
}

/** 比较游标：>0 表示 a 更新，<0 表示更旧，0 表示相同或无法可靠比较。先 seq 后 time。 */
export function compareCursors(a, b) {
  if (a === b) return 0
  const aNull = a === null || a === undefined || a === ''
  const bNull = b === null || b === undefined || b === ''
  if (aNull && bNull) return 0
  if (aNull) return -1
  if (bNull) return 1
  const pa = parts(a)
  const pb = parts(b)
  if (pa.seq !== null && pb.seq !== null) {
    if (pa.seq !== pb.seq) return pa.seq > pb.seq ? 1 : -1
    if (pa.time !== null && pb.time !== null && pa.time !== pb.time) return pa.time > pb.time ? 1 : -1
    return 0
  }
  if (pa.time !== null && pb.time !== null) {
    if (pa.time !== pb.time) return pa.time > pb.time ? 1 : -1
    return 0
  }
  // 一边只有 seq、一边只有 time（或无法解析）：与 status.compareCursor 一致，保守视为相同。
  return 0
}

/** 与 status.js cursorFromEvents 同语义：取整段事件的 max seq 与 max time；空列表为 CURSOR_ZERO。 */
export function cursorOf(events, previous) {
  let computed = { ...CURSOR_ZERO }
  if (Array.isArray(events) && events.length > 0) {
    let seq = -1
    let time = 0
    let sawField = false
    for (const event of events) {
      if (!event || typeof event !== 'object') continue
      for (const key of SEQ_KEYS) {
        if (event[key] === undefined || event[key] === null) continue
        const n = toFiniteNumber(event[key])
        if (n !== null) { seq = Math.max(seq, n); sawField = true; break }
      }
      for (const key of TIME_KEYS) {
        if (event[key] === undefined || event[key] === null) continue
        const t = toTimestamp(event[key])
        if (t !== null) { time = Math.max(time, t); sawField = true; break }
      }
    }
    computed = sawField ? { seq, time } : { seq: events.length, time: 0 }
  }
  const prev = normalizeCursor(previous)
  if (prev && compareCursors(computed, prev) < 0) return prev
  return computed
}

/** 单个事件的游标；缺少 seq 时用它在数组中的位置兜底。 */
function eventCursor(event, position) {
  if (event && typeof event === 'object') {
    let seq = null
    let time = null
    for (const key of SEQ_KEYS) {
      if (event[key] === undefined || event[key] === null) continue
      const n = toFiniteNumber(event[key])
      if (n !== null) { seq = n; break }
    }
    for (const key of TIME_KEYS) {
      if (event[key] === undefined || event[key] === null) continue
      const t = toTimestamp(event[key])
      if (t !== null) { time = t; break }
    }
    if (seq !== null || time !== null) return { seq: seq ?? position + 1, time: time ?? 0 }
  }
  return { seq: position + 1, time: 0 }
}

function eventsFromSource(source) {
  if (Array.isArray(source)) return source
  if (source && typeof source === 'object' && Array.isArray(source.events)) return source.events
  return null
}

/** a 是否比 b 更新。 */
export function isCursorNewer(a, b) {
  return compareCursors(a, b) > 0
}

/**
 * 取游标之后的新事件；忽略 `type:'session'` 会话头行。
 * @param source 事件数组或 `{ events }` 快照
 * @param cursor 游标（null/空表示不过滤）
 */
export function eventsAfterCursor(source, cursor) {
  const events = eventsFromSource(source)
  if (!events) return []
  const since = normalizeCursor(cursor)
  const out = []
  events.forEach((event, position) => {
    if (!event || typeof event !== 'object') return
    if (event.type === 'session') return
    if (since && compareCursors(eventCursor(event, position), since) <= 0) return
    out.push(event)
  })
  return out
}

/** 会话里是否还有比 cursor 更新的事件。 */
export function hasNewEvents(source, cursor) {
  const events = eventsFromSource(source)
  if (!events || events.length === 0) return false
  return eventsAfterCursor(source, cursor).length > 0
}

function textFromContent(content, options = {}) {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const partsList = []
  for (const block of content) {
    if (typeof block === 'string') { partsList.push(block); continue }
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') partsList.push(block.text)
    else if (block.type === 'image') partsList.push('[图片]')
    else if (block.type === 'file') partsList.push(`[文件${block.name ? `：${block.name}` : ''}]`)
    else if (block.type === 'tool-call' && options.includeTools) partsList.push(`[工具调用：${block.name || ''}]`)
    // reasoning 等块属于噪音，默认忽略。
  }
  return partsList.join('\n').trim()
}

function safeJson(value) {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  try { return JSON.stringify(value) } catch { return String(value) }
}

/**
 * 从事件里提炼模型可读消息；默认过滤 tool 噪音与 system/developer 消息。
 * - 按消息 id 全局去重（user/message、assistant/message、agent/inbox/spliced 共用同一个 id 集合）；
 * - `agent/inbox/spliced` 的 `data.inserted[]` 只收 `source.kind === 'user'` 的条目。
 */
export function extractMessages(events, options = {}) {
  if (!Array.isArray(events)) return []
  const out = []
  const seenIds = new Set()
  const limit = Number.isFinite(options.maxMessageChars) && options.maxMessageChars > 0
    ? options.maxMessageChars : 4000
  const pushMessage = (role, rawText, cursor, id) => {
    let text = String(rawText ?? '').trim()
    if (!text) return
    if (id) {
      const key = String(id)
      if (seenIds.has(key)) return
      seenIds.add(key)
    }
    if (text.length > limit) text = `${text.slice(0, limit)}…`
    out.push({ role, text, seq: cursor.seq, time: cursor.time })
  }
  events.forEach((event, position) => {
    if (!event || typeof event !== 'object') return
    const type = String(event.type || '')
    const data = event.data && typeof event.data === 'object' ? event.data : {}
    const cursor = eventCursor(event, position)
    let role = null
    let text = ''
    let id = null
    if (type === 'user/message') {
      role = 'user'
      const msg = data.message ?? data
      text = textFromContent(msg?.content ?? data.content, options)
      id = msg?.id ?? data.id ?? null
    } else if (type === 'assistant/message') {
      role = 'assistant'
      const msg = data.message ?? data
      text = textFromContent(msg?.content ?? data.content, options)
      id = msg?.id ?? data.id ?? null
    } else if (type === 'agent/inbox/spliced') {
      const inserted = Array.isArray(data.inserted) ? data.inserted : []
      for (const item of inserted) {
        if (!item || typeof item !== 'object') continue
        const source = item.source && typeof item.source === 'object' ? item.source : null
        if (!source || source.kind !== 'user') continue
        const msg = item.message ?? item
        pushMessage('user', textFromContent(msg?.content ?? item.content, options), cursor, item.id ?? msg?.id ?? null)
      }
      return
    } else if (type === 'developer/message' || type === 'system/message') {
      if (!options.includeSystem) return
      role = 'system'
      const msg = data.message ?? data
      text = textFromContent(msg?.content ?? data.content, options)
      id = msg?.id ?? data.id ?? null
    } else if (type === 'tool/call' || type === 'tool/result') {
      if (!options.includeTools) return
      role = 'tool'
      if (type === 'tool/call') {
        text = `[工具调用] ${data.name || ''} ${safeJson(data.arguments)}`.trim()
        id = data.id ?? data.callId ?? null
      } else {
        const msg = data.message ?? data
        text = `[工具结果] ${textFromContent(msg?.content ?? data.content, options) || safeJson(data)}`.trim()
        id = msg?.id ?? data.id ?? null
      }
    } else if (typeof data.role === 'string' && (data.content !== undefined || data.message?.content !== undefined)) {
      if (data.role === 'system' || data.role === 'developer') {
        if (!options.includeSystem) return
        role = 'system'
      } else {
        role = data.role
      }
      text = textFromContent(data.content ?? data.message?.content, options)
      id = data.message?.id ?? data.id ?? null
    } else {
      return
    }
    pushMessage(role, text, cursor, id)
  })
  return out
}

const ROLE_LABELS = { user: '用户', assistant: '助手', system: '系统', tool: '工具' }

/** 把消息数组格式化成一段文本（角色 + 正文），供 refine prompt 使用。 */
export function formatMessages(messages) {
  if (!Array.isArray(messages)) return ''
  return messages
    .map((message) => {
      if (!message || typeof message !== 'object') return ''
      const text = String(message.text ?? '').trim()
      if (!text) return ''
      return `${ROLE_LABELS[message.role] || message.role || '消息'}：\n${text}`
    })
    .filter(Boolean)
    .join('\n\n')
}

/**
 * 把消息数组格式化成对话 transcript：每条 `[用户] 正文`（角色标签：用户/助手/系统/工具）。
 * options.maxChars 时只保留尾部，并在开头标注“省略前文”。
 */
export function formatTranscript(messages, options = {}) {
  if (!Array.isArray(messages)) return ''
  const text = messages
    .map((message) => {
      if (!message || typeof message !== 'object') return ''
      const body = String(message.text ?? '').trim()
      if (!body) return ''
      return `[${ROLE_LABELS[message.role] || message.role || '消息'}] ${body}`
    })
    .filter(Boolean)
    .join('\n')
  const maxChars = Number.isFinite(options.maxChars) && options.maxChars > 0 ? Math.trunc(options.maxChars) : 0
  if (maxChars > 0 && text.length > maxChars) {
    const mark = '…（省略前文）\n'
    if (maxChars <= mark.length) return text.slice(text.length - maxChars)
    return mark + text.slice(text.length - (maxChars - mark.length))
  }
  return text
}

function titleOf(raw) {
  if (typeof raw === 'string') return raw.trim() || null
  if (raw && typeof raw === 'object' && typeof raw.title === 'string') return raw.title.trim() || null
  return null
}

function emptyResult(extra = {}) {
  return {
    ok: false,
    sessionId: null,
    title: null,
    session: null,
    events: [],
    messages: [],
    formatted: '',
    transcript: '',
    cursor: null,
    previousCursor: null,
    sinceCursor: null,
    hasNew: false,
    totalEvents: 0,
    ...extra,
  }
}

/** 纯函数部分：对事件数组或宿主快照应用游标过滤并提炼消息。 */
function readSessionEventsFromSnapshot(source, options = {}) {
  const events = eventsFromSource(source)
  if (!events) {
    return emptyResult({
      error: '无效的会话来源：需要事件数组或含 events 的宿主快照（按 sessionId 读取请传 ctx/service 和 sessionId）',
    })
  }
  const rawSince = options.sinceCursor ?? options.cursor ?? null
  const hasSince = rawSince !== null && rawSince !== undefined && rawSince !== ''
  const since = hasSince ? normalizeCursor(rawSince) : null
  // 会话头行（type='session'）不参与过滤与输出；游标只由真正的事件推导。
  const visible = events.filter((event) => !(event && typeof event === 'object' && event.type === 'session'))
  const fresh = since ? eventsAfterCursor(events, since) : eventsAfterCursor(events, null)
  // 返回整段会话的最新游标（避免游标回退导致状态一直变黄）。
  let cursor = cursorOf(visible)
  if (since && compareCursors(cursor, since) < 0) cursor = { ...since }
  const messages = extractMessages(fresh, options)
  const formatted = formatMessages(messages)
  const transcript = formatTranscript(messages, { maxChars: options.maxChars })
  const session = source && typeof source === 'object' && source.session && typeof source.session === 'object'
    ? source.session : null
  const sessionId = source && typeof source === 'object'
    ? (source.sessionId ?? session?.id ?? null) : null
  const title = source && typeof source === 'object'
    ? (titleOf(source.title) ?? titleOf(source.session?.title) ?? null) : null
  return {
    ok: true,
    sessionId,
    title,
    session,
    events: fresh,
    messages,
    formatted,
    transcript,
    cursor,
    previousCursor: since ? { ...since } : null,
    sinceCursor: since,
    hasNew: fresh.length > 0,
    totalEvents: visible.length,
  }
}

/* --------------------------------- 宿主读取 --------------------------------- */

/**
 * 安全读对象上的可选属性：真实宿主的 ctx 是 Cordis 反射代理，
 * 直接读未 inject 的属性会抛 `cannot get property "<name>" without inject`。
 */
function safeProperty(source, name) {
  if (!source || (typeof source !== 'object' && typeof source !== 'function')) return undefined
  try {
    return source[name]
  } catch {
    return undefined
  }
}

function isSessionQuery(value) {
  if (!value || typeof value !== 'object') return false
  return typeof safeProperty(value, 'readSession') === 'function'
    || typeof safeProperty(value, 'listEvents') === 'function'
    || typeof safeProperty(value, 'readSurface') === 'function'
}

/** 从 ctx 或服务对象里解析 sessionQuery；缺失或不合法返回 null。 */
export function resolveSessionQuery(source) {
  if (!source || (typeof source !== 'object' && typeof source !== 'function')) return null
  if (isSessionQuery(source)) return source
  if (typeof safeProperty(source, 'get') === 'function') {
    try {
      const service = source.get('sessionQuery')
      if (isSessionQuery(service)) return service
    } catch {
      // 可选服务未注入或 ctx.get 抛错：按不可用处理。
    }
  }
  const direct = safeProperty(source, 'sessionQuery')
  if (isSessionQuery(direct)) return direct
  return null
}

/**
 * 创建宿主会话读取器。
 * @param ctxOrService 插件 ctx，或直接的 sessionQuery 服务对象
 * @returns { snapshot(sessionId), read(sessionId, options?), query }
 */
export function createHostReader(ctxOrService) {
  const query = resolveSessionQuery(ctxOrService)
  if (!query) throw new Error('DSH 会话查询服务（sessionQuery）不可用，无法读取会话')

  async function snapshot(sessionId) {
    const id = String(sessionId ?? '').trim()
    if (!id) throw new Error('读取会话需要 sessionId')
    let snap = null
    let lastError = null
    if (typeof query.readSession === 'function') {
      try {
        snap = await query.readSession(id)
      } catch (error) {
        lastError = error
      }
    }
    if (!snap || typeof snap !== 'object') {
      if (typeof query.listEvents === 'function') {
        try {
          const events = await query.listEvents(id)
          snap = { session: null, events: Array.isArray(events) ? events : [] }
        } catch (error) {
          lastError = lastError || error
        }
      }
    }
    if (!snap || typeof snap !== 'object') {
      if (typeof query.readSurface === 'function') {
        try {
          const surface = await query.readSurface(id)
          if (surface && typeof surface === 'object') snap = surface
        } catch (error) {
          lastError = lastError || error
        }
      }
    }
    if (!snap || typeof snap !== 'object') {
      const reason = lastError?.message || (lastError ? String(lastError) : '会话不存在或当前宿主不支持读取')
      throw new Error(`读取会话 ${id} 失败：${reason}`)
    }
    const events = Array.isArray(snap.events) ? snap.events : []
    let title = titleOf(snap.session?.title) ?? titleOf(snap.title)
    if (typeof query.readTitle === 'function') {
      try {
        const read = await query.readTitle(id)
        const resolved = titleOf(read)
        if (resolved) title = resolved
      } catch {
        // 标题是附加信息，读不到不影响正文。
      }
    }
    const resolvedId = snap.session && typeof snap.session === 'object'
      && typeof snap.session.id === 'string' && snap.session.id.trim()
      ? snap.session.id.trim() : id
    return {
      session: snap.session ?? null,
      sessionId: resolvedId,
      title: title || null,
      events,
    }
  }

  async function read(sessionId, options = {}) {
    const snap = await snapshot(sessionId)
    const result = readSessionEventsFromSnapshot(snap, options)
    return { ...result, ok: true, sessionId: snap.sessionId, title: snap.title, session: snap.session }
  }

  return { snapshot, read, query }
}

/**
 * 按 sessionId 经宿主读取会话；失败不抛错，返回可读 error。
 * @param ctxOrService ctx 或 sessionQuery 服务
 * @param sessionId 会话 id
 * @param options { sinceCursor?, cursor?, includeTools?, includeSystem?, maxMessageChars? }
 */
export async function readSessionFromHost(ctxOrService, sessionId, options = {}) {
  const id = String(sessionId ?? '').trim()
  if (!id) return emptyResult({ error: '读取会话需要 sessionId' })
  try {
    const reader = createHostReader(ctxOrService)
    return await reader.read(id, options || {})
  } catch (error) {
    return emptyResult({
      sessionId: id,
      error: error?.message || String(error),
    })
  }
}

/**
 * 会话读取统一入口。
 * - `readSessionEvents(source, options?)`：同步；source 为事件数组或宿主快照 `{ session?, events }`。
 * - `readSessionEvents(ctxOrService, sessionId, options?)`：异步；按 sessionId 经宿主读取。
 */
export function readSessionEvents(source, optionsOrSessionId, maybeOptions) {
  if (typeof optionsOrSessionId === 'string' && optionsOrSessionId.trim()) {
    return readSessionFromHost(source, optionsOrSessionId, maybeOptions || {})
  }
  const options = optionsOrSessionId && typeof optionsOrSessionId === 'object' ? optionsOrSessionId : {}
  try {
    return readSessionEventsFromSnapshot(source, options)
  } catch (error) {
    return emptyResult({ error: error?.message || String(error) })
  }
}

export default {
  CURSOR_ZERO,
  normalizeCursor,
  cursorOf,
  compareCursors,
  isCursorNewer,
  eventsAfterCursor,
  hasNewEvents,
  extractMessages,
  formatMessages,
  formatTranscript,
  readSessionEvents,
  readSessionFromHost,
  createHostReader,
  resolveSessionQuery,
}
