/**
 * 宿主侧 RPC 适配：把 subagent-hide-store 暴露成 Web 共享 API 通道上的通用 RPC channel。
 *
 * 协议（客户端 ctx.connection.rpc.call(channel, endpoint, payload)）：
 *   channel  = '/dsh-dev-workflow'
 *   endpoint = 'subagent-hide' + '/' + one of:
 *     list   payload { parentId }                 -> { parentId, hidden: string[] }
 *     hide   payload { parentId, childId }        -> { parentId, hidden: string[] }
 *     unhide payload { parentId, childId }        -> { parentId, hidden: string[] }
 *     set    payload { parentId, childIds: [] }   -> { parentId, hidden: string[] }
 *   成功结果：{ ok: true, value: { parentId, hidden } }
 *   失败结果：{ ok: false, error: { code, message, details: {} } }（invalid-request / not-found）
 *
 * 同一 channel 还承载 workflow 端点（见 lib/workflow-rpc.js）：
 *   endpoint = 'workflow/summary'，payload { sessionId }（或 payload.id）
 *   通过 options.workflowHandler(endpoint, payload) 先行分发；返回 null 表示未命中，继续走 subagent-hide。
 *   同一个 channel 只能有一个 rpc.handle，因此不要另外注册第二个 channel handler。
 *
 * 注册方式（host 插件 apply 内调用）：
 *   registerSubagentHideRpc(ctx, store, { enabled, workflowHandler })
 * 只有宿主存在 `connection` 服务（dsh-client-connection 的 HostConnectionService，Web profile 提供）
 * 时才注册；不存在（纯 CLI/headless）时静默跳过并返回 null，不影响插件其它功能。
 * 注册失败（例如无 WebServer）只记录日志，不抛出，避免破坏插件加载。
 */

import { SUBAGENT_HIDE_CHANNEL, SUBAGENT_HIDE_ENDPOINT_PREFIX } from './subagent-hide-store.js'
import { WORKFLOW_ENDPOINTS } from './workflow-rpc.js'

export const SUBAGENT_HIDE_ENDPOINTS = Object.freeze([
  'list',
  'hide',
  'unhide',
  'set',
])

function normalizeParentId(payload) {
  if (!payload || typeof payload !== 'object') return undefined
  const parentId = payload.parentId ?? payload.parentSessionId ?? payload.sessionId ?? payload.id
  return typeof parentId === 'string' ? parentId : undefined
}

function ok(value) {
  return { ok: true, value }
}

function fail(code, message) {
  return { ok: false, error: { code, message, details: {} } }
}

/**
 * 处理一次 RPC 调用；handler 内部捕获 WorkflowError 并转换成错误结果。
 * @returns {Promise<import('@deepseek-ai/dsh-client-connection').ConnectionRpcHandlerResult>}
 */
export async function handleSubagentHideRpc(store, endpoint, payload) {
  const parentId = normalizeParentId(payload)
  if (!parentId) return fail('invalid-request', '缺少 parentId')
  const childId = payload && typeof payload === 'object' ? payload.childId : undefined
  try {
    let hidden
    if (endpoint === 'list' || endpoint === 'subagent-hide/list') {
      hidden = store.listHidden(parentId)
    } else if (endpoint === 'hide' || endpoint === 'subagent-hide/hide') {
      hidden = store.hide(parentId, childId)
    } else if (endpoint === 'unhide' || endpoint === 'subagent-hide/unhide') {
      hidden = store.unhide(parentId, childId)
    } else if (endpoint === 'set' || endpoint === 'subagent-hide/set') {
      const childIds = payload && typeof payload === 'object' ? payload.childIds : undefined
      hidden = store.setHidden(parentId, Array.isArray(childIds) ? childIds : [])
    } else {
      return fail('not-found', `未知的 subagent-hide 端点：${String(endpoint)}`)
    }
    return ok({ parentId, hidden })
  } catch (error) {
    return fail('invalid-request', error instanceof Error ? error.message : String(error))
  }
}

/**
 * 在有 connection 服务的宿主上注册 subagent-hide RPC channel。
 * @returns {null | { channel: string, endpoints: string[], dispose: () => Promise<void> }}
 */
export function registerSubagentHideRpc(ctx, store, options = {}) {
  if (options.enabled === false) return null
  const workflowHandler = typeof options.workflowHandler === 'function' ? options.workflowHandler : null
  let connection
  try {
    connection = typeof ctx?.get === 'function' ? ctx.get('connection') : undefined
    if (!connection) connection = ctx?.connection
  } catch {
    connection = undefined
  }
  const rpc = connection?.rpc
  if (!rpc || typeof rpc.handle !== 'function') return null

  const logWarn = (message) => {
    try {
      const logger = typeof ctx.logger === 'function' ? ctx.logger('dsh-dev-workflow') : undefined
      if (logger && typeof logger.warn === 'function') logger.warn(message)
    } catch {
      // logging must never break registration
    }
  }

  const endpoints = [
    ...SUBAGENT_HIDE_ENDPOINTS,
    ...SUBAGENT_HIDE_ENDPOINTS.map((name) => `${SUBAGENT_HIDE_ENDPOINT_PREFIX}/${name}`),
    ...WORKFLOW_ENDPOINTS,
  ]
  let dispose
  try {
    dispose = rpc.handle(SUBAGENT_HIDE_CHANNEL, async (endpoint, payload) => {
      try {
        if (workflowHandler) {
          const handled = await workflowHandler(endpoint, payload)
          if (handled !== null && handled !== undefined) return handled
        }
        return await handleSubagentHideRpc(store, endpoint, payload)
      } catch (error) {
        return fail('invalid-request', error instanceof Error ? error.message : String(error))
      }
    })
  } catch (error) {
    logWarn(`subagent-hide RPC 注册失败（可能缺少 WebServer 或 channel 已占用）：${error instanceof Error ? error.message : String(error)}`)
    return null
  }

  return {
    channel: SUBAGENT_HIDE_CHANNEL,
    endpoints,
    dispose: async () => {
      try {
        if (typeof dispose === 'function') await dispose()
      } catch {
        // dispose must never throw during plugin teardown
      }
    },
  }
}
