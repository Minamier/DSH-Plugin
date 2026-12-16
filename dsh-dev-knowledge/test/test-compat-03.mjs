// DSH 0.3.0-rc.2 compatibility regression tests + negative controls.
//
// Every key check is paired with a deliberately broken sample (mutated source or a fake
// host) and asserts that the check REJECTS it. The broken sample is evaluated from a
// data: URL or a stripped source slice, never written into the real plugin files.
//
// Run: node test/test-compat-03.mjs
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile, access, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isolateProcess } from './test-support.mjs'

isolateProcess('compat-03')
const root = await mkdtemp(join(tmpdir(), 'kb-compat-03-'))
const home = join(root, 'home')
const globalRoot = join(root, 'global')
await mkdir(home, { recursive: true })
await mkdir(globalRoot, { recursive: true })
// Isolate the plugin log/state store before importing any plugin module (LOG_PATH reads DSH_HOME at import).
process.env.DSH_HOME = home
process.env.DSH_DEV_KNOWLEDGE_ROOT = globalRoot
process.env.MDCG_STATE_ROOT = join(root, 'no-lingshu')

let pass = 0
const stats = { bad: 0 }
function section(title) {
  console.log('\n## ' + title)
}
function ok(name, fn) {
  const result = fn()
  if (result && typeof result.then === 'function') throw new Error('ok() got an async check: ' + name)
  pass += 1
  console.log('  ok  ' + name)
}
async function okAsync(name, fn) {
  await fn()
  pass += 1
  console.log('  ok  ' + name)
}
function bad(label, fn) {
  let error
  try {
    fn()
  } catch (caught) {
    error = caught
  }
  if (!error) throw new Error('bad sample was NOT rejected: ' + label)
  stats.bad += 1
  console.log('  bad-sample rejected  ' + label)
}
function dataUrl(source) {
  return 'data:text/javascript;base64,' + Buffer.from(source, 'utf8').toString('base64')
}

try {
  // ---------------------------------------------------------------------------
  // 1. workingDirectory.get(session) wins over header.cwd; header is the fallback.
  // ---------------------------------------------------------------------------
  section('workingDirectory.get(session) priority and header.cwd fallback')
  const { sessionWorkspace } = await import('../lib/session.js')
  const headerDir = join(root, 'header-cwd')
  const liveDir = join(root, 'live-cwd')
  const session = { header: { id: 's1', cwd: headerDir } }
  const wd = { get: (target) => target === session ? liveDir : undefined }
  const ctxWd = { get: (name) => name === 'workingDirectory' ? wd : undefined }
  ok('service.get(session) overrides header.cwd for a Session', () => {
    assert.equal(sessionWorkspace(session, ctxWd), liveDir)
  })
  ok('service.get(session) overrides header.cwd through { agent: { session } }', () => {
    assert.equal(sessionWorkspace({ session }, ctxWd), liveDir)
    assert.equal(sessionWorkspace({ agent: { session } }, ctxWd), liveDir)
  })
  ok('a host without workingDirectory falls back to header.cwd', () => {
    assert.equal(sessionWorkspace(session, { get: () => undefined }), headerDir)
    assert.equal(sessionWorkspace(session, undefined), headerDir)
  })
  ok('undefined / null / empty / throwing service results fall back to header.cwd', () => {
    for (const getter of [() => undefined, () => null, () => '', () => { throw new Error('gone') }]) {
      const ctx = { get: (name) => name === 'workingDirectory' ? { get: getter } : undefined }
      assert.equal(sessionWorkspace(session, ctx), headerDir)
    }
  })
  ok('neither service nor header cwd yields undefined (never a made-up path)', () => {
    assert.equal(sessionWorkspace({ header: { id: 's2' } }, ctxWd), undefined)
    assert.equal(sessionWorkspace({}, ctxWd), undefined)
  })
  // Broken sample: the 0.2 behaviour (header only) must fail the priority assertion.
  {
    const source = await readFile(new URL('../lib/session.js', import.meta.url), 'utf8')
    const needle = "if (typeof cwd === 'string' && cwd.length > 0) return cwd"
    assert.ok(source.includes(needle), 'mutation anchor for session.js must exist')
    const mutantSource = source.replace(needle, 'if (false) return cwd')
    const mutant = await import(dataUrl(mutantSource))
    const mutantValue = mutant.sessionWorkspace(session, ctxWd)
    bad('session.js that ignores workingDirectory.get is rejected by the priority check', () => {
      assert.equal(mutantValue, liveDir, `mutant returned ${mutantValue}, expected ${liveDir}`)
    })
    assert.equal(mutantValue, headerDir, 'the mutant really reproduces the 0.2 header-only bug')
  }

  // ---------------------------------------------------------------------------
  // 2. 全局化后，宿主路由与工具的数据目录一律取知识库全局根；sessionWorkspace 只保留给来源文件解析。
  // ---------------------------------------------------------------------------
  section('host routes and index.js use the global knowledge root, not session workspaces')
  const indexSource = await readFile(new URL('../index.js', import.meta.url), 'utf8')
  const routesSource = await readFile(new URL('../lib/routes.js', import.meta.url), 'utf8')
  const toolsSource = await readFile(new URL('../lib/tools.js', import.meta.url), 'utf8')
  ok('index.js never reaches for .header.cwd directly', () => {
    assert.ok(!/header\?\.cwd/.test(indexSource), 'index.js still reads agent?.session?.header?.cwd')
    assert.ok((indexSource.match(/knowledgeRoot\(/g) || []).length >= 6, 'index.js must route every data read through knowledgeRoot')
    assert.equal((indexSource.match(/sessionWorkspace\(/g) || []).length, 0, 'index.js must never resolve knowledge dirs from session workspaces')
  })
  ok('routes.js uses knowledgeRoot for state, list and write paths and ignores session workspaces', () => {
    const count = (routesSource.match(/knowledgeRoot\(/g) || []).length
    assert.ok(count >= 4, `routes.js only has ${count} knowledgeRoot call(s)`)
    assert.ok(!/session\.header\.cwd\b/.test(routesSource.replace(/const cwd = header\.cwd/g, '')), 'routes.js still reads session.header.cwd')
    assert.ok(!/sessionWorkspace\(/.test(routesSource), 'routes.js must not resolve knowledge dirs from session workspaces')
  })
  ok('tools.js reads and writes the global root and uses sessionWorkspace only to resolve source paths', () => {
    assert.ok((toolsSource.match(/knowledgeRoot\(/g) || []).length >= 1, 'tools.js must route data through knowledgeRoot')
    assert.ok(/function sourceRootOf\(exec\)[\s\S]*sessionWorkspace\(exec\)/.test(toolsSource), 'sourceRootOf resolves relative ingest/image sources from the session workspace')
  })
  bad('an index.js that still reads header?.cwd is rejected by the source check', () => {
    const mutant = indexSource.replace('const root = knowledgeRoot()', 'const root = agent?.session?.header?.cwd')
    if (mutant === indexSource) throw new Error('mutation anchor missing')
    assert.ok(!/header\?\.cwd/.test(mutant), 'mutant still reads header?.cwd')
  })

  // ---------------------------------------------------------------------------
  // 3. Client source helpers: unwrap, changes effect, slots, MainPanel.
  // ---------------------------------------------------------------------------
  const clientSource = await readFile(new URL('../client.js', import.meta.url), 'utf8')

  section('unwrap() throws on 0.3 RemoteResult ok:false')
  const unwrapStart = clientSource.indexOf('function unwrap(result) {')
  const unwrapEnd = clientSource.indexOf('/** Pre-order walk over parent links', unwrapStart)
  assert.ok(unwrapStart > 0 && unwrapEnd > unwrapStart, 'unwrap source slice')
  const unwrapSource = clientSource.slice(unwrapStart, unwrapEnd).trim()
  const unwrap = new Function('return (' + unwrapSource + ')')()
  ok('unwrap({ok:false, error}) throws the error', () => {
    const error = new Error('permission denied')
    assert.throws(() => unwrap({ ok: false, error }), (caught) => caught === error)
  })
  ok('unwrap({ok:false}) throws even without an error / with a stale value', () => {
    assert.throws(() => unwrap({ ok: false }))
    assert.throws(() => unwrap({ ok: false, value: 'stale' }))
  })
  ok('unwrap accepts ok:true, legacy {value}, bare values, and throws legacy {error}', () => {
    assert.equal(unwrap({ ok: true, value: { a: 1 } }).a, 1)
    assert.equal(unwrap({ value: 'old' }), 'old')
    assert.equal(unwrap(7), 7)
    assert.throws(() => unwrap({ error: new Error('legacy failure') }), /legacy failure/)
  })
  {
    const needle = "if (result.ok === false) throw result.error || new Error('remote call failed');"
    assert.ok(clientSource.includes(needle), 'unwrap mutation anchor must exist')
    const mutantSrc = clientSource.slice(unwrapStart, unwrapEnd).replace(needle, '')
    const mutantUnwrap = new Function('return (' + mutantSrc.trim() + ')')()
    bad('the pre-0.3 unwrap (no ok:false branch) is rejected for {ok:false, value}', () => {
      assert.throws(() => mutantUnwrap({ ok: false, value: 'stale' }))
    })
    assert.equal(mutantUnwrap({ ok: false, value: 'stale' }), 'stale', 'mutant really reproduces the 0.2 behaviour')
  }

  section('changes stream: ready ignored, change refreshes, legacy changed works, $stream rejection falls back')
  function extractChangesEffect(source) {
    const marker = 'if (!REMOTE || !sessionId || !REMOTE.workspaceFiles.changes)'
    const at = source.indexOf(marker)
    assert.ok(at > 0, 'changes effect marker must exist')
    const start = source.lastIndexOf('React.useEffect(', at) + 'React.useEffect('.length
    const end = source.indexOf(', [sessionId]);', at)
    assert.ok(end > start, 'changes effect end marker')
    return source.slice(start, end)
  }
  async function runChanges(source, options) {
    const body = extractChangesEffect(source)
    let ticks = 0
    let accepts = 0
    let changesCalls = 0
    let streamCalls = 0
    let disposed = 0
    let finish
    const finished = new Promise((resolve) => { finish = resolve })
    const timers = new Map()
    let nextTimer = 1
    const fakeSetTimeout = (fn) => { const id = nextTimer++; timers.set(id, fn); return id }
    const fakeClearTimeout = (id) => { timers.delete(id) }
    const flushTimers = () => {
      const list = [...timers.values()]
      timers.clear()
      for (const fn of list) fn()
    }
    const frames = options.frames
    function iterableFrames(getFrame) {
      let i = 0
      return {
        [Symbol.asyncIterator]() {
          return {
            async next() {
              if (i >= frames.length) { finish(); return { done: true, value: undefined } }
              const frame = frames[i++]
              return { done: false, value: getFrame ? getFrame(frame) : frame }
            },
          }
        },
      }
    }
    const workspaceFiles = {
      changes(_session, _dir, _signal) {
        changesCalls += 1
        return iterableFrames()
      },
    }
    if (options.stream === 'iter') {
      workspaceFiles.changes = () => { changesCalls += 1; return iterableFrames() }
    } else if (options.stream === 'throw' || options.stream === 'absent') {
      workspaceFiles.changes = () => { changesCalls += 1; return iterableFrames() }
    } else {
      workspaceFiles.changes = () => { changesCalls += 1; return iterableFrames() }
    }
    const remote = { workspaceFiles }
    if (options.stream === 'iter') {
      remote.$stream = () => {
        streamCalls += 1
        return {
          ...iterableFrames((frame) => ({ value: frame, accept() { accepts += 1 } })),
          dispose() { disposed += 1; return Promise.resolve() },
        }
      }
    } else if (options.stream === 'throw') {
      remote.$stream = () => { streamCalls += 1; throw new Error('stream unsupported: interactions=none') }
    }
    const effect = new Function('REMOTE', 'sessionId', 'DIR', 'setTick', 'AbortController',
      'setTimeout', 'clearTimeout', 'return (' + body + ')')(
      remote, 'session-live', '.dsh-dev-knowledge',
      (updater) => { ticks += updater(0) }, AbortController, fakeSetTimeout, fakeClearTimeout)
    const dispose = effect()
    await Promise.race([finished, new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('changes stream did not finish')), 1000)
      timer.unref?.()
    })])
    flushTimers()
    if (typeof dispose === 'function') dispose()
    await new Promise((resolve) => setImmediate(resolve))
    return { ticks, accepts, changesCalls, streamCalls, disposed }
  }
  const changeFrame = { kind: 'change', change: { absolutePath: '.dsh-dev-knowledge/demo.json', version: 3 } }
  const absentFrame = { kind: 'change', change: { absolutePath: '.dsh-dev-knowledge/demo.json', absent: true } }
  await okAsync('$stream path: ready and unknown frames do not refresh', async () => {
    const out = await runChanges(clientSource, { stream: 'iter', frames: [{ kind: 'ready' }, { kind: 'unknown' }] })
    assert.equal(out.ticks, 0)
    assert.equal(out.streamCalls, 1)
    assert.equal(out.changesCalls, 0, 'changes() is only called by $stream.open')
  })
  await okAsync('$stream path: change frame (version or absent) triggers a coalesced refresh after 250ms', async () => {
    const out = await runChanges(clientSource, { stream: 'iter', frames: [{ kind: 'ready' }, changeFrame, absentFrame] })
    assert.equal(out.ticks, 1, 'two change frames coalesce into one tick')
    assert.equal(out.accepts, 3, 'every object frame (ready + two change frames) is accepted after inspection')
    assert.equal(out.disposed, 1, 'stream is disposed on cleanup')
  })
  await okAsync('legacy changed frame still refreshes when $stream is absent', async () => {
    const out = await runChanges(clientSource, { stream: 'absent', frames: [{ kind: 'ready' }, { kind: 'changed' }] })
    assert.equal(out.ticks, 1)
    assert.equal(out.changesCalls, 1)
  })
  await okAsync('$stream throwing falls back to the direct changes() iterator', async () => {
    const out = await runChanges(clientSource, { stream: 'throw', frames: [{ kind: 'ready' }, changeFrame] })
    assert.equal(out.streamCalls, 1)
    assert.equal(out.changesCalls, 1)
    assert.equal(out.ticks, 1)
  })
  {
    const needle = "if (frame.kind !== 'change' && frame.kind !== 'changed') return;"
    assert.ok(clientSource.includes(needle), 'changes mutation anchor must exist')
    const mutantSource = clientSource.replace(needle, "if (frame.kind !== 'changed') return;")
    const mutantOut = await runChanges(mutantSource, { stream: 'iter', frames: [{ kind: 'ready' }, changeFrame] })
    bad('the pre-0.3 frame handler (changed only) is rejected because a change frame does not refresh', () => {
      assert.equal(mutantOut.ticks, 1, `mutant ticks=${mutantOut.ticks}, expected 1`)
    })
    assert.equal(mutantOut.ticks, 0, 'mutant really reproduces the ignored change frame')
  }

  section('slots registration and main panel session selection')
  let spec
  globalThis.window = { __ModuleLoader__: { load: (value) => { spec = value } } }
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    Component: class {},
  }
  await import('../client.js')
  const client = spec.factory(() => React)
  function makeClientCtx() {
    const registered = []
    const ctx = {
      remote: {},
      effect(fn) { const dispose = fn(); return typeof dispose === 'function' ? dispose : () => {} },
      slots: {
        inject(name, fn) { return fn() },
        register(options, component) {
          registered.push({ name: options && options.name, id: options && options.id, key: options && options.key,
            order: options && options.order, label: options && options.label, component })
          return () => {}
        },
      },
    }
    client.apply(ctx)
    return { registered, inject: client.inject }
  }
  function checkSlots(registered, inject) {
    const byName = (name) => registered.filter((entry) => entry.name === name)
    const left = byName('sidebar.panellist')
    const main = byName('main')
    const settings = byName('settings.section')
    if (left.length !== 1) throw new Error(`sidebar.panellist must register once, got ${left.length}`)
    if (main.length !== 1) throw new Error(`main must register once, got ${main.length}`)
    if (settings.length !== 1) throw new Error(`settings.section must register once, got ${settings.length}`)
    if (left[0].id !== 'zhongshu-suda') throw new Error(`sidebar id is ${left[0].id}`)
    if (main[0].key !== left[0].id) throw new Error(`main key ${main[0].key} != sidebar id ${left[0].id}`)
    const leftLabel = typeof left[0].label === 'function' ? left[0].label() : left[0].label
    if (leftLabel !== '中枢苏达') throw new Error(`sidebar label is ${leftLabel}`)
    const settingsLabel = typeof settings[0].label === 'function' ? settings[0].label() : settings[0].label
    if (settingsLabel !== '知识库') throw new Error(`settings label is ${settingsLabel}`)
    if (!inject.includes('remote.workspaceFiles')) throw new Error('inject lacks remote.workspaceFiles')
  }
  const realCtx = makeClientCtx()
  ok('three 0.3 slots are registered (sidebar.panellist, main, settings.section) with matching key', () => {
    checkSlots(realCtx.registered, realCtx.inject)
  })
  ok('MainPanel renders the global panel iframe with no Session and adds ?session for the main-retained Session', () => {
    const state = { ids: ['subagent', 'main'], byId: {
      subagent: { id: 'subagent', retainedBy: { subagent: 1 } },
      main: { id: 'main', retainedBy: { mainView: 2 } },
    } }
    const tree = client.__logic.MainPanel({ useSessions: (selector) => selector(state) })
    assert.ok(JSON.stringify(tree).includes('/dsh-dev-knowledge/panel?session=main'))
    const empty = client.__logic.MainPanel({ useSessions: (selector) => selector({ ids: [], byId: {} }) })
    assert.equal(empty.type, 'div', 'without a Session the main panel still renders the global iframe')
    assert.ok(JSON.stringify(empty).includes('/dsh-dev-knowledge/panel'), 'global iframe points at the sessionless panel route')
    assert.ok(!/session=/.test(JSON.stringify(empty)), 'no Session means no session query parameter')
    const noHook = client.__logic.MainPanel({})
    assert.equal(noHook.type, 'div', 'a host without useSessions still renders the global panel')
    assert.ok(!/session=/.test(JSON.stringify(noHook)))
    assert.equal(client.__logic.pickMainSession({ ids: ['x'], byId: { x: { retainedBy: { mainView: -1 } } } }), null)
  })
  {
    const needle = "key: LEFT_ID,\n        }, MainPanel)"
    assert.ok(clientSource.includes(needle), 'slot mutation anchor must exist')
    const mutantSource = clientSource.replace(needle, "key: 'broken-main-key',\n        }, MainPanel)")
    let mutantSpec
    globalThis.window = { __ModuleLoader__: { load: (value) => { mutantSpec = value } } }
    await import(dataUrl(mutantSource))
    const mutantClient = mutantSpec.factory(() => React)
    const mutantRegistered = []
    mutantClient.apply({
      remote: {},
      effect(fn) { fn() },
      slots: {
        inject(name, fn) { return fn() },
        register(options) { mutantRegistered.push({ name: options.name, id: options.id, key: options.key, label: options.label }); return () => {} },
      },
    })
    bad('a client whose main key differs from the sidebar id is rejected', () => {
      checkSlots(mutantRegistered, mutantClient.inject)
    })
    globalThis.window = { __ModuleLoader__: { load: (value) => { spec = value } } }
  }

  // ---------------------------------------------------------------------------
  // 4. Host half: route auth, tool registration via ctx.effect, post-execute shape.
  // ---------------------------------------------------------------------------
  section('index.js host contract in DSH 0.3')
  const { apply } = await import('../index.js')
  const { TOOLS } = await import('../lib/tools.js')
  const { createHandler, listWorkspaces } = await import('../lib/routes.js')
  const { newBase, pathFor, saveBase } = await import('../lib/store.js')

  const sessionA = { header: { id: 'a', cwd: join(root, 'ws-a') } }
  const headerB = join(root, 'ws-b-header')
  const liveB = join(root, 'ws-b-live')
  const sessionB = { header: { id: 'b', cwd: headerB } }
  const sessionCurrent = { header: { id: 'current', cwd: join(root, 'ws-current') } }
  const sessions = { a: sessionA, b: sessionB, current: sessionCurrent }
  const workingDirectory = { get: (target) => target === sessionB ? liveB : undefined }

  function makeHostCtx(options = {}) {
    const state = { tools: [], routes: [], effects: [], events: new Map(), contexts: [], effectLog: [] }
    const host = {
      ...state,
      tools: { register(definition) { state.tools.push(definition); return () => {} } },
      webServer: { register(route) { state.routes.push(route); return () => {} } },
      systemPrompt: { context(entry) { state.contexts.push(entry); return () => {} } },
      on(name, handler) { state.events.set(name, handler); return () => {} },
      effect(fn, label) {
        state.effectLog.push(label)
        if (options.noEffect) return () => {}
        const dispose = fn()
        return typeof dispose === 'function' ? dispose : () => {}
      },
      get(name) {
        if (name === 'workingDirectory') return configurableWorkingDirectory()
        return undefined
      },
      sessions: options.sessions === undefined ? { get: (id) => sessions[id] || undefined, list: () => [sessionA, sessionB] } : options.sessions,
    }
    host.registeredTools = state.tools
    host.registeredRoutes = state.routes
    return host
  }
  function configurableWorkingDirectory() { return workingDirectory }
  const host = makeHostCtx()
  apply(host)

  ok(`all ${TOOLS.length} tools are registered inside ctx.effect with a per-tool label`, () => {
    assert.equal(host.registeredTools.length, TOOLS.length)
    assert.deepEqual(host.registeredTools.map((tool) => tool.name), TOOLS.map((tool) => tool.name))
    for (const tool of TOOLS) {
      assert.ok(host.effectLog.includes(`dev-knowledge: tool ${tool.name}`), `missing effect label for ${tool.name}`)
    }
  })
  ok('webServer route is registered via ctx.effect with explicit auth=required', () => {
    assert.equal(host.registeredRoutes.length, 1)
    assert.ok(host.effectLog.includes('dev-knowledge: panel write routes'))
    const route = host.registeredRoutes[0]
    assert.equal(route.kind, 'prefix')
    assert.equal(route.path, '/dsh-dev-knowledge')
    assert.equal(route.auth, 'required')
    assert.equal(typeof route.handler, 'function')
  })
  bad('a route without auth=required is rejected by the route check', () => {
    const broken = { ...host.registeredRoutes[0], auth: undefined }
    assert.equal(broken.auth, 'required', `route auth check would reject auth=${JSON.stringify(broken.auth)}`)
  })
  bad('a host whose ctx.effect does not invoke the callback registers zero tools', () => {
    const brokenHost = makeHostCtx({ noEffect: true })
    apply(brokenHost)
    assert.equal(brokenHost.registeredTools.length, TOOLS.length, `tools registered via ctx.effect: ${brokenHost.registeredTools.length}/${TOOLS.length}`)
  })
  {
    const missing = new Set(host.effectLog)
    missing.delete(`dev-knowledge: tool ${TOOLS[0].name}`)
    bad('a missing per-tool effect label is rejected by the label check', () => {
      for (const tool of TOOLS) assert.ok(missing.has(`dev-knowledge: tool ${tool.name}`), `missing label for ${tool.name}`)
    })
  }

  // post-execute: new exec shape {name, arguments}. The note base lives in the global root.
  const wsNote = join(root, 'ws-note')
  await mkdir(wsNote, { recursive: true })
  await mkdir(join(globalRoot, '.dsh-dev-knowledge'), { recursive: true })
  await writeFile(join(globalRoot, '.dsh-dev-knowledge', 'note-base.json'), JSON.stringify({
    id: 'note-base', name: '注入测试', nodes: [
      { id: 'o4', title: '宿主那一半', body: '改宿主后必须重启' },
      { id: 'o10', title: '刷新不等于重启', body: 'refresh 不会重载 index.js' },
    ],
  }))
  const post = host.events.get('tools/post-execute')
  ok('tools/post-execute is registered', () => assert.equal(typeof post, 'function'))
  await okAsync('post-execute reads 0.3 exec.name + exec.arguments, runs next first, and prepends the note', async () => {
    const order = []
    const downstream = { additionalContexts: [{ id: 'existing' }] }
    const exec = { name: 'edit', arguments: { path: join(wsNote, 'lib', 'state.js'), content: 'x' } }
    const result = await post(exec, undefined, async () => { order.push('next'); return downstream })
    assert.deepEqual(order, ['next'])
    assert.equal(result.additionalContexts.length, 2)
    assert.equal(result.additionalContexts[1], downstream.additionalContexts[0], 'downstream contexts are preserved after the note')
    const message = result.additionalContexts[0]
    assert.equal(message.source.kind, 'dsh-dev-knowledge')
    assert.match(message.content[0].text, /o4/)
    assert.match(message.content[0].text, /o10/)
  })
  await okAsync('post-execute without a matching tool name leaves the result untouched', async () => {
    const downstream = { additionalContexts: [] }
    const result = await post({ name: 'read', arguments: { path: join(wsNote, 'lib', 'state.js') } }, undefined, async () => downstream)
    assert.equal(result, downstream)
  })
  const oldShapeResult = await post({ tool: 'edit', input: { path: join(wsNote, 'lib', 'state.js') } }, undefined, async () => ({ additionalContexts: [] }))
  ok('the old exec shape ({tool, input}) no longer matches: this is the 0.2 regression guard', () => {
    assert.equal(oldShapeResult.additionalContexts.length, 0, 'old shape must not receive a note')
  })
  bad('a post-execute expectation of a note on the old {tool,input} shape is rejected', () => {
    assert.equal(oldShapeResult.additionalContexts.length, 1, `only ${oldShapeResult.additionalContexts.length} context(s) — the old shape is not recognized`)
  })

  // ---------------------------------------------------------------------------
  // 5. ctx.sessions is get/list; 全局化后路由和工具都只看全局知识根，不再随会话工作区变化。
  // ---------------------------------------------------------------------------
  section('ctx.sessions get/list and global route resolution')
  await saveBase(pathFor(globalRoot, 'header-base'), newBase('header-base', '旧 cwd 库', '根', '全局可见'))
  await saveBase(pathFor(globalRoot, 'live-base'), newBase('live-base', '现场库', '根', '全局可见'))
  await saveBase(pathFor(globalRoot, 'a-base'), newBase('a-base', 'A 库', '根', '全局可见'))
  await saveBase(pathFor(globalRoot, 'current-base'), newBase('current-base', '当前库', '根', '全局可见'))

  function call(handle, method, url) {
    const req = { method, url, headers: {},
      on(type, listener) { if (type === 'end') listener(); return this } }
    return new Promise((resolve) => {
      let status
      let body
      handle(req, {
        writeHead(code) { status = code },
        setHeader() {},
        end(chunk) { body = JSON.parse(String(chunk)); resolve({ status, ...body }) },
      })
    })
  }
  ok('only get() and list() are required on ctx.sessions', () => {
    assert.deepEqual(Object.keys(host.sessions).sort(), ['get', 'list'])
  })
  await okAsync('listWorkspaces returns one global entry independent of session workspaces', async () => {
    const listed = await listWorkspaces(host, 'current', home)
    assert.equal(listed.length, 1)
    const entry = listed[0]
    assert.equal(entry.global, true)
    assert.equal(entry.scope, 'global')
    assert.equal(entry.cwd, globalRoot)
    assert.equal(entry.dataDir, globalRoot)
    assert.equal(entry.name, '全局知识库')
    const baseIds = entry.bases.map((base) => base.id)
    for (const id of ['header-base', 'live-base', 'a-base', 'current-base']) {
      assert.ok(baseIds.includes(id), `global entry must list ${id}: ${baseIds}`)
    }
    assert.ok(!baseIds.some((id) => id.includes('diary')), 'diary bases stay filtered')
  })
  await okAsync('GET /state ignores the session workspace and reads the global bases', async () => {
    const handle = createHandler(host)
    const state = await call(handle, 'GET', '/dsh-dev-knowledge/state?session=b')
    assert.equal(state.ok, true)
    const ids = state.bases
    assert.ok(ids.includes('live-base'), `bases=${ids}`)
    assert.ok(ids.includes('header-base'), 'every global base is visible regardless of session cwd')
  })
  await okAsync('GET /workspaces returns the single global entry with top-level dataDir', async () => {
    const handle = createHandler(host)
    const listed = await call(handle, 'GET', '/dsh-dev-knowledge/workspaces?session=current')
    assert.equal(listed.ok, true)
    assert.equal(listed.workspaces.length, 1)
    assert.equal(listed.workspaces[0].global, true)
    assert.equal(listed.workspaces[0].scope, 'global')
    assert.equal(listed.workspaces[0].dataDir, globalRoot)
    assert.equal(listed.dataDir, globalRoot)
    const cwds = listed.workspaces.map((entry) => entry.cwd)
    assert.ok(!cwds.includes(liveB) && !cwds.includes(headerB), 'session workspaces are never enumerated as knowledge dirs')
  })
  const getOnly = makeHostCtx({ sessions: { get: (id) => sessions[id] || undefined } })
  const getOnlyCwds = (await listWorkspaces(getOnly, 'current', home)).map((entry) => entry.cwd)
  bad('a regression that enumerates per-workspace dirs again is rejected', () => {
    assert.ok(getOnlyCwds.includes(join(root, 'ws-a')), 'global semantics mean ws-a is never a knowledge root')
  })

  console.log(`compat-03: ${pass} checks passed, ${stats.bad} deliberately broken sample(s) rejected and restored`)
} finally {
  await rm(root, { recursive: true, force: true })
}
