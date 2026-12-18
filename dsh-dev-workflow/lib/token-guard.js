/**
 * 子agent / 会话 token 守护（事件驱动，纯模块，便于单测）。
 *
 * 阈值语义（按当前窗口 token 计量，窗口优先取最新 usage/readOverview 的上下文占用；
 * 纯统计累计值 totalTokensAdded/lifetime 只用于展示，不参与阈值判定）：
 *   - 当前窗口 < compressAt（默认 2000000）：不动作；
 *   - 当前窗口 >= compressAt 且 < killAt：触发一次上下文压缩（compaction）；收到 CompactionResult 后
 *     按 shadowedTokenCount 回写当前窗口（entry.tokens = max(0, tokens - shadowedTokenCount)），
 *     并把 compressed 置为 true；之后窗口再次增长到 compressAt 才会再次压缩。
 *   - 当前窗口 >= notifyAt（默认 killAt - nearLimitMargin = 2900000，即距离上限还剩 0.1M）：该会话
 *     强制告知一次（steer 注入，内容含「达到token上限，还剩0.1Mtoken，需立刻总结当前任务结果」），
 *     之后仍继续运行直到 killAt 才中断。每个会话只告知一次（entry.notified），注入失败告警一次
 *     （entry.notifyWarned），内容由 notifyText() 生成，剩余量按 (killAt - tokens) 折算为 M。
 *   - 当前窗口 >= killAt（默认 3000000）：立即 interrupt 终止该会话；authority 优先用真实祖先
 *     （{kind:'ancestor', agent: rootAgent}），拿不到安全祖先时回退 {kind:'user'}。
 *   - 结束状态分类（classifyStopReason / lastEndedSummary.status）：
 *     normal（正常结束）、tokenLimit（token 上限结束：被 killAt 终止 / 完成告知后结束 / stopReason==='max-tokens'）、
 *     error（异常结束：其余 stopReason 或未带 stopReason）。
 *   - 终止不依赖 compaction：压缩服务缺席/抛错压缩失败时，窗口 >= killAt 仍会 interrupt 终止。
 *     **上限**：killAt 永远不得被压缩不可用绕过（否则审核/评估子agent会无限消耗，历史实测曾跑到 2.6M 才停；
 *     现默认放宽到 3M，压缩后仍有 1M 余量）。
 *     compaction 不可用时仅额外 warn 一次（kill-no-compaction），不再跳过 kill。
 *   - 压缩服务按需解析：createTokenGuard 时可能为空（apply 阶段服务尚未就绪），
 *     每次 evaluate()/compress() 用到时若仍为空会重新 serviceFrom(ctx,'compaction') 取一次并缓存。
 *
 * 计量口径：
 *   - entry.tokens 表示「当前窗口」的 token 数：会话事件里的 usage.totalTokens 是每步上下文
 *     窗口大小快照（不是单步增量），因此按窗口快照计量而不是逐事件累加：仅当快照超过上次
 *     观察到的窗口最大值（entry.lastWindowTokens）时才更新窗口；压缩按 shadowedTokenCount
 *     扣减窗口后，相同/更小的旧快照不会把窗口顶回去，只有快照继续增大才算窗口增长。
 *   - entry.uncompressedTokens 表示「未压缩累计」token 数（只增不减，用于审计/汇报）。
 *   - 压缩触发条件用当前窗口 >= compressAt。
 *   - 终止条件用当前窗口 >= killAt。
 *   - 例：窗口快照 2M 触发压缩，shadowedTokenCount=600000 → 当前窗口=1.4M；
 *     之后窗口快照增大时按新快照更新（>= compressAt 才会再次压缩），达到 3M 才终止。
 *   - 累计（lifetime）统计：guard 内部另记 totalTokensAdded（累计经 onSessionEvent / addTokens
 *     加进来的 token，含被跟踪的子agent与 trackRoot 下的根会话），压缩与 subagent/end 都不回退；
 *     通过 totals() 返回 { sessions, active, completed, tokens, last }，用于 dev_status 等展示。
 *
 * 计量方式（事件驱动，无定时器）：
 *   - subagent/start（info: { id, runId, parentSessionId, ... }）注册被跟踪会话的计数；
 *   - session/event（(session, event)）读取属于被跟踪会话的窗口快照：event.data?.usage（也兼容 event.usage 等）；
 *     未被 subagent/start 注册的根会话默认不跟踪；config.trackRoot=true 时跟踪所有会话（含 lead）。
 *   - subagent/end 清理该会话计数。
 *   - 无 session/event 的路径可用 addTokens(sessionId, delta) 直接累加（测试/兜底）。
 *
 * 配置（config.tokenGuard，或 config 根上的扁平键）：
 *   enabled: true
 *   compressAt: 2000000
 *   notifyAt: 2900000              （默认 killAt - nearLimitMargin；须 < killAt 且 > 0，非法回退默认）
 *   nearLimitMargin: 100000        （默认 100000：notifyAt 未显式给出时按 killAt - nearLimitMargin 计算）
 *   killAt: 3000000
 *   trackRoot: false
 *   compactionTrigger: 'pressure' | 'context-overflow'（默认 'pressure'）
 *   maxCompressRetries: 1          （压缩失败/未回写窗口后最多自动重试次数；0 表示不重试）
 *   compactMinIntervalEvents: 1    （压缩冷却与失败防抖：两次压缩尝试之间、失败重试至少间隔多少个事件）
 * 扁平键兼容：tokenGuardEnabled / tokenCompressAt / tokenKillAt / tokenNotifyAt /
 *   tokenNearLimitMargin / tokenGuardTrackRoot / tokenGuardMaxCompressRetries /
 *   tokenGuardCompactMinIntervalEvents
 */

import { userMessage } from './util.js'

export const DEFAULT_TOKEN_GUARD_CONFIG = {
  enabled: true,
  compressAt: 2000000,
  killAt: 3000000,
  nearLimitMargin: 100000,
  trackRoot: false,
  compactionTrigger: 'pressure',
  maxCompressRetries: 1,
  compactMinIntervalEvents: 1,
}

/** 计算默认告知阈值：killAt - nearLimitMargin（至少为 1）。 */
export function defaultNotifyAt(killAt = DEFAULT_TOKEN_GUARD_CONFIG.killAt, margin = DEFAULT_TOKEN_GUARD_CONFIG.nearLimitMargin) {
  const k = Number.isFinite(Number(killAt)) && Number(killAt) > 0 ? Math.floor(Number(killAt)) : DEFAULT_TOKEN_GUARD_CONFIG.killAt
  const m = Number.isFinite(Number(margin)) && Number(margin) >= 0 ? Math.floor(Number(margin)) : DEFAULT_TOKEN_GUARD_CONFIG.nearLimitMargin
  return Math.max(1, k - m)
}

/** 将剩余 token 数折成 M（保留 1 位小数）：100000 -> 0.1。 */
export function formatMillions(tokens) {
  const n = Number(tokens)
  if (!Number.isFinite(n)) return '0.0'
  return (Math.max(0, n) / 1000000).toFixed(1)
}

/** 接近上限时发给子agent的强制告知文本（剩余量按 (killAt - tokens) 计算）。 */
export function notifyText(tokens, killAt) {
  const remaining = Math.max(0, Number(killAt) - Number(tokens))
  return `达到token上限，还剩${formatMillions(remaining)}Mtoken，需立刻总结当前任务结果`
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
  // notifyAt：显式给出且合法（>0 且 <killAt）时生效；否则按 killAt - nearLimitMargin 计算，非法回退默认。
  const marginRaw = pick('nearLimitMargin', 'tokenNearLimitMargin')
  const margin = toNonNegativeInt(marginRaw, DEFAULT_TOKEN_GUARD_CONFIG.nearLimitMargin)
  const notifyRaw = pick('notifyAt', 'tokenNotifyAt')
  let notifyAt
  if (notifyRaw !== undefined) {
    const n = Number(notifyRaw)
    notifyAt = Number.isFinite(n) && n > 0 && Math.floor(n) < killAt ? Math.floor(n) : undefined
  }
  if (notifyAt === undefined) {
    const computed = killAt - margin
    notifyAt = computed > 0 && computed < killAt ? computed : defaultNotifyAt(killAt, DEFAULT_TOKEN_GUARD_CONFIG.nearLimitMargin)
  }
  const enabledRaw = pick('enabled', 'tokenGuardEnabled')
  const trackRootRaw = pick('trackRoot', 'tokenGuardTrackRoot')
  const triggerRaw = pick('compactionTrigger')
  const retriesRaw = pick('maxCompressRetries', 'tokenGuardMaxCompressRetries')
  const intervalRaw = pick('compactMinIntervalEvents', 'tokenGuardCompactMinIntervalEvents')
  return {
    enabled: enabledRaw !== false,
    compressAt,
    notifyAt,
    killAt,
    nearLimitMargin: margin,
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

/**
 * 将子agent结束时的 stopReason + guard 内部标志映射为结束状态：
 *   - 'normal'：stopReason === 'completed'
 *   - 'tokenLimit'：被 killAt 终止、已触发 near-limit 告知后结束，或 stopReason === 'max-tokens' / 'max_tokens'（两种写法都算 token 上限）
 *   - 'error'：其余（error/aborted/refusal/缺失 等）
 */
export function classifyStopReason(info, flags = {}) {
  const stopReason = info && typeof info === 'object' ? info.stopReason : undefined
  if (flags.killedByTokenGuard === true) return 'tokenLimit'
  if (stopReason === 'max-tokens' || stopReason === 'max_tokens') return 'tokenLimit'
  if (stopReason === 'completed') {
    // 完成告知后结束（子agent按告知总结返回）也算 token 上限结束
    if (flags.notified === true) return 'tokenLimit'
    return 'normal'
  }
  return 'error'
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
  // 累计（lifetime）统计：跨 subagent 生命周期累计，不随 subagent/end、压缩或 kill 清零。
  let totalTokensAdded = 0
  let observedSessions = 0
  let completedSessions = 0
  let lastEndedSummary = null
  let lastEndedAt = 0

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
      warnOnce('missing-subagents', 'token-guard: 未找到 subagents.interrupt（ctx.get("subagents") 为空或无 interrupt），3M 终止将无法生效')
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
        // 上次观察到的窗口快照最大值；用于区分「窗口继续增长」与压缩后重复到达的旧快照
        lastWindowTokens: 0,
        compressed: false,
        compressedAtTokens: 0,
        killed: false,
        agent: undefined,
        parentAgent: undefined,
        isRoot: undefined,
        compressInFlight: false,
        compressRetries: 0,
        failedAtEventCount: -1,
        lastCompressEventCount: -1,
        eventCount: 0,
        createdAt: Date.now(),
        notified: false,
        notifyWarned: false,
        killedByTokenGuard: false,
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
      entry.createdAt = Date.now()
      entry.tokens = 0
      entry.uncompressedTokens = 0
      entry.lastWindowTokens = 0
      entry.compressed = false
      entry.compressedAtTokens = 0
      entry.killed = false
      entry.compressInFlight = false
      entry.compressRetries = 0
      entry.failedAtEventCount = -1
      entry.lastCompressEventCount = -1
      entry.eventCount = 0
      entry.notified = false
      entry.notifyWarned = false
      entry.killedByTokenGuard = false
      observedSessions += 1
    } catch (error) {
      log('warn', `token-guard subagent/start 处理失败：${errorMessage(error)}`)
    }
  }

  function onSubagentEnd(info) {
    try {
      if (!info || typeof info !== 'object') return
      const sessionId = info.id ?? info.sessionId ?? info.agentId
      if (!sessionId) return
      const entry = state.get(sessionId)
      if (entry) {
        entry.endStatus = classifyStopReason(info, {
          killedByTokenGuard: entry.killedByTokenGuard === true || entry.killed === true,
          notified: entry.notified === true,
        })
        entry.stopReason = typeof info?.stopReason === 'string' ? info.stopReason : undefined
        lastEndedSummary = sessionSummary(entry, Date.now())
        lastEndedAt = Date.now()
        completedSessions += 1
      }
      state.delete(sessionId)
    } catch (error) {
      log('warn', `token-guard subagent/end 处理失败：${errorMessage(error)}`)
    }
  }

  // ---- 计量 -------------------------------------------------------------

  /**
   * 记录一次 session 事件。标准签名 (session, event)；也兼容单对象 payload {session, event} 或 (event)。
   * 返回本次更新后的当前窗口 token 数（未跟踪会话返回 undefined）。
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
      // 累计统计保持累加语义（只增不减，仅用于审计 / totals 展示，不参与阈值判定）
      entry.uncompressedTokens += delta
      totalTokensAdded += delta

      // 窗口计量：usage.totalTokens 是「当前上下文窗口大小快照」而不是单步增量。
      // 取事件快照与 tokenMeter 读数（可选，仅当数值像 token 数而不是 0-1 比例）的较大值；
      // 只有快照超过上次观察到的窗口最大值才算窗口增长：压缩按 shadowedTokenCount 扣减窗口后，
      // 后续相同/更小的旧快照不会把 entry.tokens 顶回去，只有窗口继续增大才更新。
      const overview = readOverview(session, event)
      const snapshot = Math.max(delta, overview ?? 0)
      if (snapshot > entry.lastWindowTokens) {
        entry.lastWindowTokens = snapshot
        if (snapshot > entry.tokens) entry.tokens = snapshot
      }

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
    if (amount > 0) totalTokensAdded += amount
    evaluate(entry, undefined, undefined)
    return entry.tokens
  }

  // ---- 阈值判断 ---------------------------------------------------------

  function evaluate(entry, session, event) {
    if (!entry || entry.killed) return
    // 每次评估前按需解析 compaction 服务：apply 时拿不到、后续就绪的情况在这里恢复
    const compaction = resolveCompactionFor(entry, session)
    // 终止不依赖 compaction：压缩服务缺席时压缩本就无法生效，若此时跳过 kill，
    // 审核/评估子agent 会一路消耗（实测跑到 2.6M 才停）。所以窗口 >= killAt 必须 interrupt。
    // 窗口判定在前：单次 usage 直接冲过 compressAt 且到达 killAt 时优先 kill、不先压缩
    // （与既有用例「单次 usage 直接超过 3M 时直接中断（不先压缩）」一致）。
    if (entry.tokens >= config.killAt) {
      if (!hasCompactionMethod(compaction)) {
        warnOnce(
          'kill-no-compaction',
          `token-guard: 会话 ${entry.sessionId} 当前窗口 token ${entry.tokens} 达到终止阈值 ${config.killAt}，compaction 服务不可用，直接 interrupt 终止（不再跳过）`,
        )
      }
      kill(entry, session, event)
      return
    }
    if (entry.tokens >= config.notifyAt) {
      notifyNearLimit(entry, session, event)
    }
    if (entry.tokens >= config.compressAt) {
      maybeCompress(entry, session, event)
    }
  }

  /**
   * 解析可用于 steer 告知的 agent：优先目标子agent自身，其次真实祖先。
   * 依次尝试 entry.agent、agentsService.get(entry.sessionId)、resolveAncestor 返回的 agent。
   */
  function resolveSteerAgent(entry, session) {
    const candidates = []
    if (entry?.agent && typeof entry.agent.steer === 'function') candidates.push(entry.agent)
    if (entry?.sessionId && agentsService && typeof agentsService.get === 'function') {
      try {
        const a = agentsService.get(entry.sessionId)
        if (a && typeof a.steer === 'function') candidates.push(a)
      } catch {
        // ignore
      }
    }
    const ancestor = resolveAncestor(undefined, session, entry)
    if (ancestor && typeof ancestor.steer === 'function') candidates.push(ancestor)
    return candidates
  }

  /**
   * 接近上限（>= notifyAt）时对目标子agent强制告知一次：
   *   1) 优先目标自身 agent.steer(userMessage(text))，其次祖先 agent.steer(userMessage(text))
   *      （真实宿主里 agent.steer 是已可用路径，见 lib/workflow.js 的 root.steer(userMessage(text))）；
   *   2) 回退 subagents.sendMessage(ancestor, targetId, content, {signal})；
   *   3) 回退 subagents.prompt({childSessionId, delivery:'steer', requestId, content}, signal)；
   *   4) 都不可用时记录一次告警（entry.notifyWarned），不阻塞后续 killAt 终止。
   * 每个会话只告知一次（entry.notified）；告知失败不置 notified，后续事件可按 warn 重试一次。
   */
  function notifyNearLimit(entry, session) {
    if (!entry || entry.killed || entry.notified) return
    const subagents = resolveSubagents()
    const text = notifyText(entry.tokens, config.killAt)
    const content = [{ type: 'text', text }]
    const controller = new AbortController()
    const target = entry.sessionId
    const ancestor = resolveAncestor(undefined, session, entry)
    const authority = ancestor && ancestor !== entry.agent ? ancestor : undefined
    entry.notified = true
    log('info', `token-guard: 会话 ${entry.sessionId} 当前窗口 token ${entry.tokens} 达到告知阈值 ${config.notifyAt}，强制告知：${text}`)
    const markFailed = (error) => {
      log('warn', `token-guard: 会话 ${entry.sessionId} 接近上限告知失败：${errorMessage(error)}`)
    }
    // 兼容非标准 thenable（有 then 但没有 catch，如宿主 disposed 后的惰性句柄）：
    // 一律用 Promise.resolve 包一层再接失败回调，避免 `maybe.catch is not a function`。
    const watchAsync = (maybe) => {
      if (!maybe || typeof maybe.then !== 'function') return
      try {
        Promise.resolve(maybe).then(undefined, markFailed)
      } catch (error) {
        markFailed(error)
      }
    }
    try {
      const steerAgents = resolveSteerAgent(entry, session)
      if (steerAgents.length > 0) {
        const maybe = steerAgents[0].steer(userMessage(text))
        watchAsync(maybe)
        return
      }
      if (!subagents) {
        warnNotify(entry, 'subagents 服务不可用')
        return
      }
      if (typeof subagents.sendMessage === 'function' && authority) {
        const maybe = subagents.sendMessage(authority, target, content, { signal: controller.signal })
        watchAsync(maybe)
        return
      }
      if (typeof subagents.prompt === 'function') {
        const maybe = subagents.prompt({
          requestId: `token-guard-notify-${target}-${Date.now()}`,
          childSessionId: target,
          delivery: 'steer',
          content,
        }, controller.signal)
        watchAsync(maybe)
        return
      }
      if (typeof subagents.sendMessage === 'function' && !authority) {
        warnNotify(entry, '缺少真实祖先 agent，sendMessage 无法发送')
        return
      }
      warnNotify(entry, '没有可用的 agent.steer / subagents.sendMessage/prompt')
    } catch (error) {
      markFailed(error)
    }
  }

  function warnNotify(entry, reason) {
    if (entry.notifyWarned) return
    entry.notifyWarned = true
    log('warn', `token-guard: 会话 ${entry.sessionId} 接近上限告知不可用（${reason}），已记录告警并继续到 killAt 终止`)
  }

  function maybeCompress(entry, session, event) {
    if (entry.compressInFlight) return
    // 已压缩过：窗口没回涨到阈值、或窗口未超过上次压缩后的窗口（没有新增窗口用量）时不重复触发
    if (entry.compressed) {
      if (entry.tokens < config.compressAt) return
      if (entry.tokens <= entry.compressedAtTokens) return
    }
    // 冷却：无论上次压缩成功还是失败，两次压缩尝试之间至少间隔 compactMinIntervalEvents 个事件
    if (entry.lastCompressEventCount >= 0
      && entry.eventCount - entry.lastCompressEventCount < config.compactMinIntervalEvents) return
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
    // 先记录本次压缩尝试的事件序号，供 maybeCompress 的冷却判断（成功/失败都生效）
    entry.lastCompressEventCount = entry.eventCount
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
      // 用 shadowedTokenCount 回写「当前窗口」：tokens = max(0, tokens - shadowedTokenCount)
      const shadowed = Number(result?.shadowedTokenCount)
      const hasShadowed = Number.isFinite(shadowed) && shadowed > 0
      if (hasShadowed) {
        entry.tokens = Math.max(0, entry.tokens - Math.floor(shadowed))
      }
      // 兼容旧字段（如果未来 compaction 返回 tokens/afterTokens）
      const next = result?.tokens ?? result?.totalTokens ?? result?.afterTokens
      const hasNext = next !== undefined && next !== null && Number.isFinite(Number(next)) && Number(next) >= 0
      if (hasNext) {
        entry.tokens = Math.floor(Number(next))
      }
      if (hasShadowed || hasNext) {
        entry.compressed = true
        entry.compressedAtTokens = entry.tokens
        entry.compressRetries = 0
        entry.failedAtEventCount = -1
      } else {
        // 未回写窗口（shadowedTokenCount 缺失或为 0）：不视为压缩成功，不置 compressed、不重置重试计数，
        // 避免压缩结果未生效时每个事件都重新触发压缩形成循环；后续按冷却与 maxCompressRetries 约束。
        entry.failedAtEventCount = entry.eventCount
        entry.compressRetries += 1
        log('warn', `token-guard: 会话 ${entry.sessionId} 压缩结果未回写窗口（shadowedTokenCount=${result?.shadowedTokenCount ?? '缺失'}），未标记已压缩（第 ${entry.compressRetries} 次）`)
      }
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
    entry.killedByTokenGuard = true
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

  /** 单个会话的摘要：{ sessionId, tokens, durationMs, provider?, status? }。endedAt 缺省按当前时间算（进行中会话）。 */
  function sessionSummary(entry, endedAt) {
    if (!entry) return null
    const startedAt = Number.isFinite(entry.createdAt) ? entry.createdAt : Date.now()
    const until = Number.isFinite(endedAt) ? endedAt : Date.now()
    const summary = {
      sessionId: entry.sessionId,
      tokens: entry.uncompressedTokens,
      durationMs: Math.max(0, until - startedAt),
    }
    if (entry.provider !== undefined) summary.provider = entry.provider
    // 已结束会话带结束状态；进行中会话不带 status 键（保持向后兼容）
    if (entry.endStatus !== undefined) summary.status = entry.endStatus
    if (entry.stopReason !== undefined) summary.stopReason = entry.stopReason
    return summary
  }

  /**
   * 累计（lifetime）统计：
   *   sessions  — 已观察到的子agent会话总数（每次 onSubagentStart 计数）
   *   active    — 当前仍在跟踪的活跃会话数（state 大小）
   *   completed — 已结束会话数（onSubagentEnd 命中跟踪会话时计数）
   *   tokens    — 累计经 onSessionEvent / addTokens 增加的 token（含子agent与 trackRoot 根会话）
   *   last      — 最近活跃会话（若有）或最近结束会话的摘要 { sessionId, tokens, durationMs, provider?, status? }，无则 null
   *               已结束会话的 last 带 status（normal / tokenLimit / error）与 stopReason（若 info 带）
   */
  function totals() {
    let last = null
    let newest = null
    if (state.size > 0) {
      for (const entry of state.values()) {
        if (!newest || entry.createdAt >= newest.createdAt) newest = entry
      }
    }
    // 最近一个结束的会话比当前活跃会话更新时，last 取结束摘要；否则取最新的活跃会话（进行中）。
    if (lastEndedSummary && (!newest || lastEndedAt >= newest.createdAt)) {
      last = { ...lastEndedSummary }
    } else if (newest) {
      last = sessionSummary(newest)
    }
    return {
      sessions: observedSessions,
      active: state.size,
      completed: completedSessions,
      tokens: totalTokensAdded,
      last,
    }
  }

  function dispose() {
    state.clear()
    totalTokensAdded = 0
    observedSessions = 0
    completedSessions = 0
    lastEndedSummary = null
    lastEndedAt = 0
  }

  /** 最近一个已结束会话的摘要（含 status），无则 null。 */
  function lastEnded() {
    return lastEndedSummary ? { ...lastEndedSummary } : null
  }

  return {
    config,
    onSubagentStart,
    onSubagentEnd,
    onSessionEvent,
    addTokens,
    getState,
    snapshot,
    totals,
    lastEnded,
    dispose,
    notifyNearLimit,
    classifyStopReason,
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
    totals() {
      return guard.totals()
    },
    lastEnded() {
      return guard.lastEnded()
    },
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
