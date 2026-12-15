import { SHELL_TOOL_NAMES, classifyShellCommand } from './shell.js'
import { isCodeFile, isCDriveLocation } from './util.js'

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
    if (C_DRIVE_IN_COMMAND.test(command)) hits.push('命令包含 C 盘路径')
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
        return `[开发红线] 禁止在 C 盘进行任何开发或写入（包括 DSH 配置/状态文件）：${cDriveTargets.join('；')}。请改用非 C 盘的项目目录；DSH 配置只能通过 plugin_manager 等管理接口调整，不要手改 C 盘文件。`
      }
      const cls = classifyToolMutation(name, args)
      if (cls.kind === 'none') return undefined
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
      if (cls.kind === 'code-write') {
        if (!active) {
          return `[开发流程] 修改代码或项目配置前必须先走开发流程：请调用 dev_plan 列出模块化任务（自动开启 Team、创建团队任务并同步任务栏），再委派子agent实现。当前被拦截的操作：${describeAction(name, cls)}`
        }
        if (manager.config.team && manager.teamEnabled(root) && agent.id === root.id) {
          return `[开发流程] Team 协作模式已开启：lead 不得直接修改代码或运行写操作，请用 subagent/subagent_fork 把模块团队任务交给子agent（队友认领并完成 team_task）。当前被拦截的操作：${describeAction(name, cls)}`
        }
      } else if (cls.kind === 'verify') {
        if (active && manager.config.team && manager.teamEnabled(root) && agent.id === root.id) {
          return `[开发流程] Team 协作模式已开启：测试/构建/安装等验证命令必须交给子agent执行，lead 只做规划、协调与汇总审核结论。当前被拦截的命令：${cls.command}`
        }
      }
      return undefined
    } catch (error) {
      return `[开发流程] 流程守卫执行出错，已阻止操作：${error instanceof Error ? error.message : String(error)}`
    }
  })
}
