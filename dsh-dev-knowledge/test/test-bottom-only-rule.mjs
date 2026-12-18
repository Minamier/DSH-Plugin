// 最底层入库规则测试（临时 root + 临时 base，不碰真实知识库）：
//   a) 任意层级都能新建分类（顶层/二级/最底层）
//   b) 知识节点 parent=非最底层顶层分类 → 自动归到最底层分类（不等于顶层）且分类 isBottomCategory=true
//   c) autoParent:false 且 parent=顶层 → 拒绝（错误信息含 store.js 的提示关键字）
//   d) parent=最底层分类 → 成功且 node.parent === 该 id
//   e) 不传 parent → 自动落到最底层分类
//
// 运行：node test/test-bottom-only-rule.mjs

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { newBase, pathFor, saveBase, loadBase, upsertNode, isBottomCategory, isBottomParent } from '../lib/store.js'
import {
  createCategory as svcCreateCategory,
  createNode as svcCreateNode,
} from '../lib/brain/service.js'
import { isolateProcess } from './test-support.mjs'

let passed = 0
let failed = 0
function check(name, ok, detail) {
  if (ok) {
    passed += 1
    console.log('  ok   ' + name)
  } else {
    failed += 1
    console.log('  FAIL ' + name + (detail !== undefined ? '  <- ' + String(detail) : ''))
  }
}
function show(v) {
  try { return JSON.stringify(v) } catch { return String(v) }
}

const isolation = isolateProcess('bottom-only-rule')
const cwd = mkdtempSync(join(tmpdir(), 'devkb-bottom-rule-'))
process.env.DSH_DEV_KNOWLEDGE_ROOT = cwd
console.log('workspace: ' + cwd)

try {
  // --- store 层：upsertNode / isBottomCategory ---
  console.log('store layer')
  {
    const b = newBase('bt-store', 'BtStore', '根', '根正文')
    // 根 n1 是默认顶层节点
    const top = upsertNode(b, { title: '顶层分类', body: '', parent: null, kind: 'category' }).node
    check('upsertNode 顶层分类 parent=null', top.parent === null && top.kind === 'category', show(top))

    const mid = upsertNode(b, { title: '二级分类', body: '', parent: top.id, kind: 'category' }).node
    check('upsertNode 二级分类挂到顶层', mid.parent === top.id, show(mid))

    // 此时顶层下面有分类子节点 → 顶层不是最底层分类
    check('有子分类的顶层不是最底层分类', isBottomCategory(b, top) === false)
    check('二级（尚无子分类）是最底层分类', isBottomCategory(b, mid) === true)
    check('isBottomParent(顶层)=false', isBottomParent(b, top.id) === false)
    check('isBottomParent(最底层分类)=true', isBottomParent(b, mid.id) === true)

    // 知识节点直接挂到最底层二级分类：成功
    const k1 = upsertNode(b, { title: '知识一', body: '正文', parent: mid.id, kind: 'knowledge' })
    check('知识节点挂最底层分类成功', k1.created === true && k1.node.parent === mid.id && k1.node.kind === 'knowledge', show(k1))

    // 知识节点挂到非最底层顶层分类（autoParent 默认）：自动下沉到最底层分类
    const k2 = upsertNode(b, { title: '知识二', body: '正文', parent: top.id, kind: 'knowledge' })
    check('知识节点挂非最底层分类不会直接落到顶层', k2.node.parent !== top.id, show(k2.node))
    const cat2 = b.nodes.find((n) => n.id === k2.node.parent)
    check('自动归到的 parent 是分类且为最底层', !!cat2 && cat2.kind === 'category' && isBottomCategory(b, cat2), show(cat2))

    // autoParent:false 且 parent=顶层 → 抛错，错误信息含关键字
    let err = null
    try {
      upsertNode(b, { title: '非法', body: '', parent: top.id, kind: 'knowledge', autoParent: false })
    } catch (e) { err = e }
    check('upsertNode autoParent:false + 非最底层 → 抛错', !!err,
      err ? null : 'no error thrown')
    check('错误信息含 "bottom-level category" 关键字',
      !!err && /bottom-level category/i.test(String(err.message || '')), err && err.message)

    // 未声明 kind 的通用写入仍允许任意 parent（保持旧行为）
    const generic = upsertNode(b, { title: '通用节点', body: '', parent: top.id })
    check('未声明 kind 的通用节点仍可挂顶层（旧行为保持）', generic.node.parent === top.id, show(generic.node))
  }

  // --- 没有分类节点时：知识节点自动新建「未分类」最底层分类 ---
  console.log('empty base / implicit category')
  {
    const b = newBase('bt-empty', 'BtEmpty', '根', '根正文')
    const k = upsertNode(b, { title: '无分类知识', body: '', parent: null, kind: 'knowledge' })
    const cat = b.nodes.find((n) => n.id === k.node.parent)
    check('空库 parent=null 自动落到最底层位置（不挂在顶层 null）', !!cat && k.node.parent !== null && isBottomCategory(b, cat) === true, show(cat))
    check('未新建多余分类（沿用库自带根节点）', b.nodes.filter((n) => n.kind === 'category').length === 0, show(b.nodes.map((n) => ({ id: n.id, kind: n.kind, parent: n.parent }))))
  }

  // --- service 层：createCategory / createNode ---
  console.log('service layer')
  const b = newBase('bt-svc', 'BtSvc', '根', '根正文')
  await saveBase(pathFor(cwd, b.id), b)
  const load = async () => (await loadBase(cwd, b.id)).base

  // a) 三级分类都能创建
  const topCat = await svcCreateCategory(cwd, { baseId: b.id, title: '顶层父', body: '', parent: null })
  check('service createCategory 顶层(parent:null)', topCat.action === 'added' && topCat.created === true && topCat.node.parent === null && topCat.node.kind === 'category', show(topCat))
  const subCat = await svcCreateCategory(cwd, { baseId: b.id, title: '二级子', body: '', parent: topCat.node.id })
  check('service createCategory 二级(parent:顶层)', subCat.node.parent === topCat.node.id, show(subCat.node))
  const leafCat = await svcCreateCategory(cwd, { baseId: b.id, title: '最底层', body: '', parent: subCat.node.id })
  check('service createCategory 最底层(parent:二级)', leafCat.node.parent === subCat.node.id, show(leafCat.node))
  {
    const cur = await load()
    check('落盘后：顶层与二级都有分类子节点（非最底层），三级是最底层分类',
      isBottomCategory(cur, cur.nodes.find((n) => n.id === topCat.node.id)) === false
      && isBottomCategory(cur, cur.nodes.find((n) => n.id === subCat.node.id)) === false
      && isBottomCategory(cur, cur.nodes.find((n) => n.id === leafCat.node.id)) === true)
  }

  // b) createNode parent=非最底层顶层分类 → 归到最底层分类
  const auto = await svcCreateNode(cwd, { baseId: b.id, title: '自动归位知识', body: '正文', parent: topCat.node.id })
  check('service createNode 顶层 return action=added', auto.action === 'added' && auto.created === true, show({ action: auto.action, created: auto.created }))
  check('service createNode parent 不等于顶层 id', auto.node && auto.node.parent !== topCat.node.id, 'node.parent=' + (auto.node && auto.node.parent) + ' top=' + topCat.node.id)
  check('service createNode 返回 category 是新建最底层分类或已有最底层',
    !!auto.category && auto.category.kind === 'category', show(auto.category))
  {
    const cur = await load()
    const catNode = cur.nodes.find((n) => n.id === auto.node.parent)
    check('落盘后 node.parent 对应节点为最底层分类', !!catNode && isBottomCategory(cur, catNode), show(catNode))
    // 要么是 autoCategory（新建的），要么是已有最底层分类（subCat 下已有 leafCat）
    const isAuto = !!auto.autoCategory && auto.autoCategory.id === auto.node.parent
    check('归位分类来自 autoCategory 或已有最底层分类', isAuto || auto.node.parent === subCat.node.id || auto.node.parent === leafCat.node.id,
      'parent=' + auto.node.parent + ' autoCategory=' + show(auto.autoCategory))
  }

  // c) createNode parent=顶层 + autoParent:false → 拒绝
  let rej = null
  try {
    await svcCreateNode(cwd, { baseId: b.id, title: '非法层级', body: 'x', parent: topCat.node.id, autoParent: false })
  } catch (e) { rej = e }
  check('service createNode autoParent:false + 非最底层 → 抛错', !!rej, rej ? null : 'no error thrown')
  check('拒绝错误信息含 store.js 关键字',
    !!rej && /bottom-level category/i.test(String(rej.message || '')), rej && rej.message)

  // d) createNode parent=最底层分类 → 成功且 node.parent === 该 id
  const direct = await svcCreateNode(cwd, { baseId: b.id, title: '挂最底层', body: '正文', parent: leafCat.node.id })
  check('service createNode parent=最底层分类 → 成功且 parent 保持该 id',
    direct.action === 'added' && direct.node.parent === leafCat.node.id, show({ action: direct.action, parent: direct.node && direct.node.parent, want: leafCat.node.id }))

  // e) createNode 不传 parent → 自动落到最底层分类
  const noParent = await svcCreateNode(cwd, { baseId: b.id, title: '不传父级', body: '正文' })
  {
    const cur = await load()
    const catNode = cur.nodes.find((n) => n.id === noParent.node.parent)
    check('service createNode 不传 parent → 落到最底层分类',
      noParent.action === 'added' && !!catNode && isBottomCategory(cur, catNode), show({ parent: noParent.node.parent, cat: catNode }))
  }

  check(`汇总：${passed} passed, ${failed} failed`, failed === 0)
  if (failed > 0) process.exitCode = 1
} finally {
  rmSync(cwd, { recursive: true, force: true })
}
