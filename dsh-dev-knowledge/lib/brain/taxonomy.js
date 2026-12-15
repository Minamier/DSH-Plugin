/**
 * 五类知识分类与三层归属。
 *
 * 分类口径来自用户提供的两张图与设计定稿（`kb-probe/lingshu-brain-design.md`）：
 *   type（五类，描述“这是什么内容”）：
 *     - `doc-rag`     文档 RAG 型：上传的文档、手册、资料，重原文可检索；
 *     - `memory`      记忆·经验型：踩坑、偏好、会话结论、教训；
 *     - `rule`        规则·规范型：约定、约束、流程、验收标准；
 *     - `structured`  结构化知识型：目录、索引、清单、表格、映射；
 *     - `code`        代码仓库型：仓库结构、模块职责、构建与调试入口。
 *   叠加维度：
 *     - layer（归属）：`project` 项目层 / `standard` 规范层 / `global` 全局层 / `rejected` 否证层；
 *     - inject（注入方式）：`always` 常驻 / `on-demand` 按需；
 *     - writeMode（写入方式）：`human` 人工 / `auto` 自动 / `agent` Agent；
 *     - state（治理态）：`unverified` 未复核 / `verified` 已复核 / `doubted` 存疑 / `expired` 已过期。
 */

/** 五类内容类型。 */
export const TYPES = ['doc-rag', 'memory', 'rule', 'structured', 'code']

/** 类型中文名（UI 与提示词展示）。 */
export const TYPE_LABELS = {
  'doc-rag': '文档 RAG',
  'memory': '记忆·经验',
  'rule': '规则·规范',
  'structured': '结构化知识',
  'code': '代码仓库',
}

/** 四层（rejected 是否证/负记忆，不进正向排序）。 */
export const LAYERS = ['project', 'standard', 'global', 'rejected']

/** 层中文名。 */
export const LAYER_LABELS = {
  project: '项目层',
  standard: '规范层',
  global: '全局层',
  rejected: '否证层',
}

/** 注入方式。 */
export const INJECT_MODES = ['always', 'on-demand']

/** 写入方式（来源）。 */
export const WRITE_MODES = ['human', 'auto', 'agent']

/** 治理态（验证态）。 */
export const STATES = ['unverified', 'verified', 'doubted', 'expired']

/** 状态中文名与排序权重。 */
export const STATE_LABELS = {
  unverified: '未复核',
  verified: '已复核',
  doubted: '存疑',
  expired: '已过期',
}

/** 状态权重：只影响排序与提示，不影响可读性。 */
export const STATE_WEIGHT = {
  verified: 1,
  unverified: 0.85,
  doubted: 0.5,
  expired: 0.1,
}

/** 热层窗口（毫秒）。 */
export const HOT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

/**
 * 把任意输入归一化为合法 type；不认识时按标题/正文粗判，默认 memory。
 */
export function normalizeType(value, title = '', body = '') {
  const raw = String(value == null ? '' : value).trim().toLowerCase()
  if (TYPES.includes(raw)) return raw
  // 常见别名。
  const alias = {
    doc: 'doc-rag', rag: 'doc-rag', document: 'doc-rag', manual: 'doc-rag',
    experience: 'memory', lesson: 'memory', note: 'memory',
    rules: 'rule', spec: 'rule', convention: 'rule', policy: 'rule',
    index: 'structured', list: 'structured', table: 'structured', map: 'structured',
    repo: 'code', repository: 'code', source: 'code',
  }
  if (alias[raw]) return alias[raw]
  const text = `${title}\n${body}`.toLowerCase()
  if (/(约定|必须|禁止|不要|规范|流程|验收|规则|标准|checklist|should|must)/.test(text)) return 'rule'
  if (/(仓库|目录|模块|源码|函数|接口|构建|编译|debug|repo|src\/)/.test(text)) return 'code'
  if (/(目录|索引|清单|分类|映射|表格|列表)/.test(text)) return 'structured'
  return 'memory'
}

/** 把任意输入归一化为合法 layer；不认识时按内容粗判，默认 project。 */
export function normalizeLayer(value, title = '', body = '') {
  const raw = String(value == null ? '' : value).trim().toLowerCase()
  if (LAYERS.includes(raw)) return raw
  const alias = {
    workspace: 'project', local: 'project', issue: 'project',
    convention: 'standard', norm: 'standard', rule: 'standard', team: 'standard', org: 'standard',
    user: 'global', shared: 'global', personal: 'global',
    negative: 'rejected', falsified: 'rejected', forbidden: 'rejected',
  }
  if (alias[raw]) return alias[raw]
  const text = `${title}\n${body}`.toLowerCase()
  if (/(用户偏好|个人|全局|所有项目|通用|always)/.test(text)) return 'global'
  if (/(团队|规范|约定|标准|流程|验收)/.test(text)) return 'standard'
  return 'project'
}

/** 归一化注入方式；默认按需。 */
export function normalizeInject(value) {
  const raw = String(value == null ? '' : value).trim().toLowerCase()
  if (raw === 'always' || raw === '常驻' || raw === 'constant') return 'always'
  return 'on-demand'
}

/** 归一化写入方式；默认按调用者判断。 */
export function normalizeWriteMode(value, fallback = 'agent') {
  const raw = String(value == null ? '' : value).trim().toLowerCase()
  if (WRITE_MODES.includes(raw)) return raw
  if (raw === 'manual' || raw === 'user' || raw === '人工') return 'human'
  if (raw === 'auto' || raw === '自动' || raw === 'import') return 'auto'
  if (raw === 'agent' || raw === 'model' || raw === 'ai') return 'agent'
  return WRITE_MODES.includes(fallback) ? fallback : 'agent'
}

/** 归一化治理态。 */
export function normalizeState(value, fallback = 'unverified') {
  const raw = String(value == null ? '' : value).trim().toLowerCase()
  if (STATES.includes(raw)) return raw
  const alias = {
    draft: 'unverified', pending: 'unverified', unreviewed: 'unverified',
    reviewed: 'verified', confirmed: 'verified', valid: 'verified',
    doubted: 'doubted', suspect: 'doubted', disputed: 'doubted',
    expired: 'expired', stale: 'expired', outdated: 'expired',
  }
  if (alias[raw]) return alias[raw]
  return STATES.includes(fallback) ? fallback : 'unverified'
}

/**
 * 逐层关键词：L1 = 类型 + 层 + 状态口径，L2 = 领域（来源/路径/标签的第一段），L3 = 主题。
 *
 * 返回结构化对象，同时附带可筛选的平铺数组。生成只依赖输入字符串，不调用 LLM。
 *
 * @param input { type, layer, state, tags, aliases, title, body, source, path }
 * @returns { l1, l2, l3, all }
 */
export function buildKeywordLayers(input, extractKeywords) {
  const type = normalizeType(input.type, input.title, input.body)
  const layer = normalizeLayer(input.layer, input.title, input.body)
  const l1 = TYPE_LABELS[type] || type

  const l2 = []
  const pathSource = [input.source, input.path].filter(Boolean).join('/')
  const pathParts = pathSource.split(/[\\/]+/).filter((part) => part && !/\.(md|txt|json|js|mjs|ts|py|pdf|docx?|xlsx?|pptx?)$/i.test(part))
  if (pathParts.length > 0) l2.push(pathParts[0])
  else if (typeof input.tags === 'string' && input.tags.trim()) {
    l2.push(input.tags.split(/[,，\s]+/)[0])
  } else if (Array.isArray(input.tags) && input.tags.length) {
    l2.push(String(input.tags[0]))
  } else l2.push(LAYER_LABELS[layer] || layer)

  const topicText = [input.title, input.body].filter(Boolean).join('\n')
  const l3 = extractKeywords(topicText, { limit: 6, extra: [] })
  if (l3.length === 0) l3.push(String(input.title || input.id || '未命名').slice(0, 12))

  const all = [...new Set([
    l1,
    ...l2,
    ...l3,
    ...(Array.isArray(input.tags) ? input.tags : []),
    ...(Array.isArray(input.aliases) ? input.aliases : []),
  ].map(String).filter(Boolean))]

  const layers = {
    L1: { label: '类型', keywords: [l1, TYPE_LABELS[type] || type] },
    L2: { label: '领域', keywords: l2 },
    L3: { label: '主题', keywords: l3 },
  }
  return { l1, l2, l3, all, layers }
}

/** 从字符串或数组归一化 tags/aliases；limit 可选，去重并截断。 */
export function normalizeStringList(value, limit) {
  let out
  if (Array.isArray(value)) out = value.map((item) => String(item).trim()).filter(Boolean)
  else if (typeof value === 'string') out = value.split(/[,，;；\n]+/).map((item) => item.trim()).filter(Boolean)
  else out = []
  out = [...new Set(out)]
  return typeof limit === 'number' && limit > 0 ? out.slice(0, limit) : out
}
