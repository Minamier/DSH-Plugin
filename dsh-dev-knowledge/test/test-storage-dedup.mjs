// 存储与判重回归：
// 1) saveBase 并发多次后文件仍可解析且无临时文件残留；
// 2) writePending 原子写（并发/往返/EPERM 重试/EBUSY 有界重试与清理）；
// 3) 近似重复拦截（标题归一化相同 / 正文 token 集合 Jaccard >= 0.85）不落盘，override 后可写入，低相似仍 added；
// 4) devkb_select 写回 selection.json 保留 order/inject/live/diary 字段且并发安全。
//
// 运行：node test/test-storage-dedup.mjs

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { isolateProcess } from './test-support.mjs'
import { pathFor, saveBase, loadBase, newBase, listBases } from '../lib/store.js'
import { bodyJaccard, commitNode, normalizeTitle, readPending, writePending } from '../lib/brain/write.js'
import { saveNode } from '../lib/brain/service.js'
import { TOOLS } from '../lib/tools.js'

const isolation = isolateProcess('storage-dedup')
const cwd = isolation.globalRoot
process.env.DSH_DEV_KNOWLEDGE_ROOT = cwd
const workspace = isolation.tempDir('storage-dedup-ws-')
const exec = { agent: { session: { header: { cwd: workspace, id: 'sess-storage' } } } }
const tool = (name) => {
  const found = TOOLS.find((entry) => entry.name === name)
  assert.ok(found, 'missing tool ' + name)
  return found
}

let passed = 0
function check(name, ok, detail) {
  if (ok) {
    passed += 1
    console.log('  ok   ' + name)
  } else {
    throw new Error('FAIL ' + name + (detail !== undefined ? '  <- ' + String(detail) : ''))
  }
}

console.log('workspace: ' + cwd + '\n')

// --- 1. saveBase 并发原子写 -------------------------------------------------------
console.log('saveBase concurrency')
{
  const path = pathFor(cwd, 'concurrent')
  const writer = (tag) => {
    const base = newBase('concurrent', '并发库', '根节点-' + tag, '正文-' + tag)
    base.nodes.push({ id: 'n' + tag, parent: 'n1', title: '标题-' + tag, body: '内容-' + tag })
    return saveBase(path, base)
  }
  // 先写一次，制造目录已存在的正常场景，再并发 24 次覆盖同一个文件。
  await writer('seed')
  await Promise.all(Array.from({ length: 24 }, (_, index) => writer(index)))
  const text = await fs.readFile(path, 'utf8')
  const parsed = JSON.parse(text)
  check('并发 saveBase 后文件仍是合法 JSON', Array.isArray(parsed.nodes) && parsed.nodes.length === 2, 'nodes=' + parsed.nodes?.length)
  const names = await fs.readdir(join(cwd, '.dsh-dev-knowledge'))
  check('并发 saveBase 不残留临时文件', !names.some((name) => name.startsWith('concurrent.json.') && name.endsWith('.tmp')), names.join(','))
  // 并发写不同 base，互不影响。
  await Promise.all(Array.from({ length: 12 }, (_, index) => {
    const id = 'multi' + index
    return saveBase(pathFor(cwd, id), newBase(id, '多库' + index, '标题' + index, '正文' + index))
  }))
  const bases = await listBases(cwd)
  check('并发写多个 base 全部可读', bases.filter((base) => base.id.startsWith('multi')).length === 12, bases.map((base) => base.id).join(','))
}

// --- 2. writePending 原子写 -------------------------------------------------------
console.log('\nwritePending atomic')
{
  const items = [{ id: 'p1', at: new Date().toISOString(), candidate: { title: '待复核', body: '正文' }, conflictsWith: 'n1', reason: '测试' }]
  await writePending(cwd, items)
  const back = await readPending(cwd)
  check('writePending 往返可读', back.length === 1 && back[0].id === 'p1' && back[0].candidate.title === '待复核', JSON.stringify(back))
  const raw = JSON.parse(await fs.readFile(join(cwd, '.dsh-dev-knowledge', 'pending.json'), 'utf8'))
  check('pending.json 结构为 {version:1, items}', raw.version === 1 && Array.isArray(raw.items), JSON.stringify(Object.keys(raw)))

  // 并发写多次：最终文件可解析，且不残留临时文件。
  await Promise.all(Array.from({ length: 16 }, (_, index) => writePending(cwd, [
    { id: 'p-concurrent-' + index, at: new Date().toISOString(), candidate: { title: 'T' + index, body: 'B' + index }, conflictsWith: 'n1', reason: 'r' + index },
  ])))
  const concurrentRaw = JSON.parse(await fs.readFile(join(cwd, '.dsh-dev-knowledge', 'pending.json'), 'utf8'))
  check('并发 writePending 后文件可解析', concurrentRaw.version === 1 && Array.isArray(concurrentRaw.items) && concurrentRaw.items.length === 1, JSON.stringify(concurrentRaw))
  const dirNames = await fs.readdir(join(cwd, '.dsh-dev-knowledge'))
  check('并发 writePending 不残留临时文件', !dirNames.some((name) => name.startsWith('pending.json.') && name.endsWith('.tmp')), dirNames.join(','))

  // EPERM 瞬态重试 + EBUSY 有界失败并保留旧目标、清理临时文件（与 state.js 的 writeJson 语义一致）。
  await writePending(cwd, [{ id: 'p-old', at: '2026-01-01T00:00:00.000Z', candidate: {}, conflictsWith: 'x', reason: 'old' }])
  const originalRename = fs.rename
  let calls = 0
  try {
    fs.rename = async (...args) => {
      calls += 1
      if (calls <= 2) throw Object.assign(new Error('temporary lock'), { code: 'EPERM' })
      return originalRename(...args)
    }
    syncBuiltinESMExports()
    await writePending(cwd, [{ id: 'p-new', at: '2026-02-02T00:00:00.000Z', candidate: {}, conflictsWith: 'x', reason: 'new' }])
    check('EPERM 瞬态重试后写入成功（3 次 rename）', calls === 3, 'calls=' + calls)
    check('重试成功后读到新内容', (await readPending(cwd))[0].id === 'p-new')

    calls = 0
    fs.rename = async () => {
      calls += 1
      throw Object.assign(new Error('persistent lock'), { code: 'EBUSY' })
    }
    syncBuiltinESMExports()
    await assert.rejects(writePending(cwd, [{ id: 'p-fail', at: '2026-03-03T00:00:00.000Z', candidate: {}, conflictsWith: 'x', reason: 'fail' }]), { code: 'EBUSY' })
    check('EBUSY 持续失败时重试次数有界（6 次）', calls === 6, 'calls=' + calls)
    check('失败时旧 pending.json 保持完整', (await readPending(cwd))[0].id === 'p-new')
    const afterFail = await fs.readdir(join(cwd, '.dsh-dev-knowledge'))
    check('失败时清理临时文件', !afterFail.some((name) => name.startsWith('pending.json.') && name.endsWith('.tmp')), afterFail.join(','))

    calls = 0
    fs.rename = async () => {
      calls += 1
      throw Object.assign(new Error('disk error'), { code: 'EIO' })
    }
    syncBuiltinESMExports()
    await assert.rejects(writePending(cwd, [{ id: 'p-eio', at: '2026-04-04T00:00:00.000Z', candidate: {}, conflictsWith: 'x', reason: 'eio' }]), { code: 'EIO' })
    check('非 EPERM/EACCES/EBUSY 不重试（1 次）', calls === 1, 'calls=' + calls)
  } finally {
    fs.rename = originalRename
    syncBuiltinESMExports()
  }
  // 复原队列，避免影响后续用例。
  await writePending(cwd, [])
}

// --- 3. 近似重复检测 --------------------------------------------------------------
console.log('\nnear-duplicate')
{
  check('标题归一化：去空白/标点/大小写', normalizeTitle('  Deployment  Must Run!  ') === 'deploymentmustrun', normalizeTitle('  Deployment  Must Run!  '))
  check('标题归一化：中文标点', normalizeTitle('部署，必须先跑测试！') === normalizeTitle('部署必须先跑测试'))

  await saveBase(pathFor(cwd, 'dupbase'), newBase('dupbase', '判重库', '根说明', '这只是根节点，不参与测试的相似比较。'))

  // 3a. 标题归一化相同 → near-duplicate，不落盘。
  const first = await saveNode(cwd, {
    baseId: 'dupbase', title: '部署必须先跑测试', body: '第一条规则的正文：部署流程分为准备、停机、升级、验证四个阶段，记录在部署手册里。',
    args: { type: 'rule', layer: 'standard' },
  })
  check('首个节点 added', first.action === 'added' && first.node.id, JSON.stringify(first.action))
  const beforeTitleDup = (await loadBase(cwd, 'dupbase')).base.nodes.length

  const titleDup = await saveNode(cwd, {
    baseId: 'dupbase', title: ' 部署，必须先跑测试！ ', body: '另一段完全不同的文字，用来确保 contentHash 不同，同时没有正文重叠。',
    args: { type: 'rule', layer: 'standard' },
  })
  check('标题归一化相同被拦截为 near-duplicate', titleDup.action === 'near-duplicate', JSON.stringify(titleDup.action))
  check('near-duplicate 返回候选节点与 similar 列表', titleDup.node?.id === first.node.id && Array.isArray(titleDup.similar) && titleDup.similar.includes(first.node.id), JSON.stringify({ node: titleDup.node?.id, similar: titleDup.similar }))
  check('near-duplicate 不写入节点', (await loadBase(cwd, 'dupbase')).base.nodes.length === beforeTitleDup && !(titleDup.base?.nodes || []).some((entry) => entry.title.includes('部署，必须先跑测试')), String(beforeTitleDup))
  const noEventAfterNearDup = (await import('../lib/brain/events.js')).readEvents(join(cwd, '.dsh-dev-knowledge'))
  check('near-duplicate 不追加事件（事件数未增加）', (await noEventAfterNearDup).length === 1, 'events=' + (await noEventAfterNearDup).length)

  // override 后可写入（onDuplicate 或 onConflict 均可）。
  const titleDupOverride = await saveNode(cwd, {
    baseId: 'dupbase', title: ' 部署，必须先跑测试！ ', body: '另一段完全不同的文字，用来确保 contentHash 不同，同时没有正文重叠。',
    args: { type: 'rule', layer: 'standard', onDuplicate: 'override' },
  })
  check('onDuplicate:"override" 后允许写入', titleDupOverride.action === 'added' && titleDupOverride.node?.id !== first.node.id, JSON.stringify(titleDupOverride.action))
  check('override 后节点已落盘', (await loadBase(cwd, 'dupbase')).base.nodes.length === beforeTitleDup + 1)

  const conflictOverride = await saveNode(cwd, {
    baseId: 'dupbase', title: '部署必须先跑测试', body: '第三段互不相同的文字，用来验证 onConflict override 也能跳过近似重复拦截。',
    args: { type: 'rule', layer: 'standard', onConflict: 'override' },
  })
  check('onConflict:"override" 也能跳过近似重复拦截', conflictOverride.action === 'added', JSON.stringify(conflictOverride.action))

  // 不同 type / layer 不触发近似重复（同库但不同 type/layer 不在比较范围）。
  const differentLayer = await saveNode(cwd, {
    baseId: 'dupbase', title: '部署必须先跑测试', body: '完全相同正文用于验证不同 layer 不拦截：部署必须先跑测试。',
    args: { type: 'rule', layer: 'global' },
  })
  check('不同 layer 不触发近似重复（标题相同但 layer 不同）', differentLayer.action === 'added', JSON.stringify(differentLayer.action))

  // 3b. 正文 Jaccard >= 0.85 → near-duplicate。
  const baseBody = '部署发布流程包括构建产物、上传镜像、灰度切换流量、健康检查和回滚预案五个阶段。每次发布都必须留下完整记录。'
  const similarBody = '部署发布流程包括构建产物、上传镜像、灰度切换流量、健康检查和回滚预案五个阶段。每次发布都必须留下完整记录！（补充一句）'
  const farBody = '数据库迁移需要在低峰期执行，先备份再校验，然后接入连接池并观察慢查询日志与锁等待。'
  check('正文相似度：高度相似 >= 0.85', bodyJaccard(baseBody, similarBody) >= 0.85, String(bodyJaccard(baseBody, similarBody)))
  check('正文相似度：不相似 < 0.85', bodyJaccard(baseBody, farBody) < 0.85, String(bodyJaccard(baseBody, farBody)))

  const bodyNode = await saveNode(cwd, {
    baseId: 'dupbase', title: '发布流程总览', body: baseBody,
    args: { type: 'memory', layer: 'project' },
  })
  check('正文基线节点 added', bodyNode.action === 'added', JSON.stringify(bodyNode.action))
  const beforeBodyDup = (await loadBase(cwd, 'dupbase')).base.nodes.length
  const bodyDup = await saveNode(cwd, {
    baseId: 'dupbase', title: '另一标题完全不同的发布说明', body: similarBody,
    args: { type: 'memory', layer: 'project' },
  })
  check('正文高度重叠被拦截为 near-duplicate', bodyDup.action === 'near-duplicate' && bodyDup.reason === 'body', JSON.stringify({ action: bodyDup.action, reason: bodyDup.reason }))
  check('正文 near-duplicate 返回 similar 含基线节点', bodyDup.similar?.includes(bodyNode.node.id), JSON.stringify(bodyDup.similar))
  check('正文 near-duplicate 不写入节点', (await loadBase(cwd, 'dupbase')).base.nodes.length === beforeBodyDup)
  const bodyDupOverride = await saveNode(cwd, {
    baseId: 'dupbase', title: '另一标题完全不同的发布说明', body: similarBody,
    args: { type: 'memory', layer: 'project', onDuplicate: 'override' },
  })
  check('正文近似重复 override 后 added', bodyDupOverride.action === 'added', JSON.stringify(bodyDupOverride.action))

  const farNode = await saveNode(cwd, {
    baseId: 'dupbase', title: '数据库迁移注意事项', body: farBody,
    args: { type: 'memory', layer: 'project' },
  })
  check('不相似的正文仍正常 added', farNode.action === 'added', JSON.stringify(farNode.action))

  // 3c. 通过 devkb_write 工具：near-duplicate 结果返回给调用方，并支持 onDuplicate override。
  const toolFirst = await tool('devkb_write').execute({
    base: 'dupbase', title: '工具写入的规则节点', body: '工具写入的正文：审批流程需要记录申请人和时间。',
    type: 'rule', layer: 'standard', session_name: '存储回归',
  }, exec)
  check('工具首次写入成功', /Added node n\d+/.test(toolFirst), toolFirst)
  const beforeToolNearDup = (await loadBase(cwd, 'dupbase')).base.nodes.length
  const toolNear = await tool('devkb_write').execute({
    base: 'dupbase', title: ' 工具写入的规则节点！ ', body: '工具写入的另一段完全无关的正文内容：周末值班安排表。',
    type: 'rule', layer: 'standard', session_name: '存储回归',
  }, exec)
  check('工具返回 near-duplicate 提示', toolNear.includes('疑似重复') && toolNear.includes('onDuplicate:"override"'), toolNear)
  check('工具 near-duplicate 不写入节点', (await loadBase(cwd, 'dupbase')).base.nodes.length === beforeToolNearDup)
  const toolOverride = await tool('devkb_write').execute({
    base: 'dupbase', title: ' 工具写入的规则节点！ ', body: '工具写入的另一段完全无关的正文内容：周末值班安排表。',
    type: 'rule', layer: 'standard', session_name: '存储回归', onDuplicate: 'override',
  }, exec)
  check('工具 onDuplicate override 后写入成功', /Added node n\d+/.test(toolOverride), toolOverride)
  // 3d. 缺省 keywords 的写入：不把 keywordLayers 的 L1/L2/L3 平铺到节点 keywords。
  const noKeywords = await saveNode(cwd, {
    baseId: 'dupbase', title: '未传关键词的节点', body: '这是一段没有显式指定 keywords 的正文，用于验证默认 keywords 不再平铺逐层关键字。',
    args: { type: 'structured', layer: 'standard', tags: ['标签甲'] },
  })
  check('缺省 keywords 写入成功', noKeywords.action === 'added', JSON.stringify(noKeywords.action))
  check('缺省 keywords 不包含平铺的层名', Array.isArray(noKeywords.node.keywords) && noKeywords.node.keywords.length === 0, JSON.stringify(noKeywords.node.keywords))
  check('keywordLayers 仍正常生成', Boolean(noKeywords.node.keywordLayers?.L1 && noKeywords.node.keywordLayers?.L2 && noKeywords.node.keywordLayers?.L3), JSON.stringify(noKeywords.node.keywordLayers))
}

// --- 4. 读—改—写事务整体串行（并发 saveNode 不丢节点、并发 DEFER 不丢 pending 项）----
console.log('\nread-modify-write transaction serialization')
{
  // 4a. 并发 saveNode：同一 base 不同 nodeId，全部节点都必须保留。
  await saveBase(pathFor(cwd, 'txnbase'), newBase('txnbase', '事务库', '根说明', '根节点正文，不参与相似比较。'))
  const CONCURRENT_WRITES = 14
  // 每个并发写入用互不相似的正文，避免触发近似重复拦截，确保测的是并发读—改—写丢更新。
  const topics = [
    '数据库迁移在低峰期执行，先备份再校验。',
    '前端渲染管线采用增量构建，缓存命中率优先。',
    '网络请求设置指数退避重试，并限制最大次数。',
    '日志轮转按天切分，保留最近十四天压缩归档。',
    '权限模型按最小授权原则，禁止通配符放行。',
    '消息队列使用死信队列兜底，消费失败可回溯。',
    '容器镜像固定摘要版本，禁止使用浮动标签。',
    '定时任务加抖动窗口，避免整点集中触发。',
    '配置中心变更走审计通道，回滚一键完成。',
    '本地缓存设置容量上限，淘汰策略采用最近最少使用。',
    '证书到期前三十天告警，自动续期失败通知值班。',
    '健康检查区分存活与就绪两种探针。',
    '备份恢复演练每季度执行一次并记录耗时。',
    '索引重建避开高峰，完成后校验行数一致。',
  ]
  const concurrentResults = await Promise.all(Array.from({ length: CONCURRENT_WRITES }, (_, index) => saveNode(cwd, {
    baseId: 'txnbase',
    title: '并发节点编号 ' + index,
    body: '并发写入正文编号 ' + index + '：' + topics[index] + '每次写入必须完整保留，不能被其它并发写入覆盖丢失。',
    args: { type: 'memory', layer: 'project' },
  })))
  const txnPath = pathFor(cwd, 'txnbase')
  const parsedTxn = JSON.parse(await fs.readFile(txnPath, 'utf8'))
  const titles = new Set(parsedTxn.nodes.map((node) => node.title))
  check('并发 saveNode 全部返回 added', concurrentResults.every((result) => result.action === 'added'), JSON.stringify(concurrentResults.map((result) => result.action)))
  check('并发 saveNode 后文件仍合法 JSON 且节点数为 1+并发数', parsedTxn.nodes.length === CONCURRENT_WRITES + 1, 'nodes=' + parsedTxn.nodes.length)
  check('并发 saveNode 无节点丢失（每个标题都在落盘结果里）',
    Array.from({ length: CONCURRENT_WRITES }, (_, index) => '并发节点编号 ' + index).every((title) => titles.has(title)),
    Array.from(titles).join(','))
  check('并发 saveNode 的 nodeId 互不重复',
    new Set(parsedTxn.nodes.map((node) => node.id)).size === parsedTxn.nodes.length,
    parsedTxn.nodes.map((node) => node.id).join(','))
  const txnDirNames = await fs.readdir(join(cwd, '.dsh-dev-knowledge'))
  check('并发 saveNode 不残留临时文件',
    !txnDirNames.some((name) => name.startsWith('txnbase.json.') && name.endsWith('.tmp')), txnDirNames.join(','))

  // 4b. 并发 DEFER：不同 base 各自触发冲突，pending 的读—改—写必须整体串行，不丢项。
  const conflictNode = {
    id: 'sync-1', parent: null, title: '部署必须使用同步方式执行',
    body: '部署使用同步方式执行，保证顺序。', change: 'added',
  }
  const deferBases = Array.from({ length: 10 }, (_, index) => 'defer-' + index)
  for (const id of deferBases) {
    const base = newBase(id, '冲突库' + id, '根说明', '根节点正文，不参与相似比较。')
    base.nodes.push({ ...conflictNode })
    await saveBase(pathFor(cwd, id), base)
  }
  await writePending(cwd, [])
  const deferredResults = await Promise.all(deferBases.map((id) => saveNode(cwd, {
    baseId: id,
    title: '部署必须使用异步方式执行',
    body: '部署使用异步方式执行，保证顺序。',
    args: { type: 'memory', layer: 'project' },
  })))
  const pendingAfterDefer = await readPending(cwd)
  check('并发 DEFER 全部返回 deferred', deferredResults.every((result) => result.action === 'deferred'), JSON.stringify(deferredResults.map((result) => result.action)))
  check('并发 DEFER 后 pending 项全部保留（10 条）', pendingAfterDefer.length === deferBases.length, 'pending=' + pendingAfterDefer.length)
  check('并发 DEFER 后每个冲突库都对应一条 pending 项',
    deferBases.every(() => pendingAfterDefer.some((item) => item.candidate?.title === '部署必须使用异步方式执行' && item.conflictsWith === 'sync-1'))
      && pendingAfterDefer.length === deferBases.length,
    JSON.stringify(pendingAfterDefer.map((item) => item.conflictsWith)))
  check('并发 DEFER 后 pending 项 id 唯一', new Set(pendingAfterDefer.map((item) => item.id)).size === pendingAfterDefer.length,
    pendingAfterDefer.map((item) => item.id).join(','))
  // 不同 base 的冲突库各自都只保留了既有同步节点，没有把异步节点写进去。
  const deferBasesAfter = await Promise.all(deferBases.map((id) => loadBase(cwd, id)))
  check('并发 DEFER 不把冲突候选写入既有 base',
    deferBasesAfter.every(({ base }) => !base.nodes.some((node) => node.title === '部署必须使用异步方式执行')))
  const deferRaw = JSON.parse(await fs.readFile(join(cwd, '.dsh-dev-knowledge', 'pending.json'), 'utf8'))
  check('并发 DEFER 后 pending.json 仍为合法结构',
    deferRaw.version === 1 && Array.isArray(deferRaw.items) && deferRaw.items.length === deferBases.length)

  // 4c. 直接并发 commitNode（绕过 base 队列）仍不丢 pending 项。
  const directCount = 8
  await writePending(cwd, [])
  const directConflict = { id: 'd-sync', title: '发布必须使用同步方式执行', body: '发布使用同步方式执行，保证顺序。' }
  const directResults = await Promise.all(Array.from({ length: directCount }, (_, index) => commitNode(cwd, {
    base: { version: 1, id: 'txnbase', name: '事务库', links: [], nodes: [directConflict] },
    baseId: 'txnbase',
    node: undefined,
    upsertedNode: { id: 'new-' + index, parent: null, title: '发布必须使用异步方式执行', body: '发布使用异步方式执行，保证顺序。' },
    existing: null,
    created: true,
    args: { type: 'memory', layer: 'project' },
    title: '发布必须使用异步方式执行',
    body: '发布使用异步方式执行，保证顺序。',
    by: 'tester',
    conflictCheck: () => directConflict,
    previousHash: undefined,
  })))
  const directPending = await readPending(cwd)
  check('直接并发 commitNode 全部返回 deferred', directResults.every((result) => result.action === 'deferred'), JSON.stringify(directResults.map((result) => result.action)))
  check('直接并发 commitNode 的 DEFER 项全部保留', directPending.length === directCount, 'pending=' + directPending.length)
  await writePending(cwd, [])

  // 4d. deduped / deferred / near-duplicate 不落盘（base 文件内容保持不变）。
  await saveBase(pathFor(cwd, 'nowrite'), newBase('nowrite', '不落盘库', '根说明', '根节点正文，不参与相似比较。'))
  const seedWrite = await saveNode(cwd, {
    baseId: 'nowrite',
    title: '幂等写入节点',
    body: '幂等写入节点的完整正文，用于验证 deduped 不落盘。',
    args: { type: 'rule', layer: 'standard' },
  })
  check('不落盘用例前置写入 added', seedWrite.action === 'added', JSON.stringify(seedWrite.action))
  const nowritePath = pathFor(cwd, 'nowrite')
  const beforeDedup = await fs.readFile(nowritePath, 'utf8')
  const deduped = await saveNode(cwd, {
    baseId: 'nowrite',
    title: '幂等写入节点',
    body: '幂等写入节点的完整正文，用于验证 deduped 不落盘。',
    args: { type: 'rule', layer: 'standard' },
  })
  check('deduped 返回 deduped 且 base 文件未变', deduped.action === 'deduped' && await fs.readFile(nowritePath, 'utf8') === beforeDedup,
    JSON.stringify(deduped.action))

  const beforeNear = await fs.readFile(nowritePath, 'utf8')
  const nearDup = await saveNode(cwd, {
    baseId: 'nowrite',
    title: ' 幂等写入节点！ ',
    body: '另一段不同的正文，仅标题归一化后相同，用于验证 near-duplicate 不落盘。',
    args: { type: 'rule', layer: 'standard' },
  })
  check('near-duplicate 返回 near-duplicate 且 base 文件未变',
    nearDup.action === 'near-duplicate' && await fs.readFile(nowritePath, 'utf8') === beforeNear,
    JSON.stringify(nearDup.action))

  const deferBase = newBase('nowrite', '不落盘库', '根说明', '根节点正文，不参与相似比较。')
  deferBase.nodes.push({ id: 'd-sync', parent: null, title: '发布必须使用同步方式执行', body: '发布使用同步方式执行，保证顺序。', change: 'added' })
  await saveBase(nowritePath, deferBase)
  const beforeDeferBytes = await fs.readFile(nowritePath, 'utf8')
  const deferred = await saveNode(cwd, {
    baseId: 'nowrite',
    title: '发布必须使用异步方式执行',
    body: '发布使用异步方式执行，保证顺序。',
    args: { type: 'memory', layer: 'project' },
  })
  check('deferred 返回 deferred 且 base 文件未变',
    deferred.action === 'deferred' && await fs.readFile(nowritePath, 'utf8') === beforeDeferBytes,
    JSON.stringify(deferred.action))
  check('deferred 的 pending 项已写入 pending.json', (await readPending(cwd)).some((item) => item.candidate?.title === '发布必须使用异步方式执行'))
  await writePending(cwd, [])
}

// --- 5. devkb_select 保留 selection.json 其他字段 ----------------------------------
console.log('\ndevkb_select selection fields')
{
  await tool('devkb_create_base').execute({ id: 'select-a', name: '选择库A' }, exec)
  await tool('devkb_create_base').execute({ id: 'select-b', name: '选择库B' }, exec)
  const selectionFile = join(cwd, '.dsh-dev-knowledge', 'selection.json')
  const seed = {
    version: 1,
    enabled: ['dupbase', 'select-a', 'select-b'],
    order: ['select-b', 'dupbase'],
    inject: { 'select-a': 'always' },
    live: { dupbase: 'on' },
    diary: { 'sess-storage': 'diary-1' },
    custom: { keep: true },
  }
  await fs.writeFile(selectionFile, JSON.stringify(seed, null, 2) + '\n', 'utf8')
  const output = await tool('devkb_select').execute({ base: 'select-a', enabled: false }, exec)
  check('devkb_select 返回新状态', output.includes('Base "select-a" is now off') && output.includes('select-b'), output)
  const afterSelect = JSON.parse(readFileSync(selectionFile, 'utf8'))
  check('enabled 已更新且不含 select-a', Array.isArray(afterSelect.enabled) && !afterSelect.enabled.includes('select-a') && afterSelect.enabled.includes('select-b') && afterSelect.enabled.includes('dupbase'), JSON.stringify(afterSelect.enabled))
  check('order 字段保留', JSON.stringify(afterSelect.order) === JSON.stringify(seed.order), JSON.stringify(afterSelect.order))
  check('inject 字段保留', JSON.stringify(afterSelect.inject) === JSON.stringify(seed.inject), JSON.stringify(afterSelect.inject))
  check('live 字段保留', JSON.stringify(afterSelect.live) === JSON.stringify(seed.live), JSON.stringify(afterSelect.live))
  check('diary 字段保留', JSON.stringify(afterSelect.diary) === JSON.stringify(seed.diary), JSON.stringify(afterSelect.diary))
  check('其他未知字段也保留', JSON.stringify(afterSelect.custom) === JSON.stringify(seed.custom) && afterSelect.version === 1, JSON.stringify(afterSelect.custom))

  // 并发多次 select：串行读—改—写，最终 enabled 正确（select-a 开、select-b 关），临时文件不残留。
  await Promise.all([
    tool('devkb_select').execute({ base: 'select-a', enabled: true }, exec),
    tool('devkb_select').execute({ base: 'select-b', enabled: false }, exec),
    tool('devkb_select').execute({ base: 'dupbase', enabled: true }, exec),
  ])
  const afterConcurrent = JSON.parse(readFileSync(selectionFile, 'utf8'))
  check('并发 select 后 enabled 正确', afterConcurrent.enabled.includes('select-a') && afterConcurrent.enabled.includes('dupbase') && !afterConcurrent.enabled.includes('select-b'), JSON.stringify(afterConcurrent.enabled))
  check('并发 select 后 order/inject/live/diary 仍保留', JSON.stringify(afterConcurrent.order) === JSON.stringify(seed.order)
    && JSON.stringify(afterConcurrent.inject) === JSON.stringify(seed.inject)
    && JSON.stringify(afterConcurrent.live) === JSON.stringify(seed.live)
    && JSON.stringify(afterConcurrent.diary) === JSON.stringify(seed.diary))
  const names = await fs.readdir(join(cwd, '.dsh-dev-knowledge'))
  check('selection.json 不残留临时文件', !names.some((name) => name.startsWith('selection.json.') && name.endsWith('.tmp')), names.join(','))
  // 清理：把 dupbase 关闭，避免影响后续（本进程内无其他用例依赖，保留即可）。
}

console.log(`\nstorage-dedup: ${passed} checks passed`)
