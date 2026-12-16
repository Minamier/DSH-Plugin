/**
 * 子智能体隐藏集合持久化存储（host-only，纯模块，便于单测）。
 *
 * 目的：
 *   会话面板「子智能体」区块里「已结束」的子智能体行，用户可以选择隐藏。隐藏是纯前端视图过滤：
 *   不删除任何会话日志、不改 subagentCatalog，只按「根会话（或父会话）id」维度记住一组子智能体
 *   session id。隐藏集合持久化到插件目录的 .state/subagent-hide.json，重启后保持。
 *
 * 文件格式（version 1）：
 *   {
 *     "version": 1,
 *     "updatedAt": "2026-12-16T08:00:00.000Z",
 *     "hidden": {
 *       "<parentSessionId>": ["<childSessionId>", "..."]
 *     }
 *   }
 *
 * 配置（config.subagentHide，也兼容 config 根上的 subagentHideDir / subagentHideFile）：
 *   enabled: true            （默认；false 时不写文件但内存功能仍可用——接入方自行决定是否禁用）
 *   stateDir: undefined      （默认 <插件目录>/.state，或环境变量 DSH_DEV_WORKFLOW_STATE_DIR）
 *   file: 'subagent-hide.json'
 *
 * C 盘策略（明确）：
 *   stateDir / file 解析后的绝对路径若落在 C 盘，存储直接抛错拒绝，不做静默回退。
 *   理由：本插件的红线是「不得在 C 盘写入任何插件状态文件」；静默回退会掩盖配置错误。
 *   测试与接入方可显式传入非 C 盘目录（临时目录或 config.subagentHide.stateDir）。
 *
 * 客户端如何对接：
 *   浏览器端 client 插件不能直接读宿主文件。宿主通过 `ctx.connection.rpc.handle(channel, handler)`
 *   在 Web 的共享 API 通道上注册一个认证 RPC channel（见 lib/subagent-hide-rpc.js 的
 *   registerSubagentHideRpc）：
 *     channel  = '/dsh-dev-workflow'
 *     endpoints: 'subagent-hide/list' | 'subagent-hide/hide' | 'subagent-hide/unhide' | 'subagent-hide/set'
 *   客户端用 `ctx.connection.rpc.call(channel, endpoint, payload)` 调用，payload 为
 *   { parentId, childId } / { parentId, childIds }；返回 { ok: true, value: { parentId, hidden: string[] } }
 *   或 { ok: false, error: { code, message, details } }。客户端在无法拿到 connection 服务（无 Web 宿主）
 *   时可退化为浏览器 localStorage 缓存，但持久化真值以宿主文件为准。
 *
 * 注意：宿主侧只负责存储与 RPC/入口接入；client.js 的 UI 渲染由 client-ui 队友负责。
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isCDrivePath, requireText, WorkflowError } from './util.js'

export const SUBAGENT_HIDE_VERSION = 1
export const SUBAGENT_HIDE_FILE = 'subagent-hide.json'
export const SUBAGENT_HIDE_CHANNEL = '/dsh-dev-workflow'
export const SUBAGENT_HIDE_ENDPOINT_PREFIX = 'subagent-hide'

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const MAX_ID_LENGTH = 128
// 收集/写入时必须严格为安全字符；读取磁盘时略宽（允许 base64url 等实际会话 id 形态），
// 但同样拒绝空白、斜杠、反斜杠与控制字符，防路径/注入问题。
const STRICT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/
const LOOSE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:@+=~-]*$/

/** 会话 id 合法化：非空、长度上限、仅安全字符（防路径穿越/注入）。 */
export function normalizeSessionId(value, label = '会话 id') {
  if (typeof value !== 'string') throw new WorkflowError(`${label} 必须是字符串`)
  const id = requireText(value, label, MAX_ID_LENGTH)
  if (!STRICT_ID_PATTERN.test(id)) {
    throw new WorkflowError(`${label}「${id}」不合法：只能使用字母、数字、下划线、点、连字符和冒号，且以字母或数字开头`)
  }
  return id
}

/** 默认存储目录：环境变量优先，否则 <插件目录>/.state。 */
export function defaultSubagentHideStateDir() {
  return process.env.DSH_DEV_WORKFLOW_STATE_DIR || path.join(PLUGIN_ROOT, '.state')
}

/**
 * 解析隐藏集合存储配置。config 可能是插件根配置（含 subagentHide 段）或 subagentHide 段本身。
 * @returns {{ enabled: boolean, stateDir: string, file: string }}
 */
export function resolveSubagentHideConfig(config = {}) {
  const source = config && typeof config === 'object' ? config : {}
  const nested = source.subagentHide && typeof source.subagentHide === 'object' ? source.subagentHide : source
  const stateDir = nested.stateDir ?? source.subagentHideDir ?? source.stateDir ?? defaultSubagentHideStateDir()
  const file = nested.file ?? source.subagentHideFile ?? SUBAGENT_HIDE_FILE
  return {
    enabled: nested.enabled !== false,
    stateDir,
    file,
  }
}

/** 拒绝 C 盘路径；返回规范化后的绝对路径。 */
export function assertNonCDrivePath(value, label) {
  const raw = requireText(value, label, 4000)
  if (isCDrivePath(raw)) {
    throw new WorkflowError(`${label}「${raw}」位于 C 盘，本插件禁止在 C 盘写入状态文件`)
  }
  const resolved = path.resolve(raw)
  if (isCDrivePath(resolved)) {
    throw new WorkflowError(`${label} 解析后「${resolved}」位于 C 盘，本插件禁止在 C 盘写入状态文件`)
  }
  return resolved
}

function sanitizeParentId(value) {
  // parentId 可以是任意会话 id；仅做轻量校验，防止控制字符与超长键。
  if (typeof value !== 'string') return null
  const id = value.trim()
  if (!id || id.length > MAX_ID_LENGTH || /[\u0000-\u001f\u007f/\\]/.test(id)) return null
  return id
}

/** 读取并清洗整个持久化文件；缺失/坏 JSON/结构不对时返回空表。 */
function readPersistedFile(file) {
  const empty = { version: SUBAGENT_HIDE_VERSION, updatedAt: null, hidden: {} }
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch {
    return empty
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return empty
  }
  if (!parsed || typeof parsed !== 'object' || parsed.version !== SUBAGENT_HIDE_VERSION) return empty
  const hidden = {}
  const source = parsed.hidden && typeof parsed.hidden === 'object' && !Array.isArray(parsed.hidden) ? parsed.hidden : {}
  for (const [parentId, children] of Object.entries(source)) {
    const id = sanitizeParentId(parentId)
    if (!id || !Array.isArray(children)) continue
    const clean = []
    for (const child of children) {
      if (typeof child !== 'string') continue
      const childId = child.trim()
      if (childId && childId.length <= MAX_ID_LENGTH && LOOSE_ID_PATTERN.test(childId) && !clean.includes(childId)) {
        clean.push(childId)
      }
    }
    if (clean.length) hidden[id] = clean
  }
  return {
    version: SUBAGENT_HIDE_VERSION,
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
    hidden,
  }
}

/**
 * 创建隐藏集合存储。
 * @param {{ stateDir?: string, file?: string }} [options]
 * @returns {{
 *   stateDir: string, file: string,
 *   load: () => void,
 *   listHidden: (parentId: string) => string[],
 *   hide: (parentId: string, childId: string) => string[],
 *   unhide: (parentId: string, childId: string) => string[],
 *   isHidden: (parentId: string, childId: string) => boolean,
 *   setHidden: (parentId: string, children: Iterable<string> | Set<string> | string[]) => string[],
 *   snapshot: () => Record<string, string[]>,
 *   reload: () => void,
 * }}
 */
export function createSubagentHideStore(options = {}) {
  const stateDir = assertNonCDrivePath(options.stateDir ?? defaultSubagentHideStateDir(), 'subagentHide.stateDir')
  // file 可以是文件名（拼到 stateDir 下）或绝对路径（如 config.subagentHide.file 指向别处）。
  const file = options.file ?? SUBAGENT_HIDE_FILE
  const filePath = assertNonCDrivePath(path.resolve(stateDir, file), 'subagentHide.file')

  /** 内存结构：parentId -> Set<childId> */
  const hidden = new Map()
  let loaded = false

  function load() {
    const persisted = readPersistedFile(filePath)
    hidden.clear()
    for (const [parentId, children] of Object.entries(persisted.hidden)) {
      hidden.set(parentId, new Set(children))
    }
    loaded = true
  }

  function ensureLoaded() {
    if (!loaded) load()
  }

  function listHidden(parentId) {
    ensureLoaded()
    const key = sanitizeParentId(parentId)
    if (!key) return []
    const set = hidden.get(key)
    return set ? [...set] : []
  }

  function isHidden(parentId, childId) {
    ensureLoaded()
    const key = sanitizeParentId(parentId)
    if (!key) return false
    const child = sanitizeParentId(childId)
    if (!child) return false
    return hidden.get(key)?.has(child) === true
  }

  function write() {
    // 每次写都用最新内存状态覆盖；空集合不写空键。
    const hiddenObject = {}
    for (const [parentId, children] of hidden.entries()) {
      const list = [...children]
      if (list.length) hiddenObject[parentId] = list
    }
    // 重新读取磁盘，保留本模块不认识的其他 parent 键，避免并发/外部写入被覆盖。
    const disk = readPersistedFile(filePath)
    for (const [parentId, children] of Object.entries(disk.hidden)) {
      if (!(parentId in hiddenObject) && !hidden.has(parentId)) {
        hiddenObject[parentId] = children
      }
    }
    const payload = {
      version: SUBAGENT_HIDE_VERSION,
      updatedAt: new Date().toISOString(),
      hidden: hiddenObject,
    }
    fs.mkdirSync(stateDir, { recursive: true })
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
    try {
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8')
      fs.renameSync(tmp, filePath)
    } catch (error) {
      try {
        fs.unlinkSync(tmp)
      } catch {
        // 清理临时文件失败不覆盖原始错误
      }
      throw error
    }
  }

  function hide(parentId, childId) {
    ensureLoaded()
    const key = sanitizeParentId(parentId)
    if (!key) throw new WorkflowError('隐藏子智能体需要合法的父会话 id')
    const child = normalizeSessionId(childId, '子智能体 id')
    let set = hidden.get(key)
    if (!set) {
      set = new Set()
      hidden.set(key, set)
    }
    set.add(child)
    write()
    return [...set]
  }

  function unhide(parentId, childId) {
    ensureLoaded()
    const key = sanitizeParentId(parentId)
    if (!key) return []
    const child = normalizeSessionId(childId, '子智能体 id')
    const set = hidden.get(key)
    if (!set) return []
    set.delete(child)
    if (set.size === 0) hidden.delete(key)
    write()
    return [...(hidden.get(key) ?? [])]
  }

  function setHidden(parentId, children) {
    ensureLoaded()
    const key = sanitizeParentId(parentId)
    if (!key) throw new WorkflowError('设置隐藏集合需要合法的父会话 id')
    const source = children instanceof Set ? [...children] : Array.isArray(children) ? children : [...(children ?? [])]
    const next = new Set()
    for (const child of source) next.add(normalizeSessionId(child, '子智能体 id'))
    if (next.size) hidden.set(key, next)
    else hidden.delete(key)
    write()
    return [...next]
  }

  function snapshot() {
    ensureLoaded()
    const out = {}
    for (const [parentId, children] of hidden.entries()) {
      if (children.size) out[parentId] = [...children]
    }
    return out
  }

  function reload() {
    load()
  }

  // 构造时读取一次，坏文件/缺失文件恢复为空；不会在 load 阶段写盘。
  load()

  return {
    stateDir,
    file: filePath,
    load,
    reload,
    listHidden,
    hide,
    unhide,
    isHidden,
    setHidden,
    snapshot,
  }
}

export default createSubagentHideStore
