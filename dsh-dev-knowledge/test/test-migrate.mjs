// 三级层级迁移幂等测试（临时目录，不触碰真实知识数据）。
// 运行：node test/test-migrate.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { migrateBase, migrateHierarchy } from '../lib/migrate.js'

let passed = 0
let failed = 0
function check(label, condition, detail) {
  if (condition) { passed += 1; console.log('  ok   ' + label) }
  else { failed += 1; console.log('  FAIL ' + label + (detail ? '  <- ' + detail : '')) }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-kb-migrate-'))
try {
  // 1) 纯函数：直挂顶层知识点迁入二级分类
  const base = {
    version: 1,
    id: 'rules',
    name: '演示',
    nodes: [
      { id: 'r-project', title: '项目规范', kind: 'category', parent: null },
      { id: 'n1', title: '串行队列', kind: 'knowledge', parent: null },
      { id: 'c1', title: '已被正确挂载', kind: 'knowledge', parent: 'r-project' },
    ],
    links: [],
  }
  const before = base.nodes.length
  const first = migrateBase(base, 'rules')
  const movedNode = base.nodes.find((n) => n.id === 'n1')
  check('直挂顶层知识点被迁入二级分类', first.changed === true && movedNode.parent === 'r-project', JSON.stringify(first))
  check('已正确挂载的节点不动', base.nodes.find((n) => n.id === 'c1').parent === 'r-project')
  check('迁移后节点数不变', base.nodes.length === before, `${before} -> ${base.nodes.length}`)
  const second = migrateBase(base, 'rules')
  check('二次迁移幂等 changed=false', second.changed === false, JSON.stringify(second))

  // 2) 文件级：migrateHierarchy 写盘 + 二次幂等
  const root = path.join(tmp, 'kb')
  fs.mkdirSync(root, { recursive: true })
  const fileBase = {
    version: 1,
    id: 'rules',
    name: '笔记',
    nodes: [
      { id: 'r-project', title: '项目规范', kind: 'category', parent: null },
      { id: 'n1', title: '入库核对', kind: 'knowledge', parent: null },
    ],
    links: [],
  }
  fs.writeFileSync(path.join(root, 'rules.json'), JSON.stringify(fileBase, null, 2))
  const rep1 = await migrateHierarchy(root)
  const after1 = JSON.parse(fs.readFileSync(path.join(root, 'rules.json'), 'utf8'))
  const nodeCount = after1.nodes.length
  check('migrateHierarchy 首次 changed=true', rep1.changed === true, JSON.stringify(rep1))
  check('写盘后 n1.parent 为二级分类', after1.nodes.find((n) => n.id === 'n1').parent === 'r-project')
  check('写盘后节点数不变', nodeCount === fileBase.nodes.length, `${fileBase.nodes.length} -> ${nodeCount}`)
  const rep2 = await migrateHierarchy(root)
  const after2 = JSON.parse(fs.readFileSync(path.join(root, 'rules.json'), 'utf8'))
  check('migrateHierarchy 二次 changed=false', rep2.changed === false, JSON.stringify(rep2))
  check('二次迁移节点数不变', after2.nodes.length === nodeCount)
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}

console.log('\n' + passed + ' passed, ' + failed + ' failed')
process.exit(failed ? 1 : 0)
