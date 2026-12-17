#!/usr/bin/env node
/**
 * normalize-keywords.mjs — 存量知识库关键词迁移脚本（纯 Node，无第三方依赖）。
 *
 * 对指定知识库根下的每个库 JSON 的节点重算逐层关键词（keywordLayers）与关键词（keywords）：
 * - keywordLayers 用 lib/brain/taxonomy.js 的 buildKeywordLayers 重算为 { L1, L2, L3 }：
 *   L1 单值（类型词），L2 缺失时为空数组（不回退层名），L3 经 lib/brain/bm25.js 的
 *   extractKeywords 清洗（去 Markdown/标点碎片、单字、type/layer 元数据词、停用词）。
 * - keywords：保留显式人工 keywords，但清掉其中的旧污染词（Markdown 碎片、单字、
 *   type/layer 元数据词及其切词碎片）；显式 keywords 为空或全是污染词时，回退为
 *   buildKeywordLayers 生成的 all（L1 + L2 + L3 + tags + aliases）。
 * - 跳过日记库（diary-*，密文）与非法/不可解析文件（listBases 已跳过）。
 * - 迁移幂等：同一份库连跑两次，第二次 0 个节点变化。
 *
 * 安全：
 * - 默认 dry-run，只读、不写任何文件；只有显式传 `--apply` 才写回。
 * - 根目录优先级：`--root <dir>` > 环境变量 `DSH_DEV_KNOWLEDGE_ROOT`；两者都没有时
 *   打印用法并以非零退出，不会默认指向插件根的真实数据。
 * - `--apply` 通过 lib/store.js 的 saveBase 原子落盘（临时文件 + rename，按路径串行）。
 * - 不引用任何 C 盘绝对路径。
 *
 * 用法：
 *   node scripts/normalize-keywords.mjs --help
 *   node scripts/normalize-keywords.mjs --root <知识库根> [--dry-run]
 *   node scripts/normalize-keywords.mjs --root <知识库根> --apply [--json]
 *
 * 知识库根（root）是 `.dsh-dev-knowledge/` 的父目录，与 `DSH_DEV_KNOWLEDGE_ROOT` 同义；
 * 若 `--root` 直接指向 `.dsh-dev-knowledge` 目录，脚本会自动取其父目录。
 */

import { existsSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { listBases, loadBase, saveBase } from '../lib/store.js'
import { isDiary } from '../lib/seal.js'
import {
  buildKeywordLayers,
  LAYER_LABELS,
  LAYERS,
  normalizeLayer,
  normalizeState,
  normalizeStringList,
  normalizeType,
  TYPE_LABELS,
  TYPES,
} from '../lib/brain/taxonomy.js'
import { extractKeywords, tokenize } from '../lib/brain/bm25.js'

const USAGE = `用法：node scripts/normalize-keywords.mjs [选项]

对知识库根下各库 JSON 的节点重算 keywordLayers 与 keywords（清洗存量污染词，幂等）。

选项：
  --root <dir>   知识库根（.dsh-dev-knowledge/ 的父目录，与 DSH_DEV_KNOWLEDGE_ROOT 同义）。
                 未传时使用环境变量 DSH_DEV_KNOWLEDGE_ROOT；两者都没有则拒绝运行（不碰真实数据）。
  --dry-run      只读预演，打印将变化的库/节点与前后对比（默认行为，不写文件）。
  --apply        真正写回；通过 store.saveBase 原子落盘。必须与 --root 或环境变量一起使用。
  --json         以 JSON 输出摘要（便于脚本核对）。
  --help, -h     打印本帮助并退出。

示例：
  node scripts/normalize-keywords.mjs --help
  node scripts/normalize-keywords.mjs --root D:\\some\\root --dry-run
  node scripts/normalize-keywords.mjs --root D:\\some\\root --apply

说明：
  - keywordLayers = buildKeywordLayers(...).layers（L1 单值类型词；L2 来源/路径/标签首段，
    缺失时为空数组；L3 清洗后的主题词）。
  - keywords 保留显式人工 keywords（清洗其中的 Markdown 碎片/单字/type/layer 元数据词），
    显式关键词缺失或全被清洗时回退为生成的 all 列表。
  - 跳过 diary-* 日记库（AES-256-GCM 密文）与非法/损坏文件。
  - 默认 dry-run 只读；只有 --apply 才写回。`

const EDGE_PUNCT = /^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu
const KEYWORD_BODY = /^[\p{L}\p{N}][\p{L}\p{N} _\-./+]*$/u

/** 与 bm25.js 一致的 type/layer 固定元数据词集合（含切词碎片）。 */
const METADATA_WORDS = (() => {
  const out = new Set()
  const add = (value) => {
    const text = String(value == null ? '' : value).toLowerCase().replace(/\s+/g, ' ').trim()
    if (!text) return
    out.add(text)
    for (const token of tokenize(text)) out.add(token)
  }
  for (const value of [...TYPES, ...LAYERS, ...Object.values(TYPE_LABELS), ...Object.values(LAYER_LABELS)]) add(value)
  return out
})()

/** 清洗显式人工关键词：去首尾标点；丢弃单字、纯标点、Markdown 碎片、type/layer 元数据词、超长项。 */
function cleanManualKeyword(raw) {
  let token = String(raw == null ? '' : raw).trim()
  if (!token) return ''
  token = token.replace(EDGE_PUNCT, '')
  if (token.length < 2 || token.length > 60) return ''
  if (!KEYWORD_BODY.test(token)) return ''
  if (METADATA_WORDS.has(token.toLowerCase())) return ''
  return token
}

/** 规范化单个节点；返回 { keywords, keywordLayers }。 */
function normalizeNode(node) {
  const title = String(node?.title || '')
  const body = String(node?.body || '')
  const type = normalizeType(node?.type, title, body)
  const layer = normalizeLayer(node?.layer, title, body)
  const state = normalizeState(node?.state, node?.state || 'unverified')
  const tags = normalizeStringList(node?.tags, 12)
  const aliases = normalizeStringList(node?.aliases, 12)
  const built = buildKeywordLayers({
    type,
    layer,
    state,
    tags,
    aliases,
    title,
    body,
    source: node?.source || '',
    path: node?.sourcePath || '',
    id: node?.id || '',
  }, extractKeywords)

  const explicit = normalizeStringList(node?.keywords, 16)
    .map(cleanManualKeyword)
    .filter(Boolean)
  // 生成列表里含 L1 类型词（如「记忆·经验」），它是元数据而非主题词，写进 keywords 前同样清洗；
  // 否则首次回退生成的 keywords 含类型词、第二次又被当显式词清洗，导致不幂等。
  const generated = built.all.map(cleanManualKeyword).filter(Boolean)
  const keywords = explicit.length > 0 ? [...new Set(explicit)] : [...new Set(generated)]

  return {
    keywords,
    keywordLayers: {
      L1: built.layers.L1,
      L2: built.layers.L2,
      L3: built.layers.L3,
    },
  }
}

function same(a, b) {
  return JSON.stringify(a) === JSON.stringify(b)
}

function parseArgs(argv) {
  const out = { root: '', apply: false, dryRun: false, json: false, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') out.help = true
    else if (arg === '--apply') out.apply = true
    else if (arg === '--dry-run') out.dryRun = true
    else if (arg === '--json') out.json = true
    else if (arg === '--root') {
      const next = argv[i + 1]
      if (!next || next.startsWith('--')) throw new Error('--root 需要一个目录参数')
      out.root = next
      i += 1
    } else if (arg.startsWith('--root=')) {
      const value = arg.slice('--root='.length)
      if (!value) throw new Error('--root= 后需要目录')
      out.root = value
    } else {
      throw new Error('未知参数：' + arg + '（用 --help 查看用法）')
    }
  }
  return out
}

/** 把用户给的根解析成 store 可用的 root（`.dsh-dev-knowledge/` 的父目录），并做存在性校验。 */
function resolveRoot(rootArg, fromEnv) {
  let root = resolve(rootArg)
  if (!existsSync(root)) throw new Error('知识库根不存在：' + root)
  if (!statSync(root).isDirectory()) throw new Error('知识库根不是目录：' + root)
  if (basename(root) === '.dsh-dev-knowledge') root = dirname(root)
  const dataDir = join(root, '.dsh-dev-knowledge')
  if (!existsSync(dataDir)) {
    throw new Error('该根下没有 .dsh-dev-knowledge/ 目录：' + root + '（知识库根应为 .dsh-dev-knowledge 的父目录）')
  }
  return { root, dataDir, source: fromEnv ? 'env' : 'arg' }
}

function diffNode(node, before, after) {
  const changed = []
  if (!same(before.keywords, after.keywords)) {
    changed.push({ field: 'keywords', from: before.keywords, to: after.keywords })
  }
  if (!same(before.keywordLayers, after.keywordLayers)) {
    changed.push({ field: 'keywordLayers', from: before.keywordLayers, to: after.keywordLayers })
  }
  return changed
}

async function main() {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(error.message)
    console.error('')
    console.error(USAGE)
    process.exitCode = 2
    return
  }
  if (args.help) {
    console.log(USAGE)
    return
  }

  const envRoot = typeof process.env.DSH_DEV_KNOWLEDGE_ROOT === 'string'
    ? process.env.DSH_DEV_KNOWLEDGE_ROOT.trim()
    : ''
  const rootArg = args.root || envRoot
  if (!rootArg) {
    console.error('拒绝运行：未指定知识库根（既不传 --root，也没有环境变量 DSH_DEV_KNOWLEDGE_ROOT）。')
    console.error('为避免误改插件根的真实 .dsh-dev-knowledge 数据，本脚本不会默认指向真实数据。')
    console.error('')
    console.error(USAGE)
    process.exitCode = 1
    return
  }

  let resolved
  try {
    resolved = resolveRoot(rootArg, !args.root && Boolean(envRoot))
  } catch (error) {
    console.error('错误：' + error.message)
    process.exitCode = 1
    return
  }

  const apply = args.apply === true && args.dryRun !== true
  if (args.apply && args.dryRun) {
    console.error('错误：--apply 与 --dry-run 不能同时使用。')
    process.exitCode = 2
    return
  }

  const bases = await listBases(resolved.root)
  const report = {
    mode: apply ? 'apply' : 'dry-run',
    root: resolved.root,
    dataDir: resolved.dataDir,
    bases: [],
    totalBases: 0,
    totalNodes: 0,
    changedNodes: 0,
    writtenBases: 0,
  }

  for (const listed of bases) {
    const id = String(listed.id)
    if (isDiary(id)) {
      report.bases.push({ id, name: listed.name || id, skipped: 'diary', totalNodes: 0, changedNodes: 0, nodes: [] })
      continue
    }
    let loaded
    try {
      loaded = await loadBase(resolved.root, id)
    } catch {
      report.bases.push({ id, name: listed.name || id, skipped: 'unreadable', totalNodes: 0, changedNodes: 0, nodes: [] })
      continue
    }
    const base = loaded.base
    const baseEntry = {
      id,
      name: base.name || id,
      totalNodes: Array.isArray(base.nodes) ? base.nodes.length : 0,
      changedNodes: 0,
      nodes: [],
    }
    let dirty = false
    for (const node of base.nodes || []) {
      const before = {
        keywords: normalizeStringList(node.keywords, 16),
        keywordLayers: node.keywordLayers && typeof node.keywordLayers === 'object' ? node.keywordLayers : null,
      }
      const after = normalizeNode(node)
      // 只保留 keywords 与 keywordLayers 本身；不再往节点上保留已废弃的平铺字段。
      const hasLegacyFlat = 'l1' in node || 'l2' in node || 'l3' in node
      delete node.l1
      delete node.l2
      delete node.l3
      const afterLayers = after.keywordLayers
      const changes = diffNode(node, before, { keywords: after.keywords, keywordLayers: afterLayers })
      if (hasLegacyFlat && changes.length === 0) {
        changes.push({ field: 'flatLayers', from: 'l1/l2/l3', to: 'removed' })
      }
      if (changes.length > 0) {
        dirty = true
        baseEntry.changedNodes += 1
        node.keywords = after.keywords
        node.keywordLayers = after.keywordLayers
        baseEntry.nodes.push({ id: node.id, title: node.title || '', changes })
      }
    }
    report.totalBases += 1
    report.totalNodes += baseEntry.totalNodes
    report.changedNodes += baseEntry.changedNodes
    report.bases.push(baseEntry)
    if (dirty && apply) {
      await saveBase(loaded.path, base)
      report.writtenBases += 1
    }
  }

  if (args.json) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(`模式：${apply ? 'APPLY（写回）' : 'DRY-RUN（只读预演，不写文件）'}`)
    console.log(`知识库根：${resolved.root}（数据目录 .dsh-dev-knowledge${resolved.source === 'env' ? '，来自 DSH_DEV_KNOWLEDGE_ROOT' : '，来自 --root'}）`)
    for (const base of report.bases) {
      if (base.skipped === 'diary') {
        console.log(`- 库 ${base.id}：跳过（日记库，密文）`)
        continue
      }
      if (base.skipped) {
        console.log(`- 库 ${base.id}：跳过（无法读取/解析）`)
        continue
      }
      console.log(`- 库 ${base.id}（${base.name}）：${base.changedNodes}/${base.totalNodes} 个节点${apply ? '已更新' : '将变化'}`)
      for (const node of base.nodes.slice(0, 8)) {
        const parts = node.changes.map((change) => {
          if (change.field === 'keywords') {
            return `keywords ${JSON.stringify(change.from)} -> ${JSON.stringify(change.to)}`
          }
          const summary = (layers) => {
            if (!layers) return 'null'
            const get = (key) => (layers[key] && Array.isArray(layers[key].keywords) ? layers[key].keywords : [])
            return `L1=${JSON.stringify(get('L1'))} L2=${JSON.stringify(get('L2'))} L3=${JSON.stringify(get('L3'))}`
          }
          return `keywordLayers ${summary(change.from)} -> ${summary(change.to)}`
        })
        console.log(`    ${node.id}「${node.title}」${parts.join('; ')}`)
      }
      if (base.nodes.length > 8) console.log(`    ...另有 ${base.nodes.length - 8} 个变化节点未列出`)
    }
    console.log(`合计：${report.totalBases} 个库，${report.totalNodes} 个节点，${report.changedNodes} 个节点${apply ? '已更新' : '将变化'}${apply ? `，写回 ${report.writtenBases} 个库` : '（未写任何文件）'}`)
  }
}

main().catch((error) => {
  console.error('错误：' + (error && error.message ? error.message : String(error)))
  process.exitCode = 1
})
