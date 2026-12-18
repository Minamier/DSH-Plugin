/**
 * 工作区作用域与可见性：判定哪些知识文件允许进入 git 同步。
 *
 * 规则（与 store.js 的工作区配置保持一致，不重复造配置）：
 * - 工作区默认 private；只有 visibility === 'public'、git.enabled !== false 且配置了 url 才可同步；
 * - 私有工作区、私有知识（加密日记库、显式标记 private 的库/节点）永不进入 git；
 * - 路径一律限定在工作区数据目录 `<cwd>/.dsh-dev-knowledge` 内，且工作区与仓库地址不得在 C 盘；
 * - 公开知识文件采用白名单（知识库 `<id>.json` 与 `assets/<hash>.<ext>`），再由生成的
 *   `.gitignore` 作为第二道防线，保证即使有人执行 `git add -A` 也无法把私有文件带进仓库。
 *
 * 本模块只做纯判定与数据目录内的准备工作，不执行任何 git 命令（由 git-sync.js 负责）。
 */

import { existsSync } from 'node:fs'
import { readFile, readdir } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { writeText } from './fsjson.js'
import { isDiary } from './seal.js'
import {
  DIRNAME,
  WORKSPACES_FILE,
  isWorkspaceSyncable,
  listWorkspaces,
  normalizeWorkspace,
  workspaceOf,
} from './store.js'

/** 允许同步的附件：与 store.putImageBytes 生成的 `assets/<16位hex>.<ext>` 一致。 */
export const ASSET_PATH_RE = /^assets\/[a-f0-9]{16}\.[a-z0-9]{1,12}$/

/** 知识库文件名：与 store.assertId 的 id 规则一致。 */
const BASE_FILE_RE = /^[a-z0-9][a-z0-9-]{0,63}\.json$/i

/** 数据目录里不是知识库的 JSON 文件：运行态/UI 状态，不同步。 */
const RESERVED_BASE_FILES = new Set([
  'selection.json',
  'layout.json',
  'pending.json',
  '.attachment-settings.json',
  WORKSPACES_FILE,
])

/** 生成的 .gitignore：先忽略一切，再按白名单放开；所有私有/运行态文件保持忽略。 */
export const GITIGNORE_TEXT = [
  '# 由 dsh-dev-knowledge 自动生成：只允许公开知识文件（白名单）进入该仓库。',
  '# 先忽略一切，再放开白名单；私有工作区、私有日记与运行态文件永不上传。',
  '*',
  '!.gitignore',
  '!/assets/',
  '!/assets/**',
  '!/*.json',
  '# 知识库运行态与私有日记：即使位于根目录且为 .json，也必须保持忽略',
  '/workspaces.json',
  '/selection.json',
  '/layout.json',
  '/pending.json',
  '/.attachment-settings.json',
  '/diary.json',
  '/diary-*.json',
  '/.removed/',
  '*.tmp',
  '*.log',
  '',
].join('\n')

/** 带 code 的作用域错误，便于路由层区分 4xx/5xx。 */
function scopeFail(code, message) {
  const error = new Error(message)
  error.code = code
  error.name = 'WorkspaceScopeError'
  return error
}

/**
 * 是否 C 盘路径（含 `file:///C:/...`、git-bash 风格 `/c/...` 与 `C:relative`）。
 * 与 store.js 的拒绝规则一致，并额外覆盖 file:// 与百分号编码形式。
 */
export function isCDrivePath(value) {
  if (typeof value !== 'string') return false
  const text = value.trim()
  if (!text) return false
  const candidates = [text]
  try {
    const decoded = decodeURIComponent(text)
    if (decoded !== text) candidates.push(decoded)
  } catch {
    // 非法百分号编码：只按原文判断
  }
  for (const candidate of candidates) {
    if (/^c:[\\/]/i.test(candidate)) return true
    if (/^c:/i.test(candidate)) return true
    if (/^file:\/\/\/c[:/]/i.test(candidate)) return true
    if (/^file:\/\/c:/i.test(candidate)) return true
    if (/^\/c\//i.test(candidate)) return true
  }
  return false
}

/** 断言路径不在 C 盘；违规抛 code='C_DRIVE_FORBIDDEN'。 */
export function assertNonCDrivePath(value, what = 'path') {
  if (typeof value !== 'string' || !value.trim()) {
    throw scopeFail('INVALID_PATH', `${what} must be a non-empty path`)
  }
  if (isCDrivePath(value)) {
    throw scopeFail('C_DRIVE_FORBIDDEN', `refusing to use a C: drive ${what}; choose a location on another drive`)
  }
  return value.trim()
}

/**
 * 校验工作区路径（必须存在字符串且绝对路径、非 C 盘），返回规范化后的绝对路径。
 */
export function assertWorkspacePath(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) {
    throw scopeFail('INVALID_WORKSPACE', 'a workspace directory is required')
  }
  const resolved = resolve(cwd.trim())
  if (!isAbsolute(resolved)) throw scopeFail('INVALID_WORKSPACE', `workspace path is not absolute: ${cwd}`)
  if (isCDrivePath(resolved)) {
    throw scopeFail('C_DRIVE_FORBIDDEN', 'refusing to operate on a workspace on the C: drive')
  }
  return resolved
}

/** 工作区数据目录 `<cwd>/.dsh-dev-knowledge`（已校验非 C 盘）。 */
export function workspaceDataDir(cwd) {
  return join(assertWorkspacePath(cwd), DIRNAME)
}

/**
 * 把目标路径解析到数据目录内；越界（`..`、其它目录、C 盘等）直接抛错。
 * @returns {{dataDir: string, full: string, rel: string}} rel 使用 `/` 分隔
 */
export function assertInsideDataDir(cwd, target) {
  const dataDir = workspaceDataDir(cwd)
  if (typeof target !== 'string' || !target) {
    throw scopeFail('INVALID_PATH', 'a path inside the workspace data directory is required')
  }
  if (isCDrivePath(target)) {
    throw scopeFail('C_DRIVE_FORBIDDEN', 'refusing to access a C: drive path')
  }
  const full = isAbsolute(target) ? resolve(target) : resolve(dataDir, target)
  const rel = relative(dataDir, full)
  if (!rel || rel === '.' || rel.startsWith('..') || isAbsolute(rel)) {
    throw scopeFail('PATH_OUTSIDE_DATA_DIR', `path escapes the workspace data directory: ${target}`)
  }
  return { dataDir, full, rel: rel.split(sep).join('/') }
}

/** 远端 URL 安全校验：拒绝空值、控制字符、选项注入、ext:: 远程助手与 C 盘路径。 */
export function assertSafeRemoteUrl(url) {
  if (typeof url !== 'string' || !url.trim()) {
    throw scopeFail('INVALID_REMOTE', 'a git repository url is required')
  }
  const value = url.trim()
  if (/[\0\r\n]/.test(value)) throw scopeFail('INVALID_REMOTE', 'git repository url contains control characters')
  if (value.startsWith('-')) throw scopeFail('INVALID_REMOTE', 'git repository url must not start with "-"')
  if (/^ext::/i.test(value)) throw scopeFail('INVALID_REMOTE', 'ext:: remote helpers are not allowed')
  if (isCDrivePath(value)) {
    throw scopeFail('C_DRIVE_FORBIDDEN', 'refusing to point the git repo at the C: drive; choose a location on another drive')
  }
  return value
}

/** 分支名校验（防止参数注入与非法 ref）。 */
export function assertBranchName(branch) {
  const value = typeof branch === 'string' ? branch.trim() : ''
  if (!value || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(value)) {
    throw scopeFail('INVALID_BRANCH', `invalid git branch name: ${String(branch)}`)
  }
  if (value.includes('..') || value.includes('//') || value.endsWith('/') || value.endsWith('.') || value.endsWith('.lock') || value.includes('/.')) {
    throw scopeFail('INVALID_BRANCH', `invalid git branch name: ${value}`)
  }
  return value
}

/** 远端名（remote）校验。 */
export function assertRemoteName(remote) {
  const value = typeof remote === 'string' ? remote.trim() : ''
  if (!value || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value)) {
    throw scopeFail('INVALID_REMOTE_NAME', `invalid git remote name: ${String(remote)}`)
  }
  return value
}

/** 归一化后的路径比较 key（Windows 下大小写不敏感）。 */
function normKey(value) {
  if (typeof value !== 'string' || !value.trim()) return ''
  const resolved = resolve(value.trim())
  return (process.platform === 'win32' ? resolved.toLowerCase() : resolved).replace(/[\\/]+$/, '')
}

/**
 * 在 settings.workspaces 里找某个工作区的条目：先精确 key，再规范化路径，最后大小写/斜杠归一比较。
 * 找不到返回 null（调用方按最保守的 private 处理）。
 */
function findEntry(settings, cwd) {
  const workspaces = settings && typeof settings.workspaces === 'object' && settings.workspaces ? settings.workspaces : {}
  if (typeof cwd !== 'string' || !cwd.trim()) return null
  if (Object.prototype.hasOwnProperty.call(workspaces, cwd)) {
    return { key: cwd, entry: workspaceOf(settings, cwd) }
  }
  const resolved = resolve(cwd.trim())
  if (Object.prototype.hasOwnProperty.call(workspaces, resolved)) {
    return { key: resolved, entry: workspaceOf(settings, resolved) }
  }
  const want = normKey(cwd)
  for (const key of Object.keys(workspaces)) {
    if (normKey(key) === want) return { key, entry: workspaceOf(settings, key) }
  }
  return null
}

/**
 * 解析一个工作区的作用域与可见性（纯函数，不读盘）。
 *
 * @param settings - readWorkspaceSettings() 的返回值
 * @param cwd - 工作区绝对路径（也是 workspaces.json 的 key）
 * @returns {{cwd: string, key: string, visibility: 'public'|'private', isPublic: boolean,
 *   syncable: boolean, reason: string|null, dataDir: string|null,
 *   git: {enabled: boolean, url: string, branch: string, remote: string, status: object, updatedAt: string|null}}}
 * reason 取值：null | 'private' | 'git-disabled' | 'no-remote' | 'c-drive-forbidden' | 'invalid-workspace'
 */
export function resolveScope(settings, cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) {
    const entry = normalizeWorkspace({})
    return {
      cwd: '',
      key: '',
      visibility: 'private',
      isPublic: false,
      syncable: false,
      reason: 'invalid-workspace',
      dataDir: null,
      git: { ...entry.git },
    }
  }
  const resolved = resolve(cwd.trim())
  const found = findEntry(settings, resolved)
  const entry = found ? found.entry : normalizeWorkspace({})
  const isPublic = entry.visibility === 'public'

  let dataDir = null
  let reason = null
  try {
    dataDir = workspaceDataDir(resolved)
  } catch (error) {
    reason = error && error.code === 'C_DRIVE_FORBIDDEN' ? 'c-drive-forbidden' : 'invalid-workspace'
  }

  if (!isPublic) reason = 'private'
  else if (reason) { /* 保留 C 盘/非法路径原因 */ }
  else if (!entry.git.enabled) reason = 'git-disabled'
  else if (!entry.git.url || !entry.git.url.trim()) reason = 'no-remote'
  else if (isCDrivePath(entry.git.url)) reason = 'c-drive-forbidden'

  const storeSyncable = found ? isWorkspaceSyncable(settings, found.key) : false
  const syncable = storeSyncable && !reason && isPublic

  return {
    cwd: resolved,
    key: found ? found.key : resolved,
    visibility: isPublic ? 'public' : 'private',
    isPublic,
    syncable,
    reason: syncable ? null : reason || (isPublic ? 'git-disabled' : 'private'),
    dataDir,
    git: { ...entry.git },
  }
}

/** 读取配置并解析工作区作用域。 */
export async function loadScope(root, cwd, { readWorkspaceSettings } = {}) {
  const reader = readWorkspaceSettings || (await import('./store.js')).readWorkspaceSettings
  const settings = await reader(root)
  return { settings, scope: resolveScope(settings, cwd) }
}

/** 是否为公有工作区（默认私有）。 */
export function isPublicWorkspace(settings, cwd) {
  return resolveScope(settings, cwd).isPublic
}

/** 是否允许该工作区同步（公有 + 已配置仓库 + 非 C 盘路径）。 */
export function canSyncWorkspace(settings, cwd) {
  return resolveScope(settings, cwd).syncable
}

/** 当前知识根下的全部工作区作用域（用于设置页/状态列表）。 */
export function listScopes(settings) {
  return listWorkspaces(settings).map((entry) => resolveScope(settings, entry.cwd))
}

/**
 * 纯白名单判定：相对路径（相对数据目录）是否属于「可同步的公开知识文件」。
 * 只接受 `<base-id>.json` 与 `assets/<hash>.<ext>`；拒绝一切目录穿越、绝对路径、
 * 保留运行态文件、加密日记库。
 */
export function isSyncableRelativePath(rel) {
  if (typeof rel !== 'string') return false
  let text = rel.replace(/\\/g, '/').replace(/^\.\//, '')
  if (!text || text.includes('\0') || text.startsWith('/') || /^[A-Za-z]:/.test(text)) return false
  // 拒绝百分号编码绕过（正常知识库/附件文件名不含 %）
  if (text.includes('%')) {
    try {
      if (decodeURIComponent(text) !== text) return false
    } catch {
      return false
    }
  }
  const parts = text.split('/')
  if (parts.some((part) => !part || part === '.' || part === '..')) return false
  if (parts.length === 1) {
    if (!BASE_FILE_RE.test(text)) return false
    if (RESERVED_BASE_FILES.has(text.toLowerCase())) return false
    const id = text.replace(/\.json$/i, '').toLowerCase()
    if (isDiary(id)) return false
    return true
  }
  if (parts.length === 2 && parts[0] === 'assets') return ASSET_PATH_RE.test(text)
  return false
}

/**
 * 判断一个知识库/节点是否显式声明为私有。
 * 私有库/任一节点标记私有 → 整个库不进入同步（宁可不同步，也不泄露私有知识）。
 */
export function hasPrivateContent(base) {
  if (!base || typeof base !== 'object') return false
  const flag = (value) => Boolean(value) && typeof value === 'object' && (
    value.visibility === 'private'
    || value.private === true
    || value.public === false
    || value.scope === 'private'
    || value.access === 'private'
  )
  if (flag(base)) return true
  const nodes = Array.isArray(base.nodes) ? base.nodes : []
  return nodes.some((node) => flag(node))
}

/**
 * 判定一个具体路径（绝对路径或相对数据目录）能否同步。
 *
 * @returns {{syncable: boolean, rel: string|null, reason: string|null, scope: object}}
 */
export function classifyKnowledgePath(cwd, target, settings) {
  const scope = resolveScope(settings, cwd)
  let inside
  try {
    inside = assertInsideDataDir(cwd, target)
  } catch (error) {
    const reason = error && error.code === 'C_DRIVE_FORBIDDEN' ? 'c-drive-forbidden' : 'outside-data-dir'
    return { syncable: false, rel: null, reason, scope }
  }
  const rel = inside.rel
  if (!isSyncableRelativePath(rel)) {
    const reason = /(^|\/)diary(-[^/]*)?\.json$/i.test(rel) ? 'private-diary' : 'not-whitelisted'
    return { syncable: false, rel, reason, scope }
  }
  if (!scope.isPublic) return { syncable: false, rel, reason: 'workspace-private', scope }
  if (!scope.syncable) return { syncable: false, rel, reason: scope.reason || 'not-syncable', scope }
  return { syncable: true, rel, reason: null, scope }
}

/**
 * 列出某工作区当前可同步的公开知识文件（相对数据目录、`/` 分隔、已排序）。
 * 私有工作区/未配置仓库时返回空数组；加密日记、显式私有库、损坏/不可解析的库均跳过。
 */
export async function listSyncableFiles(cwd, settings) {
  const scope = resolveScope(settings, cwd)
  if (!scope.syncable || !scope.dataDir) return []
  const dataDir = scope.dataDir
  const out = []
  let names = []
  try {
    names = await readdir(dataDir)
  } catch {
    return []
  }
  for (const name of names) {
    if (!name.toLowerCase().endsWith('.json')) continue
    if (!isSyncableRelativePath(name)) continue
    try {
      const text = await readFile(join(dataDir, name), 'utf8')
      const parsed = JSON.parse(text)
      if (hasPrivateContent(parsed)) continue
    } catch {
      // 无法解析/加密的文件不参与公开同步（隐私优先）
      continue
    }
    out.push(name)
  }
  let assets = []
  try {
    assets = await readdir(join(dataDir, 'assets'), { withFileTypes: true })
  } catch {
    assets = []
  }
  for (const entry of assets) {
    if (!entry.isFile()) continue
    const rel = 'assets/' + entry.name
    if (isSyncableRelativePath(rel)) out.push(rel)
  }
  return out.sort()
}

/**
 * 在数据目录写入/更新生成的 .gitignore（仅数据目录内，先读后写，内容相同时不重写）。
 * @returns {Promise<string>} .gitignore 绝对路径
 */
export async function ensureGitignore(cwd) {
  const { dataDir, full } = assertInsideDataDir(cwd, '.gitignore')
  let current = null
  if (existsSync(full)) {
    try {
      current = await readFile(full, 'utf8')
    } catch {
      current = null
    }
  }
  if (current !== GITIGNORE_TEXT) {
    await writeText(join(dataDir, '.gitignore'), GITIGNORE_TEXT)
  }
  return full
}

/** 判断数据目录里是否已经有生成的 .gitignore。 */
export function hasGitignore(cwd) {
  try {
    return existsSync(assertInsideDataDir(cwd, '.gitignore').full)
  } catch {
    return false
  }
}
