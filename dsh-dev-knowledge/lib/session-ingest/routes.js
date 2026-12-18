/**
 * 会话入库 · HTTP 路由处理（task-19）。
 *
 * 只做 HTTP 层与 ingest 管线之间的粘合：解析参数、调用 session-reader/refine/write/status，
 * 返回可 JSON 序列化的结果；不注册路由、不读写 req/res（由 lib/routes.js 统一 send/校验）。
 *
 * 路由契约（均挂在 PREFIX=/dsh-dev-knowledge 下）：
 * - GET  /ingestState[?session=<id>] → { ok:true, active:[sessionId], sessions:[...], state? }
 *     每条 session = 状态文件中的 record + { color:'red'|'green'|'yellow', status:同 color, active:boolean }；
 *     state 为 `?session=` 指定会话的单条信息（未知会话也可返回，color=red，不抛错）。
 * - PUT/POST /ingestRun { session } → { ok:true, started, reused }
 *     缺 session 抛可读错误（由路由 catch 转 400）；任务异步执行：reading → refining → writing，
 *     完成后 runIngest 写游标/计数，失败记 failed。
 * - GET  /ingestModel → { ok:true, model:{provider,model,reasoningEffort}, models:[{provider,model,label}] }
 * - PUT/POST /ingestModel { provider, model, reasoningEffort? } → { ok:true, model }
 *
 * 宿主模型调用：优先 `ctx.ingestCallModel`（测试/宿主注入），其次 `ctx.callModel`，最后使用
 * 宿主 llm 服务（`ctx.get('llm')`）的流式 API：
 *   - `llm.listProviders()` → [{id,name}]；`llm.listModels(providerId)` → [{provider,id,name,...}]
 *   - `llm.stream({provider, model, reasoningEffort?, system, messages, maxTokens})` → AsyncIterable，
 *     累加 `chunk.type === 'text-delta'` 的 `chunk.text`，`finish` 且 `reason.kind === 'error'` 抛可读错误
 *   - 配置里 provider/model 为空时取第一个 provider 及其第一个 model；配置了 reasoningEffort 且
 *     `resolveModelInfo` 可用时校验 effort 合法性
 */

import { createHostReader, cursorOf } from './session-reader.js'
import { refineSession } from './refine.js'
import { writeCandidates } from './write.js'
import {
  PHASES,
  activeSessions,
  isBusy,
  readStatus,
  runIngest,
  sessionColor,
  setPhase,
} from './status.js'
import { normalizeAgentModel, readAgentModel, writeAgentModel } from './model-config.js'

function asTrimmed(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function errorText(error) {
  return (error && error.message) || String(error)
}

/**
 * 安全读 ctx 上的可选属性。
 * 真实宿主里 ctx 是 Cordis 反射代理：直接读未 inject 的属性会抛
 * `cannot get property "<name>" without inject`，因此这里吞掉异常按缺失处理。
 */
function ctxProperty(ctx, name) {
  if (!ctx || (typeof ctx !== 'object' && typeof ctx !== 'function')) return undefined
  try {
    return ctx[name]
  } catch {
    return undefined
  }
}

/** 安全取宿主服务：ctx.get 可能不存在或抛错（服务未注入）。 */
function serviceOf(ctx, name) {
  if (!ctx || typeof ctx !== 'object') return undefined
  try {
    if (typeof ctx.get === 'function') {
      const service = ctx.get(name)
      if (service) return service
    }
  } catch {
    // 可选服务缺失：按不可用处理。
  }
  const direct = ctxProperty(ctx, name)
  return direct && typeof direct === 'object' ? direct : undefined
}

function textOfModelResult(result) {
  if (typeof result === 'string') return result
  if (!result || typeof result !== 'object') return ''
  if (typeof result.text === 'string') return result.text
  if (typeof result.content === 'string') return result.content
  if (Array.isArray(result.content)) {
    return result.content.filter((b) => b && typeof b.text === 'string').map((b) => b.text).join('')
  }
  if (Array.isArray(result.choices)) {
    const first = result.choices[0]
    return textOfModelResult(first?.message ?? first?.delta ?? first?.text ?? '')
  }
  if (result.message) return textOfModelResult(result.message)
  return ''
}

/** 提炼输出上限（token）：候选项 JSON 通常几 KB，4096 足够且兼容多数模型。 */
const STREAM_MAX_TOKENS = 4096

/** 从 finish/error chunk 里抽可读错误信息。 */
function streamErrorText(chunk) {
  if (!chunk || typeof chunk !== 'object') return ''
  const reason = chunk.reason ?? chunk.error ?? chunk.message
  if (typeof reason === 'string') return reason
  if (!reason || typeof reason !== 'object') return ''
  return reason.message || reason.error?.message || reason.detail || reason.text || ''
}

/** provider id 归一化：listProviders 可能返回字符串或 {id,name}。 */
function providerIdOf(provider) {
  if (typeof provider === 'string') return provider.trim()
  if (!provider || typeof provider !== 'object') return ''
  return asTrimmed(provider.id ?? provider.provider ?? provider.name)
}

/** model id 归一化：listModels/catalog 返回 {provider,id,name,...}。 */
function modelIdOf(model) {
  if (typeof model === 'string') return model.trim()
  if (!model || typeof model !== 'object') return ''
  return asTrimmed(model.id ?? model.model ?? model.name)
}

/**
 * 读宿主 `modelController.catalog()`：宿主原生路由模型目录（Describe every currently routable model）。
 * 宿主 Provider adapter 可能只通过装配进 modelController，而不在 `llm.listProviders()` 中可枚举，
 * 所以列出/选择提炼模型时优先用它。服务缺失、抛错或返回非对象时返回 null。
 */
async function readModelCatalog(ctx) {
  const controller = serviceOf(ctx, 'modelController')
  if (!controller || typeof controller.catalog !== 'function') return null
  try {
    const catalog = await controller.catalog()
    return catalog && typeof catalog === 'object' ? catalog : null
  } catch {
    return null
  }
}

/**
 * 把 modelController.catalog() 的 groups 展开为模型条目。
 * catalog 里 provider 取 group.id；model 取 model.id（不假定与 group 名一致）。
 */
function catalogEntries(catalog) {
  const entries = []
  for (const group of Array.isArray(catalog?.groups) ? catalog.groups : []) {
    if (!group || typeof group !== 'object') continue
    const providerId = asTrimmed(group.id)
    if (!providerId) continue
    const groupName = asTrimmed(group.name) || providerId
    for (const model of Array.isArray(group.models) ? group.models : []) {
      const modelId = asTrimmed(modelIdOf(model))
      if (!modelId) continue
      const name = (model && typeof model === 'object' && asTrimmed(model.name)) || modelId
      entries.push({
        provider: providerId,
        model: modelId,
        label: groupName === providerId
          ? `${providerId}:${name}`
          : `${groupName} / ${name}`,
        name,
      })
    }
  }
  return entries
}

/**
 * 从宿主 llm 服务解析 callModel（流式）。
 *
 * 调用契约：`callModel({provider, model, system, prompt, sessionId, attempt}) → Promise<string>`。
 * 若入参 provider/model 为空，回退读取知识库 Agent 模型配置，再回退到宿主第一个 provider/model。
 */
function resolveHostCallModel(ctx, cwd) {
  const llm = serviceOf(ctx, 'llm')
  if (!llm || typeof llm.stream !== 'function') return null

  async function pickProviderModel(provider, model) {
    const config = await readAgentModel(cwd)
    let providerId = asTrimmed(provider) || asTrimmed(config.provider)
    let modelId = asTrimmed(model) || asTrimmed(config.model)

    // 先尝试宿主路由目录（modelController.catalog）：宿主原生 provider 不一定在 llm.listProviders 里可见。
    const catalog = await readModelCatalog(ctx)
    if (catalog) {
      const entries = catalogEntries(catalog)
      const defaults = catalog.default && typeof catalog.default === 'object' ? catalog.default : {}
      const defaultProvider = asTrimmed(defaults.provider)
      const defaultModel = asTrimmed(defaults.model)
      if (!providerId) {
        providerId = entries.some((entry) => entry.provider === defaultProvider)
          ? defaultProvider
          : (entries[0]?.provider || '')
      }
      if (providerId && !modelId) {
        const group = entries.filter((entry) => entry.provider === providerId)
        modelId = defaultModel && group.some((entry) => entry.model === defaultModel)
          && (!defaultProvider || defaultProvider === providerId)
          ? defaultModel
          : (group[0]?.model || '')
      }
    }

    if (!providerId) {
      if (typeof llm.listProviders !== 'function') {
        throw new Error('知识库 Agent 模型服务不可用：未配置 provider 且宿主 llm.listProviders 不可用')
      }
      let providers
      try {
        providers = await llm.listProviders()
      } catch (error) {
        throw new Error(`知识库 Agent 模型服务不可用：读取宿主 provider 列表失败（${errorText(error)}）`)
      }
      providerId = providerIdOf(Array.isArray(providers) ? providers[0] : null)
      if (!providerId) {
        throw new Error('知识库 Agent 模型服务不可用：宿主未提供任何可用的模型 provider，请先在设置中选择模型')
      }
    }

    if (!modelId) {
      if (typeof llm.listModels !== 'function') {
        throw new Error(`未知 model：请配置知识库 Agent 模型，或选择 provider ${providerId} 下的模型`)
      }
      let models
      try {
        models = await llm.listModels(providerId)
      } catch (error) {
        throw new Error(`知识库 Agent 模型服务不可用：读取 provider ${providerId} 的模型列表失败（${errorText(error)}）`)
      }
      modelId = modelIdOf(Array.isArray(models) ? models[0] : null)
      if (!modelId) {
        throw new Error(`未知 model：provider ${providerId} 下没有可用模型，请先在设置中选择模型`)
      }
    }

    const reasoningEffort = asTrimmed(config.reasoningEffort)
    return { providerId, modelId, reasoningEffort }
  }

  /** 配置了 reasoningEffort 且 resolveModelInfo 可用时校验合法性（非法抛可读错误）。 */
  async function resolveEffort(providerId, modelId, effort) {
    if (!effort) return ''
    if (typeof llm.resolveModelInfo !== 'function') return effort
    let info
    try {
      info = await llm.resolveModelInfo(providerId, modelId)
    } catch {
      // 信息查询失败不阻断调用，把 effort 原样传入。
      return effort
    }
    const efforts = info && info.reasoning && Array.isArray(info.reasoning.efforts)
      ? info.reasoning.efforts : []
    const ids = efforts
      .map((item) => (typeof item === 'string' ? item.trim() : asTrimmed(item && item.id)))
      .filter(Boolean)
    if (ids.length > 0 && !ids.includes(effort)) {
      throw new Error(
        `未知 reasoningEffort "${effort}"：模型 ${providerId}/${modelId} 可选值：${ids.join(', ')}`,
      )
    }
    return effort
  }

  return async ({ provider, model, system, prompt } = {}) => {
    const { providerId, modelId, reasoningEffort } = await pickProviderModel(provider, model)
    const effort = await resolveEffort(providerId, modelId, reasoningEffort)

    const request = {
      provider: providerId,
      model: modelId,
      system: typeof system === 'string' ? system : '',
      messages: [{ role: 'user', content: [{ type: 'text', text: String(prompt ?? '') }] }],
      maxTokens: STREAM_MAX_TOKENS,
    }
    if (effort) request.reasoningEffort = effort

    let stream
    try {
      stream = await llm.stream(request)
    } catch (error) {
      throw new Error(`知识库 Agent 模型服务不可用：调用 ${providerId}/${modelId} 失败（${errorText(error)}）`)
    }

    let text = ''
    try {
      for await (const chunk of stream) {
        if (!chunk || typeof chunk !== 'object') continue
        if (chunk.type === 'text-delta') {
          const piece = chunk.text ?? chunk.delta ?? chunk.textDelta
          if (typeof piece === 'string') text += piece
          continue
        }
        if (chunk.type === 'finish' || chunk.type === 'done' || chunk.type === 'error') {
          const reason = chunk.reason ?? chunk.error
          const kind = typeof reason === 'string' ? reason : reason && reason.kind
          if (chunk.type === 'error' || kind === 'error') {
            throw new Error(`知识库 Agent 模型调用失败：${streamErrorText(chunk) || '宿主 llm 返回错误'}`)
          }
        }
      }
    } catch (error) {
      throw new Error(errorText(error))
    }
    return text
  }
}

/** 解析用于提炼的模型调用函数；找不到返回 null（由 task 内抛可读错误）。 */
export function resolveCallModel(ctx, cwd) {
  const injected = ctxProperty(ctx, 'ingestCallModel')
  if (typeof injected === 'function') return injected
  const callModel = ctxProperty(ctx, 'callModel')
  if (typeof callModel === 'function') return callModel
  return resolveHostCallModel(ctx, cwd)
}

function normalizeModelEntry(raw) {
  if (!raw) return null
  if (typeof raw === 'string') {
    const text = raw.trim()
    if (!text) return null
    const colon = text.indexOf(':')
    if (colon > 0) {
      const provider = text.slice(0, colon).trim()
      const model = text.slice(colon + 1).trim()
      return model ? { provider, model, label: text } : null
    }
    return { provider: '', model: text, label: text }
  }
  if (typeof raw !== 'object') return null
  const provider = asTrimmed(raw.provider ?? raw.providerId ?? raw.provider_id)
  const model = asTrimmed(raw.model ?? raw.modelId ?? raw.model_id ?? raw.id ?? raw.name)
  if (!model) return null
  const label = asTrimmed(raw.label ?? raw.displayName ?? raw.display_name)
    || (provider ? `${provider}:${model}` : model)
  return { provider, model, label }
}

function normalizeModelList(list) {
  if (!Array.isArray(list)) return []
  const out = []
  const seen = new Set()
  for (const item of list) {
    const entry = normalizeModelEntry(item)
    if (!entry) continue
    const key = `${entry.provider}\u0000${entry.model}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(entry)
  }
  return out
}

/**
 * 尽力获取宿主可用模型列表；宿主未暴露或无可用服务时返回 []（不抛错）。
 * 优先注入 `ctx.listIngestModels`（数组或返回数组/ Promise 的函数），否则用宿主 llm 服务：
 * `llm.listProviders()` → 每个 provider 调 `llm.listModels(providerId)`。
 */
export async function listIngestModels(ctx) {
  try {
    const injected = ctxProperty(ctx, 'listIngestModels')
    if (Array.isArray(injected)) return normalizeModelList(injected)
    if (typeof injected === 'function') {
      const value = await injected()
      const list = Array.isArray(value) ? value : value?.models
      return normalizeModelList(list)
    }
    const llm = serviceOf(ctx, 'llm')
    // 宿主原生路由模型目录（modelController.catalog）优先于插件可枚举的 llm adapter。
    const catalog = await readModelCatalog(ctx)
    if (catalog) {
      const catalogModels = normalizeModelList(catalogEntries(catalog))
      if (catalogModels.length > 0) return catalogModels
    }
    if (llm && typeof llm.listProviders === 'function') {
      let providers
      try {
        providers = await llm.listProviders()
      } catch {
        return []
      }
      const entries = []
      const seenProviders = new Set()
      for (const provider of Array.isArray(providers) ? providers : []) {
        const providerId = providerIdOf(provider)
        if (!providerId || seenProviders.has(providerId)) continue
        seenProviders.add(providerId)
        const providerName = (typeof provider === 'object' && provider && asTrimmed(provider.name)) || providerId
        if (typeof llm.listModels !== 'function') continue
        let models
        try {
          models = await llm.listModels(providerId)
        } catch {
          continue
        }
        for (const item of Array.isArray(models) ? models : []) {
          const modelId = modelIdOf(item)
          if (!modelId) continue
          const name = (typeof item === 'object' && item && asTrimmed(item.name)) || modelId
          entries.push({
            provider: providerId,
            model: modelId,
            label: providerName === providerId
              ? `${providerId}:${name}`
              : `${providerName} / ${name}`,
            name,
          })
        }
      }
      if (entries.length > 0) return normalizeModelList(entries)
    }
    for (const name of ['models', 'modelGateway']) {
      const service = serviceOf(ctx, name)
      if (!service) continue
      for (const method of ['listModels', 'list', 'models']) {
        const fn = service[method]
        if (typeof fn !== 'function') continue
        try {
          const value = await fn.call(service)
          const list = Array.isArray(value) ? value : (value?.models || value?.items)
          const normalized = normalizeModelList(list)
          if (normalized.length > 0) return normalized
        } catch {
          // 该方法不可用：尝试下一个。
        }
      }
    }
  } catch {
    // 列表只是尽力而为，失败返回 []。
  }
  return []
}

// 进程内短期颜色缓存：带 ?session= 的请求只实时计算目标会话，列表里其它会话优先复用最近结果
// 或按记录推导（已入库=green，否则 red），避免被无关会话的宿主快照读取串行拖慢。
// 进度轮询不读历史会话。仅菜单查询实时计算目标，避免并发解压并复制所有会话。
const COLOR_CACHE_TTL_MS = 5000
const COLOR_CACHE_MAX = 256
const colorCache = new Map()
function colorCacheKey(cwd, sessionId, record) {
  return JSON.stringify([cwd, sessionId, record.lastIngestedAt, record.lastCursor])
}
function rememberColor(key, color) {
  colorCache.delete(key)
  colorCache.set(key, { color, at: Date.now() })
  while (colorCache.size > COLOR_CACHE_MAX) {
    const oldest = colorCache.keys().next().value
    colorCache.delete(oldest)
  }
}
function cachedColor(key) {
  const hit = colorCache.get(key)
  if (!hit) return null
  if (Date.now() - hit.at > COLOR_CACHE_TTL_MS) {
    colorCache.delete(key)
    return null
  }
  return hit.color
}
function recordIngested(record) {
  return Boolean(record && (record.lastIngestedAt || (record.lastCursor !== null && record.lastCursor !== undefined)))
}

// 只共享在途颜色，不缓存宿主快照。不同入库游标必须重新判定。
const pendingColors = new Map()
function targetColor(ctx, cwd, sessionId, status) {
  const record = status.sessions[sessionId]
  if (!recordIngested(record)) return 'red'
  const key = colorCacheKey(cwd, sessionId, record)
  if (pendingColors.has(key)) return pendingColors.get(key)
  let reader
  try { reader = createHostReader(ctx) } catch { return 'green' }
  // listEvents 仍可能解压目标日志，但不再额外复制正文、读取标题或生成对话文本。
  const readCursor = typeof reader.query.listEvents === 'function'
    ? async (id) => {
        const events = await reader.query.listEvents(id)
        return cursorOf(events.filter((event) => event?.type !== 'session'))
      }
    : undefined
  const pending = sessionColor(cwd, sessionId, { status, reader, readCursor })
    .then((color) => {
      rememberColor(key, color)
      return color
    })
    .finally(() => pendingColors.delete(key))
  pendingColors.set(key, pending)
  return pending
}

/**
 * GET /ingestState[?session=id]；任何内部错误都降级为已存状态，绝不抛错。
 * 带 `?session=` 时只实时读取该会话的宿主快照（其它记录不会被 await，也不会被其慢读/抛错影响）；
 * 无 session 的进度请求只投影状态记录和近期颜色，绝不调用宿主会话服务。
 */
export async function ingestState(ctx, cwd, options = {}) {
  const active = (() => {
    try { return activeSessions() } catch { return [] }
  })()
  // 每请求只读一次状态快照：列表与会话判定共用同一份，避免并发入库时重复读盘/瞬时失败导致误判 red。
  let status = { version: 1, sessions: {} }
  try {
    status = await readStatus(cwd)
  } catch {
    status = { version: 1, sessions: {} }
  }
  const records = Object.entries(status.sessions || {}).map(([sessionId, record]) => ({ sessionId, ...record }))
  const requested = asTrimmed(options.session)
  let state
  if (requested) {
    const existing = records.find((item) => item.sessionId === requested)
    if (existing) {
      let color = recordIngested(existing) ? 'green' : 'red'
      try { color = await targetColor(ctx, cwd, requested, status) } catch { /* 保留已存状态 */ }
      state = { ...existing, color, status: color, active: active.includes(requested) }
    } else {
      // 未知会话（未入库）：无需读宿主快照，直接 red。
      state = {
        sessionId: requested,
        color: 'red',
        status: 'red',
        active: active.includes(requested),
        inProgress: false,
        phase: PHASES.IDLE,
      }
    }
  }
  const sessions = records.map((record) => {
    const sessionId = record.sessionId
    if (state && sessionId === requested) return { ...state }
    const color = recordIngested(record) ? (cachedColor(colorCacheKey(cwd, sessionId, record)) || 'green') : 'red'
    return { ...record, color, status: color, active: active.includes(sessionId) }
  })
  return state ? { ok: true, active, sessions, state } : { ok: true, active, sessions }
}

/**
 * 任务体：reading → 读取会话 → refining → 提炼 → writing → 写入候选。
 * 入参 taskCtx 由 status.runIngest 提供（{ sessionId, cwd, setPhase }）。
 */
function buildIngestTask(ctx, cwd, session) {
  return async () => {
    await setPhase(cwd, session, PHASES.READING)

    let reader
    try {
      reader = createHostReader(ctx)
    } catch (error) {
      throw new Error(`无法读取会话 ${session}：${errorText(error)}`)
    }
    const reading = await reader.read(session)
    if (!reading || reading.ok === false) {
      throw new Error(`无法读取会话 ${session}：${errorText(reading?.error || '会话不存在或当前宿主不支持读取')}`)
    }

    await setPhase(cwd, session, PHASES.REFINING)
    const callModel = resolveCallModel(ctx, cwd)
    if (typeof callModel !== 'function') {
      throw new Error('知识库 Agent 模型服务不可用：请先在设置中选择模型，或由宿主注入 llm 服务')
    }
    const model = await readAgentModel(cwd)
    const refined = await refineSession(reading, {
      callModel,
      model,
      root: cwd,
      sessionId: session,
    })
    const candidates = Array.isArray(refined?.candidates) ? refined.candidates : []

    await setPhase(cwd, session, PHASES.WRITING)
    const written = await writeCandidates(cwd, candidates, {
      source: 'session-ingest',
      sourcePath: session,
    })
    return {
      cursor: reading.cursor,
      written: written.written,
      skipped: written.skipped,
      errors: written.errors,
      counts: { ...written.counts, refined: candidates.length },
    }
  }
}

/**
 * PUT/POST /ingestRun { session }：异步触发一次入库，立刻返回 { ok:true, started, reused }。
 * 缺 session 抛可读错误（lib/routes.js 的 catch 统一转 400）。
 */
export async function ingestRun(ctx, cwd, payload = {}) {
  const session = asTrimmed(payload.session)
  if (!session) {
    throw new Error('缺少 session：PUT /dsh-dev-knowledge/ingestRun 需要 {"session":"<会话 id>"}')
  }
  const task = buildIngestTask(ctx, cwd, session)
  if (isBusy(session)) {
    // 已在途：runIngest 会立刻返回 reused，不会等待原任务。
    const reused = await runIngest(cwd, session, task)
    return { ok: true, started: Boolean(reused?.started), reused: true }
  }
  // 新触发：runIngest 直接返回任务 promise（该 promise 内部已捕获异常，不会 reject）。
  const pending = runIngest(cwd, session, task)
  if (pending && typeof pending.then === 'function') pending.catch(() => {})
  return { ok: true, started: true, reused: false }
}

/** GET /ingestModel：回显全局「知识库 Agent 模型」配置 + 宿主可用模型列表。 */
export async function ingestModelGet(ctx, cwd) {
  const model = await readAgentModel(cwd)
  const models = await listIngestModels(ctx)
  return { ok: true, model, models }
}

/** PUT/POST /ingestModel { provider, model, reasoningEffort? }：保存并返回清洗后的配置。 */
export async function ingestModelSet(cwd, payload = {}) {
  for (const key of ['provider', 'model', 'reasoningEffort']) {
    if (payload[key] !== undefined && typeof payload[key] !== 'string') {
      throw new Error(`"${key}" must be a string`)
    }
  }
  const model = normalizeAgentModel(payload)
  const saved = await writeAgentModel(model, cwd)
  return { ok: true, model: saved }
}

export default {
  resolveCallModel,
  listIngestModels,
  ingestState,
  ingestRun,
  ingestModelGet,
  ingestModelSet,
}
