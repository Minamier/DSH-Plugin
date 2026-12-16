// index.test.mjs — index.js 宿主路由测试（node:test + node:assert/strict，ESM）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { name, inject, PREFIX, createHandler, registerRoutes, apply } from '../index.js'

const ENTRY = { input: 2.0, cacheRead: 0.04, cacheWrite: 2.0, output: 8.0 }

function withTempFile(content) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-cost-tips-host-test-'))
  const file = join(dir, 'prices.json')
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content), 'utf8')
  return { file, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({
        base: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(done)),
      })
    })
  })
}

async function request(base, method, path, body) {
  const response = await fetch(base + path, { method, body })
  const text = await response.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* non-JSON */ }
  return { status: response.status, headers: response.headers, json, text }
}

test('模块导出与常量', () => {
  assert.equal(name, 'dsh-cost-tips')
  assert.deepEqual(inject, ['webServer'])
  assert.equal(PREFIX, '/dsh-cost-tips')
})

test('registerRoutes: 在假 ctx 注册 prefix /dsh-cost-tips 且 auth anonymous', () => {
  const routes = []
  const effects = []
  const logger = { info() {}, warn() {} }
  const ctx = {
    webServer: { register: (route) => { routes.push(route); return () => {} } },
    effect: (fn, label) => { effects.push(label); return fn() },
    logger,
  }
  const dispose = registerRoutes(ctx, { pricesFile: '/nonexistent/prices.json' })
  assert.equal(routes.length, 1, '应注册 1 条路由')
  const route = routes[0]
  assert.equal(route.kind, 'prefix')
  assert.equal(route.path, '/dsh-cost-tips')
  assert.equal(route.auth, 'anonymous')
  assert.equal(typeof route.handler, 'function')
  assert.equal(effects.length, 1)
  assert.equal(typeof dispose, 'function')
  // dispose 可调用不抛错
  assert.doesNotThrow(() => dispose())
})

test('registerRoutes: ctx.webServer 缺失时安全跳过不抛错', () => {
  const logger = { info() {}, warn() {} }
  assert.doesNotThrow(() => registerRoutes({ logger }))
  assert.doesNotThrow(() => registerRoutes(null))
  assert.doesNotThrow(() => registerRoutes(undefined))
})

test('createHandler: GET /dsh-cost-tips/prices → 200；404/405/500 分支', async () => {
  const tmp = withTempFile({ currency: 'CNY', prices: { 'p/m': ENTRY, 'bad/key': { input: 1 } } })
  const missing = join(tmpdir(), 'dsh-cost-tips-missing-' + Date.now() + '.json')
  const handler = createHandler({ pricesFile: tmp.file })
  const server = await startServer(handler)
  try {
    // 200 + JSON 结构
    const ok = await request(server.base, 'GET', '/dsh-cost-tips/prices')
    assert.equal(ok.status, 200)
    assert.equal(ok.json.ok, true)
    assert.equal(ok.json.currency, 'CNY')
    assert.equal(ok.json.prices['p/m'].input, 2)
    assert.deepEqual(ok.json.invalidKeys, ['bad/key'])
    assert.match(ok.headers.get('content-type'), /application\/json/)
    // 404 其他路径
    const notFound = await request(server.base, 'GET', '/dsh-cost-tips/other')
    assert.equal(notFound.status, 404)
    assert.equal(notFound.json.ok, false)
    const outside = await request(server.base, 'GET', '/other')
    assert.equal(outside.status, 404)
    // 405 POST（即使路径是 prices）
    const post = await request(server.base, 'POST', '/dsh-cost-tips/prices', '{}')
    assert.equal(post.status, 405)
    assert.equal(post.json.ok, false)
    // HEAD 不走 405：非 GET/HEAD 才 405
    const del = await request(server.base, 'DELETE', '/dsh-cost-tips/prices')
    assert.equal(del.status, 405)
  } finally {
    await server.close()
    tmp.cleanup()
  }

  // 读取失败 500：指向不存在的文件
  const badHandler = createHandler({ pricesFile: missing })
  const badServer = await startServer(badHandler)
  try {
    const err = await request(badServer.base, 'GET', '/dsh-cost-tips/prices')
    assert.equal(err.status, 500)
    assert.equal(err.json.ok, false)
    assert.ok(typeof err.json.error === 'string' && err.json.error.length > 0)
  } finally {
    await badServer.close()
  }
})

test('bad sample: 价格文件 JSON 损坏时路由返回 500 并给出错误信息', async () => {
  const tmp = withTempFile('{ broken json')
  const handler = createHandler({ pricesFile: tmp.file })
  const server = await startServer(handler)
  try {
    const err = await request(server.base, 'GET', '/dsh-cost-tips/prices')
    assert.equal(err.status, 500)
    assert.equal(err.json.ok, false)
    assert.match(err.json.error, /不是合法 JSON/)
  } finally {
    await server.close()
    tmp.cleanup()
  }
})

test('apply: ctx.webServer 缺失时不抛错', () => {
  assert.doesNotThrow(() => apply({ logger: { info() {}, warn() {} } }))
})
