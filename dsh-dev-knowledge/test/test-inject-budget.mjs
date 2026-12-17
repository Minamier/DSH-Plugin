import assert from 'node:assert/strict'
import { isolateProcess } from './test-support.mjs'
import { renderOutline } from '../lib/outline.js'

// 隔离进程环境：不接触真实 .dsh-dev-knowledge 数据，临时目录都落在插件目录 test-artifacts/tmp。
isolateProcess('inject-budget')

// 节点正文：首句 + 唯一标记 + 触发器，便于断言哪段正文真的进了注入文本。
const body = (id, size) => `首句 ${id}。\nPRIVATE_BODY_${id}_START\n` + 'x'.repeat(size)
  + `\nPRIVATE_BODY_${id}_END\n什么时候该想起它：查阅 ${id}`
const node = (id, parent, size) => ({ id, parent, title: '标题' + id, body: body(id, size) })
const base = (id, nodes) => ({ id, name: '预算测试库' + id, nodes, links: [] })

const INJECT_LIMIT = 24000

// --- 场景 1：整库 full，节点正文合计 > 24000（3 × 9000）-------------------------------
// 预算口径与 renderMixedBase 一致：只统计全文节点 fullText 长度，按节点顺序（树 DFS）先到先得。
// 前两个节点（各约 9030 字）放得下 → 全文；第三个放不下 → 降级摘要并带提示。
const big = base('big', [node('a', null, 9000), node('b', null, 9000), node('c', null, 9000)])
const text = renderOutline([big], null, { big: 'full' })

assert.ok(text.includes('PRIVATE_BODY_a_START') && text.includes('PRIVATE_BODY_a_END'), '第一个节点应注入全文')
assert.ok(text.includes('PRIVATE_BODY_b_START') && text.includes('PRIVATE_BODY_b_END'), '第二个放得下的节点也应注入全文')
assert.ok(!text.includes('PRIVATE_BODY_c_START'), '超出预算的第三个节点不应注入正文')
assert.ok(text.includes('全文额度不足，本节点暂按需读取'), '超出节点降级为摘要并带既有提示')
assert.ok(text.includes('c  标题c') || text.includes('c  标题c —'), '降级节点仍以摘要行出现')
assert.ok(text.includes('查阅 c'), '降级节点的触发器仍可检索')

// 整库回退坏样本：若整库被整体回退成摘要，这些断言应失败。
assert.ok(!text.includes('临时按摘要给'), '不得出现整库回退摘要的旧提示')
assert.ok(!text.includes('拆成几个库'), '不得出现整库回退的旧建议')
assert.ok(text.includes('[全文已注入]'), '至少部分节点为全文（全文标记存在）')
assert.equal(text.split('[全文已注入]').length - 1, 2, '恰好两个节点全文注入')

// 总注入字符在预算口径内：fullText 计入 used 的部分 <= 24000，整体返回文本也不超过预算。
const fullChars = (text.match(/\[全文已注入\]/g) || []).length
assert.ok(fullChars >= 1)
assert.ok(text.length <= INJECT_LIMIT, `整体注入长度 ${text.length} 应不超过 ${INJECT_LIMIT}`)
// 且正文总长确实超过预算（确认该场景真的触发了超额分支）
const totalBody = big.nodes.reduce((sum, n) => sum + n.body.length, 0)
assert.ok(totalBody > INJECT_LIMIT, `fixture 正文合计 ${totalBody} 应超过 ${INJECT_LIMIT}`)

// --- 场景 2：3 × 12000：只有第一个节点能全文，后续全部降级 ---------------------------
const huge = base('huge', [node('h1', null, 12000), node('h2', null, 12000), node('h3', null, 12000)])
const hugeText = renderOutline([huge], null, { huge: 'full' })
assert.ok(hugeText.includes('PRIVATE_BODY_h1_START') && hugeText.includes('PRIVATE_BODY_h1_END'), '首节点全文')
assert.ok(!hugeText.includes('PRIVATE_BODY_h2_START'), '第二节点超出预算应降级')
assert.ok(!hugeText.includes('PRIVATE_BODY_h3_START'), '第三节点超出预算应降级')
assert.ok(!hugeText.includes('临时按摘要给'), '无整库回退提示')
assert.equal(hugeText.split('全文额度不足，本节点暂按需读取').length - 1, 2, '两个超出节点带降级提示')
assert.ok(hugeText.length <= INJECT_LIMIT, `整体注入长度 ${hugeText.length} 应不超过 ${INJECT_LIMIT}`)

// --- 场景 3：单库 under budget 全量全文不变 -----------------------------------------
const small = base('small', [node('s1', null, 100), node('s2', 's1', 100), node('s3', null, 100)])
const smallText = renderOutline([small], null, { small: 'full' })
assert.ok(smallText.includes('—— 全文'), 'under budget 整库仍走全文分支')
assert.ok(smallText.includes('PRIVATE_BODY_s1_START') && smallText.includes('PRIVATE_BODY_s2_START')
  && smallText.includes('PRIVATE_BODY_s3_START'), '全部正文注入')
assert.ok(!smallText.includes('分层注入'), 'under budget 不进入逐节点装填分支')
assert.ok(!smallText.includes('全文额度不足'), 'under budget 无降级提示')
assert.equal(smallText, renderOutline([small], null, { small: 'full' }), '输出字节稳定')

// --- 场景 4：nodeInject 覆写仍生效 ---------------------------------------------------
// 整库默认 full 时，节点覆写 index 仍只给摘要；整库超额时覆写依然优先于默认。
const overrideText = renderOutline([big], null, { big: 'full' }, { big: { a: 'index' } })
assert.ok(!overrideText.includes('PRIVATE_BODY_a_START'), 'nodeInject index 覆写仍生效')
assert.ok(overrideText.includes('PRIVATE_BODY_b_START'), '其余节点按整库 full 装入全文')
assert.ok(overrideText.includes('PRIVATE_BODY_c_START'), 'a 让出的预算使 c 也能全文')
// 整库默认 index 时，节点覆写 full 仍按原逻辑逐节点装填（renderMixedBase 旧分支）。
const mixedText = renderOutline([small], null, {}, { small: { s1: 'full' } })
assert.ok(mixedText.includes('PRIVATE_BODY_s1_START'), 'nodeInject full 覆写生效')
assert.ok(!mixedText.includes('PRIVATE_BODY_s2_START'), '未覆写节点保持按需摘要')
assert.ok(mixedText.includes('分层注入'), '覆写分支标题不变')

// --- 场景 5：always 节点 3000 字额度语义不受影响 -------------------------------------
// 按需路径下 always 节点（父节点缺失、未被索引游走标记 emitted）仍走常驻块，超 3000 降级提示。
const alwaysBase = {
  id: 'always', name: '常驻测试库', links: [],
  nodes: [
    { id: 'p1', parent: null, title: '根', body: '根正文' },
    { id: 'aw1', parent: 'missing-parent', title: '常驻一', body: 'A'.repeat(2500), inject: 'always' },
    { id: 'aw2', parent: 'missing-parent', title: '常驻二', body: 'B'.repeat(2500), inject: 'always' },
  ],
}
const alwaysText = renderOutline([alwaysBase], null, {})
assert.ok(alwaysText.includes('【常驻注入（inject=always）】'), 'always 块仍出现')
assert.ok(alwaysText.includes('A'.repeat(2500)), '3000 额度内常驻节点注入全文')
assert.ok(alwaysText.includes('常驻正文超额度，请用 devkb_read 读取'), '超出 3000 额度的常驻节点降级提示')

// --- 场景 6：rejected 节点默认从注入中排除（全文/混合/索引/常驻），子节点与正常节点保留 -----
// rejected 节点是用户否证的结论：标题、正文、id 与相关 links 都不得进入注入文本；
// 它的非 rejected 子节点仍按层级显示，避免连带吞掉在用知识。
const rejBase = {
  id: 'rej', name: '排除测试库',
  links: [
    { from: 'live1', to: 'rej1', note: 'REJECTED_LINK_note' },
    { from: 'live1', to: 'live2', note: '正常关联' },
  ],
  nodes: [
    { id: 'live1', parent: null, title: '正常节点', body: 'NORMAL_BODY_live1\n什么时候该想起它：查阅 live1' },
    { id: 'live2', parent: null, title: '另一个正常', body: 'NORMAL_BODY_live2\n什么时候该想起它：查阅 live2' },
    { id: 'rej1', parent: null, title: 'REJECTED_TITLE_rej1', layer: 'rejected',
      body: 'REJECTED_BODY_rej1\n什么时候该想起它：REJECTED_TRIGGER_rej1' },
    { id: 'rej-child', parent: 'rej1', title: '被排除节点的正常子节点',
      body: 'NORMAL_BODY_child\n什么时候该想起它：查阅 rej-child' },
    { id: 'rej-always', parent: 'missing-parent', title: 'REJECTED_TITLE_always', layer: 'rejected',
      inject: 'always', body: 'REJECTED_BODY_always'.repeat(10) },
    { id: 'live-always', parent: 'missing-parent', title: '正常常驻节点', inject: 'always',
      body: 'NORMAL_ALWAYS_BODY_live' },
  ],
}
const rejectTokens = ['rej1', 'rej-always', 'REJECTED_TITLE_rej1', 'REJECTED_BODY_rej1',
  'REJECTED_TRIGGER_rej1', 'REJECTED_TITLE_always', 'REJECTED_BODY_always', 'REJECTED_LINK_note']
const assertNoRejected = (out, label) => {
  for (const token of rejectTokens) assert.ok(!out.includes(token), `${label} 不得包含 rejected 内容 ${token}`)
}

// 索引（默认）模式
const rejIndex = renderOutline([rejBase], null, {})
assertNoRejected(rejIndex, '索引注入')
assert.ok(rejIndex.includes('live1  正常节点') || rejIndex.includes('live1  正常节点 —'), '普通节点正常进入索引')
assert.ok(rejIndex.includes('正常关联'), '未指向 rejected 的关联保留')
assert.ok(rejIndex.includes('查阅 rej-child'), '被排除节点的正常子节点仍以摘要显示')
assert.ok(rejIndex.includes('NORMAL_ALWAYS_BODY_live'), '常驻块中普通 always 节点仍注入')
assert.ok(rejIndex.includes('【常驻注入（inject=always）】'), '常驻块仍出现')
assert.ok(!/父节点缺失[\s\S]*rej-always/.test(rejIndex), 'rejected 节点不作为父节点缺失条目出现')
assert.ok(!rejIndex.includes('REJECTED'), '索引注入不出现任何 REJECTED 标记')

// 全文模式（under budget 走 flattenBase）
const rejFull = renderOutline([rejBase], null, { rej: 'full' })
assertNoRejected(rejFull, '全文注入')
assert.ok(rejFull.includes('—— 全文'), '正常全文仍走全文分支')
assert.ok(rejFull.includes('NORMAL_BODY_live1') && rejFull.includes('NORMAL_BODY_live2'), '普通节点正文照常注入')
assert.ok(rejFull.includes('NORMAL_BODY_child'), '被排除节点的正常子节点正文照常注入')
// 全文分支不渲染常驻块（既有行为）；只确认 rejected 常驻节点不在其中。

// 混合模式（nodeInject 覆写走 renderMixedBase）
const rejMixed = renderOutline([rejBase], null, {}, { rej: { live1: 'full' } })
assertNoRejected(rejMixed, '混合注入')
assert.ok(rejMixed.includes('分层注入') && rejMixed.includes('NORMAL_BODY_live1'), '混合模式普通节点全文生效')
assert.ok(rejMixed.includes('正常关联'), '混合模式保留正常关联')
assert.ok(rejMixed.includes('查阅 rej-child'), '混合模式保留被排除节点的正常子节点（默认索引摘要）')

// 超大 rejected 正文不得把整库的 full 注入推入超额降级分支（排除要在预算判断之前生效）
const hugeRejected = {
  id: 'hugerej', name: '巨量排除库', links: [],
  nodes: [
    ...rejBase.nodes.filter((node) => node.layer !== 'rejected'),
    { id: 'rej-huge', parent: null, title: 'REJECTED_TITLE_huge', layer: 'rejected', body: 'R'.repeat(30000) },
  ],
}
const rejHugeFull = renderOutline([hugeRejected], null, { hugerej: 'full' })
const checkHugeRejected = (out) => {
  assert.ok(!out.includes('REJECTED_TITLE_huge') && !out.includes('rej-huge') && !out.includes('R'.repeat(100)), '超大 rejected 节点不得注入')
  assert.ok(out.includes('—— 全文') && !out.includes('全文额度不足'), 'rejected 正文不计入全库预算判断')
  assert.ok(out.includes('NORMAL_BODY_live1'), '排除 rejected 后普通节点仍全文注入')
}
checkHugeRejected(rejHugeFull)

console.log('inject budget: per-node filling over 24000, degradation hint, budget cap, under-budget full unchanged, node overrides, always quota and rejected exclusion passed')
