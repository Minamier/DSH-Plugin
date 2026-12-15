/**
 * 事件流：单一真值 `events.jsonl`，append-only，带 prev/hash 哈希链。
 *
 * 节点 JSON 是投影；一切状态变化（写入、复核、验证态、链接、移除、命中、升格）都应先追加事件。
 * 哈希链：每条事件的 `prev` 是上一条的 `hash`（首条为 `genesis`），`hash` = sha256(prev + 规范序列化),
 * 这样手改中间一行会让后续链断裂，`verifyEvents` 可以指出断点。
 *
 * 文件位于 `<workspace>/.dsh-dev-knowledge/events.jsonl`。
 */

import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'

/** 默认事件文件名。 */
export const EVENTS_FILE = 'events.jsonl'
/** 首条事件的 prev 值。 */
export const GENESIS = 'genesis'

/** 稳定序列化：按 key 排序，避免对象顺序影响 hash。 */
export function stableStringify(value) {
  if (value === null || value === undefined) return 'null'
  if (typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']'
  const keys = Object.keys(value).sort()
  return '{' + keys.map((key) => JSON.stringify(key) + ':' + stableStringify(value[key])).join(',') + '}'
}

/** 一条事件的 hash。 */
export function eventHash(event) {
  const payload = { ...event }
  delete payload.hash
  return createHash('sha256').update(stableStringify(payload)).digest('hex')
}

/**
 * 节点投影指纹：对标题、正文、父节点、类型、层、状态、关键词做规范化后 sha256。
 * 写入事件里带 `nodeHash`，用于从事件流重建/比对节点投影。
 */
export function hashOfNode(node) {
  const n = node || {}
  return createHash('sha256').update(stableStringify({
    id: n.id || null,
    parent: n.parent || null,
    title: n.title || '',
    body: n.body || '',
    type: n.type || null,
    layer: n.layer || null,
    state: n.state || null,
    keywords: Array.isArray(n.keywords) ? n.keywords : [],
  })).digest('hex')
}

/** 事件文件路径。 */
export function eventsPath(dir) {
  return join(dir, EVENTS_FILE)
}

/** 读取全部事件；文件不存在返回空数组。损坏的行保留为 { bad: true } 以便校验指出。 */
export async function readEvents(dir) {
  let raw
  try {
    raw = await readFile(eventsPath(dir), 'utf8')
  } catch {
    return []
  }
  const out = []
  for (const line of raw.split('\n')) {
    const text = line.trim()
    if (!text) continue
    try {
      out.push(JSON.parse(text))
    } catch {
      out.push({ __bad: true, raw: text })
    }
  }
  return out
}

/**
 * 追加一批事件，自动串好 prev/hash。
 * @param dir 数据目录
 * @param events [{ t, type, ... }] 不含 prev/hash 的事件
 * @param options { actor }
 * @returns 追加后的事件数组（带 prev/hash）
 */
export async function appendEvents(dir, events, options = {}) {
  const existing = await readEvents(dir)
  const valid = existing.filter((event) => event && !event.__bad)
  let prev = valid.length > 0 ? valid[valid.length - 1].hash : GENESIS
  const written = []
  for (const input of events) {
    const event = { ...input }
    if (typeof event.t === 'undefined') event.t = Date.now() / 1000
    if (typeof event.actor === 'undefined') event.actor = options.actor || 'system'
    delete event.hash
    event.prev = prev
    event.hash = eventHash(event)
    prev = event.hash
    written.push(event)
  }
  if (written.length === 0) return written
  await mkdir(dirname(eventsPath(dir)), { recursive: true })
  await appendFile(eventsPath(dir), written.map((event) => JSON.stringify(event)).join('\n') + '\n', 'utf8')
  return written
}

/**
 * 校验哈希链与行可解析性。
 * @returns { ok, count, error?, at? }
 */
export async function verifyEvents(dir) {
  let raw
  try {
    raw = await readFile(eventsPath(dir), 'utf8')
  } catch {
    return { ok: true, count: 0 }
  }
  const lines = raw.split('\n').map((line) => line.trim()).filter(Boolean)
  let prev = GENESIS
  let count = 0
  for (let index = 0; index < lines.length; index += 1) {
    let event
    try {
      event = JSON.parse(lines[index])
    } catch {
      return { ok: false, count, at: index + 1, error: 'line is not valid JSON' }
    }
    count += 1
    if (event.prev !== prev) {
      return { ok: false, count, at: index + 1, error: `prev mismatch at line ${index + 1}: expected ${prev}, got ${event.prev}` }
    }
    const expected = eventHash(event)
    if (event.hash !== expected) {
      return { ok: false, count, at: index + 1, error: `hash mismatch at line ${index + 1}` }
    }
    prev = event.hash
  }
  return { ok: true, count }
}

/** 清空事件流（仅用于测试/重建，不暴露给工具）。 */
export async function resetEvents(dir) {
  await mkdir(dirname(eventsPath(dir)), { recursive: true })
  await writeFile(eventsPath(dir), '', 'utf8')
}
