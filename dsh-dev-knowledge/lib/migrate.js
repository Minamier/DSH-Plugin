import fs from 'node:fs'
import path from 'node:path'

/**
 * 旧知识层级迁移：
 * - 目标层级：一级分类(base) -> 二级分类目录卡(parent == null 的分类节点) -> 知识点。
 * - 只迁移「直挂顶层」的知识点（parent == null 且不是分类节点），以及父节点本身是知识点
 *   （非分类、且有 parent）的嵌套知识点（上提一级，循环到稳定）。
 * - 幂等：已迁移的数据第二次调用 changed 为 false；不新增节点、不改节点顺序。
 * - 分类判定与 lib/store.js 的 isCategoryNode 保持一致：
 *   kind === 'category' -> 分类；kind === 'knowledge' -> 知识点；否则没有 type 字段即分类。
 */

/**
 * 迁移映射常量（按库 id）：
 * - byTitle：按顺序匹配标题关键词，先命中先得
 * - byId：按节点 id 的兜底映射
 * - default：都没命中时的目标二级分类；null 表示取第一个根分类（没有则建 misc-<baseId>）
 * 目标必须是 base 中 parent == null 的分类节点；目标不存在时会继续尝试后续规则。
 */
export const HIERARCHY_MIGRATION = {
  rules: {
    default: 'r-project',
    byTitle: [
      { match: /守卫|静态检查/, to: 'r-project' },
      { match: /检索|关键词|元数据|类型词/, to: 'r-collab' },
      { match: /串行|队列|死锁|入库|HEAD|diff|核对/, to: 'r-project' },
    ],
    byId: {
      n1: 'r-project',
      n2: 'r-project',
      n3: 'r-collab',
      n20: 'r-project',
    },
  },
  solutions: {
    default: 's-method',
    byTitle: [
      { match: /HTTP|探针|接口/, to: 's-tools' },
      { match: /证据|截图|审核/, to: 's-method' },
      { match: /JSON|原子|串行|近似重复|注入|预算|大纲|废弃|过滤/, to: 's-tools' },
    ],
    byId: {
      n1: 's-tools',
      n2: 's-tools',
      n3: 's-tools',
      n23: 's-tools',
      n24: 's-method',
    },
  },
  apps: {
    default: 'a-plugin',
    byTitle: [],
    byId: { n1: 'a-plugin' },
  },
  welcome: {
    default: null,
    byTitle: [],
    byId: {},
  },
}

/** 分类节点判定（与 lib/store.js 的 isCategoryNode 同口径）。 */
export function isCategoryNode(node) {
  if (!node || typeof node !== 'object') return false
  if (node.kind === 'category') return true
  if (node.kind === 'knowledge') return false
  return !node.type
}

/** 在 nodes 中找已存在的 misc 分类；没有则按现有根分类的最小形状新建一个。 */
function ensureMiscCategory(base, baseId, nodes, byId, created) {
  const key = String(baseId || base.id || 'base')
  const existing = nodes.find(
    (node) => node && node.parent == null && isCategoryNode(node) && (node.id === `misc-${key}` || String(node.id).startsWith(`misc-${key}-`)),
  )
  if (existing) return existing
  const template = nodes.find((node) => node && node.parent == null && isCategoryNode(node)) || {}
  const ids = new Set(nodes.map((node) => node && node.id))
  let id = `misc-${key}`
  let suffix = 2
  while (ids.has(id)) {
    id = `misc-${key}-${suffix}`
    suffix += 1
  }
  const node = {
    id,
    parent: null,
    title: '未分类',
    kind: 'category',
    // 其余字段沿用现有根分类的最小形状（如 body/at/keywords）
    body: typeof template.body === 'string' ? '' : '',
    at: '',
    keywords: [],
  }
  base.nodes.push(node)
  nodes.push(node)
  byId.set(node.id, node)
  created.push({ id: node.id, parent: null, title: node.title })
  return node
}

/** 为一个直挂顶层的知识点选择目标二级分类。 */
function pickTarget(base, baseId, node, nodes, byId, rootCategories, created) {
  const config = HIERARCHY_MIGRATION[baseId] || {}
  const existingRootCategory = (id) => {
    if (!id) return null
    const target = byId.get(String(id))
    if (!target || target.change === 'removed' || target.parent != null || !isCategoryNode(target)) return null
    return target
  }
  const title = String(node.title || '')
  for (const rule of config.byTitle || []) {
    if (rule && rule.match && rule.match.test(title)) {
      const target = existingRootCategory(rule.to)
      if (target) return target
    }
  }
  const byIdTarget = config.byId && config.byId[node.id]
  if (byIdTarget) {
    const target = existingRootCategory(byIdTarget)
    if (target) return target
  }
  if (config.default) {
    const target = existingRootCategory(config.default)
    if (target) return target
  }
  if (rootCategories.length) return rootCategories[0]
  return ensureMiscCategory(base, baseId, nodes, byId, created)
}

/**
 * 纯函数：就地修改 base.nodes 的 parent 字段。
 * 返回 { changed, moved: [{ id, from, to }], created: [{ id, parent, title }] }。
 */
export function migrateBase(base, baseId) {
  const moved = []
  const created = []
  if (!base || typeof base !== 'object' || !Array.isArray(base.nodes)) {
    return { changed: false, moved, created }
  }
  const id = baseId || (typeof base.id === 'string' && base.id ? base.id : 'base')
  const nodes = base.nodes.filter((node) => node && typeof node === 'object' && node.change !== 'removed')
  const byId = new Map(nodes.map((node) => [node.id, node]))

  // 1) 嵌套知识点修正：父节点本身是知识点且有 parent 时，上提一级，循环到稳定。
  for (const node of nodes) {
    let guard = 0
    while (node.parent != null && guard < 64) {
      guard += 1
      const parent = byId.get(String(node.parent))
      if (!parent || isCategoryNode(parent)) break
      if (parent.parent == null) break
      const from = String(node.parent)
      const to = String(parent.parent)
      node.parent = to
      moved.push({ id: node.id, from, to })
    }
  }

  // 2) 直挂顶层的知识点迁入所属二级分类。
  const rootCategories = nodes.filter((node) => node.parent == null && isCategoryNode(node))
  const snapshot = nodes.slice()
  for (const node of snapshot) {
    if (node.parent != null) continue
    if (isCategoryNode(node)) continue
    const target = pickTarget(base, id, node, nodes, byId, rootCategories, created)
    node.parent = target.id
    moved.push({ id: node.id, from: null, to: target.id })
  }

  return { changed: moved.length > 0 || created.length > 0, moved, created }
}

/** 判断目录本身是否像一个知识库根（含至少一个带 nodes 数组的 *.json）。 */
function looksLikeKnowledgeRoot(dir) {
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json')) continue
      try {
        const value = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))
        if (value && typeof value === 'object' && Array.isArray(value.nodes)) return true
      } catch {
        // 非 JSON 或临时文件，忽略
      }
    }
  } catch {
    // 目录不存在或不可读
  }
  return false
}

/** 兼容传入知识库根（含 rules.json 的目录）或工作区 cwd（其下有 .dsh-dev-knowledge）。 */
function resolveKnowledgeRoot(rootOrCwd) {
  const start = path.resolve(String(rootOrCwd || process.cwd()))
  if (looksLikeKnowledgeRoot(start)) return start
  const nested = path.join(start, '.dsh-dev-knowledge')
  try {
    if (fs.existsSync(nested) && fs.statSync(nested).isDirectory()) return nested
  } catch {
    // 忽略，交由调用方返回空报告
  }
  return start
}

/**
 * 对知识库根目录下全部 base json（对象含 nodes 数组）执行迁移；仅 changed 时写回。
 * 写回保持原文件的缩进风格（2 空格）与末尾换行/换行符风格。
 * 工作区不存在 .dsh-dev-knowledge 或目录不存在时返回空报告。
 * 返回 { root, changed, bases: [{ file, changed, moved, created }] }。
 */
export async function migrateHierarchy(rootOrCwd) {
  const root = resolveKnowledgeRoot(rootOrCwd)
  const report = { root, changed: false, bases: [] }
  try {
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) return report
  } catch {
    return report
  }
  const entries = fs
    .readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    const filePath = path.join(root, entry.name)
    let raw
    try {
      raw = fs.readFileSync(filePath, 'utf8')
    } catch {
      continue
    }
    let base
    try {
      base = JSON.parse(raw)
    } catch {
      continue
    }
    if (!base || typeof base !== 'object' || !Array.isArray(base.nodes)) continue
    const baseId = typeof base.id === 'string' && base.id ? base.id : entry.name.slice(0, -5)
    const result = migrateBase(base, baseId)
    if (result.changed) {
      const crlf = raw.includes('\r\n')
      let next = JSON.stringify(base, null, 2)
      if (crlf) next = next.replace(/\n/g, '\r\n')
      if (raw.endsWith('\r\n')) next += '\r\n'
      else if (raw.endsWith('\n')) next += '\n'
      fs.writeFileSync(filePath, next, 'utf8')
    }
    report.bases.push({ file: entry.name, changed: result.changed, moved: result.moved, created: result.created })
    if (result.changed) report.changed = true
  }
  return report
}
