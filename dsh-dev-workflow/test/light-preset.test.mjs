/**
 * 轻量审核/评估 preset（light-preset）契约测试：
 *
 *   1) light-preset/package.json 存在且 name/version/dsh.bundle.patch 字段正确；根 package.json 的 files 包含 light-preset。
 *   2) light-preset/cordis.patch.yml 关键字段：preset-review-lite 行、@deepseek-ai/dsh-agent-preset、
 *      id: review-lite、complete: true、includeRuntimeContext: false、tool-fs 只读工具配置、
 *      必要工具插件齐全、compaction 插件组（cordis:group，isolate.compaction/toolResultPruner=true，
 *      子插件 compaction-basic / command-compact / tool-result-pruner，pruner 配置
 *      thresholdChars: 8192 / headChars: 4096 / tailChars: 1024）、且不包含固定上下文/无关插件
 *      （skill-filesystem、tool-skill、agent-instructions、time-context、tool-web、dsh-dev-knowledge 等）。
 *   3) dsh-dev-workflow/cordis.patch.yml 的 reviewAgentPreset/evaluateAgentPreset 均为 review-lite，
 *      并与 light-preset 内的 preset id 一致。
 *   4) 故意违规样本自检（负向断言）：缺字段、complete 改成 false、includeRuntimeContext 改成 true、
 *      tool-fs 打开写工具、缺失必要插件、混入禁止的固定上下文插件、preset 引用与 id 不一致、
 *      缺少 compaction 插件组/缺少 compaction-basic 子插件/pruner 配置被改坏等，
 *      断言检查必须失败并输出预期失败原因；归档到 test-artifacts/light-preset-badsamples.txt。
 *
 * 不引入新依赖：仅用文本/正则解析 YAML 的关键字段（与仓库其他测试风格一致）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const LIGHT_DIR = path.join(ROOT, 'light-preset')

const PRESET_ENTRY_ID = 'preset-review-lite'
const PRESET_PACKAGE = '@deepseek-ai/dsh-agent-preset'
const PRESET_ID = 'review-lite'
const TOOL_FS_PACKAGE = '@deepseek-ai/dsh-tool-fs'
const REQUIRED_PLUGINS = ['persona', 'tool-fs', 'tool-fs-search', 'tool-bash', 'tool-pwsh', 'tool-jobs', 'compaction']
const REQUIRED_PLUGIN_PACKAGES = {
  persona: '@deepseek-ai/dsh-persona',
  'tool-fs': TOOL_FS_PACKAGE,
  'tool-fs-search': '@deepseek-ai/dsh-tool-fs-search',
  'tool-bash': '@deepseek-ai/dsh-tool-bash',
  'tool-pwsh': '@deepseek-ai/dsh-tool-pwsh',
  'tool-jobs': '@deepseek-ai/dsh-tool-jobs',
  compaction: 'cordis:group',
}
const COMPACTION_GROUP_NAME = 'cordis:group'
const COMPACTION_CHILDREN = {
  'compaction-basic': '@deepseek-ai/dsh-compaction-basic',
  'command-compact': '@deepseek-ai/dsh-command-compact',
  'tool-result-pruner': '@deepseek-ai/dsh-compaction-tool-result-pruner',
}
const PRUNER_CONFIG = {
  thresholdChars: '8192',
  headChars: '4096',
  tailChars: '1024',
}
const FORBIDDEN_PLUGINS = [
  'skill-filesystem',
  'tool-skill',
  'agent-instructions',
  'time-context',
  'tool-web',
  'dsh-dev-knowledge',
]

/* --------------------------------- 解析辅助 --------------------------------- */

/** 去掉 YAML 注释行（`#` 开头的整行），避免说明注释里的插件名被误判为配置项。 */
function stripCommentLines(text) {
  return String(text || '')
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n')
}

/**
 * 按 `- id: <name>` 切出插件块（块内文本直到下一个 `- id:` 之前）。
 * 返回 Map<pluginId, blockText>。同时用于顶层 preset 条目与 plugins 列表里的插件。
 */
function pluginBlocks(text) {
  const clean = stripCommentLines(text)
  const blocks = new Map()
  const matches = [...clean.matchAll(/^(\s*)-\s*id:\s*([A-Za-z0-9_.-]+)\s*$/gm)]
  for (let index = 0; index < matches.length; index += 1) {
    const id = matches[index][2]
    const start = matches[index].index + matches[index][0].length
    const end = index + 1 < matches.length ? matches[index + 1].index : clean.length
    if (!blocks.has(id)) blocks.set(id, clean.slice(start, end))
  }
  return blocks
}

/** 读取插件块内的直接键值（name/config 下的 read/write/complete 等）。去掉 YAML 值两侧引号。 */
function blockKeys(block) {
  const keys = {}
  for (const line of String(block || '').split(/\r?\n/)) {
    const match = line.match(/^\s+([A-Za-z0-9_]+):\s*(.+?)\s*$/)
    if (match && !(match[1] in keys)) {
      const raw = match[2]
      keys[match[1]] = /^(['"]).*\1$/.test(raw) ? raw.slice(1, -1) : raw
    }
  }
  return keys
}

/** 提取块内 `isolate:` 子段（比 isolate 缩进更深的键值），用于校验 compaction 插件组的作用域隔离配置。 */
function isolateKeys(block) {
  const keys = {}
  const lines = String(block || '').split(/\r?\n/)
  let inIsolate = false
  let isolateIndent = -1
  for (const line of lines) {
    if (!inIsolate) {
      const match = line.match(/^(\s*)isolate:\s*$/)
      if (match) {
        inIsolate = true
        isolateIndent = match[1].length
      }
      continue
    }
    if (line.trim() === '') continue
    const indent = line.match(/^(\s*)/)[1].length
    if (indent <= isolateIndent) break
    const match = line.match(/^\s+([A-Za-z0-9_]+):\s*(.+?)\s*$/)
    if (match) {
      const raw = match[2]
      keys[match[1]] = /^(['"]).*\1$/.test(raw) ? raw.slice(1, -1) : raw
    }
  }
  return keys
}

/** 返回 clean 文本中 `<indent>- id: <id>` 行的缩进层级（找不到返回 null）。 */
function idLineIndent(clean, id) {
  const match = clean.match(new RegExp(`^(\\s*)-\\s*id:\\s*${id}\\s*$`, 'm'))
  return match ? match[1].length : null
}

/** 从 light preset 中提取 `config.id`（即 agentPreset 名称）。 */
function presetIdOf(lightPatch) {
  const clean = stripCommentLines(lightPatch)
  const match = clean.match(/^\s+id:\s*([A-Za-z0-9_.-]+)\s*$/m)
  return match ? match[1] : null
}

function verifyPackageJson(lightPkg, rootPkg) {
  const problems = []
  if (!lightPkg || typeof lightPkg !== 'object') {
    problems.push('light-preset/package.json 缺失或不是对象')
  } else {
    if (typeof lightPkg.name !== 'string' || lightPkg.name.trim() === '') {
      problems.push('light-preset/package.json 缺少 name')
    }
    if (typeof lightPkg.version !== 'string' || !/^\d+\.\d+\.\d+/.test(lightPkg.version)) {
      problems.push(`light-preset/package.json 的 version 非法: ${JSON.stringify(lightPkg.version)}`)
    }
    if (lightPkg.dsh?.bundle?.patch !== './cordis.patch.yml') {
      problems.push('light-preset/package.json 的 dsh.bundle.patch 应为 "./cordis.patch.yml"')
    }
  }
  const files = Array.isArray(rootPkg?.files) ? rootPkg.files : []
  if (!files.includes('light-preset')) {
    problems.push('根 package.json 的 files 未包含 light-preset')
  }
  return problems
}

function verifyLightPack(lightPatch) {
  const problems = []
  if (typeof lightPatch !== 'string' || lightPatch.trim() === '') {
    return ['light-preset/cordis.patch.yml 缺失或为空']
  }
  const clean = stripCommentLines(lightPatch)
  if (!/^\s*-\s*id:\s*preset-review-lite\s*$/m.test(clean)) {
    problems.push(`缺少 preset 条目行 "- id: ${PRESET_ENTRY_ID}"`)
  }
  if (!clean.includes(PRESET_PACKAGE)) {
    problems.push(`缺少 preset 包名 ${PRESET_PACKAGE}`)
  }
  const presetId = presetIdOf(lightPatch)
  if (presetId !== PRESET_ID) {
    problems.push(`config.id 应为 ${PRESET_ID}，实际为 ${JSON.stringify(presetId)}`)
  }
  const blocks = pluginBlocks(lightPatch)
  const persona = blocks.get('persona')
  if (!persona) {
    problems.push('缺少 persona 插件')
  } else {
    const keys = blockKeys(persona)
    if (keys.name !== '@deepseek-ai/dsh-persona') {
      problems.push(`persona 插件 name 应为 "@deepseek-ai/dsh-persona"，实际为 ${JSON.stringify(keys.name)}`)
    }
    if (keys.complete !== 'true') {
      problems.push(`persona.complete 应为 true，实际为 ${JSON.stringify(keys.complete)}`)
    }
    if (keys.includeRuntimeContext !== 'false') {
      problems.push(`persona.includeRuntimeContext 应为 false，实际为 ${JSON.stringify(keys.includeRuntimeContext)}`)
    }
  }
  const toolFs = blocks.get('tool-fs')
  if (!toolFs) {
    problems.push('缺少 tool-fs 插件')
  } else {
    const keys = blockKeys(toolFs)
    if (keys.name !== TOOL_FS_PACKAGE) {
      problems.push(`tool-fs 插件 name 应为 "${TOOL_FS_PACKAGE}"，实际为 ${JSON.stringify(keys.name)}`)
    }
    for (const readKey of ['read', 'readImage']) {
      if (keys[readKey] !== 'true') {
        problems.push(`tool-fs.${readKey} 应为 true，实际为 ${JSON.stringify(keys[readKey])}`)
      }
    }
    for (const writeKey of ['write', 'edit', 'applyPatch']) {
      if (keys[writeKey] !== 'false') {
        problems.push(`tool-fs.${writeKey} 应为 false，实际为 ${JSON.stringify(keys[writeKey])}`)
      }
    }
  }
  for (const pluginId of REQUIRED_PLUGINS) {
    if (!blocks.has(pluginId)) {
      problems.push(`缺少必要插件 ${pluginId}`)
      continue
    }
    const expected = REQUIRED_PLUGIN_PACKAGES[pluginId]
    const keys = blockKeys(blocks.get(pluginId))
    if (expected && keys.name !== expected) {
      problems.push(`${pluginId} 插件 name 应为 "${expected}"，实际为 ${JSON.stringify(keys.name)}`)
    }
  }
  // 平台条件：tool-bash 与 tool-pwsh 必须按平台互斥 disabled（!!js 表达式）
  if (blocks.has('tool-bash') && !blocks.get('tool-bash').includes("process.platform === 'win32'")) {
    problems.push('tool-bash 缺少按平台条件 disabled（process.platform === \'win32\'）')
  }
  if (blocks.has('tool-pwsh') && !blocks.get('tool-pwsh').includes("process.platform !== 'win32'")) {
    problems.push('tool-pwsh 缺少按平台条件 disabled（process.platform !== \'win32\'）')
  }
  // compaction 插件组：group 头 + isolate 隔离 + 三个子插件与 pruner 配置
  problems.push(...verifyCompaction(clean, blocks))
  // 禁止的固定上下文 / 无关插件：只在去掉注释后的配置文本中检查
  for (const forbidden of FORBIDDEN_PLUGINS) {
    const pattern = new RegExp(`(^|[^A-Za-z0-9_-])${forbidden}($|[^A-Za-z0-9_-])`)
    if (pattern.test(clean)) {
      problems.push(`不应包含固定上下文/无关插件 ${forbidden}`)
    }
  }
  return problems
}

/** compaction 插件组：group 头、isolate 隔离配置与三个子插件（含 pruner 阈值配置）。 */
function verifyCompaction(clean, blocks) {
  const problems = []
  const group = blocks.get('compaction')
  if (!group) {
    problems.push('缺少 compaction 插件组')
    return problems
  }
  const keys = blockKeys(group)
  if (keys.name !== COMPACTION_GROUP_NAME) {
    problems.push(`compaction 插件组 name 应为 "${COMPACTION_GROUP_NAME}"，实际为 ${JSON.stringify(keys.name)}`)
  }
  if (keys.group !== 'true') {
    problems.push(`compaction.group 应为 true，实际为 ${JSON.stringify(keys.group)}`)
  }
  const isolate = isolateKeys(group)
  for (const isolateKey of ['compaction', 'toolResultPruner']) {
    if (isolate[isolateKey] !== 'true') {
      problems.push(`compaction.isolate.${isolateKey} 应为 true，实际为 ${JSON.stringify(isolate[isolateKey])}`)
    }
  }
  const groupIndent = idLineIndent(clean, 'compaction')
  for (const [childId, expectedName] of Object.entries(COMPACTION_CHILDREN)) {
    const child = blocks.get(childId)
    if (!child) {
      problems.push(`缺少 compaction 子插件 ${childId}`)
      continue
    }
    const childIndent = idLineIndent(clean, childId)
    if (groupIndent !== null && childIndent !== null && childIndent <= groupIndent) {
      problems.push(`compaction 子插件 ${childId} 应嵌套在 compaction 插件组 config 下`)
    }
    const childKeys = blockKeys(child)
    if (childKeys.name !== expectedName) {
      problems.push(`${childId} 插件 name 应为 "${expectedName}"，实际为 ${JSON.stringify(childKeys.name)}`)
    }
    if (childId === 'tool-result-pruner') {
      for (const [configKey, expected] of Object.entries(PRUNER_CONFIG)) {
        if (childKeys[configKey] !== expected) {
          problems.push(`tool-result-pruner.config.${configKey} 应为 ${expected}，实际为 ${JSON.stringify(childKeys[configKey])}`)
        }
      }
    }
  }
  return problems
}

function verifyRootPatch(rootPatch, lightPatch) {
  const problems = []
  if (typeof rootPatch !== 'string' || rootPatch.trim() === '') {
    return ['dsh-dev-workflow/cordis.patch.yml 缺失或为空']
  }
  const review = rootPatch.match(/^\s*reviewAgentPreset:\s*([A-Za-z0-9_.-]+)\s*$/m)
  const evaluate = rootPatch.match(/^\s*evaluateAgentPreset:\s*([A-Za-z0-9_.-]+)\s*$/m)
  if (!review) {
    problems.push('cordis.patch.yml 缺少 reviewAgentPreset')
  } else if (review[1] !== PRESET_ID) {
    problems.push(`reviewAgentPreset 应为 ${PRESET_ID}，实际为 ${JSON.stringify(review[1])}`)
  }
  if (!evaluate) {
    problems.push('cordis.patch.yml 缺少 evaluateAgentPreset')
  } else if (evaluate[1] !== PRESET_ID) {
    problems.push(`evaluateAgentPreset 应为 ${PRESET_ID}，实际为 ${JSON.stringify(evaluate[1])}`)
  }
  // 配置引用的 preset 名称必须与 light-preset 内定义的 config.id 一致
  const presetId = presetIdOf(lightPatch)
  if (presetId && review && review[1] !== presetId) {
    problems.push(`reviewAgentPreset(${review[1]}) 与 light-preset 的 config.id(${presetId}) 不一致`)
  }
  return problems
}

/** 汇总校验：返回问题列表（空数组表示全部通过）。 */
export function verifyLightPreset({ lightPkg, lightPatch, rootPkg, rootPatch }) {
  return [
    ...verifyPackageJson(lightPkg, rootPkg),
    ...verifyLightPack(lightPatch),
    ...verifyRootPatch(rootPatch, lightPatch),
  ]
}

/* --------------------------------- 读取文件 --------------------------------- */

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'))
}

function readText(filePath) {
  return fs.readFileSync(filePath, 'utf8')
}

function loadActual() {
  return {
    lightPkgPath: path.join(LIGHT_DIR, 'package.json'),
    lightPatchPath: path.join(LIGHT_DIR, 'cordis.patch.yml'),
    rootPkgPath: path.join(ROOT, 'package.json'),
    rootPatchPath: path.join(ROOT, 'cordis.patch.yml'),
  }
}

/* ----------------------------------- 用例 ----------------------------------- */

test('light-preset/package.json 存在且字段正确；根 package.json 的 files 包含 light-preset', () => {
  const files = loadActual()
  assert.ok(fs.existsSync(files.lightPkgPath), 'light-preset/package.json 应存在')
  assert.ok(fs.existsSync(files.lightPatchPath), 'light-preset/cordis.patch.yml 应存在')
  const lightPkg = readJson(files.lightPkgPath)
  const rootPkg = readJson(files.rootPkgPath)
  assert.equal(typeof lightPkg.name, 'string')
  assert.ok(lightPkg.name.trim().length > 0)
  assert.match(lightPkg.version, /^\d+\.\d+\.\d+/)
  assert.equal(lightPkg.dsh?.bundle?.patch, './cordis.patch.yml')
  assert.ok(Array.isArray(rootPkg.files))
  assert.ok(rootPkg.files.includes('light-preset'), '根 package.json files 应包含 light-preset')
  const problems = verifyPackageJson(lightPkg, rootPkg)
  assert.deepEqual(problems, [], `package.json 契约不满足:\n- ${problems.join('\n- ')}`)
})

test('light-preset/cordis.patch.yml 含关键字段：preset id、persona 只读上下文、tool-fs 只读配置、必要工具插件与 compaction 插件组，且不含固定上下文插件', () => {
  const lightPatch = readText(path.join(LIGHT_DIR, 'cordis.patch.yml'))
  const problems = verifyLightPack(lightPatch)
  assert.deepEqual(problems, [], `light-preset 契约不满足:\n- ${problems.join('\n- ')}`)
  // 关键片段逐项断言（失败信息带字段名）
  const clean = stripCommentLines(lightPatch)
  assert.match(clean, /^\s*-\s*id:\s*preset-review-lite\s*$/m)
  assert.ok(clean.includes('@deepseek-ai/dsh-agent-preset'))
  assert.match(clean, /^\s+id:\s*review-lite\s*$/m)
  assert.match(clean, /^\s+complete:\s*true\s*$/m)
  assert.match(clean, /^\s+includeRuntimeContext:\s*false\s*$/m)
  const blocks = pluginBlocks(lightPatch)
  const toolFsKeys = blockKeys(blocks.get('tool-fs'))
  assert.equal(toolFsKeys.read, 'true')
  assert.equal(toolFsKeys.readImage, 'true')
  assert.equal(toolFsKeys.write, 'false')
  assert.equal(toolFsKeys.edit, 'false')
  assert.equal(toolFsKeys.applyPatch, 'false')
  for (const pluginId of REQUIRED_PLUGINS) {
    assert.ok(blocks.has(pluginId), `应包含插件 ${pluginId}`)
  }
  // compaction 插件组：group 头、isolate 隔离、子插件与 pruner 配置
  assert.match(clean, /^\s*-\s*id:\s*compaction\s*$/m)
  assert.match(clean, /^\s+name:\s*cordis:group\s*$/m)
  assert.match(clean, /^\s+group:\s*true\s*$/m)
  assert.match(clean, /^\s+compaction:\s*true\s*$/m)
  assert.match(clean, /^\s+toolResultPruner:\s*true\s*$/m)
  for (const [childId, packageName] of Object.entries(COMPACTION_CHILDREN)) {
    assert.ok(blocks.has(childId), `应包含 compaction 子插件 ${childId}`)
    assert.equal(blockKeys(blocks.get(childId)).name, packageName)
  }
  const prunerKeys = blockKeys(blocks.get('tool-result-pruner'))
  assert.equal(prunerKeys.thresholdChars, '8192')
  assert.equal(prunerKeys.headChars, '4096')
  assert.equal(prunerKeys.tailChars, '1024')
  // 注释里可以提到「不包含 xxx」，但去掉注释后的配置文本不得出现禁止插件名
  for (const forbidden of FORBIDDEN_PLUGINS) {
    const pattern = new RegExp(`(^|[^A-Za-z0-9_-])${forbidden}($|[^A-Za-z0-9_-])`)
    assert.ok(!pattern.test(clean), `配置不应包含固定上下文/无关插件 ${forbidden}`)
  }
})

test('dsh-dev-workflow/cordis.patch.yml 的 reviewAgentPreset 与 evaluateAgentPreset 均为 review-lite 并与 light-preset id 一致', () => {
  const lightPatch = readText(path.join(LIGHT_DIR, 'cordis.patch.yml'))
  const rootPatch = readText(path.join(ROOT, 'cordis.patch.yml'))
  const problems = verifyRootPatch(rootPatch, lightPatch)
  assert.deepEqual(problems, [], `根 cordis.patch.yml 契约不满足:\n- ${problems.join('\n- ')}`)
  assert.match(rootPatch, /^\s*reviewAgentPreset:\s*review-lite\s*$/m)
  assert.match(rootPatch, /^\s*evaluateAgentPreset:\s*review-lite\s*$/m)
  assert.equal(presetIdOf(lightPatch), 'review-lite')
})

test('故意违规样本：缺字段/complete 改错/includeRuntimeContext 改错/写工具放开/缺插件/混入禁止插件/preset 不一致/缺 compaction 组或子插件/pruner 配置改坏 必须被拦截', () => {
  const lightPkg = readJson(path.join(LIGHT_DIR, 'package.json'))
  const rootPkg = readJson(path.join(ROOT, 'package.json'))
  const lightPatch = readText(path.join(LIGHT_DIR, 'cordis.patch.yml'))
  const rootPatch = readText(path.join(ROOT, 'cordis.patch.yml'))
  const base = { lightPkg, lightPatch, rootPkg, rootPatch }
  // 基线：原始文件全部通过
  assert.deepEqual(verifyLightPreset(base), [], '基线文件应全部通过')

  const badRecords = []
  const record = (name, problems, token) => {
    assert.ok(problems.length > 0, `违规样本 [${name}] 未被检查拦截`)
    const joined = problems.join('; ')
    assert.ok(joined.includes(token), `违规样本 [${name}] 失败原因不含预期片段 ${JSON.stringify(token)}: ${joined}`)
    badRecords.push({ name, problems })
    return problems
  }

  // 样本 1：light-preset/package.json 的 dsh.bundle.patch 写错
  record(
    'light-preset/package.json 的 dsh.bundle.patch 写错',
    verifyLightPreset({ ...base, lightPkg: { ...lightPkg, dsh: { bundle: { patch: './patch.yml' } } } }),
    'dsh.bundle.patch',
  )
  // 样本 2：根 package.json 的 files 不含 light-preset
  record(
    '根 package.json 的 files 不含 light-preset',
    verifyLightPreset({ ...base, rootPkg: { ...rootPkg, files: rootPkg.files.filter((f) => f !== 'light-preset') } }),
    'files 未包含 light-preset',
  )
  // 样本 3：persona.complete 改成 false
  record(
    'persona.complete 改成 false',
    verifyLightPreset({ ...base, lightPatch: lightPatch.replace(/^(\s+)complete:\s*true\s*$/m, '$1complete: false') }),
    'persona.complete 应为 true',
  )
  // 样本 4：persona.includeRuntimeContext 改成 true（会注入固定运行时上下文）
  record(
    'persona.includeRuntimeContext 改成 true',
    verifyLightPreset({
      ...base,
      lightPatch: lightPatch.replace(/^(\s+)includeRuntimeContext:\s*false\s*$/m, '$1includeRuntimeContext: true'),
    }),
    'includeRuntimeContext 应为 false',
  )
  // 样本 5：tool-fs 打开写工具（write: true）
  record(
    'tool-fs.write 改成 true',
    verifyLightPreset({ ...base, lightPatch: lightPatch.replace(/^(\s+)write:\s*false\s*$/m, '$1write: true') }),
    'tool-fs.write 应为 false',
  )
  // 样本 6：删除 tool-pwsh 插件块
  const withoutPwsh = lightPatch.replace(/\n\s*-\s*id:\s*tool-pwsh[\s\S]*?(?=\n\s*-\s*id:\s*tool-jobs)/m, '')
  assert.notEqual(withoutPwsh, lightPatch, '删除 tool-pwsh 的替换未生效，坏样本构造失败')
  record(
    '缺少必要插件 tool-pwsh',
    verifyLightPreset({ ...base, lightPatch: withoutPwsh }),
    '缺少必要插件 tool-pwsh',
  )
  // 样本 7：混入禁止的固定上下文插件 dsh-dev-knowledge
  const withForbidden = `${lightPatch}\n          - id: dsh-dev-knowledge\n            name: dsh-dev-knowledge\n`
  record(
    '混入固定上下文插件 dsh-dev-knowledge',
    verifyLightPreset({ ...base, lightPatch: withForbidden }),
    '不应包含固定上下文/无关插件 dsh-dev-knowledge',
  )
  // 样本 8：根 cordis.patch.yml 的 reviewAgentPreset 与 light-preset 的 id 不一致
  record(
    'reviewAgentPreset 与 light-preset 的 config.id 不一致',
    verifyLightPreset({
      ...base,
      rootPatch: rootPatch.replace(/^(\s+)reviewAgentPreset:\s*review-lite\s*$/m, '$1reviewAgentPreset: reviewer'),
    }),
    'reviewAgentPreset 应为 review-lite',
  )
  // 样本 9：light-preset 的 config.id 被改成别的名字，根配置引用不一致
  record(
    'light-preset config.id 改成 review-lite-v2',
    verifyLightPreset({
      ...base,
      lightPatch: lightPatch.replace(/^(\s+)id:\s*review-lite\s*$/m, '$1id: review-lite-v2'),
    }),
    'config.id 应为 review-lite',
  )
  // 样本 10：删除整个 compaction 插件组（含三个子插件）
  const withoutCompaction = lightPatch.replace(/\n\s*-\s*id:\s*compaction[\s\S]*$/m, '')
  assert.notEqual(withoutCompaction, lightPatch, '删除 compaction 插件组的替换未生效，坏样本构造失败')
  record(
    '缺少 compaction 插件组',
    verifyLightPreset({ ...base, lightPatch: withoutCompaction }),
    '缺少 compaction 插件组',
  )
  // 样本 11：compaction 组内缺少 compaction-basic 子插件
  const withoutCompactionBasic = lightPatch.replace(
    /\n\s*-\s*id:\s*compaction-basic[\s\S]*?(?=\n\s*-\s*id:\s*command-compact)/,
    '',
  )
  assert.notEqual(withoutCompactionBasic, lightPatch, '删除 compaction-basic 的替换未生效，坏样本构造失败')
  record(
    '缺少 compaction 子插件 compaction-basic',
    verifyLightPreset({ ...base, lightPatch: withoutCompactionBasic }),
    '缺少 compaction 子插件 compaction-basic',
  )
  // 样本 12：tool-result-pruner 的 thresholdChars 配置被改坏
  const brokenPruner = lightPatch.replace(/^(\s+)thresholdChars:\s*8192\s*$/m, '$1thresholdChars: 4096')
  assert.notEqual(brokenPruner, lightPatch, '修改 thresholdChars 的替换未生效，坏样本构造失败')
  record(
    'tool-result-pruner.config.thresholdChars 被改成 4096',
    verifyLightPreset({ ...base, lightPatch: brokenPruner }),
    'tool-result-pruner.config.thresholdChars 应为 8192',
  )

  // 恢复原始数据后复检通过
  assert.deepEqual(verifyLightPreset(base), [], '恢复原始文件后应重新通过')

  // 归档坏样本失败输出（证明检查有效），每次运行覆盖。
  const lines = ['轻量 preset 故意违规样本自检（检查必须失败 → 恢复后必须通过）', '']
  for (const item of badRecords) {
    lines.push(`[违规样本] ${item.name}`)
    lines.push('  检查结果: 已拦截（失败，符合预期）')
    for (const problem of item.problems) lines.push(`  失败输出: ${problem}`)
    lines.push('')
  }
  lines.push(`恢复后复检: 全部通过（${badRecords.length} 个违规样本均被拦截）`)
  const artifactPath = path.join(ROOT, 'test-artifacts', 'light-preset-badsamples.txt')
  fs.mkdirSync(path.dirname(artifactPath), { recursive: true })
  fs.writeFileSync(artifactPath, `${lines.join('\n')}\n`, 'utf8')
})
