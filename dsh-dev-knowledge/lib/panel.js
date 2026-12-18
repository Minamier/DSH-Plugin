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
import {
  listBases,
  isCategoryNode,
  isBottomCategory,
  readWorkspaceSettings,
  workspaceOf,
  listWorkspaces,
} from './store.js'
import {
  readNames,
  isDiaryBase,
  readInject,
  readSelection,
  readAttachmentMode,
  readLive,
} from './state.js'
import { readAgentModel } from './session-ingest/model-config.js'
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

/**
 * 把工作区配置条目压成面板可用的形状（公有/私有 + git 同步摘要）。
 * 私有工作区永不可同步：syncable 强制为 false。
 */
function mapWorkspaceEntry(entry) {
  const visibility = entry && entry.visibility === 'public' ? 'public' : 'private'
  const git = entry && typeof entry.git === 'object' && entry.git !== null ? entry.git : {}
  const isPublic = visibility === 'public'
  const url = typeof git.url === 'string' ? git.url : ''
  const enabled = git.enabled !== false
  return {
    cwd: String(entry && entry.cwd != null ? entry.cwd : ''),
    visibility,
    isPublic,
    syncable: isPublic && enabled && url.trim().length > 0,
    git: {
      enabled,
      url: isPublic ? url : '',
      branch: typeof git.branch === 'string' && git.branch.trim() ? git.branch.trim() : 'main',
      remote: typeof git.remote === 'string' && git.remote.trim() ? git.remote.trim() : 'origin',
      status: git.status && typeof git.status === 'object' ? git.status : {},
      updatedAt: typeof git.updatedAt === 'string' ? git.updatedAt : null,
    },
  }
}

/**
 * 解析一个节点的作用域（只以节点自身显式 visibility 为准，不继承 base 或工作区配置）：
 * 节点没写 visibility 时按最保守的 private 处理；workspace 仍沿用节点/库级的工作区归属。
 * syncable 要求节点 public 且工作区 git 配置启用并配了 url（私有永不可同步）。
 */
function resolveNodeScope(node, base, settings, fallbackKey) {
  const pickWorkspace = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null)
  const workspace = pickWorkspace(node && node.workspace)
    || pickWorkspace(base && base.workspace)
    || fallbackKey
  const entry = mapWorkspaceEntry({ cwd: workspace, ...workspaceOf(settings, workspace) })
  const visibility = node && (node.visibility === 'public' || node.visibility === 'private')
    ? node.visibility
    : 'private'
  const isPublic = visibility === 'public'
  return {
    workspace,
    visibility,
    isPublic,
    syncable: isPublic && entry.syncable,
    gitUrl: isPublic ? entry.git.url : '',
    gitBranch: isPublic ? entry.git.branch : '',
  }
}

/** 计算库内每个节点的树形层级信息（depth/ancestors/childCount + 分类/最底层标记）。 */
function hierarchyOf(base) {
  const nodes = base.nodes || []
  const ids = new Set(nodes.map((node) => String(node.id ?? '')))
  const parentOf = new Map()
  const childCount = new Map()
  for (const node of nodes) {
    const id = String(node.id ?? '')
    const parent = node.parent != null && ids.has(String(node.parent)) ? String(node.parent) : null
    parentOf.set(id, parent)
    childCount.set(parent, (childCount.get(parent) || 0) + 1)
  }
  const out = new Map()
  for (const node of nodes) {
    const id = String(node.id ?? '')
    const ancestors = []
    let cursor = parentOf.get(id)
    let guard = 0
    while (cursor && guard++ < 128 && !ancestors.includes(cursor)) {
      ancestors.unshift(cursor)
      cursor = parentOf.get(cursor)
    }
    const category = isCategoryNode(base, node)
    out.set(id, {
      depth: ancestors.length,
      ancestors,
      path: [...ancestors, id],
      childCount: childCount.get(id) || 0,
      kind: category ? 'category' : 'knowledge',
      isCategory: category,
      isBottomCategory: category && isBottomCategory(base, node),
    })
  }
  return out
}

/** 把 base 的一个节点压成 demo 期望的节点形状（保留 id/parent/title/body/at/关键词），并附带层级与作用域字段。 */
function mapNode(node, extra = {}) {
  const keywords = Array.isArray(node.keywords)
    ? node.keywords.slice()
    : (node.meta && Array.isArray(node.meta.tags) ? node.meta.tags.slice() : [])
  const hierarchy = extra.hierarchy || {}
  const scope = extra.scope || {}
  return {
    id: String(node.id ?? ''),
    parent: node.parent == null ? null : String(node.parent),
    title: typeof node.title === 'string' ? node.title : '',
    body: typeof node.body === 'string' ? node.body : '',
    at: typeof node.at === 'string' ? node.at : '',
    keywords,
    archived: false,
    depth: hierarchy.depth ?? 0,
    ancestors: Array.isArray(hierarchy.ancestors) ? hierarchy.ancestors.slice() : [],
    path: Array.isArray(hierarchy.path) ? hierarchy.path.slice() : [String(node.id ?? '')],
    childCount: hierarchy.childCount ?? 0,
    kind: hierarchy.kind || (node.kind === 'category' ? 'category' : 'knowledge'),
    isCategory: hierarchy.isCategory === true,
    isBottomCategory: hierarchy.isBottomCategory === true,
    workspace: scope.workspace || '',
    visibility: scope.visibility === 'public' ? 'public' : 'private',
    isPublic: scope.visibility === 'public',
    syncable: scope.syncable === true,
  }
}

/** 组装工作区列表与当前工作区同步配置摘要（只读，不修改任何配置）。 */
async function buildWorkspaceState(root, options = {}) {
  let settings
  try {
    settings = options.settings && typeof options.settings === 'object'
      ? options.settings
      : await readWorkspaceSettings(root)
  } catch {
    settings = { version: 1, workspaces: {} }
  }
  const currentKey = typeof options.workspace === 'string' && options.workspace.trim()
    ? options.workspace.trim()
    : root
  const rawList = listWorkspaces(settings)
  const seen = new Set()
  const workspaces = []
  for (const entry of rawList) {
    const mapped = mapWorkspaceEntry(entry)
    if (!mapped.cwd || seen.has(mapped.cwd)) continue
    seen.add(mapped.cwd)
    workspaces.push(mapped)
  }
  if (!seen.has(currentKey)) {
    const current = mapWorkspaceEntry({ cwd: currentKey, ...workspaceOf(settings, currentKey) })
    workspaces.push(current)
  }
  const current = workspaces.find((entry) => entry.cwd === currentKey) || mapWorkspaceEntry({ cwd: currentKey })
  const publicCount = workspaces.filter((entry) => entry.isPublic).length
  const syncableCount = workspaces.filter((entry) => entry.syncable).length
  return {
    settings,
    current,
    workspaces,
    sync: {
      workspace: current.cwd,
      visibility: current.visibility,
      isPublic: current.isPublic,
      syncable: current.syncable,
      repo: current.git.url,
      branch: current.git.branch,
      remote: current.git.remote,
      gitEnabled: current.git.enabled,
      status: current.git.status,
      updatedAt: current.git.updatedAt,
      workspaces: workspaces.length,
      publicCount,
      privateCount: workspaces.length - publicCount,
      syncableCount,
      privateNeverUploaded: true,
    },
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
export async function buildDemoData(root, options = {}) {
  if (root === undefined) root = knowledgeRoot()
  const all = await listBases(root)
  const names = await readNames(root)
  const workspaceState = await buildWorkspaceState(root, options || {})

  const byId = new Map(all.map((base) => [String(base.id), base]))
  const bases = HOME_CATEGORY_ORDER
    .filter((id) => id !== LINGSHU_BASE_ID && id !== WELCOME_BASE_ID && !isDiaryBase(id))
    .map((id) => byId.get(String(id)))
    .filter(Boolean)

  const categories = bases.map((base, index) => {
    const id = String(base.id)
    const name = (names && typeof names[id] === 'string' && names[id].trim()) || base.name || id
    const hierarchy = hierarchyOf(base)
    const baseScope = resolveNodeScope({}, base, workspaceState.settings || {}, workspaceState.current.cwd)
    const scopeKey = workspaceState.current.cwd
    const scopeFor = (node) => resolveNodeScope(node, base, workspaceState.settings || {}, scopeKey)
    return {
      id,
      name,
      index: String(index + 1).padStart(2, '0'),
      icon: DEFAULT_ICON,
      cover: base.cover || id,
      description: typeof base.description === 'string' ? base.description : '',
      file: '.dsh-dev-knowledge/' + id + '.json',
      at: baseAt(base),
      workspace: baseScope.workspace,
      visibility: baseScope.visibility,
      isPublic: baseScope.isPublic,
      syncable: baseScope.syncable,
      nodes: (base.nodes || []).map((node) => mapNode(node, {
        hierarchy: hierarchy.get(String(node.id ?? '')),
        scope: scopeFor(node),
      })),
      links: (base.links || []).map(mapLink),
    }
  })

  const lingshu = await buildLingshu()
  // 设置页（demo.html）初始状态：与会话无关的全局配置，库 selection 用工作区默认列表。
  const sessionId = typeof options.session === 'string' && options.session ? options.session : undefined
  const selection = await readSelection(root, sessionId).catch(() => null)
  const inject = await readInject(root).catch(() => ({}))
  const attachmentMode = await readAttachmentMode(root).catch(() => 'on-demand')
  const live = await readLive(root).catch(() => false)
  // 面板没有宿主 ctx，无法枚举可选模型：models 返回空数组，已存配置照常回显。
  const ingestModel = { ok: true, model: await readAgentModel(root), models: [] }
  const selectionList = selection === null ? null : [...selection]
  const data = {
    today: localDate(),
    categories,
    fixedSubcategories: cloneFixedSubcategories(),
    workspace: workspaceState.current,
    workspaces: workspaceState.workspaces,
    sync: workspaceState.sync,
    inject,
    // `selection` 与 `selectionEnabled` 同值：前者是 lead 与 settings 页约定的名字，后者沿用本任务命名，两个都保留。
    selection: selectionList,
    selectionEnabled: selectionList,
    attachmentMode,
    ingestModel,
    live,
  }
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
export async function renderPanelHtml(root, options = {}) {
  if (root === undefined) root = knowledgeRoot()
  const url = new URL('../demo.html', import.meta.url)
  const html = await readFile(url, 'utf8')
  const open = /<script id="demo-data" type="application\/json">/
  const match = open.exec(html)
  if (!match) throw new Error('demo.html 未找到 <script id="demo-data" type="application/json"> 标签')
  const start = match.index + match[0].length
  const end = html.indexOf('</script>', start)
  if (end < 0) throw new Error('demo.html 的 #demo-data 标签没有闭合')
  const data = await buildDemoData(root, options || {})
  const payload = escapeForScript(JSON.stringify(data))
  let out = html.slice(0, start) + payload + html.slice(end)
  // 稳定标记：/panel 输出的页面带 data-panel="1"，测试与宿主可据此确认走的是真实面板模板。
  out = out.replace('<body>', '<body data-panel="1">')
  return out
}

export default { buildDemoData, renderPanelHtml, escapeForScript }
