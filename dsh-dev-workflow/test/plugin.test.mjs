import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply, inject, name } from '../index.js'
import { makeWorld, makeTmp } from './helpers.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function assertValidSchema(node, pathName) {
  if (!node || typeof node !== 'object') return
  if (node.required !== undefined) {
    assert.ok(Array.isArray(node.required), `${pathName}.required 必须是数组`)
    for (const key of node.required) assert.equal(typeof key, 'string', `${pathName}.required 项必须是字符串`)
  }
  if (node.properties !== undefined) {
    assert.equal(node.type, 'object', `${pathName} 有 properties 时必须声明 type: object`)
    assert.ok(node.properties && typeof node.properties === 'object' && !Array.isArray(node.properties), `${pathName}.properties 必须是对象`)
    if (Array.isArray(node.required)) {
      for (const key of node.required) {
        assert.ok(Object.prototype.hasOwnProperty.call(node.properties, key), `${pathName}.required 字段 ${key} 必须存在于 properties`)
      }
    }
    for (const [key, value] of Object.entries(node.properties)) {
      assert.equal(typeof value, 'object', `${pathName}.properties.${key} 必须是 schema 对象`)
      assert.notEqual(typeof value.required, 'boolean', `${pathName}.properties.${key}.required 不能是布尔值`)
      assertValidSchema(value, `${pathName}.properties.${key}`)
    }
  }
  if (node.items !== undefined) {
    assert.equal(typeof node.items, 'object', `${pathName}.items 必须是 schema 对象`)
    assertValidSchema(node.items, `${pathName}.items`)
  }
  if (node.type === 'object') {
    assert.ok(node.properties && typeof node.properties === 'object', `${pathName} 是 object schema 但缺少 properties`)
    for (const [key, value] of Object.entries(node.properties || {})) {
      assert.equal(typeof value.description, 'string', `${pathName}.properties.${key}.description 必须是字符串`)
    }
  }
  if (node.description !== undefined) {
    assert.equal(typeof node.description, 'string', `${pathName}.description 必须是字符串`)
  }
}

test('plugin registers tools, guard, prompt section and turn-stopping listener', (t) => {
  const world = makeWorld(t)
  apply(world.ctx, {})
  assert.equal(name, 'dsh-dev-workflow')
  // compaction 只挂在 agent preset 平面，host 平面没有该 provider；声明 inject 会让插件永久 pending
  assert.deepEqual(inject, ['tools', 'systemPrompt', 'subagents', 'agentTeams'])
  assert.deepEqual(world.tools.map((tool) => tool.name), ['dev_plan', 'dev_update', 'dev_status'])
  for (const tool of world.tools) {
    assert.equal(typeof tool.description, 'string')
    assert.equal(typeof tool.execute, 'function')
    assert.equal(typeof tool.isConcurrencySafe, 'function')
    assert.equal(tool.isConcurrencySafe(), false)
    assert.ok(tool.output && tool.output.schema)
    assert.equal(tool.parameters?.type, 'object', `${tool.name}.parameters 必须是 object schema`)
    assert.ok(tool.parameters?.properties && typeof tool.parameters.properties === 'object', `${tool.name}.parameters 缺少 properties`)
    assert.notEqual(typeof tool.parameters?.description, 'object', `${tool.name}.parameters.description 被写成对象`)
    assertValidSchema(tool.parameters, `${tool.name}.parameters`)
  }
  const devPlan = world.tools.find((tool) => tool.name === 'dev_plan')
  const devUpdate = world.tools.find((tool) => tool.name === 'dev_update')
  const devStatus = world.tools.find((tool) => tool.name === 'dev_status')
  assert.deepEqual(devPlan.parameters.required, ['goal', 'items'])
  assert.equal(devPlan.parameters.additionalProperties, false)
  assert.equal(devPlan.parameters.properties.items.type, 'array')
  assert.equal(devPlan.parameters.properties.items.items.type, 'object')
  assert.equal(typeof devPlan.parameters.properties.items.items.properties, 'object')
  assert.deepEqual(devPlan.parameters.properties.items.items.required, ['id', 'title', 'writeScopes'])
  assert.ok(devUpdate.parameters.properties.newItems.items.properties)
  assert.equal(devStatus.parameters.type, 'object')
  assert.deepEqual(world.tools.find((tool) => tool.name === 'dev_status').parameters.properties, {})
  assert.match(devPlan.description, /独立评估子agent/)
  assert.match(devPlan.description, /空转/)
  assert.match(devUpdate.description, /空转/)
  assert.match(devStatus.description, /评估/)
  assert.match(devStatus.description, /空转/)
  assert.match(devStatus.description, /指标/)
  assert.equal(world.guards.length, 1)
  assert.equal(world.sections.length, 1)
  assert.match(world.sections[0].text, /dev_plan/)
  assert.match(world.sections[0].text, /不得在 C 盘/)
  assert.match(world.sections[0].text, /独立评估/)
  assert.match(world.sections[0].text, /空转/)
  assert.deepEqual(world.listeners.map((listener) => listener.event), [
    'agent/turn-stopping',
    'subagent/start',
    'subagent/end',
    'subagent/start',
    'subagent/end',
    'session/event',
  ])
})

test('plugin apply wires subagent-hide store (non-C-drive stateDir) and skips RPC without connection', (t) => {
  const world = makeWorld(t)
  const stateDir = makeTmp(t, 'dsh-dev-workflow-hide-state-')
  assert.ok(!/^C:/i.test(stateDir))
  apply(world.ctx, { stateDir, subagentHide: { enabled: true, stateDir, file: 'subagent-hide.json' } })
  // 无 connection 服务：不注册 RPC channel、不抛错、不新增监听器
  assert.equal(world.listeners.length, 6)
  assert.equal(world.logs.filter((line) => /subagent-hide RPC 挂载失败/.test(line)).length, 0)
})

test('plugin apply registers subagent-hide RPC channel when connection.rpc is available', (t) => {
  const world = makeWorld(t)
  const stateDir = makeTmp(t, 'dsh-dev-workflow-hide-rpc-')
  const channels = []
  world.ctx.get = ((original) => (name) => {
    if (name === 'connection') {
      return {
        rpc: {
          handle(channel, handler) {
            channels.push({ channel, handler })
            return async () => {}
          },
        },
      }
    }
    return original(name)
  })(world.ctx.get)
  apply(world.ctx, { stateDir, subagentHide: { enabled: true, stateDir, file: 'subagent-hide.json' } })
  assert.equal(channels.length, 1)
  assert.equal(channels[0].channel, '/dsh-dev-workflow')
  assert.equal(typeof channels[0].handler, 'function')
  // 监听器数量不因 RPC 注册而变化
  assert.equal(world.listeners.length, 6)
})

test('RULES 与 cordis.patch.yml 暴露 quick 通道、证据与 token-guard / preset 配置契约', (t) => {
  const world = makeWorld(t)
  apply(world.ctx, {})
  const rules = world.sections[0].text
  // quick 通道准入与行为说明（index.js RULES）
  assert.match(rules, /channel: "quick"/)
  assert.match(rules, /quickMaxFiles/)
  assert.match(rules, /quickMaxMinutes/)
  assert.match(rules, /estimatedMinutes/)
  assert.match(rules, /evidence/)
  assert.match(rules, /knownIssues/)
  assert.match(rules, /reviewMemory/)
  assert.match(rules, /独立评估子agent/)
  assert.match(rules, /dev_plan/)
  assert.match(rules, /dev_update/)
  assert.match(rules, /dev_status/)
  assert.match(rules, /newItems/)
  // cordis.patch.yml 默认配置契约（文本最小校验，不引入 YAML 依赖）
  const patch = fs.readFileSync(path.join(ROOT, 'cordis.patch.yml'), 'utf8')
  assert.match(patch, /compressAt:\s*2000000/)
  assert.match(patch, /notifyAt:\s*2900000/)
  assert.match(patch, /killAt:\s*3000000/)
  assert.match(patch, /nearLimitMargin:\s*100000/)
  assert.match(patch, /reviewAgentPreset:/)
  assert.match(patch, /evaluateAgentPreset:/)
  assert.match(patch, /quickMaxFiles:\s*3/)
  assert.match(patch, /quickMaxMinutes:\s*20/)
  // 两种坏样本：去掉 quickMaxFiles 或改错 killAt 时正则必须不匹配
  const withoutQuick = patch.replace(/quickMaxFiles:\s*3/, 'quickMaxFiles: 99')
  assert.doesNotMatch(withoutQuick, /quickMaxFiles:\s*3/)
  const badKill = patch.replace(/killAt:\s*3000000/, 'killAt: 2500000')
  assert.doesNotMatch(badKill, /killAt:\s*3000000/)
})
