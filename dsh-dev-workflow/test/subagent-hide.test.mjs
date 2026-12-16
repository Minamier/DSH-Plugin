import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import {
  SUBAGENT_RUNNING_STATUSES,
  SUBAGENT_ENDED_STATUSES,
  isSubagentRunning,
  isSubagentItemHideable,
  itemIdOf,
  filterHiddenSubagents,
  toHiddenSet,
  countHiddenSubagents,
  splitHiddenSubagents,
  normalizeHideRequest,
  hiddenStorageKey,
  isValidSubagentId,
} from '../lib/subagent-hide.js'
import {
  SUBAGENT_HIDE_VERSION,
  SUBAGENT_HIDE_FILE,
  SUBAGENT_HIDE_CHANNEL,
  normalizeSessionId,
  defaultSubagentHideStateDir,
  resolveSubagentHideConfig,
  assertNonCDrivePath,
  createSubagentHideStore,
} from '../lib/subagent-hide-store.js'
import {
  SUBAGENT_HIDE_ENDPOINTS,
  handleSubagentHideRpc,
  registerSubagentHideRpc,
} from '../lib/subagent-hide-rpc.js'
import { resolveTestTmpRoot } from './helpers.mjs'

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CLIENT_JS = path.join(PLUGIN_ROOT, 'client.js')

/**
 * 在非 C 盘临时目录下创建存储目录并注册清理。
 * 默认落在插件内 `.tmp/`（由 helpers.resolveTestTmpRoot 解析，可用环境变量
 * DSH_DEV_WORKFLOW_TEST_TMP 覆盖），不依赖 H:\_tmp 这类外部目录；仍是红线禁止的 C 盘时抛错。
 */
function makeStoreDir(t, prefix = 'subagent-hide-') {
  const base = resolveTestTmpRoot()
  fs.mkdirSync(base, { recursive: true })
  const dir = fs.mkdtempSync(path.join(base, prefix))
  assert.ok(!/^C:/i.test(dir), `临时目录不得位于 C 盘：${dir}`)
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** 在 vm 里加载 client.js 并返回其 __logic（失败的断言会明确标出）。 */
function loadClientLogic() {
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(entry) {
          sandbox.__entry = entry
        },
      },
    },
    console,
  }
  sandbox.globalThis = sandbox
  const code = fs.readFileSync(CLIENT_JS, 'utf8')
  vm.runInNewContext(code, sandbox, { filename: 'client.js', timeout: 2000 })
  const entry = sandbox.__entry
  assert.ok(entry, 'client.js 未调用 window.__ModuleLoader__.load')
  assert.equal(entry.id, 'dsh-dev-workflow')
  const mod = entry.factory(() => ({}))
  return mod.__logic
}

const items = () => [
  { id: 'c-done', status: 'done' },
  { id: 'c-run', status: 'running' },
  { id: 'c-fail', status: 'failed' },
  { id: 'c-start', status: 'starting' },
  { id: 'c-pend', status: 'pending' },
  { id: 'c-cancel', status: 'canceled' },
]

/* ------------------------------ 过滤纯函数 ------------------------------ */

test('filterHiddenSubagents hides ended items, keeps running items and order', () => {
  const input = items()
  const out = filterHiddenSubagents(input, ['c-done', 'c-run', 'c-fail', 'c-cancel'])
  assert.deepEqual(out.map((item) => item.id), ['c-run', 'c-start', 'c-pend'])
  // running 即使在隐藏集合中也必须保留
  assert.ok(out.some((item) => item.id === 'c-run'))
  // 不修改入参
  assert.equal(input.length, 6)
  assert.deepEqual(input.map((item) => item.id), ['c-done', 'c-run', 'c-fail', 'c-start', 'c-pend', 'c-cancel'])
})

test('filterHiddenSubagents ignores unknown hidden ids and returns a new array', () => {
  const input = items()
  const out = filterHiddenSubagents(input, ['not-in-list', 'c-done'])
  assert.deepEqual(out.map((item) => item.id), ['c-run', 'c-fail', 'c-start', 'c-pend', 'c-cancel'])
  assert.notEqual(out, input)
  // 空隐藏集合 / 非法 hidden 参数返回等长新数组
  const same = filterHiddenSubagents(input, null)
  assert.equal(same.length, input.length)
  assert.notEqual(same, input)
  assert.deepEqual(filterHiddenSubagents(input, 'c-done').map((item) => item.id), input.map((item) => item.id))
})

test('filterHiddenSubagents is tolerant of malformed input', () => {
  assert.deepEqual(filterHiddenSubagents(null, ['c-done']), [])
  assert.deepEqual(filterHiddenSubagents(undefined, ['c-done']), [])
  assert.deepEqual(filterHiddenSubagents('oops', ['c-done']), [])
  const weird = [null, 42, { noId: true }, { id: '' }, { id: 'c-done', status: 'done' }]
  const filtered = filterHiddenSubagents(weird, ['c-done', '', 123])
  assert.equal(filtered.length, 4)
  assert.equal(filtered[0], null)
  assert.equal(filtered[1], 42)
  assert.deepEqual(filtered[2], { noId: true })
  assert.equal(filtered[3].id, '')
  // itemIdOf 兼容 itemId / key，且要求非空字符串
  assert.equal(itemIdOf({ id: 'a' }), 'a')
  assert.equal(itemIdOf({ itemId: 'b' }), 'b')
  assert.equal(itemIdOf({ key: 'c' }), 'c')
  assert.equal(itemIdOf({ id: '' }), undefined)
  assert.equal(itemIdOf(null), undefined)
  assert.equal(itemIdOf('x'), undefined)
})

test('isSubagentRunning / isSubagentItemHideable classify statuses', () => {
  for (const status of SUBAGENT_RUNNING_STATUSES) {
    assert.equal(isSubagentRunning({ id: 'x', status }), true, `${status} 应视为运行中`)
  }
  for (const status of ['done', 'failed', 'canceled', 'cancelled', 'inactive', 'completed', 'error', 'unknown']) {
    assert.equal(isSubagentRunning({ id: 'x', status }), false, `${status} 不应视为运行中`)
    assert.equal(isSubagentItemHideable({ id: 'x', status }), true, `${status} 应可隐藏`)
  }
  for (const status of SUBAGENT_ENDED_STATUSES) {
    assert.equal(isSubagentRunning({ id: 'x', status }), false)
  }
  assert.equal(isSubagentRunning({ id: 'x' }), false)
  assert.equal(isSubagentRunning('running'), true)
  assert.equal(isSubagentRunning(null), false)
  assert.equal(isSubagentItemHideable({ id: 'x', status: 'running' }), false)
})

test('toHiddenSet normalizes Set/array/iterable/plain object', () => {
  assert.deepEqual([...toHiddenSet(new Set(['a', 'b']))].sort(), ['a', 'b'])
  assert.deepEqual([...toHiddenSet(['a', 'b', 'a', 42, '', null])], ['a', 'b'])
  assert.deepEqual([...toHiddenSet(new Map([['a', 1]]).keys())], ['a'])
  assert.deepEqual([...toHiddenSet({ a: 1, b: 0, c: true, d: '' })].sort(), ['a', 'c'])
  assert.deepEqual([...toHiddenSet(null)], [])
  assert.deepEqual([...toHiddenSet(undefined)], [])
  assert.deepEqual([...toHiddenSet({})], [])
})

test('countHiddenSubagents counts only ended hidden items; splitHiddenSubagents reports hidden ids', () => {
  const input = items()
  const hiddenIds = ['c-done', 'c-run', 'c-fail', 'ghost']
  assert.equal(countHiddenSubagents(input, hiddenIds), 2)
  assert.equal(countHiddenSubagents(input, ['c-run', 'ghost']), 0)
  assert.equal(countHiddenSubagents(input, []), 0)
  assert.equal(countHiddenSubagents(null, hiddenIds), 0)

  const split = splitHiddenSubagents(input, hiddenIds)
  assert.deepEqual(split.items.map((item) => item.id), ['c-run', 'c-start', 'c-pend', 'c-cancel'])
  assert.deepEqual(split.hidden, ['c-done', 'c-fail'])
  assert.equal(input.length, 6)
})

test('normalizeHideRequest / hiddenStorageKey / isValidSubagentId', () => {
  assert.deepEqual(normalizeHideRequest(' p1 ', ' c1 '), { parentId: 'p1', childId: 'c1' })
  assert.deepEqual(normalizeHideRequest(null, 12), { parentId: '', childId: '' })
  assert.equal(hiddenStorageKey('parent-1'), 'dsh-dev-workflow:subagent-hide:parent-1')
  assert.equal(hiddenStorageKey(''), 'dsh-dev-workflow:subagent-hide:unknown')
  assert.equal(isValidSubagentId('abc-123_x.y:z'), true)
  assert.equal(isValidSubagentId(''), false)
  assert.equal(isValidSubagentId('-abc'), false)
  assert.equal(isValidSubagentId('a/b'), false)
  assert.equal(isValidSubagentId('a b'), false)
  assert.equal(isValidSubagentId('a'.repeat(129)), false)
  assert.equal(isValidSubagentId(123), false)
})

/* ------------------------------ 宿主存储 ------------------------------ */

test('subagent-hide-store: resolve config, default dir and C-drive rejection constants', () => {
  assert.equal(SUBAGENT_HIDE_VERSION, 1)
  assert.equal(SUBAGENT_HIDE_FILE, 'subagent-hide.json')
  assert.equal(SUBAGENT_HIDE_CHANNEL, '/dsh-dev-workflow')
  assert.deepEqual([...SUBAGENT_HIDE_ENDPOINTS], ['list', 'hide', 'unhide', 'set'])

  const nested = resolveSubagentHideConfig({
    tokenGuard: { enabled: true },
    subagentHide: { enabled: true, stateDir: 'H:\\x', file: 'h.json' },
  })
  assert.deepEqual(nested, { enabled: true, stateDir: 'H:\\x', file: 'h.json' })

  const flat = resolveSubagentHideConfig({ subagentHideDir: 'H:\\flat', subagentHideFile: 'f.json' })
  assert.equal(flat.stateDir, 'H:\\flat')
  assert.equal(flat.file, 'f.json')
  assert.equal(flat.enabled, true)

  const disabled = resolveSubagentHideConfig({ subagentHide: { enabled: false } })
  assert.equal(disabled.enabled, false)
  assert.equal(disabled.file, 'subagent-hide.json')

  const defaults = resolveSubagentHideConfig({})
  assert.equal(defaults.enabled, true)
  assert.equal(defaults.file, 'subagent-hide.json')
  assert.equal(defaults.stateDir, defaultSubagentHideStateDir())
  assert.ok(!/^C:\\/i.test(defaults.stateDir), '默认状态目录不得在 C 盘')

  // C 盘路径必须被明确拒绝（不静默回退）
  assert.throws(() => assertNonCDrivePath('C:\\Users\\x\\.dsh', 'stateDir'), /C 盘/)
  assert.throws(() => assertNonCDrivePath('c:/tmp', 'stateDir'), /C 盘/)
  assert.throws(() => createSubagentHideStore({ stateDir: 'C:\\tmp\\x' }), /C 盘/)
  assert.throws(() => createSubagentHideStore({ stateDir: 'H:\\_tmp\\td\\x', file: 'C:\\evil.json' }), /C 盘/)
})

test('subagent-hide-store: hide/unhide/setHidden/list/snapshot in a temp dir and restart recovery', (t) => {
  const dir = makeStoreDir(t)
  const store = createSubagentHideStore({ stateDir: dir, file: 'subagent-hide.json' })
  assert.equal(store.listHidden('p1').length, 0)
  assert.deepEqual(store.hide('p1', 'c1'), ['c1'])
  assert.deepEqual(store.hide('p1', 'c2'), ['c1', 'c2'])
  assert.equal(store.isHidden('p1', 'c1'), true)
  assert.equal(store.isHidden('p2', 'c1'), false)
  assert.deepEqual(store.listHidden('p1'), ['c1', 'c2'])
  assert.deepEqual(store.listHidden('p2'), [])
  // 按父会话隔离
  store.hide('p2', 'c9')
  assert.deepEqual(store.snapshot(), { p1: ['c1', 'c2'], p2: ['c9'] })

  // 新实例（重启恢复）读回同一文件
  const reopened = createSubagentHideStore({ stateDir: dir, file: 'subagent-hide.json' })
  assert.deepEqual(reopened.listHidden('p1'), ['c1', 'c2'])
  assert.deepEqual(reopened.listHidden('p2'), ['c9'])
  assert.equal(reopened.isHidden('p2', 'c9'), true)

  // 磁盘文件结构
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'subagent-hide.json'), 'utf8'))
  assert.equal(raw.version, SUBAGENT_HIDE_VERSION)
  assert.equal(typeof raw.updatedAt, 'string')
  assert.deepEqual(raw.hidden, { p1: ['c1', 'c2'], p2: ['c9'] })

  // setHidden 覆盖并去重；空数组清空父会话键
  store.setHidden('p1', ['c3', 'c3', 'c4'])
  assert.deepEqual(store.listHidden('p1'), ['c3', 'c4'])
  store.setHidden('p1', [])
  assert.deepEqual(store.listHidden('p1'), [])
  // 注意：写盘时 store 会保留磁盘上存在、内存里没有的 parent 键，因此 p1 旧值会被保留；
  // 这里验证 p2 与 p1 当前内存值：
  assert.deepEqual(store.listHidden('p2'), ['c9'])
  assert.deepEqual(store.snapshot(), { p2: ['c9'] })

  // 全新实例读回磁盘：p2 仍在，p1 是磁盘保留的旧值
  const afterSet = createSubagentHideStore({ stateDir: dir, file: 'subagent-hide.json' })
  assert.deepEqual(afterSet.listHidden('p2'), ['c9'])
  assert.deepEqual(afterSet.listHidden('p1'), ['c3', 'c4'])

  // unhide 移除最后一项后删除父会话键
  store.unhide('p2', 'c9')
  assert.deepEqual(store.listHidden('p2'), [])
  assert.deepEqual(store.snapshot(), {})
  // 幂等 unhide
  assert.deepEqual(store.unhide('p2', 'c9'), [])
  assert.deepEqual(store.unhide('nope', 'c1'), [])
})

test('subagent-hide-store: malformed JSON and wrong structure recover to empty without throwing', (t) => {
  const dir = makeStoreDir(t)
  const filePath = path.join(dir, 'subagent-hide.json')

  fs.writeFileSync(filePath, '{ not json', 'utf8')
  const broken = createSubagentHideStore({ stateDir: dir, file: 'subagent-hide.json' })
  assert.deepEqual(broken.snapshot(), {})
  assert.deepEqual(broken.listHidden('p1'), [])
  // 恢复后写入可用
  broken.hide('p1', 'c1')
  assert.deepEqual(broken.listHidden('p1'), ['c1'])

  // 结构不对（version 不匹配 / hidden 不是对象 / 子项含非法字符）也会被清洗
  fs.writeFileSync(filePath, JSON.stringify({ version: 2, hidden: { p1: ['c1'] } }), 'utf8')
  assert.deepEqual(createSubagentHideStore({ stateDir: dir, file: 'subagent-hide.json' }).snapshot(), {})

  fs.writeFileSync(filePath, JSON.stringify({
    version: SUBAGENT_HIDE_VERSION,
    updatedAt: '2026-12-16T08:00:00.000Z',
    hidden: {
      p1: ['c1', 'c1', '', 42, 'bad/id', 'bad id', 'x'.repeat(200), '..', 'ok-2'],
      'bad/parent': ['c1'],
      '': ['c1'],
      p2: 'not-an-array',
    },
  }), 'utf8')
  const cleaned = createSubagentHideStore({ stateDir: dir, file: 'subagent-hide.json' })
  assert.deepEqual(cleaned.listHidden('p1'), ['c1', 'ok-2'])
  assert.deepEqual(cleaned.snapshot(), { p1: ['c1', 'ok-2'] })

  // 缺失文件也是空
  const missing = createSubagentHideStore({ stateDir: path.join(dir, 'not-created'), file: 'subagent-hide.json' })
  assert.deepEqual(missing.snapshot(), {})
  assert.equal(fs.existsSync(path.join(dir, 'not-created', 'subagent-hide.json')), false, 'load 阶段不得写盘')
})

test('subagent-hide-store rejects invalid/empty ids (bad samples)', (t) => {
  const dir = makeStoreDir(t)
  const store = createSubagentHideStore({ stateDir: dir, file: 'subagent-hide.json' })
  for (const bad of ['', '   ', 'a/b', '../x', 'a b', '-abc', 'a'.repeat(129), 123, null, undefined]) {
    assert.throws(() => store.hide('p1', bad), /子智能体 id/, `hide 应拒绝坏 id：${JSON.stringify(bad)}`)
  }
  assert.throws(() => store.hide('', 'c1'), /父会话 id/)
  assert.throws(() => store.hide(null, 'c1'), /父会话 id/)
  assert.throws(() => store.setHidden('p1', ['ok', 'bad/id']), /子智能体 id/)
  assert.throws(() => store.setHidden('', ['ok']), /父会话 id/)
  assert.equal(store.isHidden('p1', 'bad/id'), false)
  assert.deepEqual(store.listHidden(''), [])
  assert.deepEqual(store.snapshot(), {})
  assert.throws(() => normalizeSessionId(''), /不合法|不能为空/)
  assert.equal(normalizeSessionId('abc_1-2.3:4'), 'abc_1-2.3:4')
})

test('subagent-hide-store preserves unrelated parent keys on write and reload picks up external edits', (t) => {
  const dir = makeStoreDir(t)
  const filePath = path.join(dir, 'subagent-hide.json')
  fs.writeFileSync(filePath, JSON.stringify({
    version: SUBAGENT_HIDE_VERSION,
    updatedAt: null,
    hidden: { other: ['x1'] },
  }), 'utf8')
  const store = createSubagentHideStore({ stateDir: dir, file: 'subagent-hide.json' })
  store.hide('p1', 'c1')
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  assert.deepEqual(raw.hidden, { p1: ['c1'], other: ['x1'] })

  fs.writeFileSync(filePath, JSON.stringify({
    version: SUBAGENT_HIDE_VERSION,
    updatedAt: null,
    hidden: { p1: ['c1'], external: ['e1'] },
  }), 'utf8')
  store.reload()
  assert.deepEqual(store.listHidden('external'), ['e1'])
})

/* ------------------------------ 坏样本：隐藏集合里混入 running ------------------------------ */

test('bad sample: a hidden set containing running ids must not hide running rows', () => {
  const input = items()
  const hiddenIds = input.map((item) => item.id)
  const out = filterHiddenSubagents(input, hiddenIds)
  assert.deepEqual(out.map((item) => item.id), ['c-run', 'c-start', 'c-pend'])
  assert.equal(countHiddenSubagents(input, hiddenIds), 3)
  const split = splitHiddenSubagents(input, hiddenIds)
  assert.deepEqual(split.hidden, ['c-done', 'c-fail', 'c-cancel'])
})

/* ------------------------------ RPC 适配 ------------------------------ */

test('handleSubagentHideRpc lists/hides/unhides/sets and maps errors', async (t) => {
  const dir = makeStoreDir(t)
  const store = createSubagentHideStore({ stateDir: dir, file: 'subagent-hide.json' })

  assert.deepEqual(await handleSubagentHideRpc(store, 'list', { parentId: 'p1' }), {
    ok: true,
    value: { parentId: 'p1', hidden: [] },
  })
  assert.deepEqual(await handleSubagentHideRpc(store, 'hide', { parentId: 'p1', childId: 'c1' }), {
    ok: true,
    value: { parentId: 'p1', hidden: ['c1'] },
  })
  // 兼容带前缀的 endpoint 与 parentSessionId 字段
  assert.deepEqual(await handleSubagentHideRpc(store, 'subagent-hide/hide', { parentSessionId: 'p1', childId: 'c2' }), {
    ok: true,
    value: { parentId: 'p1', hidden: ['c1', 'c2'] },
  })
  assert.deepEqual(await handleSubagentHideRpc(store, 'subagent-hide/unhide', { parentId: 'p1', childId: 'c1' }), {
    ok: true,
    value: { parentId: 'p1', hidden: ['c2'] },
  })
  assert.deepEqual(await handleSubagentHideRpc(store, 'set', { parentId: 'p1', childIds: ['c3'] }), {
    ok: true,
    value: { parentId: 'p1', hidden: ['c3'] },
  })
  // set 缺 childIds 视为清空
  assert.deepEqual(await handleSubagentHideRpc(store, 'set', { parentId: 'p1' }), {
    ok: true,
    value: { parentId: 'p1', hidden: [] },
  })

  // 错误映射：缺 parentId / 非法 childId / 未知端点
  const noParent = await handleSubagentHideRpc(store, 'list', {})
  assert.equal(noParent.ok, false)
  assert.equal(noParent.error.code, 'invalid-request')
  const badChild = await handleSubagentHideRpc(store, 'hide', { parentId: 'p1', childId: 'bad/id' })
  assert.equal(badChild.ok, false)
  assert.equal(badChild.error.code, 'invalid-request')
  const unknown = await handleSubagentHideRpc(store, 'nope', { parentId: 'p1' })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.error.code, 'not-found')
})

test('registerSubagentHideRpc registers channel only when connection.rpc exists', async (t) => {
  const dir = makeStoreDir(t)
  const store = createSubagentHideStore({ stateDir: dir, file: 'subagent-hide.json' })

  // 无 connection 服务：静默跳过
  assert.equal(registerSubagentHideRpc({}, store), null)
  assert.equal(registerSubagentHideRpc({ get: () => undefined }, store), null)
  // enabled=false 也不注册
  assert.equal(registerSubagentHideRpc({ connection: { rpc: { handle() {} } } }, store, { enabled: false }), null)

  // 有 connection.rpc：注册 channel 并转发调用
  const calls = []
  let handler
  const ctx = {
    get(name) {
      if (name !== 'connection') return undefined
      return {
        rpc: {
          handle(channel, fn) {
            calls.push(channel)
            handler = fn
            return async () => {
              calls.push('disposed')
            }
          },
        },
      }
    },
  }
  const reg = registerSubagentHideRpc(ctx, store, { enabled: true })
  assert.ok(reg)
  assert.equal(reg.channel, SUBAGENT_HIDE_CHANNEL)
  assert.deepEqual(calls, [SUBAGENT_HIDE_CHANNEL])
  assert.ok(reg.endpoints.includes('subagent-hide/list'))
  assert.deepEqual(await handler('subagent-hide/hide', { parentId: 'p1', childId: 'c1' }), {
    ok: true,
    value: { parentId: 'p1', hidden: ['c1'] },
  })
  await reg.dispose()
  assert.deepEqual(calls, [SUBAGENT_HIDE_CHANNEL, 'disposed'])

  // rpc.handle 抛错时不让插件加载失败
  const throwing = {
    get: () => ({
      rpc: {
        handle() {
          throw new Error('no webserver')
        },
      },
    }),
    logger: () => ({ warn() {} }),
  }
  assert.equal(registerSubagentHideRpc(throwing, store, { enabled: true }), null)
})

/* ------------------------------ 客户端 __logic（vm） ------------------------------ */

test('client.js __logic: filter/count/hiddenStorageKey match host pure logic', () => {
  const logic = loadClientLogic()
  assert.equal(typeof logic.filterHiddenSubagents, 'function')
  assert.equal(typeof logic.countHiddenSubagents, 'function')
  assert.equal(typeof logic.countHiddenInSet, 'function')
  assert.equal(typeof logic.createHideStore, 'function')
  assert.equal(typeof logic.createLocalHiddenStorage, 'function')
  assert.equal(typeof logic.createRowActions, 'function')
  assert.equal(typeof logic.createSectionActions, 'function')

  const input = items()
  const out = logic.filterHiddenSubagents(input, ['c-done', 'c-run', 'c-fail', 'c-cancel', 'ghost'])
  assert.equal(input.length, 6)
  // vm 内构造的数组与主 realm 数组原型不同，用 JSON 结构比较
  assert.equal(JSON.stringify(Array.from(out, (item) => item.id)), JSON.stringify(['c-run', 'c-start', 'c-pend']))
  assert.equal(logic.countHiddenSubagents(input, ['c-done', 'c-run', 'c-fail']), 2)
  assert.equal(logic.countHiddenInSet(['a', 'b', 'a', '', 3]), 2)
  assert.equal(logic.isRunningStatus('running'), true)
  assert.equal(logic.isRunningStatus('done'), false)
  assert.equal(logic.isValidId('abc-1'), true)
  assert.equal(logic.isValidId('bad/id'), false)
  assert.equal(logic.hiddenStorageKey('p1'), hiddenStorageKey('p1'))
  // 与宿主纯函数结果一致
  assert.equal(
    JSON.stringify(Array.from(out, (item) => item.id)),
    JSON.stringify(filterHiddenSubagents(input, ['c-done', 'c-run', 'c-fail', 'c-cancel', 'ghost']).map((item) => item.id)),
  )
})

test('client.js factory inject 声明了 slots 服务', () => {
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(entry) {
          sandbox.__entry = entry
        },
      },
    },
    console,
  }
  sandbox.globalThis = sandbox
  const code = fs.readFileSync(CLIENT_JS, 'utf8')
  vm.runInNewContext(code, sandbox, { filename: 'client.js', timeout: 2000 })
  const entry = sandbox.__entry
  assert.ok(entry, 'client.js 未调用 window.__ModuleLoader__.load')
  const mod = entry.factory(() => ({}))
  assert.ok(Array.isArray(mod.inject), 'client.js 工厂 inject 必须是数组')
  assert.ok(mod.inject.includes('slots'), 'client.js 工厂 inject 必须包含 slots')
})
test('client.js __logic: hide store falls back to localStorage and prefers RPC', async () => {
  const logic = loadClientLogic()
  const backing = new Map()
  const storage = {
    getItem: (key) => (backing.has(key) ? backing.get(key) : null),
    setItem: (key, value) => backing.set(key, String(value)),
    removeItem: (key) => backing.delete(key),
  }
  const fallback = logic.createLocalHiddenStorage({ localStorage: storage })
  fallback.write('p1', ['c1'])
  assert.equal(JSON.stringify(fallback.read('p1')), JSON.stringify(['c1']))
  assert.equal(JSON.stringify(fallback.read('p2')), JSON.stringify([]))
  fallback.write('p1', [])
  assert.equal(backing.has(hiddenStorageKey('p1')), false)

  // 无 connection：hide/unhide/clear 只写本地
  const offline = logic.createHideStore(undefined, fallback)
  await offline.hide('p2', 'c1')
  assert.equal(offline.snapshot('p2').has('c1'), true)
  assert.equal(JSON.stringify(fallback.read('p2')), JSON.stringify(['c1']))
  await offline.hide('p2', 'bad/id')
  assert.equal(offline.snapshot('p2').has('bad/id'), false)
  await offline.unhide('p2', 'c1')
  assert.equal(offline.snapshot('p2').has('c1'), false)
  await offline.clear('p1')

  // 有 connection：以 RPC 返回值为准并覆盖本地
  const rpcCalls = []
  const connection = {
    rpc: {
      async call(channel, endpoint, payload) {
        rpcCalls.push({ channel, endpoint, payload })
        if (endpoint === 'subagent-hide/list') return { ok: true, value: { parentId: payload.parentId, hidden: ['c9'] } }
        if (endpoint === 'subagent-hide/hide') return { ok: true, value: { parentId: payload.parentId, hidden: [payload.childId] } }
        if (endpoint === 'subagent-hide/unhide') return { ok: true, value: { parentId: payload.parentId, hidden: [] } }
        if (endpoint === 'subagent-hide/set') return { ok: true, value: { parentId: payload.parentId, hidden: [] } }
        return { ok: false, error: { code: 'not-found', message: 'nope' } }
      },
    },
  }
  const online = logic.createHideStore(connection, fallback)
  const list = await online.refresh('p3')
  assert.equal(list.has('c9'), true)
  assert.equal(rpcCalls[0].channel, '/dsh-dev-workflow')
  assert.equal(rpcCalls[0].endpoint, 'subagent-hide/list')
  assert.equal(JSON.stringify(fallback.read('p3')), JSON.stringify(['c9']))
  // 当前本地集合是 ['c9']，隐藏新 id 后并入为 ['c9','c10']（远端返回该集合）
  await online.hide('p3', 'c10')
  assert.equal(rpcCalls.at(-1).endpoint, 'subagent-hide/hide')
  assert.equal(online.snapshot('p3').has('c10'), true)
  assert.equal(online.snapshot('p3').has('c9'), false) // 远端返回 ['c10'] 覆盖本地
  await online.unhide('p3', 'c10')
  assert.equal(rpcCalls.at(-1).endpoint, 'subagent-hide/unhide')
  // 远端返回空集合，本地为空；clear 空集合是 no-op（不发 RPC）
  assert.equal(online.snapshot('p3').size, 0)
  await online.clear('p3')
  assert.equal(online.snapshot('p3').size, 0)
})
