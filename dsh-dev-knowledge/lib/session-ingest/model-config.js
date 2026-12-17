/**
 * 会话入库 · 「知识库 Agent 模型」全局配置（task-17）。
 *
 * 存储位置：`<cwd 或 knowledgeRoot()>/.dsh-dev-knowledge/session-ingest-model.json`
 * （`cwd` 缺省取 `knowledgeRoot()`，自动遵守 `DSH_DEV_KNOWLEDGE_ROOT` 隔离；
 * 数据目录与 lib/state.js、lib/session-ingest/status.js 一致，均为 `.dsh-dev-knowledge`）。
 *
 * 配置形状：`{ provider, model, reasoningEffort }`，全部为字符串。
 * - provider / model 为空表示「未单独配置，使用 DSH 宿主默认模型」；
 * - 写入只保留上述三个字段，损坏/缺失的 JSON 读成默认值，不抛错。
 *
 * 导出：
 * - MODEL_FILE, DEFAULT_AGENT_MODEL, agentModelPath(cwd?)
 * - normalizeAgentModel(raw) → { provider, model, reasoningEffort }
 * - hasAgentModel(model) → boolean（provider 与 model 都非空才算已配置）
 * - readAgentModel(cwd?) → Promise<model>
 * - writeAgentModel(model, cwd?) → Promise<model>（创建目录、临时文件 + rename 原子写）
 */

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { DIRNAME } from '../store.js'
import { knowledgeRoot } from '../home.js'

/** 模型配置文件（放在 `.dsh-dev-knowledge/` 下）。 */
export const MODEL_FILE = 'session-ingest-model.json'

/** 默认值：空 provider/model 表示使用宿主默认模型（详见文件头注释）。 */
export const DEFAULT_AGENT_MODEL = Object.freeze({
  provider: '',
  model: '',
  reasoningEffort: '',
})

/** 配置文件绝对路径；cwd 缺省取 knowledgeRoot()。 */
export function agentModelPath(cwd) {
  return join(cwd || knowledgeRoot(), DIRNAME, MODEL_FILE)
}

function asText(value) {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

/**
 * 把任意输入清洗成配置形状（未知字段丢弃，缺失字段补空串）。
 * 也接受字符串：`'provider:model'`（按首个冒号拆 provider/model）或单段 `'model'`（仅 model）。
 */
export function normalizeAgentModel(raw) {
  if (typeof raw === 'string') {
    const text = raw.trim()
    if (!text) return { ...DEFAULT_AGENT_MODEL }
    const colon = text.indexOf(':')
    if (colon > 0) {
      return {
        provider: text.slice(0, colon).trim(),
        model: text.slice(colon + 1).trim(),
        reasoningEffort: '',
      }
    }
    return { ...DEFAULT_AGENT_MODEL, model: text }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULT_AGENT_MODEL }
  return {
    provider: asText(raw.provider),
    model: asText(raw.model),
    reasoningEffort: asText(raw.reasoningEffort ?? raw.reasoning_effort ?? raw.effort),
  }
}

/** provider 与 model 都非空才算真正配置了独立模型。 */
export function hasAgentModel(model) {
  const clean = normalizeAgentModel(model)
  return Boolean(clean.provider && clean.model)
}

/** 读取配置；文件不存在、为空或 JSON 损坏时回退默认值。 */
export async function readAgentModel(cwd) {
  let text
  try {
    text = await readFile(agentModelPath(cwd), 'utf8')
  } catch {
    return { ...DEFAULT_AGENT_MODEL }
  }
  try {
    return normalizeAgentModel(JSON.parse(text.replace(/^\uFEFF/, '')))
  } catch {
    return { ...DEFAULT_AGENT_MODEL }
  }
}

let temporaryCount = 0

/** 写入配置（创建目录；临时文件 + rename 原子写）。返回清洗后的配置。 */
export async function writeAgentModel(model, cwd) {
  const normalized = normalizeAgentModel(model)
  const path = agentModelPath(cwd)
  await mkdir(dirname(path), { recursive: true })
  temporaryCount += 1
  const temporary = `${path}.${process.pid}.${temporaryCount}.tmp`
  try {
    await writeFile(temporary, JSON.stringify(normalized, null, 2) + '\n', 'utf8')
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
  return normalized
}

export default {
  MODEL_FILE,
  DEFAULT_AGENT_MODEL,
  agentModelPath,
  normalizeAgentModel,
  hasAgentModel,
  readAgentModel,
  writeAgentModel,
}
