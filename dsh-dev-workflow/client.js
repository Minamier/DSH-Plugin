/**
 * dsh-dev-workflow —— 客户端入口（DSH Client Loader 以 `window.__ModuleLoader__.load`
 * 形式加载：浏览器端脚本，工厂函数返回 Cordis 客户端插件对象）。
 *
 * 功能：在会话面板「子智能体」区块提供「隐藏已结束的子智能体行」的能力。
 * 纯前端视图过滤：不删除会话日志、不改 subagentCatalog、不改 DSH 自身源码。
 *
 * 扩展点（均基于 DSH 客户端公开 slot，见 ui-session-panel README 与各 ui-* 包文档）：
 *   1. 行内操作：`conversation.session.panel.activity.item.actions`，key=`subagents`。
 *      内置 ui-subagent 以同一 key 注册了「在侧栏打开」箭头（priority 默认 0）。本插件以
 *      priority=-10 注册，按「同 key 取 priority 最小者」规则遮蔽内置项（内置项被
 *      shadow，不渲染、也不因重复注册报错）。owner props 只有 `{itemId,status,dismissOverlay}`；
 *      标准 props 提供 `sessionId`、`useSessions` 等。已结束行（status 非 running/pending）
 *      渲染眼睛按钮：点击隐藏；running 行渲染调用 uiWorkspace.openSession(address) 的箭头
 *      （打开子会话，替代被遮蔽的内置箭头）。
 *   2. 隐藏后的呈现（不依赖内置渲染源码）：
 *      - 行本体：给 `li[data-activity-item="<id>"]` / `[data-activity-row="<id>"]` 打
 *        隐藏属性由本插件负责——在 `conversation.session.header.utilities` 里登记一个常驻
 *        组件，按 props.sessionId 拉取隐藏集合，MutationObserver 给「已结束且隐藏」的行打
 *        `data-dsh-dw-hidden` 属性，并注入只匹配该属性的 CSS（display:none）。
 *      - 管理/恢复入口：同一常驻组件右侧在隐藏数 > 0 时渲染「已隐藏 N」，点击全部恢复。
 *      - 行内按钮：已隐藏的已结束行本身被 display:none 隐藏，按钮也在一同消失；
 *        恢复通过区块标题右侧入口完成，避免用户无法找回被隐藏的行。
 *   3. 区块标题右侧入口 `conversation.session.panel.section.actions`（keyed, key=`subagents`）：
 *      内置无人注册（只有 change-requests），所以不冲突。显示「已隐藏 N · 显示」；无隐藏项时
 *      显示一个隐藏占位 span（保持挂载、不占位，也不干扰标题行 hover 时的手柄）。
 *
 * 持久化：
 *   - 优先宿主 RPC：`ctx.get('connection').rpc.call('/dsh-dev-workflow', 'subagent-hide/list' |
 *     'hide' | 'unhide' | 'set', payload)`（宿主实现见 lib/subagent-hide-rpc.js），
 *     返回 `{ ok:true, value }` / `{ ok:false, error }`。
 *   - connection 不可用 / 未注册 RPC（调用 throw 或返回 non-ok/reject）时降级到 localStorage，
 *     键 `dsh-dev-workflow:subagent-hide:<parentId>`（JSON 字符串数组）。
 *   - 写时两边都写（本地立即生效，RPC 异步落盘）；refresh() 以宿主 list 为准覆盖本地。
 *   - 隐藏集合按「父会话（当前会话）sessionId」为键；子智能体行 id 为子会话 id。
 *
 * 纯逻辑导出在 `__logic`（供测试）；与宿主 `lib/subagent-hide.js` 的纯函数语义一致
 * （该文件是 ESM，浏览器脚本不能直接 require，这里内联等价实现）。
 *
 * 客户端入口格式（与 DSH 内置已发布客户端包一致）：
 *   window.__ModuleLoader__.load({ id: 'dsh-dev-workflow', factory(require) { ... } })
 *   factory 返回的模块对象导出 `inject`（Cordis 客户端服务名列表，如 'slots'、'locale'；
 *   未 inject 的服务通过 ctx.xxx 访问会被 Cordis 抛 `cannot get property "<name>" without inject`，
 *   导致整个插件 apply 失败不激活）与 `apply(ctx)`。
 *   UI 字节包依赖走 `dsh.client.inject`（包名）；服务依赖走模块对象的 `inject`（服务名）。
 *   `dsh.client` 里只需 { platform: 'web', inject: ['@deepseek-ai/dsh-client-ui-session-panel',
 *   '@deepseek-ai/dsh-client-ui-subagent'] }；`immediately` 可省略（依赖 ui 包会在它们之后加载）。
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

/* ------------------------- 纯逻辑（可单测） ------------------------- */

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

function subagentChildAddress(parentSessionId, childSessionId) {
  if (!isValidId(parentSessionId) || !isValidId(childSessionId)) return null
  // UiWorkspace.openSession 接受 SubagentAddress：{ parentSessionId, childSessionId, mode }。
  // 一次性子智能体（terminal one-shot）mode = 'one-shot'（ui-subagent 的 goto 行即传 entry.mode）。
  return { parentSessionId: parentSessionId, childSessionId: childSessionId, mode: 'one-shot' }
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
    var key = parentId || 'unknown'
    var set = cache.get(key)
    if (!set) {
      set = new Set(fallback.read(key))
      cache.set(key, set)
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

  // 用宿主返回的隐藏集合覆盖本地缓存；与本地不一致时广播变更。
  function syncFromRemote(parentId, hiddenIds) {
    var remote = toHiddenSet(hiddenIds)
    var local = ensure(parentId)
    if (sameSet(remote, local)) return
    cache.set(parentId, remote)
    fallback.write(parentId, remote)
    notify()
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
    snapshot: function (parentId) {
      return ensure(parentId)
    },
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
      return rpcCall('hide', { parentId: parentId, childId: childId }).then(function (value) {
        if (!value) return false
        if (Array.isArray(value.hidden)) syncFromRemote(parentId, value.hidden)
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
      return rpcCall('unhide', { parentId: parentId, childId: childId }).then(function (value) {
        if (!value) return false
        if (Array.isArray(value.hidden)) syncFromRemote(parentId, value.hidden)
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
      return rpcCall('set', { parentId: parentId, childIds: [] }).then(function (value) {
        if (!value) return false
        if (Array.isArray(value.hidden)) syncFromRemote(parentId, value.hidden)
        return true
      })
    },
  }
}

/* ----------------------------- DOM 视觉隐藏辅助 ----------------------------- */

function createDomHider() {
  var doc = typeof document !== 'undefined' ? document : null
  var currentParentId = null
  var currentHidden = new Set()
  var observer = null
  var styleEl = null

  function ensureStyle() {
    if (!doc || !doc.head || styleEl) return
    styleEl = doc.getElementById(STYLE_ID)
    if (!styleEl) {
      styleEl = doc.createElement('style')
      styleEl.id = STYLE_ID
      styleEl.textContent =
        'li[data-activity-item][' + HIDDEN_ATTR + ']{display:none!important}' +
        'div[data-activity-row][' + HIDDEN_ATTR + ']{display:none!important}'
      doc.head.appendChild(styleEl)
    }
  }

  function apply() {
    if (!doc || !doc.querySelectorAll) return
    var nodes = doc.querySelectorAll('li[data-activity-item], div[data-activity-row]')
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i]
      var id = node.getAttribute('data-activity-item') || node.getAttribute('data-activity-row')
      var status = node.getAttribute('data-activity-status') || undefined
      var shouldHide = !!(
        id &&
        currentHidden.has(id) &&
        isHideableStatus(status) &&
        (node.hasAttribute('data-activity-item') || node.hasAttribute('data-activity-row'))
      )
      if (shouldHide) {
        if (!node.hasAttribute(HIDDEN_ATTR)) node.setAttribute(HIDDEN_ATTR, '1')
      } else if (node.hasAttribute(HIDDEN_ATTR)) {
        node.removeAttribute(HIDDEN_ATTR)
      }
    }
  }

  if (doc && typeof MutationObserver === 'function') {
    observer = new MutationObserver(function () {
      apply()
    })
    var root = doc.body || doc.documentElement
    if (root) observer.observe(root, { childList: true, subtree: true })
  }

  return {
    update: function (parentId, hiddenSet) {
      if (parentId) currentParentId = parentId
      currentHidden = hiddenSet instanceof Set ? hiddenSet : toHiddenSet(hiddenSet)
      ensureStyle()
      apply()
    },
    rescan: apply,
    dispose: function () {
      if (observer) observer.disconnect()
      observer = null
      currentHidden = new Set()
      apply()
      if (styleEl && styleEl.parentNode) styleEl.parentNode.removeChild(styleEl)
      styleEl = null
    },
  }
}

/* ----------------------------------- UI ----------------------------------- */

function useStoreVersion(React, store) {
  if (typeof React.useSyncExternalStore === 'function') {
    return React.useSyncExternalStore(store.subscribe, store.version, store.version)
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
  return pair[0]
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

function textButtonStyle() {
  return {
    border: '0',
    background: 'transparent',
    color: 'inherit',
    cursor: 'pointer',
    padding: '0 4px',
    fontSize: '12px',
    lineHeight: '20px',
  }
}

function createIcons(React) {
  var stroke = { stroke: 'currentColor', strokeWidth: '1.4', strokeLinecap: 'round', strokeLinejoin: 'round' }
  function svg(d) {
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
      React.createElement('path', Object.assign({ d: d }, stroke)),
    )
  }
  return {
    eyeOff: function () {
      return svg(
        'M2 2l12 12M6.5 6.6a2 2 0 002.9 2.9M4.2 4.4C2.9 5.3 2 6.8 2 8c1.4 3 4 4.5 6 4.5 1 0 2-.3 2.9-.8M7 3.6c.3 0 .7-.1 1-.1 2 0 4.6 1.5 6 4.5-.4.9-1 1.7-1.7 2.4',
      )
    },
    eye: function () {
      return svg('M1.5 8C3 5 5.5 3.5 8 3.5S13 5 14.5 8c-1.5 3-4 4.5-6.5 4.5S3 11 1.5 8zM8 6.2a1.8 1.8 0 100 3.6 1.8 1.8 0 000-3.6z')
    },
    chevron: function () {
      return svg('M6 3.5L10.5 8 6 12.5')
    },
  }
}

/** 行内操作组件（key=`subagents`，priority=-10 遮蔽内置 ui-subagent 的侧栏箭头）。 props 来自 slot 运行时：itemId、status、dismissOverlay、sessionId、useSessions、t… */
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
      // 运行中：不可隐藏。渲染一个打开子会话的箭头（替代被遮蔽的内置箭头）。
      var address = subagentChildAddress(sessionId, itemId)
      return React.createElement(
        'button',
        {
          type: 'button',
          'aria-label': '打开子智能体会话',
          title: '打开子智能体会话',
          'data-dsh-dw-subagent-open': '',
          onClick: function (event) {
            event.stopPropagation()
            event.preventDefault()
            var workspace = typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : undefined
            if (address && workspace && typeof workspace.openSession === 'function') {
              try {
                workspace.openSession(address)
              } catch (err) {
                /* 打开失败不阻塞 UI */
              }
            }
            if (typeof props.dismissOverlay === 'function') props.dismissOverlay()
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
        'aria-label': isHidden ? '取消隐藏' : '隐藏这条已结束的子智能体',
        title: isHidden ? '取消隐藏' : '隐藏这条已结束的子智能体',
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

/** 管理入口（`conversation.session.panel.section.actions`，key=`subagents`）。无隐藏项时渲染一个隐藏占位 span（保持挂载、不占位、不干扰标题行拖拽手柄）；有隐藏项时渲染「已隐藏 N」按钮，点击恢复全部。 */
function createSectionActions(React, hideStore) {
  return function SubagentSectionActions(props) {
    var sessionId = props.sessionId
    useStoreVersion(React, hideStore)
    React.useEffect(
      function () {
        if (sessionId) hideStore.refresh(sessionId)
      },
      [sessionId],
    )
    var n = sessionId ? countHiddenInSet(hideStore.snapshot(sessionId)) : 0
    if (n === 0) {
      return React.createElement('span', { 'data-dsh-dw-subagent-hidden-count': '0', style: { display: 'none' } })
    }
    return React.createElement(
      'button',
      {
        type: 'button',
        title: '恢复已隐藏的子智能体（' + n + '）',
        'aria-label': '恢复已隐藏的子智能体，共 ' + n + ' 个',
        'data-dsh-dw-subagent-show-all': '',
        onClick: function (event) {
          event.stopPropagation()
          event.preventDefault()
          if (sessionId) hideStore.clear(sessionId)
        },
        style: textButtonStyle(),
      },
      '已隐藏 ' + n,
    )
  }
}

/**
 * 常驻驱动组件（`conversation.session.header.utilities`，id=`dsh-dev-workflow-hide-driver`，order 大）。
 * 负责：随 sessionId 拉取隐藏集合、订阅 store 变化、调用 domHider 重扫。
 */
function createHideDriver(React, hideStore, domHider) {
  return function SubagentHideDriver(props) {
    var sessionId = props.sessionId
    var virtualVersion = useStoreVersion(React, hideStore)
    React.useEffect(
      function () {
        if (!sessionId) return undefined
        hideStore.refresh(sessionId)
        return undefined
      },
      [sessionId, hideStore],
    )
    React.useEffect(
      function () {
        if (!sessionId) return undefined
        domHider.update(sessionId, hideStore.snapshot(sessionId))
        return undefined
      },
      [sessionId, virtualVersion],
    )
    return React.createElement('span', { 'data-dsh-dw-subagent-hide-driver': sessionId || '', style: { display: 'none' } })
  }
}

/* ---------------------------------- 插件入口 -------------------------------- */

function apply(ctx, req, moduleLogic) {
  var React = req('react')
  var connection = typeof ctx.get === 'function' ? ctx.get('connection') : undefined
  var fallback = createLocalHiddenStorage(typeof window !== 'undefined' ? window : undefined)
  var hideStore = moduleLogic.createHideStore(connection, fallback)
  var icons = moduleLogic.createIcons(React)
  var domHider = moduleLogic.createDomHider()

  // 1) 行内操作：遮蔽内置 key='subagents' 的箭头；已结束行 -> 眼睛隐藏按钮。
  var RowActions = moduleLogic.createRowActions(React, hideStore, icons, ctx)
  ctx.effect(function () {
    return ctx.slots.inject('conversation.session.panel.activity.item.actions', function () {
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
  }, 'dsh-dev-workflow: subagent row hide action')

  // 2) 区块标题右侧：「已隐藏 N」，点击恢复全部。
  var SectionActions = moduleLogic.createSectionActions(React, hideStore)
  ctx.effect(function () {
    return ctx.slots.inject('conversation.session.panel.section.actions', function () {
      return ctx.slots.register(
        {
          name: 'conversation.session.panel.section.actions',
          key: 'subagents',
          inject: function () {
            return { hideStore: hideStore }
          },
        },
        SectionActions,
      )
    })
  }, 'dsh-dev-workflow: subagent hidden indicator')

  // 3) 常驻驱动：随会话刷新隐藏集合 + 重扫 DOM 打标记（视觉隐藏）。
  var HideDriver = moduleLogic.createHideDriver(React, hideStore, domHider)
  ctx.effect(function () {
    return ctx.slots.inject('conversation.session.header.utilities', function () {
      return ctx.slots.register(
        {
          name: 'conversation.session.header.utilities',
          id: 'dsh-dev-workflow-hide-driver',
          order: 100,
          inject: function () {
            return { hideStore: hideStore, domHider: domHider }
          },
        },
        HideDriver,
      )
    })
  }, 'dsh-dev-workflow: subagent hide driver')

  // 4) 清理：插件卸载/热更新时移除样式与观察器。
  ctx.effect(function () {
    return function () {
      domHider.dispose()
    }
  }, 'dsh-dev-workflow: subagent hide cleanup')
}

/* ---------------------------------- 导出 ----------------------------------- */

(function () {
  var logic = {
    isRunningStatus: isRunningStatus,
    isHideableStatus: isHideableStatus,
    isValidId: isValidId,
    toHiddenSet: toHiddenSet,
    filterHiddenSubagents: filterHiddenSubagents,
    countHiddenSubagents: countHiddenSubagents,
    countHiddenInSet: countHiddenInSet,
    subagentChildAddress: subagentChildAddress,
    hiddenStorageKey: hiddenStorageKey,
    createLocalHiddenStorage: createLocalHiddenStorage,
    createHideStore: createHideStore,
    createIcons: createIcons,
    createDomHider: createDomHider,
    createRowActions: createRowActions,
    createSectionActions: createSectionActions,
    createHideDriver: createHideDriver,
    useStoreVersion: useStoreVersion,
  }
  window.__ModuleLoader__.load({
    id: 'dsh-dev-workflow',
    factory: function (require) {
      return {
        name: 'dsh-dev-workflow',
        // Cordis 客户端服务名：apply 内通过 ctx.slots 注册槽位；其余（connection/uiWorkspace）
        // 只用 ctx.get(...) 读可选服务（reflect.get，不要求 inject）。
        inject: ['slots'],
        apply: function (ctx) {
          return apply(ctx, require, logic)
        },
        __logic: logic,
      }
    },
  })
})()
