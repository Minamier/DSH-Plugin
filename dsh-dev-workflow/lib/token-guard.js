/**
 * 子agent / 会话 token 守护（事件驱动，纯模块，便于单测）。
 *
 * 阈值语义（按 session 累计 token 计量）：
 *   - 累计 < compressAt（默认 2000000）：不动作；
 *   - 累计 >= compressAt 且 < killAt：触发一次上下文压缩（compaction）；收到 CompactionResult 后
 *     按 shadowedTokenCount 回写当前累计窗口（entry.tokens = max(0, tokens - shadowedTokenCount)），
 *     并把 compressed 置为 true；之后累计窗口再次增长到 compressAt 才会再次压缩。
 *   - 累计 >= killAt（默认 2500000）：立即 interrupt 终止该会话；authority 优先用真实祖先
 *     （{kind:'ancestor', agent: rootAgent}），拿不到安全祖先时回退 {kind:'user'}。
 *     **前置条件**：只有 compaction 服务可用（能真正执行 2M 压缩）时才允许 kill；
 *     compaction 不可用（如宿主启动时尚未就绪、没有 compactIfNeeded/compactNow 方法）时
 *     压缩无法生效，此时直接 kill 会杀掉正在执行的任务，因此跳过 kill、仅告警一次，
 *     等后续事件里重新解析到 compaction 服务后再恢复正常 kill 行为。
 *   - compaction 服务按需解析：createTokenGuard 时可能为空（apply 阶段服务尚未就绪），
 *     每次 evaluate()/compress() 用到时若仍为空会重新 serviceFrom(ctx,'compaction') 取一次并缓存。
 *
 * 计量口径：
 *   - entry.tokens 表示「当前累计窗口」的 token 数（未压缩累计 - 已压缩掉的部分）。
 *   - entry.uncompressedTokens 表示「未压缩累计」token 数（只增不减，用于审计/汇报）。
 *   - 压缩触发条件用当前累计窗口 >= compressAt（即「未压缩累计」达到 2M 时触发压缩）。
 *   - 终止条件用当前累计窗口 >= killAt（2.5M 是「当前累计窗口」终止）。
 *   - 例：累计到 2M 触发压缩，shadowedTokenCount=600000 → 当前窗口=1.4M；
 *     继续消耗 0.5M → 当前窗口=1.9M，不会立刻被 2.5M 终止；再消耗 0.6M 才到 2.5M 终止。
 *
 * 计量方式（事件驱动，无定时器）：
 *   - subagent/start（info: { id, runId, parentSessionId, ... }）注册被跟踪会话的计数；
 *   - session/event（(session, event)）累计属于被跟踪会话的事件 token：event.data?.usage（也兼容 event.usage 等）；
 *     未被 subagent/start 注册的根会话默认不跟踪；config.trackRoot=true 时跟踪所有会话（含 lead）。
 *   - subagent/end 清理该会话计数。
 *   - 无 session/event 的路径可用 addTokens(sessionId, delta) 直接累加（测试/兜底）。
 *
 * 配置（config.tokenGuard，或 config 根上的扁平键）：
 *   enabled: true
 *   compressAt: 2000000
 *   killAt: 2500000
 *   trackRoot: false
 *   compactionTrigger: 'pressure' | 'context-overflow'（默认 'pressure'）
 *   maxCompressRetries: 1          （压缩失败后最多自动重试次数；0 表示不重试）
 *   compactMinIntervalEvents: 1    （失败后至少间隔多少个 session 事件再重试，防抖）
 * 扁平键兼容：tokenGuardEnabled / tokenCompressAt / tokenKillAt / tokenGuardTrackRoot /
 *   tokenGuardMaxCompressRetries / tokenGuardCompactMinIntervalEvents
 */

export const DEFAULT_TOKEN_GUARD_CONFIG = {
  enabled: true,
  compressAt: 2000000,
  killAt: 2500000,
  trackRoot: false,
  compactionTrigger: 'pressure',
  maxCompressRetries: 1,
  compactMinIntervalEvents: 1,
}

export function normalizeTokenGuardConfig(config) {
  const source = config && typeof config === 'object' ? config : {}
  const nested = source.tokenGuard && typeof source.tokenGuard === 'object' ? source.tokenGuard : {}
  const pick = (key, flatKey) => {
    if (nested[key] !== undefined) return nested[key]
    if (flatKey && source[flatKey] !== undefined) return source[flatKey]
    return source[key]
  }
  const toThreshold = (value, fallback) => {
    const n = Number(value)
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
  }
  const toNonNegativeInt = (value, fallback) => {
    const n = Number(value)
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback
  }
  const compressAt = toThreshold(pick('compressAt', 'tokenCompressAt'), DEFAULT_TOKEN_GUARD_CONFIG.compressAt)
  let killAt = toThreshold(pick('killAt', 'tokenKillAt'), DEFAULT_TOKEN_GUARD_CONFIG.killAt)
  if (killAt <= compressAt) killAt = Math.max(compressAt + 1, DEFAULT_TOKEN_GUARD_CONFIG.killAt)
  const enabledRaw = pick('enabled', 'tokenGuardEnabled')
  const trackRootRaw = pick('trackRoot', 'tokenGuardTrackRoot')
  const triggerRaw = pick('compactionTrigger')
  const retriesRaw = pick('maxCompressRetries', 'tokenGuardMaxCompressRetries')
  const intervalRaw = pick('compactMinIntervalEvents', 'tokenGuardCompactMinIntervalEvents')
  return {
    enabled: enabledRaw !== false,
    compressAt,
    killAt,
    trackRoot: trackRootRaw === true,
    compactionTrigger: triggerRaw === 'context-overflow' ? 'context-overflow' : 'pressure',
    maxCompressRetries: toNonNegativeInt(retriesRaw, DEFAULT_TOKEN_GUARD_CONFIG.maxCompressRetries),
    compactMinIntervalEvents: Math.max(1, toNonNegativeInt(intervalRaw, DEFAULT_TOKEN_GUARD_CONFIG.compactMinIntervalEvents)),
  }
}

/** 从 event.data.usage / event.usage 提取 token 数：totalTokens 优先，否则 inputTokens + outputTokens。 */
export function tokenDeltaOfEvent(event) {
  if (!event || typeof event !== 'object') return 0
  const data = event.data && typeof event.data === 'object' ? event.data : undefined
  const candidates = [
    data?.usage,
    event.usage,
    data?.message?.usage,
    data?.assistant?.usage,
  ]
  for (const usage of candidates) {
    if (!usage || typeof usage !== 'object') continue
    const total = Number(usage.totalTokens)
    if (Number.isFinite(total) && total > 0) return Math.floor(total)
    const input = Number(usage.inputTokens)
    const output = Number(usage.outputTokens)
    let sum = 0
    if (Number.isFinite(input) && input > 0) sum += input
    if (Number.isFinite(output) && output > 0) sum += output
    if (sum > 0) return Math.floor(sum)
    const cacheRead = Number(usage.cacheReadTokens)
    const cacheWrite = Number(usage.cacheWriteTokens)
    if (Number.isFinite(cacheRead) && cacheRead > 0) sum += cacheRead
    if (Number.isFinite(cacheWrite) && cacheWrite > 0) sum += cacheWrite
    if (sum > 0) return Math.floor(sum)
  }
  return 0
}

function sessionIdOfSession(session) {
  if (!session || typeof session !== 'object') return undefined
  return session.id ?? session.sessionId ?? session.key
}

function serviceFrom(ctx, key, override) {
  if (override !== undefined) return override
  if (!ctx) return undefined
  // 只通过 ctx.get（reflect.get，明确无 inject 要求的读法）取可选服务；
  // 绝不能用 ctx[key]，cordis 对未 inject 的服务属性访问会抛
  // `cannot get property "<name>" without inject`，导致整个插件 apply 失败。
  if (typeof ctx.get === 'function') {
    try {
      const found = ctx.get(key)
      if (found) return found
    } catch {
      // ignore
    }
  }
  // 兼容测试/非 cordis 的普通 ctx 对象（没有代理陷阱时直接读属性）；
  // 真实 cordis ctx 上未 inject 的服务属性访问会抛错，这里安全忽略。
  try {
    return ctx[key]
  } catch {
    return undefined
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function hasCompactionMethod(service) {
  return !!service && (typeof service.compactIfNeeded === 'function' || typeof service.compactNow === 'function')
}

export function createTokenGuard(options = {}) {
  const ctx = options.ctx
  const config = normalizeTokenGuardConfig(options.config)
  const logger = options.logger || (typeof ctx?.logger === 'function' ? ctx.logger('dsh-dev-workflow') : undefined)
  // compaction 服务不要在 createTokenGuard 时取一次就永久缓存（apply 阶段可能拿到 null/undefined）：
  // 保留当前值，用到时用 resolveHostCompaction()/resolveCompactionFor() 按需重新解析并赋回。
  let compactionService = serviceFrom(ctx, 'compaction', options.compaction)
  let subagentsService = serviceFrom(ctx, 'subagents', options.subagents)
  const agentsService = serviceFrom(ctx, 'agents', options.agents)
  const tokenMeterService = serviceFrom(ctx, 'tokenMeter', options.tokenMeter)
  const state = new Map()
  const warned = new Set()

  /**
   * 从 host 平面的 ctx 按需解析 compaction 服务：缓存为空时重新 serviceFrom(ctx,'compaction') 取一次并赋回。
   * 注意：真实宿主里 compaction-basic 只挂在各 agent preset 平面，host 平面通常取不到；
   * 取不到或无方法时由 resolveCompactionFor() 继续从目标 agent 的 scoped ctx（agent.ctx）解析。
   */
  function resolveHostCompaction() {
    if (!compactionService) {
      const found = serviceFrom(ctx, 'compaction')
      if (found) compactionService = found
    }
    return compactionService
  }

  /** 从目标 agent 的 scoped context（agent.ctx）解析 compaction 服务；不同 agent 可能各有实例，不写回全局缓存。 */
  function compactionFromAgent(agent) {
    if (!agent || typeof agent !== 'object') return undefined
    // 0.3.0-rc.2：preset 服务提供方（compaction-basic）运行在隔离 realm 中，
    // agent.ctx 的普通查找仍落在 Host realm，取不到 compaction；必须通过
    // agentPresets.serviceFor(agent, 'compaction') 显式查保留的 preset 组合。
    const presets = serviceFrom(ctx, 'agentPresets')
    if (presets && typeof presets.serviceFor === 'function') {
      try {
        const found = presets.serviceFor(agent, 'compaction')
        if (found) return found
      } catch {
        // ignore
      }
    }
    const scoped = agent.ctx
    if (!scoped || typeof scoped !== 'object') return undefined
    // 与 serviceFrom 同理：先走显式 ctx.get，再 try/catch 读属性
    // （cordis 未 inject 时读属性会抛 `cannot get property "compaction" without inject`）。
    if (typeof scoped.get === 'function') {
      try {
        const found = scoped.get('compaction')
        if (found) return found
      } catch {
        // ignore
      }
    }
    try {
      const found = scoped.compaction
      if (found) return found
    } catch {
      // ignore
    }
    return undefined
  }

  /**
   * 解析 evaluate()/compress() 共用的 compaction 服务：
   *   1) host 平面缓存/按需 serviceFrom(ctx,'compaction')（兼容旧测试 stub）；
   *   2) 取不到或无 compactIfNeeded/compactNow 方法时，从目标 agent 的 scoped ctx 取。
   * agent 来源与 resolveAgentContext 一致：entry.agent ?? resolveAgent(undefined, session)。
   */
  function resolveCompactionFor(entry, session) {
    const host = resolveHostCompaction()
    if (hasCompactionMethod(host)) return host
    const agent = entry?.agent ?? resolveAgent(undefined, session)
    const scoped = compactionFromAgent(agent)
    if (hasCompactionMethod(scoped)) return scoped
    return host || scoped
  }

  /** subagents 同理：apply 阶段可能为空，kill 时若为空则重新解析一次。 */
  function resolveSubagents() {
    if (!subagentsService) {
      const found = serviceFrom(ctx, 'subagents')
      if (found) subagentsService = found
    }
    return subagentsService
  }

  function log(level, message) {
    try {
      if (logger && typeof logger[level] === 'function') logger[level](message)
    } catch {
      // logging must never break the guard
    }
  }

  /** 同一个缺失服务只告警一次，避免事件流里刷屏。 */
  function warnOnce(key, message) {
    if (warned.has(key)) return
    warned.add(key)
    log('warn', message)
  }

  if (config.enabled) {
    // 0.3.0-rc.2：compaction-basic 只在 agent preset 隔离 realm 里提供，
    // host 平面 ctx.get('compaction') 本来就可能为空；此时若 agentPresets.serviceFor
    // 可用，压缩可在评估时按目标 agent 解析，不应在 apply 阶段误报警告。
    const presetCompactionAvailable = (() => {
      const presets = serviceFrom(ctx, 'agentPresets')
      return !!(presets && typeof presets.serviceFor === 'function')
    })()
    if (!hasCompactionMethod(compactionService) && !presetCompactionAvailable) {
      if (!compactionService) {
        warnOnce('missing-compaction', 'token-guard: 未找到 compaction 服务（ctx.get("compaction") 为空），2M 压缩将无法生效')
      } else {
        warnOnce('missing-compaction-methods', 'token-guard: compaction 服务没有可用的 compactIfNeeded/compactNow 方法')
      }
    }
    if (!subagentsService || typeof subagentsService.interrupt !== 'function') {
      warnOnce('missing-subagents', 'token-guard: 未找到 subagents.interrupt（ctx.get("subagents") 为空或无 interrupt），2.5M 终止将无法生效')
    }
  }

  function entryFor(sessionId) {
    if (!sessionId) return undefined
    let entry = state.get(sessionId)
    if (!entry) {
      entry = {
        sessionId,
        tokens: 0,
        uncompressedTokens: 0,
        compressed: false,
        compressedAtTokens: 0,
        killed: false,
        agent: undefined,
        parentAgent: undefined,
        isRoot: undefined,
        compressInFlight: false,
        compressRetries: 0,
        failedAtEventCount: -1,
        eventCount: 0,
        createdAt: Date.now(),
      }
      state.set(sessionId, entry)
    }
    return entry
  }

  // ---- 生命周期 ---------------------------------------------------------

  function resolveAgent(info, session) {
    if (info?.agent) return info.agent
    if (session?.agent) return session.agent
      try {
        const id = info?.id ?? info?.agentId ?? sessionIdOfSession(session)
        if (id && agentsService && typeof agentsService.get === 'function') {
          const agent = agentsService.get(id)
          if (agent) return agent
        }
    } catch {
      // ctx.agents 可选
    }
    return undefined
  }

  /** 解析真实祖先 agent（lead 根 agent），用于 interrupt 的 {kind:'ancestor', agent} authority。 */
  function resolveAncestor(info, session, entry) {
    // 1) subagent/start 的 info 上可能直接带 parentAgent / rootAgent / ancestors
    if (info?.parentAgent) return info.parentAgent
    if (info?.rootAgent) return info.rootAgent
    if (Array.isArray(info?.ancestors) && info.ancestors.length > 0) return info.ancestors[0]
    // 2) entry 上缓存过的父级
    if (entry?.parentAgent) return entry.parentAgent
    // 3) 子agent session 上可能带 parentAgent / rootAgent
    if (session?.parentAgent) return session.parentAgent
    if (session?.rootAgent) return session.rootAgent
    // 4) agents 服务按 parentSessionId 查父会话 agent
    const parentId = info?.parentSessionId ?? entry?.parentSessionId ?? session?.parentSessionId ?? session?.parentId
    if (parentId && agentsService && typeof agentsService.get === 'function') {
      try {
        const parent = agentsService.get(parentId)
        if (parent) return parent
      } catch {
        // ignore
      }
    }
    // 5) 子agent自身 agent 不可能是自己的祖先；尝试 subagents.rootOf(子agent) 拿根
    const selfAgent = entry?.agent ?? resolveAgent(info, session)
    if (selfAgent) {
      try {
        if (subagentsService && typeof subagentsService.rootOf === 'function') {
          const root = subagentsService.rootOf(selfAgent)
          if (root && root !== selfAgent) return root
        }
      } catch {
        // ignore
      }
    }
    return undefined
  }

  function onSubagentStart(info) {
    try {
      if (!info || typeof info !== 'object') return
      const sessionId = info.id ?? info.sessionId ?? info.agentId
      if (!sessionId) return
      const entry = entryFor(sessionId)
      entry.agent = resolveAgent(info)
      entry.parentAgent = resolveAncestor(info, undefined, entry)
      entry.isRoot = false
      entry.provider = info.provider
      entry.parentSessionId = info.parentSessionId
      entry.runId = info.runId
      entry.tokens = 0
      entry.uncompressedTokens = 0
      entry.compressed = false
      entry.compressedAtTokens = 0
      entry.killed = false
      entry.compressInFlight = false
      entry.compressRetries = 0
      entry.failedAtEventCount = -1
      entry.eventCount = 0
    } catch (error) {
      log('warn', `token-guard subagent/start 处理失败：${errorMessage(error)}`)
    }
  }

  function onSubagentEnd(info) {
    try {
      if (!info || typeof info !== 'object') return
      const sessionId = info.id ?? info.sessionId ?? info.agentId
      if (!sessionId) return
      state.delete(sessionId)
    } catch (error) {
      log('warn', `token-guard subagent/end 处理失败：${errorMessage(error)}`)
    }
  }

  // ---- 计量 -------------------------------------------------------------

  /**
   * 记录一次 session 事件。标准签名 (session, event)；也兼容单对象 payload {session, event} 或 (event)。
   * 返回本次累计后的 token 数（未跟踪会话返回 undefined）。
   */
  function onSessionEvent(sessionOrPayload, maybeEvent) {
    try {
      if (!config.enabled) return undefined
      let session
      let event
      if (maybeEvent !== undefined) {
        session = sessionOrPayload
        event = maybeEvent
      } else if (sessionOrPayload && typeof sessionOrPayload === 'object' && sessionOrPayload.event && typeof sessionOrPayload.event === 'object') {
        session = sessionOrPayload.session
        event = sessionOrPayload.event
      } else if (sessionOrPayload && typeof sessionOrPayload === 'object') {
        event = sessionOrPayload
        session = sessionOrPayload.session || sessionOrPayload.payload?.session
      }
      const sessionId = sessionIdOfSession(session) ?? event?.sessionId ?? event?.data?.sessionId
      if (!sessionId) return undefined
      const known = state.has(sessionId)
      if (!known && !config.trackRoot) return undefined

      const entry = entryFor(sessionId)
      entry.eventCount += 1
      if (entry.killed) return entry.tokens
      const delta = tokenDeltaOfEvent(event)
      if (delta <= 0) return entry.tokens
      entry.tokens += delta
      entry.uncompressedTokens += delta

      // 可选：tokenMeter 能给出会话上下文 token 数时取更大值（仅当数值像 token 数而不是 0-1 比例）
      const overview = readOverview(session, event)
      if (overview !== undefined && overview > entry.tokens) entry.tokens = overview

      evaluate(entry, session, event)
      return entry.tokens
    } catch (error) {
      log('warn', `token-guard session/event 处理失败：${errorMessage(error)}`)
      return undefined
    }
  }

  function readOverview(session, event) {
    if (!tokenMeterService || !session) return undefined
    try {
      const measured = typeof tokenMeterService.measure === 'function'
        ? tokenMeterService.measure(session, event)
        : undefined
      if (measured) {
        const total = Number(measured.totalTokens)
        if (Number.isFinite(total) && total > 0) return Math.floor(total)
        const input = Number(measured.inputTokens)
        const output = Number(measured.outputTokens)
        if (Number.isFinite(input) && Number.isFinite(output) && input + output > 0) return Math.floor(input + output)
      }
    } catch {
      // tokenMeter 可选，失败忽略
    }
    return undefined
  }

  function addTokens(sessionId, delta) {
    if (!config.enabled || !sessionId) return undefined
    const entry = entryFor(sessionId)
    entry.eventCount += 1
    if (entry.killed) return entry.tokens
    const amount = Number(delta) || 0
    entry.tokens += amount
    entry.uncompressedTokens += amount
    evaluate(entry, undefined, undefined)
    return entry.tokens
  }

  // ---- 阈值判断 ---------------------------------------------------------

  function evaluate(entry, session, event) {
    if (!entry || entry.killed) return
    // 每次评估前按需解析 compaction 服务：apply 时拿不到、后续就绪的情况在这里恢复
    const compaction = resolveCompactionFor(entry, session)
    if (entry.tokens >= config.killAt) {
      // compaction 不可用时跳过 kill：压缩无法生效时终止会话会直接杀掉正在执行的任务。
      // 仅在首次告警一次，等后续事件重新解析到 compaction 服务后再恢复正常 kill。
      if (!hasCompactionMethod(compaction)) {
        warnOnce('kill-skipped-no-compaction', `token-guard: 会话 ${entry.sessionId} 当前窗口 token ${entry.tokens} 达到终止阈值 ${config.killAt}，但 compaction 服务不可用（压缩无法生效），已跳过本次 interrupt 终止；等 compaction 服务就绪后再执行`)
        return
      }
      kill(entry, session, event)
      return
    }
    if (entry.tokens >= config.compressAt) {
      maybeCompress(entry, session, event)
    }
  }

  function maybeCompress(entry, session, event) {
    if (entry.compressInFlight) return
    // 已压缩过且当前窗口没回涨到阈值：不重复
    if (entry.compressed && entry.tokens < config.compressAt) return
    // 失败后防抖：至少间隔 compactMinIntervalEvents 个事件才重试
    if (entry.failedAtEventCount >= 0) {
      if (entry.compressRetries > config.maxCompressRetries) return
      if (entry.eventCount - entry.failedAtEventCount < config.compactMinIntervalEvents) return
    }
    compress(entry, session, event)
  }

  /** 构造传给 compaction 服务的完整 agent 上下文：{session, options, runMaintenance}。 */
  function resolveAgentContext(entry, session) {
    const live = entry.agent ?? resolveAgent(undefined, session)
    if (live && typeof live === 'object') {
      const merged = {
        ...live,
        session: live.session ?? session ?? entry.session,
        options: live.options ?? entry.options ?? session?.options ?? {},
      }
      // 完整 agent 对象自带 runMaintenance；没有时按真实签名补一个兜底，避免调用方抛 is not a function
      if (typeof merged.runMaintenance !== 'function') {
        merged.runMaintenance = async (task) => task(new AbortController().signal)
      }
      return merged
    }
    // 只有 session 时（拿不到 live agent），构造最小兼容对象
    const minimal = {
      session: session ?? entry.session,
      options: entry.options || session?.options || {},
      runMaintenance: async (task) => task(new AbortController().signal),
    }
    return minimal
  }

  function compress(entry, session, event) {
    const compaction = resolveCompactionFor(entry, session)
    if (!compaction) {
      entry.failedAtEventCount = entry.eventCount
      entry.compressRetries += 1
      log('warn', `token-guard: 会话 ${entry.sessionId} 达到压缩阈值 ${config.compressAt}，但 compaction 服务不可用，本次跳过（未标记已压缩）`)
      return null
    }
    const agentCtx = resolveAgentContext(entry, session)
    const controller = new AbortController()
    entry.compressInFlight = true
    log('info', `token-guard: 会话 ${entry.sessionId} 当前窗口 token ${entry.tokens} 达到压缩阈值 ${config.compressAt}，触发上下文压缩`)

    const onSuccess = (result) => {
      entry.compressInFlight = false
      afterCompaction(entry, result)
    }
    const onFailure = (error) => {
      entry.compressInFlight = false
      entry.failedAtEventCount = entry.eventCount
      entry.compressRetries += 1
      // 失败不得把 compressed 置 true：允许下次事件重试（受 maxCompressRetries / 防抖约束）
      log('warn', `token-guard: 会话 ${entry.sessionId} 压缩失败（第 ${entry.compressRetries} 次，未标记已压缩，允许重试）：${errorMessage(error)}`)
    }

    const invoke = (methodName, args) => {
      try {
        const maybe = compaction[methodName](...args)
        if (maybe && typeof maybe.then === 'function') {
          maybe.then(onSuccess, onFailure)
        } else {
          onSuccess(maybe)
        }
        return maybe
      } catch (error) {
        onFailure(error)
        return null
      }
    }

    // 真实签名：
    //   compactIfNeeded(agent: {session, options, ...}, trigger: 'pressure'|'context-overflow', signal: AbortSignal)
    //   compactNow(agent: {session, options, runMaintenance}, signal: AbortSignal, sourceCommandId?)
    if (typeof compaction.compactIfNeeded === 'function') {
      return invoke('compactIfNeeded', [agentCtx, config.compactionTrigger, controller.signal])
    }
    if (typeof compaction.compactNow === 'function') {
      return invoke('compactNow', [agentCtx, controller.signal])
    }
    entry.compressInFlight = false
    entry.failedAtEventCount = entry.eventCount
    entry.compressRetries += 1
    log('warn', 'token-guard: compaction 服务没有可用的 compactIfNeeded/compactNow 方法')
    return null
  }

  function afterCompaction(entry, result) {
    try {
      // CompactionResult 真实字段：{ compactionId, summary, shadowedTokenCount, ... }
      // 用 shadowedTokenCount 回写「当前累计窗口」：tokens = max(0, tokens - shadowedTokenCount)
      const shadowed = Number(result?.shadowedTokenCount)
      if (Number.isFinite(shadowed) && shadowed > 0) {
        entry.tokens = Math.max(0, entry.tokens - Math.floor(shadowed))
      }
      // 兼容旧字段（如果未来 compaction 返回 tokens/afterTokens）
      const next = result?.tokens ?? result?.totalTokens ?? result?.afterTokens
      if (Number.isFinite(Number(next)) && Number(next) >= 0) {
        entry.tokens = Math.floor(Number(next))
      }
      entry.compressed = true
      entry.compressedAtTokens = entry.tokens
      entry.compressRetries = 0
      entry.failedAtEventCount = -1
      // 压缩后窗口回落到压缩阈值以下属正常；如果窗口仍 >= killAt（极端情况超长结果），立即终止
      if (entry.killed) return
      if (entry.tokens >= config.killAt) kill(entry, undefined, undefined)
    } catch (error) {
      log('warn', `token-guard 压缩结果回写失败：${errorMessage(error)}`)
    }
  }

  function kill(entry, session, event) {
    if (entry.killed) return
    entry.killed = true
    log('warn', `token-guard: 会话 ${entry.sessionId} 当前窗口 token ${entry.tokens} 达到终止阈值 ${config.killAt}，立即 interrupt 终止`)
    const target = entry.sessionId
    // authority.agent 必须是目标会话的 exact live ancestor（真祖先），不能是子agent自身
    const ancestor = resolveAncestor(undefined, session, entry)
    const authority = ancestor && ancestor !== entry.agent
      ? { kind: 'ancestor', agent: ancestor }
      : { kind: 'user' }
    try {
      const subagents = resolveSubagents()
      if (subagents && typeof subagents.interrupt === 'function') {
        subagents.interrupt(target, authority)
      } else {
        log('warn', `token-guard: 没有可用的 subagents.interrupt，无法终止会话 ${entry.sessionId}`)
      }
    } catch (error) {
      log('warn', `token-guard interrupt 失败：${errorMessage(error)}`)
    }
  }

  // ---- 查询 -------------------------------------------------------------

  function getState(sessionId) {
    const entry = state.get(sessionId)
    if (!entry) return undefined
    return { ...entry }
  }

  function snapshot() {
    return [...state.values()].map((entry) => ({ ...entry }))
  }

  function dispose() {
    state.clear()
  }

  return {
    config,
    onSubagentStart,
    onSubagentEnd,
    onSessionEvent,
    addTokens,
    getState,
    snapshot,
    dispose,
  }
}

/**
 * 在插件 apply 中挂载 token 守护：注册 subagent/start、subagent/end、session/event 监听器。
 * 返回 { guard, events, dispose }。
 */
export function registerTokenGuard(ctx, config = {}) {
  const guard = createTokenGuard({ ctx, config })
  const handlers = {
    'subagent/start': (info) => guard.onSubagentStart(info),
    'subagent/end': (info) => guard.onSubagentEnd(info),
    'session/event': (session, event) => guard.onSessionEvent(session, event),
  }
  const offs = Object.entries(handlers).map(([event, fn]) => ctx.on(event, fn))
  return {
    guard,
    events: Object.keys(handlers),
    dispose() {
      for (const off of offs) {
        try {
          if (typeof off === 'function') off()
        } catch {
          // ignore
        }
      }
      guard.dispose()
    },
  }
}
