import { SHELL_TOOL_NAMES, classifyShellCommand } from './shell.js'
import { isCodeFile, isCDriveLocation } from './util.js'
import { isAbsolute, resolve as resolvePath } from 'node:path'

const FILE_WRITE_TOOLS = new Set([
  'write', 'edit', 'multi_edit', 'create_file', 'replace_file_content', 'str_replace',
  'notebook_edit', 'delete_file', 'move_file', 'save_file',
])

const C_DRIVE_IN_COMMAND = /(?:^|[^A-Za-z0-9])c:[\\/]/i

const PATH_ARG_KEYS = [
  'file_path', 'path', 'filePath', 'file', 'target', 'source', 'src',
  'destination', 'dest', 'new_path', 'old_path', 'from', 'to',
]

function shellCommandFrom(args) {
  if (typeof args.command === 'string') return args.command
  if (typeof args.cmd === 'string') return args.cmd
  if (typeof args.script === 'string') return args.script
  return ''
}

function patchTextFrom(args) {
  if (typeof args.input === 'string') return args.input
  if (typeof args.patch === 'string') return args.patch
  if (typeof args.diff === 'string') return args.diff
  return ''
}

function executionCwd(agent, manager) {
  const direct = agent?.session?.header?.cwd
  if (typeof direct === 'string' && direct !== '') return direct
  try {
    const root = manager?.rootOf?.(agent)
    const rootCwd = root?.session?.header?.cwd
    if (typeof rootCwd === 'string' && rootCwd !== '') return rootCwd
  } catch {
    // fall back to the process working directory
  }
  return process.cwd()
}

export function detectCDriveWrites(name, rawArgs, cwd) {
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {}
  if (SHELL_TOOL_NAMES.has(name) || name === 'run_command' || name === 'execute_command' || name === 'cmd') {
    const command = shellCommandFrom(args)
    if (!command) return []
    const kind = classifyShellCommand(command)
    if (kind === 'read') return []
    const hits = []
    // 只读/验证（测试、构建、lint 等）不因命令行里出现 C 盘路径误判红线；
    // 但真正会写盘的 write 命令仍拦截。工作区本身在 C 盘时仍按原规则提示。
    if (kind !== 'verify' && C_DRIVE_IN_COMMAND.test(command)) hits.push('命令包含 C 盘路径')
    if (cwd && isCDriveLocation(cwd)) hits.push(`当前工作区在 C 盘（${cwd}）`)
    return hits
  }
  if (name === 'apply_patch') {
    const patchText = patchTextFrom(args)
    if (!patchText) return []
    const paths = extractPatchPaths(patchText)
    if (paths.length === 0) {
      return cwd && isCDriveLocation(cwd) ? [`当前工作区在 C 盘（${cwd}）`] : []
    }
    return paths.filter((filePath) => isCDriveLocation(filePath, cwd))
  }
  if (FILE_WRITE_TOOLS.has(name)) {
    const hits = []
    for (const key of PATH_ARG_KEYS) {
      const value = args[key]
      if (typeof value === 'string' && isCDriveLocation(value, cwd)) hits.push(value)
    }
    return [...new Set(hits)]
  }
  return []
}

export function extractPatchPaths(input) {
  if (typeof input !== 'string' || input === '') return []
  const paths = []
  const seen = new Set()
  for (const line of input.split(/\r?\n/)) {
    const match = line.match(/^\*\*\* (?:Add|Update|Delete) File:\s*(.+?)\s*$/) || line.match(/^\*\*\* Move to:\s*(.+?)\s*$/)
    if (!match) continue
    let candidate = match[1].trim()
    if ((candidate.startsWith('"') && candidate.endsWith('"')) || (candidate.startsWith("'") && candidate.endsWith("'"))) {
      candidate = candidate.slice(1, -1)
    }
    if (!candidate || seen.has(candidate)) continue
    seen.add(candidate)
    paths.push(candidate)
  }
  return paths
}

export function classifyToolMutation(name, rawArgs) {
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {}
  if (SHELL_TOOL_NAMES.has(name) || name === 'run_command' || name === 'execute_command' || name === 'cmd') {
    const command = shellCommandFrom(args)
    const kind = classifyShellCommand(command)
    if (kind === 'verify') return { kind: 'verify', tool: name, command }
    if (kind === 'write') return { kind: 'code-write', tool: name, command }
    if (kind === 'sync') return { kind: 'sync', tool: name, command }
    return { kind: 'none', tool: name }
  }
  if (name === 'apply_patch') {
    const patchText = patchTextFrom(args)
    const paths = extractPatchPaths(patchText)
    if (paths.length === 0) return { kind: 'code-write', tool: name, paths }
    const codePaths = paths.filter((filePath) => isCodeFile(filePath))
    if (codePaths.length > 0) return { kind: 'code-write', tool: name, paths: codePaths }
    return { kind: 'none', tool: name, paths }
  }
  if (FILE_WRITE_TOOLS.has(name)) {
    const rawPath = args.file_path ?? args.path ?? args.filePath ?? args.file ?? args.target
    if (typeof rawPath !== 'string' || rawPath.trim() === '') return { kind: 'none', tool: name }
    if (isCodeFile(rawPath)) return { kind: 'code-write', tool: name, paths: [rawPath] }
  }
  return { kind: 'none', tool: name }
}

function describeAction(name, cls) {
  if (cls.command) return `${name}: ${cls.command.length > 160 ? `${cls.command.slice(0, 160)}...` : cls.command}`
  if (Array.isArray(cls.paths) && cls.paths.length) return `${name}: ${cls.paths.join(', ')}`
  return name
}

function normalizeForScope(filePath, cwd) {
  const raw = String(filePath ?? '').trim().replace(/^["']|["']$/g, '')
  if (!raw) return ''
  const abs = isAbsolute(raw) ? resolvePath(raw) : resolvePath(cwd || process.cwd(), raw)
  return abs.replace(/\\/g, '/').toLowerCase()
}

function globToRegExp(glob) {
  let re = ''
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i]
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        re += '.*'
        i += 1
        if (glob[i + 1] === '/') i += 1
      } else {
        re += '[^/]*'
      }
    } else if (ch === '?') {
      re += '[^/]'
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
  }
  return new RegExp(`^${re}$`)
}

function scopePatterns(flow, cwd) {
  const items = Array.isArray(flow?.items) ? flow.items : []
  const patterns = []
  for (const item of items) {
    const scopes = Array.isArray(item?.writeScopes) ? item.writeScopes : []
    for (const scope of scopes) {
      const normalized = String(scope ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '')
      if (!normalized) continue
      const base = normalizeForScope(normalized, cwd)
      if (!base) continue
      const hasGlob = /[*?]/.test(normalized)
      if (hasGlob) {
        patterns.push(globToRegExp(base))
      } else {
        patterns.push(new RegExp(`^${base.replace(/[.+^${}()|[\]\\]/g, '\\$&')}(?:/.*)?$`))
      }
    }
  }
  return patterns
}

// quick 通道：lead 直接写文件时，登记工作包的 writeScopes 内才允许。
// 返回违规路径列表；空数组表示允许。
function quickScopeViolations(name, args, flow, cwd) {
  const patterns = scopePatterns(flow, cwd)
  const paths = []
  if (name === 'apply_patch') {
    paths.push(...extractPatchPaths(patchTextFrom(args)))
    if (paths.length === 0) return ['<无法解析 apply_patch 路径>']
  } else if (FILE_WRITE_TOOLS.has(name)) {
    for (const key of PATH_ARG_KEYS) {
      const value = args[key]
      if (typeof value === 'string' && value.trim() !== '') paths.push(value)
    }
    if (paths.length === 0) return ['<未提供写入路径>']
  } else {
    // shell 写命令无法可靠归因到具体文件；C 盘红线仍在 detectCDriveWrites 中拦截。
    return []
  }
  const violations = []
  for (const filePath of paths) {
    const normalized = normalizeForScope(filePath, cwd)
    if (!normalized || !patterns.some((pattern) => pattern.test(normalized))) violations.push(filePath)
  }
  return violations
}

export function registerGuards(ctx, manager) {
  return ctx.tools.guard((execution) => {
    try {
      const agent = execution?.agent
      if (!agent) return undefined
      const name = execution.name ?? execution.call?.name ?? execution.tool?.name ?? ''
      const args = execution.arguments ?? execution.call?.arguments ?? execution.args ?? {}
      const cwd = executionCwd(agent, manager)
      const cDriveTargets = detectCDriveWrites(name, args, cwd)
      if (cDriveTargets.length > 0) {
        return `[开发红线] 禁止在 C 盘进行任何开发或写入（包括 DSH 配置/状态文件）：${cDriveTargets.join('；')}。替代写法：用 workdir 参数把工作目录指定到仓库所在的非 C 盘目录，路径参数改用仓库所在盘符（如 H:\\...），不要在命令或参数里手写 C:\\...；DSH 配置只能通过 plugin_manager 等管理接口调整，不要手改 C 盘文件。`
      }
      const cls = classifyToolMutation(name, args)
      // sync（git fetch/pull/ls-remote/remote update）与 none 都不触发开发流程拦截；
      // 未开启流程时也不拦截，Team 模式下 lead 也可以执行同步/拉取。
      if (cls.kind === 'none' || cls.kind === 'sync') return undefined
      let root
      try {
        root = manager.rootOf(agent)
      } catch {
        return undefined
      }
      if (!root) return undefined
      const state = manager.store.load(root.id)
      const flow = state?.flow
      const active = flow?.status === 'active'
      const quick = active && flow?.channel === 'quick'
      const isLead = agent.id === root.id
      if (cls.kind === 'code-write') {
        if (!active) {
          return `[开发流程] 修改代码或项目配置前必须先走开发流程：请调用 dev_plan 列出模块化任务（自动开启 Team、创建团队任务并同步任务栏），再委派子agent实现。当前被拦截的操作：${describeAction(name, cls)}`
        }
        if (quick) {
          const violations = quickScopeViolations(name, args, flow, cwd)
          if (violations.length > 0) {
            return `[开发流程] quick 通道：本次写入超出登记工作包的 writeScopes，已阻止。违规路径：${violations.join(', ')}。当前被拦截的操作：${describeAction(name, cls)}`
          }
          return undefined
        }
        if (manager.config.team && manager.teamEnabled(root) && isLead) {
          return `[开发流程] Team 协作模式已开启：lead 不得直接修改代码或运行写操作，请用 subagent/subagent_fork 把模块团队任务交给子agent（队友认领并完成 team_task）。当前被拦截的操作：${describeAction(name, cls)}`
        }
      } else if (cls.kind === 'verify') {
        if (active && !quick && manager.config.team && manager.teamEnabled(root) && isLead) {
          return `[开发流程] Team 协作模式已开启：测试/构建/安装等验证命令必须交给子agent执行，lead 只做规划、协调与汇总审核结论。当前被拦截的命令：${cls.command}`
        }
      }
      return undefined
    } catch (error) {
      return `[开发流程] 流程守卫执行出错，已阻止操作：${error instanceof Error ? error.message : String(error)}`
    }
  })
}
