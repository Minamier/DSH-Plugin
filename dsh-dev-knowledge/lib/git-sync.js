/**
 * Git 同步引擎：把公有工作区的公开知识文件同步到用户配置的 git 仓库。
 *
 * 设计要点：
 * - 仓库就放在工作区数据目录 `<cwd>/.dsh-dev-knowledge` 内（该目录本身就是 git 工作树）；
 *   .git 位于数据目录内，因此工作区里其它项目文件永远不会被误提交。
 * - 只暂存/提交/推送白名单内的公开知识文件（见 workspace-scope.js），私有工作区与私有知识
 *   通过「路径白名单 + 生成的 .gitignore」双重拦截，`git add` 永远只带显式白名单路径。
 * - 认证完全依赖本机 git 配置（credential helper / ssh key）；不保存任何凭据，并禁止交互式提示。
 * - 所有 git 命令通过可注入的 `exec` 执行（默认 node:child_process.execFile，参数数组、
 *   不经过 shell），便于测试与 mock，也避免命令注入。
 * - 错误统一归一化为 { code, message }：NO_GIT / C_DRIVE_FORBIDDEN / PRIVATE_WORKSPACE /
 *   CONFLICT / OFFLINE / AUTH_FAILED / GIT_ERROR 等，并写入同步状态（暴露给面板）。
 * - 写后防抖同步、周期同步、手动同步共用同一个串行队列（互斥），避免并发 git 操作互相踩踏。
 *
 * 本模块不依赖宿主 API，只用 node: 内置模块与 store.js/workspace-scope.js。
 */

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { serialize } from './fsjson.js'
import {
  readWorkspaceSettings,
  setWorkspaceGit,
  setWorkspaceVisibility,
  writeWorkspaceSettings,
} from './store.js'
import {
  assertBranchName,
  assertRemoteName,
  assertSafeRemoteUrl,
  assertWorkspacePath,
  ensureGitignore,
  listSyncableFiles,
  resolveScope,
  workspaceDataDir,
} from './workspace-scope.js'

/** 默认防抖（毫秒）：文件写入后合并短时间内的多次改动再提交。 */
export const DEFAULT_DEBOUNCE_MS = 1500
/** 默认周期同步间隔（毫秒）。 */
export const DEFAULT_INTERVAL_MS = 5 * 60 * 1000

const KNOWN_CODES = new Set([
  'NO_GIT',
  'NOT_A_REPO',
  'CONFLICT',
  'NON_FAST_FORWARD',
  'AUTH_FAILED',
  'OFFLINE',
  'DUBIOUS_OWNERSHIP',
  'GIT_ERROR',
  'C_DRIVE_FORBIDDEN',
  'PRIVATE_WORKSPACE',
  'NOT_CONFIGURED',
  'INVALID_REMOTE',
  'INVALID_BRANCH',
  'INVALID_REMOTE_NAME',
  'INVALID_WORKSPACE',
  'INVALID_PATH',
  'PATH_OUTSIDE_DATA_DIR',
])

/** 归一化 git 错误：提取可读信息并分类为稳定的错误码。 */
export function normalizeGitError(error, fallback = 'git operation failed') {
  const raw = error && typeof error === 'object' ? error : {}
  const detail = `${String(raw.stderr || '')}\n${String(raw.message || '')}\n${String(raw.error || '')}`
  let code = typeof raw.code === 'string' ? raw.code : ''
  let message = String(raw.stderr || raw.message || raw.error || '').trim() || fallback
  if (typeof raw.stdout === 'string' && raw.stdout.trim()) message = raw.stdout.trim()

  const enoent = code === 'ENOENT' || code === 'NO_GIT' || /spawn .*ENOENT|not recognized as an internal or external command|command not found/i.test(detail)
  if (enoent && (/git/i.test(detail) || code === 'NO_GIT')) code = 'NO_GIT'
  else if (/not a git repository/i.test(detail)) code = 'NOT_A_REPO'
  else if (/CONFLICT|Automatic merge failed|fix conflicts|You have unmerged files|could not apply|would be overwritten by merge/i.test(detail)) code = 'CONFLICT'
  else if (/non-fast-forward|\[rejected\].*fetch first|Updates were rejected/i.test(detail)) code = 'NON_FAST_FORWARD'
  else if (/Authentication failed|Permission denied|could not read Username|terminal prompts disabled|returned error: 40[13]|Host key verification failed|repository not found|The requested URL returned error/i.test(detail)) code = 'AUTH_FAILED'
  else if (/Could not resolve host|unable to access|Failed to connect|Connection timed out|Connection refused|Network is unreachable|Could not read from remote repository|ssh: connect|timed out|getaddrinfo|No route to host/i.test(detail)) code = 'OFFLINE'
  else if (/dubious ownership|safe\.directory/i.test(detail)) code = 'DUBIOUS_OWNERSHIP'
  else if (/Permission denied \(publickey\)/i.test(detail)) code = 'AUTH_FAILED'
  else if (!KNOWN_CODES.has(code)) code = 'GIT_ERROR'

  return { code, message: message.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(0, 6).join('\n') }
}

/**
 * 默认 git 执行器：execFile('git', args, { cwd, env })，禁止交互式提示（避免挂起）。
 * @returns {(args: string[], options: {cwd?: string}) => Promise<{stdout: string, stderr: string}>}
 */
export function createDefaultGitExec() {
  return function defaultExec(args, { cwd } = {}) {
    return new Promise((resolve, reject) => {
      const env = {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GIT_ASKPASS: process.env.GIT_ASKPASS || 'echo',
        GCM_INTERACTIVE: 'never',
        LC_ALL: 'C',
      }
      execFile('git', args, { cwd, env, windowsHide: true, maxBuffer: 16 * 1024 * 1024, timeout: 120000 }, (error, stdout, stderr) => {
        const out = { stdout: String(stdout || ''), stderr: String(stderr || '') }
        if (error) {
          const wrapped = new Error(`git ${args[0] || ''} failed`)
          wrapped.stdout = out.stdout
          wrapped.stderr = out.stderr
          wrapped.code = error.code === 'ENOENT' ? 'NO_GIT' : (error.code || 'GIT_ERROR')
          wrapped.cause = error
          reject(wrapped)
          return
        }
        resolve(out)
      })
    })
  }
}

/** 构造一个基于工作区数据目录的同步引擎。 */
export function createGitSync(options = {}) {
  const getRoot = typeof options.root === 'function' ? options.root : () => options.root
  const exec = options.exec || createDefaultGitExec()
  const debounceMs = Number.isFinite(options.debounceMs) ? Math.max(0, options.debounceMs) : DEFAULT_DEBOUNCE_MS
  const intervalMs = Number.isFinite(options.intervalMs) ? Math.max(0, options.intervalMs) : DEFAULT_INTERVAL_MS
  const now = typeof options.now === 'function' ? options.now : () => new Date().toISOString()
  const onStatus = typeof options.onStatus === 'function' ? options.onStatus : null
  const log = typeof options.log === 'function' ? options.log : () => {}

  /** 每个工作区运行态：防抖/周期计时器与最近一次错误。 */
  const states = new Map()
  const stateOf = (cwd) => {
    const key = typeof cwd === 'string' ? cwd : ''
    if (!states.has(key)) {
      states.set(key, { timer: null, interval: null, lastError: null, lastStatus: null })
    }
    return states.get(key)
  }

  /** 每个工作区一个串行队列（复用 fsjson.serialize 的按 key 串行）。 */
  const exclusive = (cwd, job) => serialize(`git-sync:${typeof cwd === 'string' ? cwd : ''}`, job)

  async function readSettings() {
    const currentRoot = getRoot()
    return readWorkspaceSettings(currentRoot)
  }

  /** 运行一条 git 命令；返回 {ok, stdout, stderr, code, message} 而不抛出。 */
  async function runGit(cwd, args) {
    let dir
    try {
      dir = cwd ? workspaceDataDir(cwd) : undefined
    } catch (error) {
      const normalized = normalizeGitError(error)
      return { ok: false, stdout: '', stderr: '', code: error?.code || normalized.code, message: error?.message || normalized.message, args }
    }
    try {
      const result = await exec(['-c', 'core.quotepath=false', '-c', 'advice.detachedHead=false', ...args], { cwd: dir, env: process.env })
      return { ok: true, stdout: String(result?.stdout ?? ''), stderr: String(result?.stderr ?? ''), code: null, message: '', args }
    } catch (error) {
      const normalized = normalizeGitError(error)
      return { ok: false, stdout: String(error?.stdout ?? ''), stderr: String(error?.stderr ?? ''), code: normalized.code, message: normalized.message, args }
    }
  }

  /** 写入/更新状态并回调、落盘（写 workspaces.json 的 git.status/updatedAt）。 */
  async function persistStatus(cwd, patch) {
    const currentRoot = getRoot()
    const settings = await readSettings()
    const scope = resolveScope(settings, cwd)
    const key = scope.key || scope.cwd
    if (!key) return null
    const prevStatus = scope.git.status && typeof scope.git.status === 'object' ? scope.git.status : {}
    const status = { ...prevStatus, ...patch, at: now() }
    const git = scope.visibility === 'public'
      ? { ...scope.git, status, updatedAt: now() }
      : { enabled: false, url: '', branch: scope.git.branch, remote: scope.git.remote, status, updatedAt: now() }
    const nextSettings = { ...settings, workspaces: { ...settings.workspaces, [key]: { visibility: scope.visibility, git } } }
    await writeWorkspaceSettings(currentRoot, nextSettings)
    const state = stateOf(scope.cwd)
    state.lastStatus = status
    state.lastError = patch.error || null
    if (onStatus) {
      try { onStatus({ cwd: scope.cwd, scope, status }) } catch { /* 回调异常不影响同步 */ }
    }
    return status
  }

  async function recordStatus(cwd, patch) {
    try {
      return await persistStatus(cwd, patch)
    } catch (error) {
      log(`git-sync: failed to persist status: ${error && error.message ? error.message : error}`)
      return null
    }
  }

  /** 读取工作区配置并构建该工作区同步前的校验结果。 */
  async function gate(cwd) {
    const resolved = assertWorkspacePath(cwd)
    const settings = await readSettings()
    const scope = resolveScope(settings, resolved)
    if (!scope.isPublic) {
      return { ok: false, cwd: resolved, code: 'PRIVATE_WORKSPACE', message: 'this workspace is private; private knowledge is never uploaded to git', scope, settings }
    }
    if (!scope.syncable) {
      return { ok: false, cwd: resolved, code: 'NOT_CONFIGURED', message: `git sync is not configured for this workspace (${scope.reason || 'no-remote'})`, scope, settings }
    }
    return { ok: true, cwd: resolved, scope, settings }
  }

  /** 判断工作区数据目录本身是否已经是独立的 git 仓库（.git 存在，或工作树顶层就是数据目录）。 */
  async function isRepo(cwd) {
    const dataDir = workspaceDataDir(cwd)
    if (existsSync(join(dataDir, '.git'))) return true
    // 注意：不能只看 `rev-parse --is-inside-work-tree`，否则当数据目录位于某个父仓库内部时
    // 会误判为已是仓库而跳过 init，导致 add/commit 落进父仓库。必须核对 show-toplevel。
    const top = await runGit(cwd, ['rev-parse', '--show-toplevel'])
    if (!top.ok) return false
    const toplevel = top.stdout.trim()
    if (!toplevel) return false
    const norm = (p) => resolve(p).replace(/[\\/]+$/, '')
    const left = process.platform === 'win32' ? norm(toplevel).toLowerCase() : norm(toplevel)
    const right = process.platform === 'win32' ? norm(dataDir).toLowerCase() : norm(dataDir)
    return left === right
  }

  /** 确保目录存在且配有白名单 .gitignore（第二道防线）。 */
  async function prepareDir(cwd) {
    const dataDir = workspaceDataDir(cwd)
    await mkdir(dataDir, { recursive: true })
    await ensureGitignore(cwd)
    return dataDir
  }

  /** 初始化仓库并配置 remote 与分支（幂等）。 */
  async function initRepo(cwd, gitConfig) {
    await prepareDir(cwd)
    const branchName = assertBranchName(gitConfig.branch || 'main')
    const remoteName = assertRemoteName(gitConfig.remote || 'origin')
    const remoteUrl = gitConfig.url ? assertSafeRemoteUrl(gitConfig.url) : ''

    if (!(await isRepo(cwd))) {
      const init1 = await runGit(cwd, ['init'])
      if (!init1.ok) return init1
    }
    // 保证当前分支是目标分支
    const current = await runGit(cwd, ['symbolic-ref', '--short', '-q', 'HEAD'])
    const currentBranch = current.ok ? current.stdout.trim() : ''
    const branchExists = await runGit(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${branchName}`])
    if (branchExists.ok) {
      if (currentBranch && currentBranch !== branchName) {
        const switched = await runGit(cwd, ['checkout', branchName])
        if (!switched.ok) return switched
      }
    } else {
      const hasCommits = await runGit(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD'])
      const renameArgs = hasCommits.ok ? ['branch', '-M', branchName] : ['symbolic-ref', 'HEAD', `refs/heads/${branchName}`]
      const renamed = await runGit(cwd, renameArgs)
      if (!renamed.ok) return renamed
    }
    if (remoteUrl) {
      const existing = await runGit(cwd, ['remote', 'get-url', remoteName])
      if (existing.ok) {
        if (existing.stdout.trim() !== remoteUrl) {
          const setUrl = await runGit(cwd, ['remote', 'set-url', remoteName, remoteUrl])
          if (!setUrl.ok) return setUrl
        }
      } else {
        const add = await runGit(cwd, ['remote', 'add', remoteName, remoteUrl])
        if (!add.ok) return add
      }
    }
    return { ok: true, branch: branchName, remote: remoteName, url: remoteUrl }
  }

  /** 检查本机 git 是否可用（不要求数据目录已存在）。 */
  async function probeGit(cwd) {
    let dir
    try {
      if (cwd) {
        const dataDir = workspaceDataDir(cwd)
        if (existsSync(dataDir)) dir = dataDir
      }
    } catch {
      dir = undefined
    }
    try {
      const result = await exec(['--version'], { cwd: dir, env: process.env })
      const version = String(result?.stdout ?? '').trim()
      if (!/git version/i.test(version)) return { ok: false, code: 'NO_GIT', message: `unexpected git --version output: ${version || '(empty)'}` }
      return { ok: true, version }
    } catch (error) {
      const normalized = normalizeGitError(error)
      return { ok: false, code: normalized.code === 'GIT_ERROR' || normalized.code === 'NO_GIT' ? 'NO_GIT' : normalized.code, message: normalized.message }
    }
  }

  /** 拉取远端（fetch + 安全合并）。冲突时 abort merge 并保留本地工作树，返回 CONFLICT。 */
  async function pullInternal(cwd, scope) {
    const remote = scope.git.remote || 'origin'
    const branch = scope.git.branch || 'main'
    const fetched = await runGit(cwd, ['fetch', remote, branch])
    if (!fetched.ok) {
      // 远端还没有该分支（新仓库/空仓库首次推送）：不算错误，直接跳过合并
      const detail = `${fetched.message}\n${fetched.stderr}`
      if (/couldn't find remote ref|could not find remote ref|couldn't find remote ref|src refspec .* does not match|no such remote ref/i.test(detail)) {
        return { ok: true, pulled: false, reason: 'remote-branch-missing' }
      }
      return fetched
    }
    const remoteRef = `refs/remotes/${remote}/${branch}`
    const hasRemote = await runGit(cwd, ['rev-parse', '--verify', '--quiet', remoteRef])
    if (!hasRemote.ok) return { ok: true, pulled: false, reason: 'remote-branch-missing' }
    const head = await runGit(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD'])
    if (!head.ok) {
      // 本地还没有提交（空仓库/首次同步到已有远端）：直接把远端分支作为本地分支。
      // prepareDir 生成的 .gitignore 尚未被跟踪，会挡住 checkout，先移除再重新生成。
      const tracked = await runGit(cwd, ['ls-files', '--error-unmatch', '--', '.gitignore'])
      if (!tracked.ok) {
        try { await rm(join(workspaceDataDir(cwd), '.gitignore'), { force: true }) } catch { /* ignore */ }
      }
      const checkout = await runGit(cwd, ['checkout', '-B', branch, remoteRef])
      await ensureGitignore(cwd)
      return checkout.ok ? { ok: true, pulled: true, method: 'init-from-remote' } : checkout
    }
    const merged = await runGit(cwd, ['merge', '--no-edit', '--no-stat', remoteRef])
    if (merged.ok) return { ok: true, pulled: true }
    const mergeDetail = `${merged.message}\n${merged.stderr}`
    if (/unrelated histories/i.test(mergeDetail)) {
      // 两侧仓库各自初始化（没有共同祖先）：允许合并，让普通三方合并处理同名文件
      const mergedUnrelated = await runGit(cwd, ['merge', '--no-edit', '--no-stat', '--allow-unrelated-histories', remoteRef])
      if (mergedUnrelated.ok) return { ok: true, pulled: true }
      const detail = `${mergedUnrelated.message}\n${mergedUnrelated.stderr}`
      if (mergedUnrelated.code === 'CONFLICT' || /CONFLICT|Automatic merge failed|would be overwritten by merge/i.test(detail)) {
        await runGit(cwd, ['merge', '--abort'])
        return { ok: false, code: 'CONFLICT', message: 'remote and local knowledge conflict; merge aborted, resolve manually', detail: mergedUnrelated.message }
      }
      return mergedUnrelated
    }
    if (merged.code === 'CONFLICT' || /CONFLICT|Automatic merge failed|would be overwritten by merge/i.test(mergeDetail)) {
      await runGit(cwd, ['merge', '--abort'])
      return { ok: false, code: 'CONFLICT', message: 'remote and local knowledge conflict; merge aborted, resolve manually', detail: merged.message }
    }
    return merged
  }

  /**
   * 带冲突策略的拉取：manual（默认）遇到冲突就中止并返回 CONFLICT；
   * ours 保留本地版本、theirs 采用远端版本（冲突文件按所选一边解决，其余远端改动照常合并）。
   */
  async function pullWithStrategy(cwd, scope, onConflict = 'manual') {
    const remote = scope.git.remote || 'origin'
    const branch = scope.git.branch || 'main'
    if (onConflict !== 'manual') {
      const fetched = await runGit(cwd, ['fetch', remote, branch])
      if (!fetched.ok) {
        const detail = `${fetched.message}\n${fetched.stderr}`
        if (/couldn't find remote ref|could not find remote ref|src refspec .* does not match|no such remote ref/i.test(detail)) {
          return { ok: true, pulled: false, reason: 'remote-branch-missing' }
        }
        return fetched
      }
      const remoteRef = `refs/remotes/${remote}/${branch}`
      const hasRemote = await runGit(cwd, ['rev-parse', '--verify', '--quiet', remoteRef])
      if (!hasRemote.ok) return { ok: true, pulled: false, reason: 'remote-branch-missing' }
      const head = await runGit(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD'])
      if (!head.ok) {
        const tracked = await runGit(cwd, ['ls-files', '--error-unmatch', '--', '.gitignore'])
        if (!tracked.ok) {
          try { await rm(join(workspaceDataDir(cwd), '.gitignore'), { force: true }) } catch { /* ignore */ }
        }
        const checkout = await runGit(cwd, ['checkout', '-B', branch, remoteRef])
        await ensureGitignore(cwd)
        return checkout.ok ? { ok: true, pulled: true, method: 'init-from-remote' } : checkout
      }
      const merged = await runGit(cwd, ['merge', '--no-edit', '--no-stat', '--allow-unrelated-histories', `-X`, onConflict, remoteRef])
      if (merged.ok) return { ok: true, pulled: true, strategy: onConflict }
      const detail = `${merged.message}\n${merged.stderr}`
      if (merged.code === 'CONFLICT' || /CONFLICT|Automatic merge failed|would be overwritten by merge/i.test(detail)) {
        await runGit(cwd, ['merge', '--abort'])
        return { ok: false, code: 'CONFLICT', message: `merge conflict persisted with strategy ${onConflict}; aborted`, detail: merged.message }
      }
      return merged
    }
    return pullInternal(cwd, scope)
  }

  /** 无 git 身份配置时，使用仓库本地配置的兜底身份（不改全局配置）。 */
  async function ensureIdentity(cwd) {
    const name = await runGit(cwd, ['config', 'user.name'])
    if (!name.ok || !name.stdout.trim()) {
      const set = await runGit(cwd, ['config', 'user.name', 'dsh-dev-knowledge'])
      if (!set.ok) return set
    }
    const email = await runGit(cwd, ['config', 'user.email'])
    if (!email.ok || !email.stdout.trim()) {
      const set = await runGit(cwd, ['config', 'user.email', 'dsh-dev-knowledge@localhost'])
      if (!set.ok) return set
    }
    return { ok: true }
  }

  /** 暂存白名单文件并提交。无改动时返回 {ok:true, committed:false}。 */
  async function commitInternal(cwd, scope, settings, message) {
    if (!(await isRepo(cwd))) return { ok: true, committed: false, reason: 'not-a-repo' }
    await ensureGitignore(cwd)
    const files = await listSyncableFiles(cwd, settings)
    // 只 add 白名单内的文件（.gitignore + 公开知识文件），绝不用 add -A
    const allowed = ['.gitignore', ...files]
    const added = await runGit(cwd, ['add', '--', ...allowed])
    if (!added.ok) return added
    const staged = await runGit(cwd, ['diff', '--cached', '--name-only', '--', ...allowed])
    if (!staged.ok) return staged
    const stagedNames = staged.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    if (stagedNames.length === 0) return { ok: true, committed: false, reason: 'clean' }
    // 兜底：确认待提交列表里没有任何非白名单路径
    const allowedSet = new Set(allowed)
    const stray = stagedNames.filter((name) => !allowedSet.has(name))
    if (stray.length > 0) {
      return { ok: false, code: 'GIT_ERROR', message: `refusing to commit non-whitelisted paths: ${stray.join(', ')}` }
    }
    const ident = await ensureIdentity(cwd)
    if (!ident.ok) return ident
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const commitMessage = message || `chore(dsh-dev-knowledge): sync public knowledge ${stamp}`
    // 只提交这些白名单路径（git commit -- <pathspec> 为 only 模式，忽略其它已暂存内容）
    const committed = await runGit(cwd, ['commit', '-m', commitMessage, '--', ...stagedNames])
    if (!committed.ok) return committed
    return { ok: true, committed: true, message: commitMessage, files: stagedNames }
  }

  /** 推送当前分支。 */
  async function pushInternal(cwd, scope) {
    const remote = scope.git.remote || 'origin'
    const branch = scope.git.branch || 'main'
    const head = await runGit(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD'])
    if (!head.ok) return { ok: true, pushed: false, reason: 'no-commits' }
    const pushed = await runGit(cwd, ['push', '--porcelain', remote, `HEAD:${branch}`])
    if (!pushed.ok) return pushed
    return { ok: true, pushed: true }
  }

  function summary(result) {
    return { pulled: Boolean(result.pulled), committed: Boolean(result.committed), pushed: Boolean(result.pushed) }
  }

  function failureCode(result) {
    if (result.code === 'OFFLINE') return 'offline'
    return 'error'
  }

  async function fail(cwd, scope, result, failure, extra = {}) {
    result.ok = false
    result.code = failure.code
    result.message = failure.message
    const state = failure.code === 'OFFLINE' || failure.code === 'AUTH_FAILED' ? 'offline' : 'error'
    await recordStatus(cwd, { state, error: { code: failure.code, message: failure.message }, ...summary(result), ...extra })
    return result
  }

  /** 核心同步流程（在串行队列内运行）：init → pull → 提交 → push。 */
  async function syncInternal(cwd, { message, pull = true, push = true, onConflict = 'manual' } = {}) {
    const gated = await gate(cwd)
    if (!gated.ok) return gated
    const { scope, settings } = gated
    const gitCheck = await probeGit(cwd)
    if (!gitCheck.ok) return gitCheck

    const result = { ok: false, cwd: scope.cwd, pulled: false, committed: false, pushed: false, at: now() }
    try {
      const initResult = await initRepo(cwd, scope.git)
      if (!initResult.ok) return fail(cwd, scope, result, initResult)
      // 有本地提交时先提交本地改动再做合并（否则未提交的改动会挡住 merge）；
      // 本地还没有提交（空仓库）时先拉远端，把远端分支直接作为本地分支。
      const headBefore = await runGit(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD'])
      if (pull && !headBefore.ok) {
        const pulled = await pullWithStrategy(cwd, scope, onConflict)
        if (!pulled.ok) return fail(cwd, scope, result, pulled)
        result.pulled = Boolean(pulled.pulled)
      }
      const committed = await commitInternal(cwd, scope, settings, message)
      if (!committed.ok) return fail(cwd, scope, result, committed)
      result.committed = Boolean(committed.committed)
      if (committed.committed) result.message = committed.message
      if (pull && headBefore.ok) {
        const pulled = await pullWithStrategy(cwd, scope, onConflict)
        if (!pulled.ok) return fail(cwd, scope, result, pulled)
        result.pulled = Boolean(pulled.pulled)
      }
      if (push) {
        const pushed = await pushInternal(cwd, scope)
        if (!pushed.ok) return fail(cwd, scope, result, pushed)
        result.pushed = Boolean(pushed.pushed)
      }
      result.ok = true
      await recordStatus(cwd, { state: 'synced', error: null, ...summary(result) })
      log(`git-sync: ${scope.cwd} synced (pulled=${result.pulled}, committed=${result.committed}, pushed=${result.pushed})`)
      return result
    } catch (error) {
      const normalized = normalizeGitError(error)
      return fail(cwd, scope, result, normalized)
    }
  }

  /** 公开：手动同步（pull + commit + push），串行执行。 */
  async function sync(cwd, options = {}) {
    const resolved = assertWorkspacePath(cwd)
    return exclusive(resolved, () => syncInternal(resolved, options))
  }

  /** 公开：仅拉取（先拿远端更新），串行执行；onConflict 可传 manual/ours/theirs。 */
  async function pull(cwd, options = {}) {
    const resolved = assertWorkspacePath(cwd)
    return exclusive(resolved, async () => {
      const gated = await gate(resolved)
      if (!gated.ok) return gated
      const { scope } = gated
      const gitCheck = await probeGit(resolved)
      if (!gitCheck.ok) return gitCheck
      const initResult = await initRepo(resolved, scope.git)
      if (!initResult.ok) return initResult
      const pulled = await pullWithStrategy(resolved, scope, options.onConflict || 'manual')
      if (!pulled.ok) {
        await recordStatus(resolved, { state: pulled.code === 'OFFLINE' ? 'offline' : 'error', error: { code: pulled.code, message: pulled.message }, pulled: false, committed: false, pushed: false })
        return { ok: false, cwd: scope.cwd, code: pulled.code, message: pulled.message }
      }
      await recordStatus(resolved, { state: 'synced', error: null, pulled: Boolean(pulled.pulled) })
      return { ok: true, cwd: scope.cwd, pulled: Boolean(pulled.pulled), at: now() }
    })
  }

  /** 公开：仅推送（commit + push），串行执行。 */
  async function push(cwd, options = {}) {
    const resolved = assertWorkspacePath(cwd)
    return exclusive(resolved, async () => {
      const gated = await gate(resolved)
      if (!gated.ok) return gated
      const { scope, settings } = gated
      const gitCheck = await probeGit(resolved)
      if (!gitCheck.ok) return gitCheck
      const initResult = await initRepo(resolved, scope.git)
      if (!initResult.ok) return initResult
      const committed = await commitInternal(resolved, scope, settings, options.message)
      if (!committed.ok) {
        await recordStatus(resolved, { state: 'error', error: { code: committed.code, message: committed.message }, committed: false, pushed: false })
        return { ok: false, cwd: scope.cwd, code: committed.code, message: committed.message }
      }
      const pushed = await pushInternal(resolved, scope)
      if (!pushed.ok) {
        await recordStatus(resolved, { state: pushed.code === 'OFFLINE' ? 'offline' : 'error', error: { code: pushed.code, message: pushed.message }, committed: Boolean(committed.committed), pushed: false })
        return { ok: false, cwd: scope.cwd, code: pushed.code, message: pushed.message }
      }
      await recordStatus(resolved, { state: 'synced', error: null, committed: Boolean(committed.committed), pushed: Boolean(pushed.pushed) })
      return { ok: true, cwd: scope.cwd, committed: Boolean(committed.committed), pushed: Boolean(pushed.pushed), at: now() }
    })
  }

  /** 公开：写入后通知（防抖合并）。只接受非 C 盘工作区路径。 */
  function notifyWrite(cwd) {
    let resolved
    try {
      resolved = assertWorkspacePath(cwd)
    } catch (error) {
      return { scheduled: false, reason: error?.code || 'invalid-workspace' }
    }
    const state = stateOf(resolved)
    if (state.timer) clearTimeout(state.timer)
    state.timer = setTimeout(() => {
      state.timer = null
      sync(resolved).catch((error) => log(`git-sync: debounced sync failed: ${error && error.message ? error.message : error}`))
    }, debounceMs)
    return { scheduled: true, cwd: resolved, debounceMs }
  }

  /** 公开：启动周期同步（返回 stop 函数）。只对可同步的工作区实际执行 git 操作。 */
  function startInterval(cwd) {
    const resolved = assertWorkspacePath(cwd)
    const state = stateOf(resolved)
    if (state.interval) clearInterval(state.interval)
    state.interval = setInterval(() => {
      sync(resolved).catch((error) => log(`git-sync: periodic sync failed: ${error && error.message ? error.message : error}`))
    }, intervalMs)
    if (typeof state.interval.unref === 'function') state.interval.unref()
    return () => stopInterval(resolved)
  }

  function stopInterval(cwd) {
    const key = typeof cwd === 'string' && cwd ? assertWorkspacePath(cwd) : ''
    const state = stateOf(key)
    if (state.interval) {
      clearInterval(state.interval)
      state.interval = null
    }
  }

  /** 公开：停止某工作区（或全部）的定时器。 */
  function stop(cwd) {
    const targets = typeof cwd === 'string' && cwd ? [assertWorkspacePath(cwd)] : [...states.keys()]
    for (const key of targets) {
      const state = stateOf(key)
      if (state.timer) { clearTimeout(state.timer); state.timer = null }
      if (state.interval) { clearInterval(state.interval); state.interval = null }
    }
  }

  /** 公开：供 setup 流程使用，确保数据目录与白名单 .gitignore 已准备好（不初始化仓库）。 */
  async function prepare(cwd) {
    const resolved = assertWorkspacePath(cwd)
    return prepareDir(resolved)
  }

  /** 公开：配置某个公有工作区的同步仓库（url/branch/remote/enabled）。 */
  async function configure(cwd, git = {}, visibility = undefined) {
    const resolved = assertWorkspacePath(cwd)
    const settings = await readSettings()
    const scope = resolveScope(settings, resolved)
    const mode = visibility !== undefined ? visibility : scope.visibility
    if (mode !== 'public') {
      throw Object.assign(new Error('a private workspace cannot be configured for git sync'), { code: 'PRIVATE_WORKSPACE' })
    }
    const clean = {}
    if (git.url !== undefined) {
      const url = typeof git.url === 'string' ? git.url.trim() : ''
      clean.url = url ? assertSafeRemoteUrl(url) : ''
      if (!url) clean.enabled = false
    }
    if (git.branch !== undefined) clean.branch = assertBranchName(git.branch)
    if (git.remote !== undefined) clean.remote = assertRemoteName(git.remote)
    if (git.enabled !== undefined) clean.enabled = Boolean(git.enabled)
    return setWorkspaceGit(getRoot(), scope.key || resolved, clean, 'public')
  }

  /** 公开：设置工作区公有/私有（封装 store.setWorkspaceVisibility；切私有即清空仓库地址）。 */
  async function setVisibility(cwd, visibility, git = undefined) {
    const resolved = assertWorkspacePath(cwd)
    const currentRoot = getRoot()
    const settings = await readSettings()
    const scope = resolveScope(settings, resolved)
    const key = scope.key || resolved
    if (visibility === 'public' && git && typeof git === 'object') {
      const clean = { ...git }
      if (clean.url !== undefined) {
        const url = typeof clean.url === 'string' ? clean.url.trim() : ''
        clean.url = url ? assertSafeRemoteUrl(url) : ''
        if (clean.url && clean.enabled === undefined) clean.enabled = true
        if (!clean.url) clean.enabled = false
      }
      if (clean.branch !== undefined) clean.branch = assertBranchName(clean.branch)
      if (clean.remote !== undefined) clean.remote = assertRemoteName(clean.remote)
      const merged = { ...scope.git, ...clean }
      const next = await setWorkspaceVisibility(currentRoot, key, 'public')
      return (await setWorkspaceGit(currentRoot, key, merged, 'public')) || next
    }
    return setWorkspaceVisibility(currentRoot, key, visibility)
  }

  /** 公开：查询同步状态（配置 + 运行态 + 最近结果）。 */
  async function status(cwd) {
    const settings = await readSettings()
    const scope = resolveScope(settings, cwd)
    const state = states.get(scope.cwd)
    const gitStatus = state && state.lastStatus ? state.lastStatus : (scope.git.status || {})
    return {
      cwd: scope.cwd,
      visibility: scope.visibility,
      syncable: scope.syncable,
      reason: scope.reason,
      dataDir: scope.dataDir,
      git: {
        enabled: scope.git.enabled,
        url: scope.git.url,
        branch: scope.git.branch,
        remote: scope.git.remote,
        updatedAt: scope.git.updatedAt,
      },
      status: gitStatus,
      pending: Boolean(state && state.timer),
    }
  }

  /** 公开：列出全部已登记工作区的同步状态（用于面板设置页）。 */
  async function listStatus() {
    const settings = await readSettings()
    const entries = Object.keys(settings.workspaces || {})
    const out = []
    for (const key of entries) out.push(await status(resolveScope(settings, key).cwd))
    return out
  }

  /** 公开：检查本机 git 是否可用。 */
  function checkGit(cwd) {
    return probeGit(cwd)
  }

  return {
    sync,
    pull,
    push,
    notifyWrite,
    startInterval,
    stopInterval,
    stop,
    prepare,
    configure,
    setVisibility,
    status,
    listStatus,
    checkGit,
    runGit,
    _internal: { syncInternal, commitInternal, pullInternal, pushInternal, initRepo, persistStatus, gate, prepareDir, probeGit },
  }
}

/** 便捷函数：按给定 root/exec 创建并立即同步一次（供路由层一行调用）。 */
export async function syncWorkspace(options) {
  const engine = createGitSync(options)
  return engine.sync(options.cwd, { message: options.message, pull: options.pull, push: options.push })
}

export default { createGitSync, createDefaultGitExec, normalizeGitError, syncWorkspace, DEFAULT_DEBOUNCE_MS, DEFAULT_INTERVAL_MS }
