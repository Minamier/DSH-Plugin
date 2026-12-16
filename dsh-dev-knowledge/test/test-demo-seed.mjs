import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildDemoData, renderPanelHtml, HOME_CATEGORY_ORDER, FIXED_SUBCATEGORY_ORDER, WELCOME_BASE_ID } from '../lib/panel.js'
import { DIRNAME, pathFor, saveBase } from '../lib/store.js'
import { isolateProcess } from './test-support.mjs'

/** 从 demo.html 的 #demo-data 标签里取出官方三卡数据（rules / solutions / apps）。 */
async function demoCategories() {
  const html = await readFile(new URL('../demo.html', import.meta.url), 'utf8')
  const marker = '<script id="demo-data" type="application/json">'
  const start = html.indexOf(marker)
  assert.ok(start >= 0, 'demo.html must carry the #demo-data script tag')
  const from = start + marker.length
  const end = html.indexOf('</script>', from)
  assert.ok(end > from, '#demo-data script tag must close')
  const data = JSON.parse(html.slice(from, end))
  return (data.categories || []).filter((cat) => ['rules', 'solutions', 'apps'].includes(cat.id))
    .slice()
    .sort((a, b) => ['rules', 'solutions', 'apps'].indexOf(a.id) - ['rules', 'solutions', 'apps'].indexOf(b.id))
}

/** demo 类目 → 工作区库文件（与 demo.html 同源、字段与 store.js 的 base 一致）。 */
function toBaseFile(cat) {
  const at = cat.at || '2026-12-16 00:53'
  return {
    version: 1,
    id: cat.id,
    name: cat.name,
    description: cat.description || '',
    icon: cat.icon || 'library',
    cover: cat.cover || cat.id,
    at,
    nodes: (cat.nodes || []).map((n) => ({
      id: n.id,
      parent: n.parent == null ? null : n.parent,
      title: n.title || '',
      body: n.body || '',
      at: n.at || at,
      keywords: Array.isArray(n.keywords) ? n.keywords.slice() : [],
    })),
    links: (cat.links || []).map((l) => ({ from: l.from, to: l.to, ...(l.note ? { note: l.note } : {}) })),
  }
}

/** 从页面里取出 #demo-data 的 JSON 文本并解析（与客户端 JSON.parse 用的是同一段）。 */
function injectedData(html) {
  const marker = '<script id="demo-data" type="application/json">'
  const start = html.indexOf(marker)
  assert.ok(start >= 0, 'page must carry the #demo-data script tag')
  const from = start + marker.length
  const end = html.indexOf('</script>', from)
  assert.ok(end > from, '#demo-data script tag must close')
  return JSON.parse(html.slice(from, end))
}

// 隔离工作区 + 隔离灵枢投影（同 test-panel-route.mjs 的写法，不依赖本机 ~/.dsh/.dsh-memory）。
const isolation = isolateProcess('demo-seed')
const cwd = await mkdtemp(join(tmpdir(), 'kb-demo-seed-'))
process.env.MDCG_STATE_ROOT = join(cwd, 'no-lingshu-state')
process.env.DSH_DEV_KNOWLEDGE_ROOT = cwd

try {
  assert.deepEqual(HOME_CATEGORY_ORDER, ['rules', 'solutions', 'apps'], 'home category order is fixed to rules → solutions → apps')
  const cats = await demoCategories()
  assert.deepEqual(cats.map((c) => c.id), ['rules', 'solutions', 'apps'], 'demo.html #demo-data carries exactly the three categories in order')
  assert.deepEqual(cats.map((c) => c.name), ['规则', '方案', '应用'], 'the three categories are named 规则/方案/应用 in order')
  // 二层子分类固定顺序配置与 demo.html 三个类目库的根节点 id 及顺序一致。
  assert.ok(FIXED_SUBCATEGORY_ORDER && typeof FIXED_SUBCATEGORY_ORDER === 'object' && !Array.isArray(FIXED_SUBCATEGORY_ORDER), 'lib/panel.js must export FIXED_SUBCATEGORY_ORDER')
  for (const cat of cats) {
    const fixedIds = FIXED_SUBCATEGORY_ORDER[cat.id]
    assert.ok(Array.isArray(fixedIds), `FIXED_SUBCATEGORY_ORDER.${cat.id} must be an id array`)
    const demoRootIds = cat.nodes.filter((n) => !n.parent).map((n) => n.id)
    assert.deepEqual(fixedIds, demoRootIds, `FIXED_SUBCATEGORY_ORDER.${cat.id} must match demo.html #demo-data root ids in order (got ${JSON.stringify(fixedIds)} vs ${JSON.stringify(demoRootIds)})`)
  }

  // 1) 工作区同时有 welcome 与 demo 三个类目库（即 H:\DSH\github\.dsh-dev-knowledge 的真实形态）。
  //    故意以「逆序」写入界/selection，验证输出顺序不依赖文件创建顺序或 selection 顺序。
  await saveBase(pathFor(cwd, WELCOME_BASE_ID), {
    version: 1, id: WELCOME_BASE_ID, name: '怎么用这个知识库',
    description: '使用说明', cover: WELCOME_BASE_ID,
    nodes: [{ id: 'n1', parent: null, title: '这个知识库是什么', body: '', at: '2026-12-16 10:30' }],
    links: [],
  })
  for (const cat of cats.slice().reverse()) {
    await saveBase(pathFor(cwd, cat.id), toBaseFile(cat))
  }
  await writeFile(join(cwd, DIRNAME, 'selection.json'), JSON.stringify({ enabled: ['apps', 'rules', 'solutions', 'welcome'], order: ['apps', 'welcome', 'solutions', 'rules'] }))

  const direct = await buildDemoData(cwd)
  const ids = direct.categories.map((c) => c.id)
  assert.deepEqual(ids, ['rules', 'solutions', 'apps'], 'home categories are exactly the three cards in fixed order, welcome filtered (got ' + ids.join(',') + ')')
  assert.ok(!ids.includes(WELCOME_BASE_ID), 'welcome base must not become a home category card even when present on disk')
  // 三张类目卡的 id / 名称 / 节点数 / links 与 demo 一致。
  for (const cat of cats) {
    const category = direct.categories.find((c) => c.id === cat.id)
    assert.ok(category, `category ${cat.id} must be present`)
    assert.equal(category.name, cat.name, `category ${cat.id} name is ${cat.name}`)
    assert.equal(category.file, '.dsh-dev-knowledge/' + cat.id + '.json', `category ${cat.id} file points at the workspace base file`)
    assert.equal(category.nodes.length, cat.nodes.length, `category ${cat.id} keeps every node (${cat.nodes.length})`)
    assert.equal(category.links.length, cat.links.length, `category ${cat.id} keeps every link (${cat.links.length})`)
    assert.equal(category.cover, cat.cover || cat.id, `category ${cat.id} keeps its cover`)
    // 题目（有 parent 的节点）与子分类（parent 为 null 的节点）数量与 demo 一致。
    assert.equal(category.nodes.filter((n) => n.parent).length, cat.nodes.filter((n) => n.parent).length, `category ${cat.id} keeps its item count`)
    assert.equal(category.nodes.filter((n) => !n.parent).length, cat.nodes.filter((n) => !n.parent).length, `category ${cat.id} keeps its root count`)
  }
  assert.ok(!direct.categories.some((c) => c.id === WELCOME_BASE_ID), 'welcome stays out of the home category cards')

  // 二层子分类固定顺序随 buildDemoData 输出，且必须是独立深拷贝（修改返回值不污染导出配置与后续调用）。
  assert.ok(direct.fixedSubcategories && typeof direct.fixedSubcategories === 'object' && !Array.isArray(direct.fixedSubcategories), 'buildDemoData must return fixedSubcategories')
  assert.deepEqual(direct.fixedSubcategories, FIXED_SUBCATEGORY_ORDER, 'buildDemoData.fixedSubcategories must deep-equal FIXED_SUBCATEGORY_ORDER')
  assert.notEqual(direct.fixedSubcategories, FIXED_SUBCATEGORY_ORDER, 'fixedSubcategories must be a fresh object, not the exported config itself')
  for (const catId of HOME_CATEGORY_ORDER) {
    assert.notEqual(direct.fixedSubcategories[catId], FIXED_SUBCATEGORY_ORDER[catId], `fixedSubcategories.${catId} must be an independent array copy`)
  }
  const directSnap = JSON.stringify(direct.fixedSubcategories)
  direct.fixedSubcategories.rules.push('r-mutated')
  direct.fixedSubcategories.rules[0] = 'r-mutated-first'
  assert.equal(JSON.stringify(FIXED_SUBCATEGORY_ORDER), JSON.stringify(JSON.parse(directSnap)), 'mutating returned fixedSubcategories must not change FIXED_SUBCATEGORY_ORDER')
  const directAgain = await buildDemoData(cwd)
  assert.deepEqual(directAgain.fixedSubcategories, JSON.parse(directSnap), 'a later buildDemoData call must return the unmutated config copy')

  // 2) 经 renderPanelHtml（/panel 走的同一条路径）：注入的数据与 buildDemoData 一致，恰为三张卡且顺序固定。
  const html = await renderPanelHtml(cwd)
  const injected = injectedData(html)
  const injectedIds = injected.categories.map((c) => c.id)
  assert.deepEqual(injectedIds, ['rules', 'solutions', 'apps'], '/panel injected categories are exactly rules/solutions/apps in order')
  assert.deepEqual(injectedIds, ids, 'renderPanelHtml injects the same categories as buildDemoData')
  // 缺省 root 回退 knowledgeRoot()：未显式传参时也读取同一份全局知识，不再依赖工作区。
  const defaultData = await buildDemoData()
  assert.deepEqual(defaultData.categories.map((c) => c.id), ['rules', 'solutions', 'apps'],
    'buildDemoData() without a root reads the global knowledge root from DSH_DEV_KNOWLEDGE_ROOT')
  const defaultHtml = await renderPanelHtml()
  assert.deepEqual(injectedData(defaultHtml).categories.map((c) => c.id), ['rules', 'solutions', 'apps'],
    'renderPanelHtml() without a root reads the same global knowledge root')
  assert.ok(!injectedIds.includes(WELCOME_BASE_ID), '/panel injected categories must not include welcome')
  assert.ok(injected.fixedSubcategories && typeof injected.fixedSubcategories === 'object' && !Array.isArray(injected.fixedSubcategories), '/panel injected #demo-data must carry fixedSubcategories')
  assert.deepEqual(injected.fixedSubcategories, FIXED_SUBCATEGORY_ORDER, '/panel injected fixedSubcategories must match FIXED_SUBCATEGORY_ORDER')
  for (const catId of HOME_CATEGORY_ORDER) {
    assert.ok(Array.isArray(injected.fixedSubcategories[catId]), `/panel injected fixedSubcategories.${catId} must be an array`)
  }
  for (const want of ['规则', '方案', '应用']) {
    assert.ok(html.includes(want), `/panel output must carry the category name ${want}`)
  }
  assert.match(html, /id="home-body"/, 'panel output must keep the #home-body container')

  // 3) 缺失类目文件时，面板只显示存在的库（不伪造空壳卡）——真实数据优先，不覆盖用户数据；
  //    且 welcome 单独存在时首页 categories 为空（welcome 不出类目卡）。
  const partial = await mkdtemp(join(tmpdir(), 'kb-demo-seed-partial-'))
  try {
    await saveBase(pathFor(partial, WELCOME_BASE_ID), {
      version: 1, id: WELCOME_BASE_ID, name: '怎么用这个知识库', nodes: [{ id: 'n1', parent: null, title: 't', body: '' }], links: [],
    })
    const partialData = await buildDemoData(partial)
    assert.deepEqual(partialData.categories.map((c) => c.id), [], 'a root without seed files must gain no fabricated categories and welcome is filtered out')
    // 只存在其中一个类目（apps）时，只注入那一张卡，不补空壳。
    await saveBase(pathFor(partial, 'apps'), toBaseFile(cats.find((c) => c.id === 'apps')))
    const onlyApps = await buildDemoData(partial)
    assert.deepEqual(onlyApps.categories.map((c) => c.id), ['apps'], 'only existing category files become cards; no shell cards are fabricated')
  } finally {
    await rm(partial, { recursive: true, force: true })
  }

  console.log('demo seed: home categories fixed to rules/solutions/apps (welcome filtered), order independent of selection/creation order, node/link parity with demo.html, fixed subcategory order parity/deep-copy/injection, /panel injection and no fabricated categories passed')
} finally {
  await rm(cwd, { recursive: true, force: true })
}
