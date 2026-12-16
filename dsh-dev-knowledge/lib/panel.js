/**
 * 把工作区的知识库（.dsh-dev-knowledge/*.json）与只读投影「灵枢」组装成 demo.html 期望的 DATA 形状。
 *
 * demo.html 自身不改：服务端把 demo-data 这个 JSON script 标签的内容替换成真实数据，
 * 于是左侧「中枢苏达」打开的是一个同源 iframe，显示的就是 demo 的界面，数据来自当前工作区。
 */

import { readFile } from 'node:fs/promises'
import { listBases } from './store.js'
import { readNames, isDiaryBase } from './state.js'
import { readLingshuBase, LINGSHU_BASE_ID } from './lingshu.js'

/** 保留给灵枢以外三个类目的默认图标/封面；新类目用兜底值。 */
const DEFAULT_ICON = 'library'

/**
 * 首页类目卡的固定顺序：规则 → 方案 → 应用（用户 2026-12-16 约定）。
 * 不依赖工作区 selection.json 的 order/readOrder、也不随 id 字典序漂移；其它自定义库排在后面按 id 字典序。
 */
export const HOME_CATEGORY_ORDER = ['rules', 'solutions', 'apps']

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
 * - bases 来自 store.js 的 listBases(cwd)；
 * - 排除灵枢投影（id === 'ls-lingshu'）、日记库（isDiaryBase）与 welcome（怎么用这个知识库，WELCOME_BASE_ID）；
 * - categories 顺序固定为 HOME_CATEGORY_ORDER（rules → solutions → apps），不依赖 readOrder(cwd)；
 *   不在固定序列里的其它库排在其后，按 id 字典序；
 * - 显示名优先用 state.js 的 readNames(cwd)（按 base id 取），否则用 base.name。
 *
 * @param cwd 工作区目录
 * @returns {today, categories:[{...}], lingshu?}
 */
export async function buildDemoData(cwd) {
  const all = await listBases(cwd)
  const names = await readNames(cwd)

  const fixedRank = new Map(HOME_CATEGORY_ORDER.map((id, index) => [id, index]))
  const placed = (base) => (fixedRank.has(String(base.id)) ? fixedRank.get(String(base.id)) : HOME_CATEGORY_ORDER.length)
  const bases = all
    .filter((base) => base.id !== LINGSHU_BASE_ID && base.id !== WELCOME_BASE_ID && !isDiaryBase(base.id))
    .slice()
    .sort((left, right) => {
      const a = placed(left)
      const b = placed(right)
      if (a !== b) return a - b
      return String(left.id).localeCompare(String(right.id))
    })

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
  const data = { today: localDate(), categories }
  if (lingshu) data.lingshu = lingshu
  return data
}

/** 转义 JSON 里会提前闭合 <script> 的序列：`</` → `<\/`（JSON.parse 能接受）。 */
export function escapeForScript(json) {
  return json.replace(/<\//g, '<\\/')
}

/**
 * 渲染 demo.html，把 #demo-data 的内容替换为当前工作区数据。
 *
 * @param cwd 工作区目录
 * @returns 完整的 HTML 文本
 * @throws 找不到 `#demo-data` 标签时抛错（由路由 catch 转成 400）。
 */
export async function renderPanelHtml(cwd) {
  const url = new URL('../demo.html', import.meta.url)
  const html = await readFile(url, 'utf8')
  const open = /<script id="demo-data" type="application\/json">/
  const match = open.exec(html)
  if (!match) throw new Error('demo.html 未找到 <script id="demo-data" type="application/json"> 标签')
  const start = match.index + match[0].length
  const end = html.indexOf('</script>', start)
  if (end < 0) throw new Error('demo.html 的 #demo-data 标签没有闭合')
  const data = await buildDemoData(cwd)
  const payload = escapeForScript(JSON.stringify(data))
  let out = html.slice(0, start) + payload + html.slice(end)
  // 稳定标记：/panel 输出的页面带 data-panel="1"，测试与宿主可据此确认走的是真实面板模板。
  out = out.replace('<body>', '<body data-panel="1">')
  return out
}

export default { buildDemoData, renderPanelHtml, escapeForScript }
