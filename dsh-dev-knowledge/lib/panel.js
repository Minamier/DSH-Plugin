/**
 * 把插件全局知识库（插件根目录下的 .dsh-dev-knowledge/*.json）与只读投影「灵枢」组装成
 * demo.html 期望的 DATA 形状。
 *
 * demo.html 自身不改：服务端把 demo-data 这个 JSON script 标签的内容替换成真实数据，
 * 于是左侧「中枢苏达」打开的是一个同源 iframe，显示的就是 demo 的界面，数据来自全局知识库，
 * 不随工作区选择变化。
 */

import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { listBases } from './store.js'
import { readNames, isDiaryBase } from './state.js'
import { readLingshuBase, LINGSHU_BASE_ID } from './lingshu.js'
import { knowledgeRoot } from './home.js'

/** 保留给灵枢以外三个类目的默认图标/封面；新类目用兜底值。 */
const DEFAULT_ICON = 'library'

/** 从 lib/panel-config.json 读固定顺序配置：首页类目卡顺序与固定大类下的二层子分类顺序。 */
const PANEL_CONFIG = JSON.parse(readFileSync(new URL('./panel-config.json', import.meta.url), 'utf8'))

/**
 * 首页类目卡的固定顺序：规则 → 方案 → 应用（由 panel-config.json 的 homeCategories 决定）。
 * 首页只列这固定三类，不依赖 selection.json 的 order/readOrder、不随 id 字典序漂移，
 * 也不把其它自定义库排进首页。
 */
export const HOME_CATEGORY_ORDER = PANEL_CONFIG.homeCategories.slice()

/** 各固定大类下二层子分类卡的固定顺序（根节点 id 列表，按配置顺序置顶，缺失的 id 不伪造）。 */
export const FIXED_SUBCATEGORY_ORDER = PANEL_CONFIG.fixedSubcategories || {}

/** 配置对象拷贝：避免调用方与模块共享可变引用。 */
function cloneFixedSubcategories() {
  const out = {}
  for (const [categoryId, ids] of Object.entries(FIXED_SUBCATEGORY_ORDER)) {
    out[categoryId] = Array.isArray(ids) ? ids.slice() : []
  }
  return out
}

/** welcome（怎么用这个知识库）仍由 seed.js 写入磁盘并参与其它功能，但不进入首页类目卡。 */
export const WELCOME_BASE_ID = 'welcome'

/** 本地日期 YYYY-MM-DD（today 的取值）。 */
function localDate() {
  const now = new Date()
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/** 取一个 base 的最近时间（节点 at 的最大值，忽略空值）。 */
function baseAt(base) {
  const values = (base.nodes || [])
    .map((node) => (typeof node.at === 'string' ? node.at.trim() : ''))
    .filter(Boolean)
    .sort()
  return values.length ? values[values.length - 1] : ''
}

/** 把 base 的一个节点压成 demo 期望的节点形状（保留 id/parent/title/body/at/关键词）。 */
function mapNode(node) {
  const keywords = Array.isArray(node.keywords)
    ? node.keywords.slice()
    : (node.meta && Array.isArray(node.meta.tags) ? node.meta.tags.slice() : [])
  return {
    id: String(node.id ?? ''),
    parent: node.parent == null ? null : String(node.parent),
    title: typeof node.title === 'string' ? node.title : '',
    body: typeof node.body === 'string' ? node.body : '',
    at: typeof node.at === 'string' ? node.at : '',
    keywords,
    archived: false,
  }
}

/** 把 base 的链接压成 demo 期望的链接形状。 */
function mapLink(link) {
  return {
    from: String(link?.from ?? ''),
    to: String(link?.to ?? ''),
    note: typeof link?.note === 'string' ? link.note : '',
  }
}

/**
 * 灵枢投影 → demo 里 lingshu 字段。
 * `readLingshuBase()` 失败或 base 为 null 时返回 undefined（不输出该字段）。
 */
async function buildLingshu() {
  // 测试与无灵枢环境：指向一个不存在的 state root，或读失败，都返回 base:null。
  try {
    const { base } = await readLingshuBase()
    if (!base) return undefined
    const nodes = (base.nodes || []).map((node) => ({
      id: String(node.id ?? ''),
      parent: node.parent == null ? null : String(node.parent),
      title: typeof node.title === 'string' ? node.title : '',
      body: typeof node.body === 'string' ? node.body : '',
      at: typeof node.at === 'string' ? node.at : '',
      layer: typeof node.layer === 'string' ? node.layer : '',
      readOnly: true,
      meta: node.meta || null,
      keywords: node.meta && Array.isArray(node.meta.tags) ? node.meta.tags.slice() : [],
      archived: false,
    }))
    // layerCounts：按 layer 汇总节点数（分组头 ls-group-* 不算实体节点，但保留在题目要求的 nodes 里）。
    const layerCounts = {}
    for (const node of nodes) {
      const layer = node.layer || 'other'
      layerCounts[layer] = (layerCounts[layer] || 0) + 1
    }
    const memoryCount = nodes.filter((node) => !String(node.id).startsWith('ls-group')).length
    return {
      id: base.id || LINGSHU_BASE_ID,
      name: base.name || '灵枢',
      root: base.root || '',
      at: baseAt(base),
      memoryCount,
      layerCounts,
      nodes,
      links: (base.links || []).map(mapLink),
    }
  } catch {
    return undefined
  }
}

/**
 * 生成 demo.html 的 DATA（见 demo.html 1805-1870 行 buildBases()）。
 *
 * - bases 来自 store.js 的 listBases(root)，root 默认是插件全局知识库根 knowledgeRoot()；
 * - 首页固定三页：只列 HOME_CATEGORY_ORDER 中实际存在的类目（rules → solutions → apps），
 *   顺序固定；welcome、灵枢、日记与额外自定义库不进入首页；
 * - 显示名优先用 state.js 的 readNames(root)（按 base id 取），否则用 base.name。
 *
 * @param root 知识库根目录（默认 knowledgeRoot()，即插件根目录）
 * @returns {today, categories:[{...}], lingshu?}
 */
export async function buildDemoData(root) {
  if (root === undefined) root = knowledgeRoot()
  const all = await listBases(root)
  const names = await readNames(root)

  const byId = new Map(all.map((base) => [String(base.id), base]))
  const bases = HOME_CATEGORY_ORDER
    .filter((id) => id !== LINGSHU_BASE_ID && id !== WELCOME_BASE_ID && !isDiaryBase(id))
    .map((id) => byId.get(String(id)))
    .filter(Boolean)

  const categories = bases.map((base, index) => {
    const id = String(base.id)
    const name = (names && typeof names[id] === 'string' && names[id].trim()) || base.name || id
    return {
      id,
      name,
      index: String(index + 1).padStart(2, '0'),
      icon: DEFAULT_ICON,
      cover: base.cover || id,
      description: typeof base.description === 'string' ? base.description : '',
      file: '.dsh-dev-knowledge/' + id + '.json',
      at: baseAt(base),
      nodes: (base.nodes || []).map(mapNode),
      links: (base.links || []).map(mapLink),
    }
  })

  const lingshu = await buildLingshu()
  const data = { today: localDate(), categories, fixedSubcategories: cloneFixedSubcategories() }
  if (lingshu) data.lingshu = lingshu
  return data
}

/** 转义 JSON 里会提前闭合 <script> 的序列：`</` → `<\/`（JSON.parse 能接受）。 */
export function escapeForScript(json) {
  return json.replace(/<\//g, '<\\/')
}

/**
 * 渲染 demo.html，把 #demo-data 的内容替换为全局知识库数据。
 *
 * @param root 知识库根目录（默认 knowledgeRoot()，即插件根目录）
 * @returns 完整的 HTML 文本
 * @throws 找不到 `#demo-data` 标签时抛错（由路由 catch 转成 400）。
 */
export async function renderPanelHtml(root) {
  if (root === undefined) root = knowledgeRoot()
  const url = new URL('../demo.html', import.meta.url)
  const html = await readFile(url, 'utf8')
  const open = /<script id="demo-data" type="application\/json">/
  const match = open.exec(html)
  if (!match) throw new Error('demo.html 未找到 <script id="demo-data" type="application/json"> 标签')
  const start = match.index + match[0].length
  const end = html.indexOf('</script>', start)
  if (end < 0) throw new Error('demo.html 的 #demo-data 标签没有闭合')
  const data = await buildDemoData(root)
  const payload = escapeForScript(JSON.stringify(data))
  let out = html.slice(0, start) + payload + html.slice(end)
  // 稳定标记：/panel 输出的页面带 data-panel="1"，测试与宿主可据此确认走的是真实面板模板。
  out = out.replace('<body>', '<body data-panel="1">')
  return out
}

export default { buildDemoData, renderPanelHtml, escapeForScript }
