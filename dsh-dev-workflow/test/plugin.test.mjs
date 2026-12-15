import test from 'node:test'
import assert from 'node:assert/strict'
import { apply, inject, name } from '../index.js'
import { makeWorld } from './helpers.mjs'

function assertValidSchema(node, pathName) {
  if (!node || typeof node !== 'object') return
  if (node.required !== undefined) {
    assert.ok(Array.isArray(node.required), `${pathName}.required 必须是数组`)
    for (const key of node.required) assert.equal(typeof key, 'string', `${pathName}.required 项必须是字符串`)
  }
  if (node.properties !== undefined) {
    assert.equal(node.type, 'object', `${pathName} 有 properties 时必须声明 type: object`)
    assert.ok(node.properties && typeof node.properties === 'object' && !Array.isArray(node.properties), `${pathName}.properties 必须是对象`)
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
  }
  if (node.description !== undefined) {
    assert.equal(typeof node.description, 'string', `${pathName}.description 必须是字符串`)
  }
}

test('plugin registers tools, guard, prompt section and turn-stopping listener', (t) => {
  const world = makeWorld(t)
  apply(world.ctx, {})
  assert.equal(name, 'dsh-dev-workflow')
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
  assert.deepEqual(world.tools.find((tool) => tool.name === 'dev_plan').parameters.required, ['goal', 'items'])
  assert.deepEqual(world.tools.find((tool) => tool.name === 'dev_status').parameters.properties, {})
  assert.equal(world.guards.length, 1)
  assert.equal(world.sections.length, 1)
  assert.match(world.sections[0].text, /dev_plan/)
  assert.match(world.sections[0].text, /不得在 C 盘/)
  assert.equal(world.listeners.length, 1)
  assert.equal(world.listeners[0].event, 'agent/turn-stopping')
})
