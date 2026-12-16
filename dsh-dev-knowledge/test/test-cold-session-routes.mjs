import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHandler } from '../lib/routes.js'
import { newBase, pathFor, saveBase } from '../lib/store.js'
import { readLayout } from '../lib/state.js'
import { isolateProcess } from './test-support.mjs'

const isolation = isolateProcess('cold-session-routes')
const cwd = isolation.globalRoot
process.env.DSH_DEV_KNOWLEDGE_ROOT = cwd
// 隔离灵枢投影：本机 ~/.dsh/.dsh-memory 里有数据时，readPanelState 会额外挂上只读虚拟库 ls-lingshu，
// 让 bases 数量依赖机器环境。测试只关心工作区里的真实库，指向一个不存在的 state root。
process.env.MDCG_STATE_ROOT = join(cwd, 'no-lingshu-state')
const events = []
let mode = 'valid'
const ctx = {
  sessions: { get: (id) => id === 'live' ? { header: { id, cwd } } : id === 'no-cwd' ? { header: { id } } : undefined },
  get: (service) => service === 'sessionPersistence' ? {
    open: async (id, access) => {
      events.push(['open', id, access])
      throw new Error('knowledge routes must not resolve session persistence to find the global root')
    },
  } : undefined,
}
const handle = createHandler(ctx)
async function call(method, action, payload) {
  const req = { method, url: '/dsh-dev-knowledge/' + action, headers: payload === undefined ? {} : { 'content-type': 'application/json' },
    on(type, listener) { if(type === 'data' && payload !== undefined) listener(Buffer.from(JSON.stringify(payload))); if(type === 'end') listener(); return this } }
  let status, body
  await handle(req, { writeHead(code) { status=code }, setHeader() {}, end(chunk) { body=JSON.parse(String(chunk)) } })
  return { status, ...body }
}
try {
  await saveBase(pathFor(cwd, 'base'), newBase('base', '测试', '根', '正文'))
  // 所有会话（常驻、冷会话、未知、无工作区）都解析到同一个全局知识根，且不需要打开 sessionPersistence。
  for (const session of ['live', 'cold', 'missing', 'no-cwd']) {
    const state = await call('GET', 'state?session=' + session)
    assert.equal(state.ok, true, session + ' reads the global state')
    assert.deepEqual(state.bases, ['base'], session + ' sees the global base')
    const workspaces = await call('GET', 'workspaces?session=' + session)
    assert.equal(workspaces.ok, true)
    assert.equal(workspaces.dataDir, cwd, 'the top-level dataDir is the global knowledge root')
    assert.equal(workspaces.workspaces.length, 1, 'exactly one global workspace entry')
    const entry = workspaces.workspaces[0]
    assert.equal(entry.global, true)
    assert.equal(entry.scope, 'global')
    assert.equal(entry.dataDir, cwd)
    assert.equal(entry.cwd, cwd)
    assert.equal(entry.sessionId, session, 'old sessionId field is preserved for compatibility')
    assert.equal(typeof entry.name, 'string')
    assert.deepEqual(entry.bases.map((base) => base.id), ['base'], 'old bases field is preserved')
    assert.ok('enabled' in entry && 'live' in entry && 'attachmentMode' in entry, 'old fields preserved')
  }
  for (const session of ['no-session', 'none']) {
    const state = await call('GET', 'state?session=' + session)
    assert.equal(state.ok, true)
    assert.deepEqual(state.bases, ['base'])
  }
  const noSessionState = await call('GET', 'state')
  assert.equal(noSessionState.ok, true)
  assert.deepEqual(noSessionState.bases, ['base'], 'missing session parameter reads the same global state')
  assert.equal(events.length, 0, 'none of the reads opened session persistence')

  for (const [session, x, y] of [['cold', 42, 84], ['missing', 43, 85], ['no-cwd', 44, 86]]) {
    const saved = await call('PUT', 'layout', { session, base: 'base', positions: { n1: { x, y } } })
    assert.equal(saved.ok, true, session + ' can write the global layout')
    const layout = await readLayout(cwd)
    assert.equal(layout.base.n1.x, x)
    assert.equal(layout.base.n1.y, y)
  }
  assert.equal((await call('PUT', 'activity', { session: 'missing', limit: 1 })).ok, true)
  assert.equal((await call('PUT', 'layout', { session: 'cold', workspace: '/some/other/place', base: 'base', positions: { n1: { x: 45, y: 87 } } })).ok, true,
    'a workspace field in the payload cannot redirect the write')
  assert.equal((await readLayout(cwd)).base.n1.x, 45, 'the write still lands in the global root')
  assert.equal((await call('PUT', 'layout', { session: 'cold', base: 'missing-base', positions: {} })).ok, false, 'unknown base is still refused')
  assert.equal(events.length, 0, 'writes never open session persistence either')
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  const start = source.indexOf('const post = React.useCallback(') + 'const post = React.useCallback('.length
  const end = source.indexOf(', [sessionId]);', start)
  assert.ok(start > 0 && end > start)
  const states = []
  const fail = async () => ({ok:false,status:400,json:async()=>({ok:false,error:'cannot read workspace'})})
  const post = new Function('fetch','setSaving','sessionId','PREFIX','return ('+source.slice(start,end)+')')(fail, value=>states.push(value), 'cold', '/dsh-dev-knowledge')
  await assert.rejects(post('activity', {}, true), /cannot read workspace/)
  assert.deepEqual(states, [], 'background read errors do not become save failures')
  await assert.rejects(post('layout', {}), /cannot read workspace/)
  assert.equal(states[0], 'saving'); assert.match(states[1].error, /cannot read workspace/)
  console.log('cold-session routes: session-independent global state, single global workspace entry with old fields preserved, writes always land in the global root, no session persistence access, unknown-base refusal and quiet-error status passed')
} finally { await rm(cwd, {recursive:true,force:true}) }
