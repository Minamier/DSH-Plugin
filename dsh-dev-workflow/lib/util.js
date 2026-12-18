import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'])

export class WorkflowError extends Error {
  constructor(message) {
    super(message)
    this.name = 'WorkflowError'
  }
}

export function isCDrivePath(value) {
  if (typeof value !== 'string' || value.trim() === '') return false
  const raw = value.trim().replace(/^["']|["']$/g, '').replace(/^\\\\\?\\/, '')
  return /^c:/i.test(raw)
}

export function isCDriveLocation(value, cwd) {
  if (typeof value !== 'string' || value.trim() === '') return false
  const raw = value.trim().replace(/^["']|["']$/g, '')
  if (isCDrivePath(raw)) return true
  try {
    const resolved = path.resolve(cwd || process.cwd(), raw)
    return /^c:/i.test(resolved)
  } catch {
    return false
  }
}

export function requireText(value, label, max = 4000) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new WorkflowError(`${label} 不能为空`)
  }
  const trimmed = value.trim()
  if (trimmed.length > max) {
    throw new WorkflowError(`${label} 过长（最多 ${max} 字符）`)
  }
  return trimmed
}

export function optionalText(value, label, max = 4000) {
  if (value === undefined || value === null) return ''
  return requireText(value, label, max)
}

export function normalizeId(value) {
  const id = requireText(value, '任务 id', 64)
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(id)) {
    throw new WorkflowError(`任务 id「${id}」不合法：只能使用字母、数字、下划线、点和连字符，且以字母或数字开头`)
  }
  return id
}

export function normalizeScope(value) {
  const raw = requireText(value, 'writeScopes 路径', 200).replace(/\\/g, '/')
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw) || raw.startsWith('~')) {
    throw new WorkflowError(`writeScopes 必须是工作区内的相对路径：${raw}`)
  }
  const scope = raw.replace(/^\.\//, '').replace(/\/+/g, '/')
  const segments = scope.split('/')
  if (segments.some((segment) => segment === '..' || segment === '')) {
    throw new WorkflowError(`writeScopes 不能包含 .. 或空路径段：${raw}`)
  }
  if (scope === '.') {
    throw new WorkflowError('writeScopes 不能是工作区根目录 "."，请写到具体目录或文件')
  }
  return scope
}

export function normalizeScopes(value) {
  if (!Array.isArray(value) || value.length === 0) {
    throw new WorkflowError('writeScopes 必须是非空数组，至少写一个模块负责的相对路径或 glob')
  }
  if (value.length > 32) throw new WorkflowError('writeScopes 最多 32 条')
  return [...new Set(value.map(normalizeScope))]
}

const FRONTEND_SCOPE = /(?:\.(?:tsx|jsx|vue|svelte|html?|css|scss|sass|less)(?:$|\/))|(?:^|\/)(?:client|ui|web|frontend|components?|pages?|views?|screens?)(?:\/|$)/i

export function isFrontendScope(scope) {
  return FRONTEND_SCOPE.test(String(scope))
}

export function isCodeFile(filePath) {
  if (typeof filePath !== 'string' || filePath.trim() === '') return false
  const normalized = filePath.replace(/\\/g, '/').toLowerCase()
  if (/(?:^|\/)\.github\//.test(normalized)) return true
  const base = normalized.split('/').pop()
  if (base === 'cmakelists.txt') return true
  if (/(?:^|\/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|tsconfig[^/]*\.json|jsconfig[^/]*\.json|vite\.config\.[^/]+|webpack\.config\.[^/]+|rollup\.config\.[^/]+|eslint\.config\.[^/]+|prettier\.config\.[^/]+|babel\.config\.[^/]+|pyproject\.toml|requirements\.txt|cargo\.toml|go\.mod|go\.sum|makefile|dockerfile|\.env[^/]*|composer\.json|gemfile)$/.test(normalized)) {
    return true
  }
  const ext = path.extname(normalized)
  return [
    '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts',
    '.vue', '.svelte', '.astro', '.html', '.htm', '.css', '.scss', '.sass', '.less', '.styl',
    '.py', '.pyi', '.rb', '.php', '.java', '.kt', '.kts', '.scala', '.groovy', '.go', '.rs',
    '.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.hh', '.cs', '.fs', '.fsx', '.swift', '.m', '.mm',
    '.lua', '.sh', '.bash', '.zsh', '.ps1', '.psm1', '.psd1', '.bat', '.cmd', '.sql',
    '.graphql', '.gql', '.proto', '.tf', '.hcl', '.ex', '.exs', '.erl', '.hrl', '.dart', '.r', '.jl',
    '.yaml', '.yml', '.toml', '.ini', '.conf', '.json', '.jsonc', '.xml', '.csproj', '.sln', '.vcxproj',
    '.gradle', '.cmake',
  ].includes(ext)
}

export function userMessage(text) {
  const content = Object.freeze([Object.freeze({ type: 'text', text })])
  const sections = Object.freeze([Object.freeze({ name: 'dev-workflow', text })])
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content,
    source: Object.freeze({ kind: 'dsh-dev-workflow', form: 'snapshot', sections }),
  })
}

export function workspaceCwd(root) {
  return root?.session?.header?.cwd || process.cwd()
}

export function validateScreenshot(cwd, input) {
  const raw = requireText(input, '截图路径', 500)
  const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(cwd, raw)
  let stat
  try {
    stat = fs.statSync(resolved)
  } catch {
    throw new WorkflowError(`截图文件不存在：${raw}（解析为 ${resolved}）`)
  }
  if (!stat.isFile()) throw new WorkflowError(`截图路径不是文件：${raw}`)
  const ext = path.extname(resolved).toLowerCase()
  if (!IMAGE_EXTENSIONS.has(ext)) {
    throw new WorkflowError(`截图必须是图片文件（png/jpg/jpeg/gif/webp/bmp）：${raw}`)
  }
  const fd = fs.openSync(resolved, 'r')
  try {
    const header = Buffer.alloc(12)
    const read = fs.readSync(fd, header, 0, 12, 0)
    if (!isImageHeader(header.subarray(0, read))) {
      throw new WorkflowError(`截图文件内容不是有效图片：${raw}`)
    }
  } finally {
    fs.closeSync(fd)
  }
  return resolved
}

function isImageHeader(header) {
  if (header.length >= 8
    && header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47
    && header[4] === 0x0d && header[5] === 0x0a && header[6] === 0x1a && header[7] === 0x0a) return true
  if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) return true
  if (header.length >= 6 && header.subarray(0, 6).toString('ascii') === 'GIF87a') return true
  if (header.length >= 6 && header.subarray(0, 6).toString('ascii') === 'GIF89a') return true
  if (header.length >= 12 && header.subarray(0, 4).toString('ascii') === 'RIFF' && header.subarray(8, 12).toString('ascii') === 'WEBP') return true
  if (header.length >= 2 && header[0] === 0x42 && header[1] === 0x4d) return true
  return false
}

export function formatError(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * 探测子agent provider 能力（纯函数，供评估/审核子agent共用）。
 * 返回 { ok: true, provider } 或 { ok: false, kind, message }，
 * kind 取 'no-subagents-service' | 'no-spawn-provider' | 'no-structured-output'。
 */
export function describeProviderCapability(subagents) {
  if (!subagents || typeof subagents.getProvider !== 'function' || typeof subagents.startActivation !== 'function') {
    return { ok: false, kind: 'no-subagents-service', message: '子agent服务不可用' }
  }
  const provider = subagents.getProvider('spawn')
  if (!provider) return { ok: false, kind: 'no-spawn-provider', message: 'spawn 子agent provider 不可用' }
  if (provider.capabilities && provider.capabilities.outputSchema !== true) {
    return { ok: false, kind: 'no-structured-output', message: 'spawn 子agent provider 不支持结构化输出（outputSchema）' }
  }
  return { ok: true, provider }
}

const PROVIDER_UNAVAILABLE_PATTERN = /无可用渠道|no available channel|no available (provider|channels)|invalid_request_error|401|model .* not (found|available)/i

/**
 * 按错误信息粗分类 provider 相关故障（纯函数）。
 * 命中“无可用渠道/401/模型不可用”等返回 'provider-unavailable'，其余返回 'unknown'。
 */
export function classifyProviderError(message) {
  return PROVIDER_UNAVAILABLE_PATTERN.test(String(message ?? '')) ? 'provider-unavailable' : 'unknown'
}

/**
 * 按故障分类生成可操作的修复建议（纯函数）。
 */
export function providerHint(kind) {
  if (kind === 'provider-unavailable') {
    return '可操作建议：1) 检查 DSH 当前 profile 的 provider 配置是否可用（模型/渠道是否有效，无可用渠道/401 时请更换可用模型或检查 provider 配置）；2) 配置或切换到支持结构化输出（outputSchema）的 spawn provider；3) 在 cordis.patch.yml 检查 evaluateAgentPreset / reviewAgentPreset 是否为可用的 agent preset；4) 仍不可用时，可改用 channel="quick" 走轻量流程，或简化任务范围后重试。'
  }
  return '可操作建议：检查子agent服务与 spawn provider 配置（含 outputSchema 能力与 agent preset 配置）后可重试；若评估/审核子agent持续不可用，可改用 channel="quick" 或更换可用模型后重试。'
}
