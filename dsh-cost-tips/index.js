/**
 * dsh-cost-tips 宿主插件入口。
 *
 * 宿主半边只做两件事：
 *   1. 读取本插件目录下的 config/prices.json（人民币单价表，用户可编辑）；
 *   2. 通过 ctx.webServer.register 注册只读 HTTP 路由 GET /dsh-cost-tips/prices，
 *      把价格表交给同源的客户端半边（client.js）用来在用量弹层里算人民币费用。
 *
 * 设计要点：
 * - 路由只读、只返回价格表，不接受写操作；用 auth: 'anonymous' 是因为同源页面可能
 *   在未带鉴权头的场景（如 img/预取）请求它，且内容不含任何敏感信息（只是公开价目）。
 * - 每次请求都重新读文件：用户改完 prices.json 后刷新页面即可生效，不用重启 DSH。
 * - ctx.webServer 缺失时安全跳过并记一行日志，不抛错；这样在宿主测试环境或缺服务的
 *   profile 里插件不会把整个组合拖垮。
 */

import { loadPrices, DEFAULT_PRICES_FILE } from './src/pricing.js'

/** Cordis 插件名；与 cordis.patch.yml 的 id 对应。 */
export const name = 'dsh-cost-tips'

/** 需要宿主提供的服务；webServer 缺失时下面会安全跳过。 */
export const inject = ['webServer']

/** 路由前缀，与客户端 fetch 的路径一致。 */
export const PREFIX = '/dsh-cost-tips'

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...extraHeaders,
  })
  res.end(body)
}

/**
 * 构造只读路由处理器。
 * GET /dsh-cost-tips/prices  → { ok:true, currency:'CNY', prices:{...} }
 * 其它方法/路径返回 405/404；读取失败返回 500 + { ok:false, error }。
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>}
 */
export function createHandler({ pricesFile = DEFAULT_PRICES_FILE, logger } = {}) {
  return async function handle(req, res) {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (!url.pathname.startsWith(PREFIX)) {
        sendJson(res, 404, { ok: false, error: 'not found' })
        return
      }
      const action = url.pathname.slice(PREFIX.length).replace(/^\/+|\/+$/g, '')
      if (req.method === 'GET' && action === 'prices') {
        try {
          const loaded = await loadPrices(pricesFile)
          sendJson(res, 200, loaded)
        } catch (error) {
          const message = error && error.message ? error.message : String(error)
          logger?.warn?.(`[dsh-cost-tips] 读取价格表失败: ${message}`)
          sendJson(res, 500, { ok: false, error: message })
        }
        return
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(res, 405, { ok: false, error: 'read-only; use GET /dsh-cost-tips/prices' })
        return
      }
      sendJson(res, 404, { ok: false, error: 'not found' })
    } catch (error) {
      const message = error && error.message ? error.message : String(error)
      try {
        sendJson(res, 500, { ok: false, error: message })
      } catch {
        // 响应已不可写时忽略。
      }
      logger?.warn?.(`[dsh-cost-tips] 路由处理异常: ${message}`)
    }
  }
}

/**
 * 注册路由并返回清理函数。
 * 单独导出便于测试用假 ctx 验证 webServer 缺失时的行为。
 * @param {{webServer?: {register: Function}, effect?: Function, logger?: object}} ctx
 */
export function registerRoutes(ctx, options = {}) {
  if (!ctx || !ctx.webServer || typeof ctx.webServer.register !== 'function') {
    ctx?.logger?.info?.('[dsh-cost-tips] 未发现 ctx.webServer.register，跳过价格路由注册')
    return () => {}
  }
  const route = {
    kind: 'prefix',
    path: PREFIX,
    handler: createHandler(options),
    auth: 'anonymous',
  }
  const dispose = () => {
    try {
      if (typeof ctx.logger?.info === 'function') ctx.logger.info('[dsh-cost-tips] 已注销价格路由')
    } catch {
      // 日志失败不影响卸载。
    }
  }
  const register = () => ctx.webServer.register(route)
  if (typeof ctx.effect === 'function') {
    ctx.effect(register, 'dsh-cost-tips: prices route')
  } else {
    register()
  }
  ctx.logger?.info?.(`[dsh-cost-tips] 已注册价格路由 ${PREFIX}/prices（价格表 ${options.pricesFile || DEFAULT_PRICES_FILE}）`)
  return dispose
}

/**
 * Cordis 插件入口。
 * @param {object} ctx 插件上下文
 */
export function apply(ctx) {
  try {
    const dispose = registerRoutes(ctx)
    // 启动时预读一次价格表，只用于日志报告条目数；读取失败不影响插件加载。
    loadPrices()
      .then((loaded) => {
        const count = Object.keys(loaded.prices || {}).length
        ctx?.logger?.info?.(`[dsh-cost-tips] 价格表加载成功，共 ${count} 个条目，币种 ${loaded.currency}`)
      })
      .catch((error) => {
        const message = error && error.message ? error.message : String(error)
        ctx?.logger?.warn?.(`[dsh-cost-tips] 启动预读价格表失败（路由仍会在请求时重试）: ${message}`)
      })
    if (typeof dispose === 'function') {
      // 如果宿主支持插件卸载钩子，把清理挂到 effect 之外也无妨；webServer.register 自身的
      // 清理已由 ctx.effect 管理。这里仅保留引用避免未使用告警。
    }
  } catch (error) {
    const message = error && error.message ? error.message : String(error)
    ctx?.logger?.warn?.(`[dsh-cost-tips] 初始化失败: ${message}`)
  }
}

export default { name, inject, apply }
