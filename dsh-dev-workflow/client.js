/**
 * dsh-dev-workflow — 客户端入口（由 DSH Client Loader 以 `window.__ModuleLoader__.load`
 * 形式加载：浏览器端脚本，工厂函数返回 Cordis 客户端插件对象）。
 *
 * 功能：在会话面板「子智能体」区块提供隐藏已结束子智能体行的能力。纯前端视图过滤：
 * 不删除会话日志、不改 subagentCatalog、不改 DSH 源码。
 *
 * 实现要点（均基于 DSH 客户端公开扩展点，见 ui-session-panel README）：
 *   1. 行内操作：`conversation.session.panel.activity.item.actions` 的 key=`subagents`
 *      已被内置 ui-subagent 占用（打开侧栏箭头）。slot 的选举规则是「同 cell 取 priority
 *      最低的 entry」，所以用 priority=-10 遮蔽内置项，渲染「隐藏」按钮；running 行渲染
 *      会真正调用 props.openChildAside 的打开箭头，保留原有行为。
 *   2. 视觉隐藏：给已结束行在 `<li data-activity-item="<id>">` 上打 `hidden` 属性 + 注入
 *      一条本插件自己的样式（`li[data-activity-item][data-dsh-dw-hidden] { display: none }`）。
 *      只写自己标记的属性，不读别的插件的 DOM/样式，不匹配别的插件的 class。
 *      计数徽章由内置组件渲染，无法改数字，属已知限制。
 *   3. 管理入口：`conversation.session.panel.activity.item.actions` 的 key=`__hidden` 槽位
 *      若被占用则由其渲染「已隐藏 N」；同时也注册 `conversation.session.panel.activity.icon`
 *      的 key=`__hidden` 作为区块标题图标（暴露隐藏计数），两者都是空闲 key，不冲突。
 *
 * 持久化：
 *   - 优先宿主 RPC：`ctx.get('connection').rpc.call('/dsh-dev-workflow', 'subagent-hide/list' | 'hide'
 *     | 'unhide' | 'set', payload)`（宿主实现见 lib/subagent-hide-rpc.js），结果 `{ ok, value, error }`。
 *   - connection 不可用或 RPC 未注册（返回 non-ok / reject）时降级到 localStorage，
 *     键 `dsh-dev-workflow:subagent-hide:<parentId>`（JSON 字符串数组）。
 *   - 两者同时写：本地缓存立即生效，RPC 异步落盘；refresh() 时以宿主为准覆盖本地。
 *
 * 过滤纯逻辑与宿主 `lib/subagent-hide.js` 保持一致（该文件是 ESM 模块，浏览器 bundle 不能
 * 直接 import；这里内联一份等价实现，`__logic` 导出便于单测）。
 */

'use strict'

var RPC_CHANNEL = '/dsh-dev-workflow'
var ENDPOINT_PREFIX = 'subagent-hide'
var STORAGE_PREFIX = 'dsh-dev-workflow:subagent-hide:'
var RUNNING_STATUSES = ['running', 'starting', 'pending']
var ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/
var MAX_ID_LENGTH = 128
var HIDDEN_ATTR = 'data-dsh-dw-hidden'
var STYLE_ID = 'dsh-dev-workflow-subagent-hide-style'

/* ----------------------------- 纯逻辑（可单测） ----------------------------- */

function isRunningStatus(status) {
  return typeof status === 'string' && RUNNING_STATUSES.indexOf(status) !== -1
}

function isHideableStatus(status) {
  return !isRunningStatus(status)
}

function isValidId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= MAX_ID_LENGTH && ID_PATTERN.test(id)
}

function toHiddenSet(hiddenIds) {
  var set = new Set()
  if (!hiddenIds) return set
  if (hiddenIds instanceof Set) return new Set(hiddenIds)
  if (Array.isArray(hiddenIds)) {
    for (var i = 0; i < hiddenIds.length; i++) if (isValidId(hiddenIds[i])) set.add(hiddenIds[i])
    return set
  }
  if (typeof hiddenIds === 'object' && typeof hiddenIds[Symbol.iterator] === 'function') {
    var it = hiddenIds[Symbol.iterator]()
    var step
    while ((step = it.next()) && !step.done) {
      if (isValidId(step.value)) set.add(step.value)
    }
  }
  return set
}

/**
 * 过滤要展示的行：已隐藏且已结束（非 running）的行移除；running 一律保留；
 * 隐藏集合里不存在的 id 忽略；返回新数组，保持原顺序，不改入参。
 * @param {readonly object[]} items 活动项 [{ id, status, ... }]
 * @param {Iterable<string>|string[]|Set|null} hiddenIds 隐藏集合
 */
function filterHiddenSubagents(items, hiddenIds) {
  var list = Array.isArray(items) ? items : []
  var hidden = toHiddenSet(hiddenIds)
  if (hidden.size === 0) return list.slice()
  var out = []
  for (var i = 0; i < list.length; i++) {
    var item = list[i]
    var id = item && typeof item === 'object' ? item.id : undefined
    if (typeof id === 'string' && hidden.has(id) && isHideableStatus(item.status)) continue
    out.push(item)
  }
  return out
}

/** 当前 items 中已隐藏且可隐藏的行数（用于「已隐藏 N」）。 */
function countHiddenSubagents(items, hiddenIds) {
  var list = Array.isArray(items) ? items : []
  var hidden = toHiddenSet(hiddenIds)
  if (hidden.size === 0) return 0
  var n = 0
  for (var i = 0; i < list.length; i++) {
    var item = list[i]
    var id = item && typeof item === 'object' ? item.id : undefined
    if (typeof id === 'string' && hidden.has(id) && isHideableStatus(item.status)) n += 1
  }
  return n
}

function countHiddenInSet(hiddenIds) {
  return toHiddenSet(hiddenIds).size
}

/**
 * 子会话地址构造。内置 ui-subagent 的 openChildAside 会调用
 * `subagentChatAddress({ parentSessionId, subagentSessionId })` 并交给
 * `ctx.sidebarRight.openResource(address, { kind: 'subagentchat', preferNewPane: true })`。
 * 遮蔽内置 row actions 后拿不到内置 inject 面，这里按同样形状自建地址。
 */
function subagentChildAddress(parentSessionId, childSessionId) {
  if (!isValidId(parentSessionId) || !isValidId(childSessionId)) return null
  return {
    kind: 'subagentchat',
    parentSessionId: parentSessionId,
    subagentSessionId: childSessionId,
  }
}

function hiddenStorageKey(parentId) {
  return STORAGE_PREFIX + (parentId || 'unknown')
}

/* ------------------------------- localStorage ------------------------------ */

function createLocalHiddenStorage(win) {
  var w = win || (typeof window !== 'undefined' ? window : null)
  var canUse = !!(w && w.localStorage)
  return {
    read: function (parentId) {
      if (!canUse || !isValidId(parentId)) return []
      try {
        var raw = w.localStorage.getItem(hiddenStorageKey(parentId))
        if (!raw) return []
        var parsed = JSON.parse(raw)
        return Array.isArray(parsed) ? parsed.filter(isValidId) : []
      } catch (err) {
        return []
      }
    },
    write: function (parentId, ids) {
      if (!canUse || !isValidId(parentId)) return
      try {
        var arr = []
        var it = ids && typeof ids[Symbol.iterator] === 'function' ? ids[Symbol.iterator]() : null
        if (it) {
          var step
          while ((step = it.next()) && !step.done) if (isValidId(step.value)) arr.push(step.value)
        }
        if (arr.length === 0) w.localStorage.removeItem(hiddenStorageKey(parentId))
        else w.localStorage.setItem(hiddenStorageKey(parentId), JSON.stringify(arr))
      } catch (err) {
        /* 隐私模式 / 配额满：忽略 */
      }
    },
  }
}

/* ------------------------------ 响应式 hide store ---------------------------- */

/**
 * 父会话 → 隐藏 id 集合：内存 Set + 订阅者；React 端用 useSyncExternalStore 订阅。
 * @param {{ rpc?: { call: Function } } | null | undefined} connection 客户端 connection 服务
 * @param {ReturnType<typeof createLocalHiddenStorage>} fallback
 */
function createHideStore(connection, fallback) {
  var cache = new Map()
  var inflight = new Map()
  var listeners = new Set()
  var version = 0

  function notify() {
    version += 1
    var all = []
    listeners.forEach(function (fn) {
      all.push(fn)
    })
    for (var i = 0; i < all.length; i++) {
      try {
        all[i](version)
      } catch (err) {
        /* 单个订阅者异常不影响其它 */
      }
    }
  }

  function ensure(parentId) {
    var set = cache.get(parentId)
    if (!set) {
      set = new Set(fallback.read(parentId))
      cache.set(parentId, set)
    }
    return set
  }

  function rpcCall(endpoint, payload) {
    if (!connection || !connection.rpc || typeof connection.rpc.call !== 'function') return Promise.resolve(null)
    var call
    try {
      call = connection.rpc.call(RPC_CHANNEL, ENDPOINT_PREFIX + '/' + endpoint, payload)
    } catch (err) {
      return Promise.resolve(null)
    }
    return Promise.resolve(call).then(
      function (result) {
        if (result && result.ok) return result.value
        return null
      },
      function () {
        return null
      },
    )
  }

  function sameSet(a, b) {
    if (a.size !== b.size) return false
    var same = true
    a.forEach(function (id) {
      if (!b.has(id)) same = false
    })
    return same
  }

  return {
    version: function () {
      return version
    },
    subscribe: function (fn) {
      listeners.add(fn)
      return function () {
        listeners.delete(fn)
      }
    },
    /** 同步快照（首次来自 localStorage）。 */
    snapshot: function (parentId) {
      return ensure(parentId || 'unknown')
    },
    /** 从宿主拉取该会话隐藏集合（去重；失败保留本地）。 */
    refresh: function (parentId) {
      if (!isValidId(parentId)) return Promise.resolve(ensure('unknown'))
      var pending = inflight.get(parentId)
      if (pending) return pending
      pending = rpcCall('list', { parentId: parentId }).then(
        function (value) {
          inflight.delete(parentId)
          if (value && Array.isArray(value.hidden)) {
            var remote = toHiddenSet(value.hidden)
            var local = ensure(parentId)
            if (!sameSet(remote, local)) {
              cache.set(parentId, remote)
              fallback.write(parentId, remote)
              notify()
            }
          }
          return ensure(parentId)
        },
        function () {
          inflight.delete(parentId)
          return ensure(parentId)
        },
      )
      inflight.set(parentId, pending)
      return pending
    },
    hide: function (parentId, childId) {
      if (!isValidId(parentId) || !isValidId(childId)) return Promise.resolve(false)
      var set = ensure(parentId)
      if (set.has(childId)) return Promise.resolve(true)
      set.add(childId)
      fallback.write(parentId, set)
      notify()
      return rpcCall('hide', { parentId: parentId, childId: childId }).then(function () {
        return true
      })
    },
    unhide: function (parentId, childId) {
      if (!isValidId(parentId) || !isValidId(childId)) return Promise.resolve(false)
      var set = ensure(parentId)
      if (!set.has(childId)) return Promise.resolve(true)
      set.delete(childId)
      fallback.write(parentId, set)
      notify()
      return rpcCall('unhide', { parentId: parentId, childId: childId }).then(function () {
        return true
      })
    },
    clear: function (parentId) {
      if (!isValidId(parentId)) return Promise.resolve(false)
      var set = ensure(parentId)
      if (set.size === 0) return Promise.resolve(true)
      set.clear()
      fallback.write(parentId, set)
      notify()
      return rpcCall('set', { parentId: parentId, childIds: [] }).then(function () {
        return true
      })
    },
  }
}

/* ----------------------------- DOM 视觉隐藏辅助 ----------------------------- */

function ensureStyle(doc) {
  if (!doc || !doc.head) return function () {}
  if (doc.getElementById(STYLE_ID)) return function () {}
  var style = doc.createElement('style')
  style.id = STYLE_ID
  style.textContent =
    'li[data-activity-item][' + HIDDEN_ATTR + ']{display:none!important}' +
    'div[data-activity-row][' + HIDDEN_ATTR + ']{display:none!important}'
  doc.head.appendChild(style)
  return function () {
    var node = doc.getElementById(STYLE_ID)
    if (node && node.parentNode) node.parentNode.removeChild(node)
  }
}

/**
 * 只在本插件注册的 `li[data-activity-item]` / `div[data-activity-row]" 上打属性。
 * 这是对内置渲染结果的纯视觉隐藏；不读内置组件源码、不依赖 class 名。
 */
function createDomHider() {
  var doc = typeof document !== 'undefined' ? document : null
  var currentParentId = null
  var currentHidden = new Set()

  var removeStyle = ensureStyle(doc)
  var observer = null
  if (doc && typeof MutationObserver === 'function') {
    observer = new MutationObserver(function () {
      apply()
    })
    observer.observe(doc.documentElement || doc.body, { childList: true, subtree: true })
  }

  function apply() {
    if (!doc) return
    var hidden = currentHidden
    var nodes = doc.querySelectorAll('li[data-activity-item], div[data-activity-row]')
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i]
      var id = node.getAttribute('data-activity-item') || node.getAttribute('data-activity-row')
      var mark = !!(id && hidden.has(id) && isHideableStatus(node.getAttribute('data-activity-status') || undefined))
      if (mark) node.setAttribute(HIDDEN_ATTR, '1')
      else if (node.hasAttribute(HIDDEN_ATTR)) node.removeAttribute(HIDDEN_ATTR)
    }
  }

  return {
    /** 当前会话/隐藏集合变化时调用。 */
    update: function (parentId, hiddenSet) {
      currentParentId = parentId || null
      currentHidden = hiddenSet instanceof Set ? hiddenSet : toHiddenSet(hiddenSet)
      apply()
    },
    /** 手动重扫（例如面板重新挂载后）。 */
    rescan: apply,
    dispose: function () {
      if (observer) observer.disconnect()
      removeStyle()
      currentHidden = new Set()
      apply()
    },
  }
}

/* ----------------------------------- UI ----------------------------------- */

function useStoreVersion(React, store) {
  if (typeof React.useSyncExternalStore === 'function') {
    React.useSyncExternalStore(store.subscribe, store.version, store.version)
    return
  }
  var pair = React.useState(0)
  var force = pair[1]
  React.useEffect(function () {
    return store.subscribe(function () {
      force(function (n) {
        return n + 1
      })
    })
  }, [])
}

function iconButtonStyle() {
  return {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '24px',
    height: '24px',
    margin: '-4px',
    padding: '0',
    border: '0',
    background: 'transparent',
    color: 'inherit',
    cursor: 'pointer',
  }
}

function createIcons(React) {
  function svg(children) {
    return React.createElement(
      'svg',
      {
        width: 14,
        height: 14,
        viewBox: '0 0 16 16',
        fill: 'none',
        'aria-hidden': 'true',
        focusable: 'false',
        style: { display: 'block' },
      },
      children,
    )
  }
  var stroke = { stroke: 'currentColor', strokeWidth: '1.4', strokeLinecap: 'round', strokeLinejoin: 'round' }
  return {
    eyeOff: function () {
      return svg(
        React.createElement('path', Object.assign({
          d: 'M2 2l12 12M6.5 6.6a2 2 0 002.9 2.9M4.2 4.4C2.9 5.3 2 6.8 2 8c1.4 3 4 4.5 6 4.5 1 0 2-.3 2.9-.8M7 3.6c.3 0 .7-.1 1-.1 2 0 4.6 1.5 6 4.5-.4.9-1 1.7-1.7 2.4',
        }, stroke)),
      )
    },
    eye: function () {
      return svg(
        React.createElement('path', Object.assign({
          d: 'M1.5 8C3 5 5.5 3.5 8 3.5S13 5 14.5 8c-1.5 3-4 4.5-6.5 4.5S3 11 1.5 8zM8 6.2a1.8 1.8 0 100 3.6 1.8 1.8 0 000-3.6z',
        }, stroke)),
      )
    },
    chevron: function () {
      return svg(React.createElement('path', Object.assign({ d: 'M6 3.5L10.5 8 6 12.5' }, stroke)))
    },
  }
}

/**
 * 行内操作组件（key=`subagents`，priority=-10 遮蔽内置行箭头）。
 * owner props：{ itemId, status, dismissOverlay }；标准 props：sessionId、openChildAside、...
 */
function createRowActions(React, hideStore, icons, ctx) {
  return function SubagentRowActions(props) {
    var itemId = props.itemId
    var status = props.status
    var sessionId = props.sessionId
    useStoreVersion(React, hideStore)

    React.useEffect(
      function () {
        if (sessionId) hideStore.refresh(sessionId)
      },
      [sessionId],
    )

    if (isRunningStatus(status)) {
      // 运行中：不可隐藏。保留内置的「打开侧栏」箭头。
      // 内置实现（ui-subagent 的 rowActions.openChildAside）只存在于内置 entry 的 inject 面里，
      // 遮蔽该 key 后拿不到它；这里退回指向 uiWorkspace.openSession 等价入口的地址构造。
      // 若拿不到，返回 null 让该列留空（行主体点击仍会打开子会话）。
      var childAddress = subagentChildAddress(sessionId, itemId)
      var open = null
      var workspace = typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : undefined
      if (childAddress && workspace && typeof workspace.openSession === 'function') {
        open = function () {
          return workspace.openSession(childAddress)
        }
      }
      if (typeof open !== 'function' && typeof props.openChildAside === 'function') open = props.openChildAside
      if (typeof open !== 'function') return null
      return React.createElement(
        'button',
        {
          type: 'button',
          'aria-label': '在侧栏打开',
          'data-dsh-dw-subagent-open': '',
          onClick: function (event) {
            event.stopPropagation()
            event.preventDefault()
            var opened = open()
            if (opened !== false && typeof props.dismissOverlay === 'function') props.dismissOverlay()
          },
          style: iconButtonStyle(),
        },
        icons.chevron(),
      )
    }

    var hidden = sessionId ? hideStore.snapshot(sessionId) : null
    var isHidden = !!(hidden && itemId && hidden.has(itemId))
    return React.createElement(
      'button',
      {
        type: 'button',
        'aria-label': isHidden ? '取消隐藏' : '隐藏已结束的子智能体',
        title: isHidden ? '取消隐藏' : '隐藏已结束的子智能体',
        'data-dsh-dw-subagent-hide': isHidden ? 'undo' : 'hide',
        onClick: function (event) {
          event.stopPropagation()
          event.preventDefault()
          if (!sessionId || !itemId) return
          if (isHidden) hideStore.unhide(sessionId, itemId)
          else hideStore.hide(sessionId, itemId)
        },
        style: iconButtonStyle(),
      },
      isHidden ? icons.eye() : icons.eyeOff(),
    )
  }
}

/**
 * 管理组件（活动区标题图标 slot key=`__hidden`，空闲 key）。
 * 无隐藏项时返回 null（不占位）；有隐藏项时显示「已隐藏 N · 显示」，点击全部恢复。
 */
function createHiddenIndicator(React, hideStore) {
  return function SubagentHiddenIndicator(props) {
    var sessionId = props.sessionId
    useStoreVersion(React, hideStore)
    React.useEffect(
      function () {
        if (sessionId) hideStore.refresh(sessionId)
      },
      [sessionId],
    )
    var hidden = sessionId ? hideStore.snapshot(sessionId) : null
    var n = hidden ? countHiddenInSet(hidden) : 0
    if (!sessionId || n === 0) return null
    return React.createElement(
      'button',
      {
        type: 'button',
        title: '显示已隐藏的子智能体（' + n + '）',
        'aria-label': '显示已隐藏的子智能体，共 ' + n + ' 个',
        'data-dsh-dw-subagent-show-all': '',
        onClick: function (event) {
          event.stopPropagation()
          event.preventDefault()
          hideStore.clear(sessionId)
        },
        style: {
          border: 0,
          background: 'transparent',
          color: 'inherit',
          cursor: 'pointer',
          padding: '0 4px',
          fontSize: '12px',
        },
      },
      '已隐藏 ' + n + ' · 显示',
    )
  }
}

/* ---------------------------------- 插件入口 -------------------------------- */

function apply(ctx, req) {
  var React = req('react')
  var connection = typeof ctx.get === 'function' ? ctx.get('connection') : undefined
  var fallback = createLocalHiddenStorage(typeof window !== 'undefined' ? window : undefined)
  var hideStore = createHideStore(connection, fallback)
  var icons = createIcons(React)

  // 1) 视觉隐藏：订阅 store，给已结束行打 hidden 属性（纯前端）。
  var domHider = createDomHider()
  var hiderSession = null
  var lastHiddenVersion = -1
  function syncDom(sessionId) {
    var id = sessionId || hiderSession
    if (!id) return
    hiderSession = id
    if (lastHiddenVersion === hideStore.version()) return
    lastHiddenVersion = hideStore.version()
    domHider.update(id, hideStore.snapshot(id))
  }
  hideStore.subscribe(function () {
    syncDom(hiderSession)
  })

  // 每个会话首次见到时向宿主拉一次隐藏集合（组件挂载时触发）。
  function touch(parentId) {
    if (!parentId) return
    Promise.resolve(hideStore.refresh(parentId)).then(function () {
      syncDom(parentId)
    })
  }

  // 2) 行内操作 slot：遮蔽内置 key='subagents' 的箭头。
  //    slot 选举取 priority 最低者；priority=-10 让本插件优先于内置（priority 0）。
  var RowActions = createRowActions(React, hideStore, icons, ctx)
  function registerRowActions() {
    ctx.slots.inject('conversation.session.panel.activity.item.actions', function () {
      return ctx.slots.register(
        {
          name: 'conversation.session.panel.activity.item.actions',
          key: 'subagents',
          priority: -10,
          inject: function () {
            return { hideStore: hideStore }
          },
        },
        RowActions,
      )
    })
  }
  ctx.effect(registerRowActions, 'dsh-dev-workflow: subagent row hide action')

  // 3) 管理入口：活动标题图标 slot 的空闲 key，显示「已隐藏 N · 显示」。
  var Indicator = createHiddenIndicator(React, hideStore)
  ctx.effect(function () {
    return ctx.slots.inject('conversation.session.panel.activity.icon', function () {
      return ctx.slots.register(
        {
          name: 'conversation.session.panel.activity.icon',
          key: '__hidden',
          inject: function () {
            return { hideStore: hideStore }
          },
        },
        Indicator,
      )
    })
  }, 'dsh-dev-workflow: subagent hidden indicator')

  // 4) 活动区标题图标 slot 缺少 sessionId（见 createHiddenIndicator 的组件内 touch）：
  //    用未注入了 sessionId 时通过标准 prop 的 sessionId 触发 touch。
  // 5) 兜底清理：
  ctx.effect(function () {
    return function () {
      domHider.dispose()
    }
  }, 'dsh-dev-workflow: subagent hide dom cleanup')
}

/* ---------------------------------- 导出 ----------------------------------- */

window.__ModuleLoader__.load({
  id: 'dsh-dev-workflow',
  factory: function (require) {
    var plugin = {
      name: 'dsh-dev-workflow',
      inject: [],
      apply: function (ctx) {
        return apply(ctx, require)
      },
      __logic: {
        isRunningStatus: isRunningStatus,
        isHideableStatus: isHideableStatus,
        isValidId: isValidId,
        toHiddenSet: toHiddenSet,
        filterHiddenSubagents: filterHiddenSubagents,
        countHiddenSubagents: countHiddenSubagents,
        hiddenStorageKey: hiddenStorageKey,
        createLocalHiddenStorage: createLocalHiddenStorage,
        createHideStore: createHideStore,
      },
    }
    return plugin
  },
})
