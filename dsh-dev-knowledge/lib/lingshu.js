/**
 * Read-only projection of 灵枢 (lingshu) md_cg memories into dev-knowledge bases.
 *
 * The truth stays in the lingshu markdown files under the user's mdcg data root. This
 * module only reads them and shapes them like a canvas base so the panel can draw them.
 * It never writes: writes still go through lingshu's own `cg` tools, which keep the
 * governance (layers, write gate, review state) intact.
 */

import { readdir, readFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { log } from './log.js'

/** Virtual base id. It must satisfy the store's id rule (letters, digits, dashes). */
export const LINGSHU_BASE_ID = 'ls-lingshu'
export const LINGSHU_BASE_NAME = '灵枢'

/** Layers in display order; contextual is collapsed by default in the panel. */
const LAYERS = [
  ['knowledge', '知识'],
  ['structural', '结构'],
  ['self', '自我'],
  ['anchor', '锚点'],
  ['contextual', '情景'],
  ['rejected', '否证'],
  ['unresolved', '待定'],
]

/** Directory that is collapsed when a base is first shown. */
export const DEFAULT_COLLAPSED = ['ls-group-contextual']

function expandHome(value) {
  const p = String(value || '').trim()
  if (!p) return p
  if (p === '~') return homedir()
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(homedir(), p.slice(2))
  return p
}

function stateRoot() {
  if (process.env.MDCG_STATE_ROOT) return resolve(expandHome(process.env.MDCG_STATE_ROOT))
  const dshHome = process.env.DSH_HOME
  return dshHome
    ? join(resolve(dshHome), '.dsh-memory')
    : join(homedir(), '.dsh', '.dsh-memory')
}

function readUserPaths() {
  const file = join(stateRoot(), 'paths.json')
  if (!existsSync(file)) return {}
  try {
    // Notepad / PowerShell may save UTF-8 with a BOM; lingshu reads it with utf-8-sig.
    const raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    // A broken config must not take the panel down; fall back to the default root.
    return {}
  }
}

function anchor(value) {
  const p = expandHome(value)
  return isAbsolute(p) ? p : resolve(p)
}

/** Where lingshu keeps its md_cg data. Mirrors src/lib/datapath.ts. */
export function lingshuRoot() {
  if (process.env.MDCG_ROOT) return anchor(process.env.MDCG_ROOT)
  const cfg = readUserPaths()
  if (typeof cfg.root === 'string' && cfg.root) return anchor(cfg.root)
  if (process.env.MDCG_DATA_ROOT) return join(anchor(process.env.MDCG_DATA_ROOT), 'mdcg')
  if (typeof cfg.data_root === 'string' && cfg.data_root) return join(anchor(cfg.data_root), 'mdcg')
  return join(stateRoot(), 'data', 'mdcg')
}

/** Parse `key: value` frontmatter. Values are JSON when they parse, else plain strings. */
export function parseFrontmatter(text) {
  const raw = String(text || '').replace(/^\uFEFF/, '')
  if (!raw.startsWith('---')) return { meta: {}, body: raw.trim() }
  const end = raw.indexOf('\n---', 3)
  if (end === -1) return { meta: {}, body: raw.trim() }
  const head = raw.slice(3, end).trim()
  const body = raw.slice(end + 4).replace(/^\r?\n/, '').trim()
  const meta = {}
  for (const line of head.split(/\r?\n/)) {
    const at = line.indexOf(':')
    if (at <= 0) continue
    const key = line.slice(0, at).trim()
    if (!key) continue
    const value = line.slice(at + 1).trim()
    if (!value) { meta[key] = ''; continue }
    try {
      meta[key] = JSON.parse(value)
    } catch {
      meta[key] = value.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1')
    }
  }
  return { meta, body }
}

function asList(value) {
  if (Array.isArray(value)) return value
  if (typeof value === 'string' && value.trim()) return value.split(',').map((s) => s.trim()).filter(Boolean)
  return []
}

function stampOf(meta) {
  const pick = Number(meta.updated_at ?? meta.received_at ?? meta.created_at)
  if (!Number.isFinite(pick) || pick <= 0) return ''
  const date = new Date(pick * 1000)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function firstLine(text) {
  for (const line of String(text || '').split(/\r?\n/)) {
    const clean = line.replace(/^#+\s*/, '').replace(/^功能名[：:]\s*/, '').trim()
    if (clean) return clean
  }
  return ''
}

function titleOf(meta, body, id) {
  const heading = /(?:^|\n)#\s*功能名[：:]\s*([^\n]+)/.exec(body)
  if (heading && heading[1].trim()) return heading[1].trim().slice(0, 60)
  if (typeof meta.title === 'string' && meta.title.trim()) return meta.title.trim().slice(0, 60)
  const line = firstLine(body)
  if (line) return line.length > 40 ? line.slice(0, 40) + '…' : line
  return id
}

async function listMd(dir) {
  const out = []
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...await listMd(full))
    else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) out.push(full)
  }
  return out
}

/**
 * Read every layer into the virtual base.
 * @returns {base, collapsed}
 */
export async function readLingshuBase() {
  const root = lingshuRoot()
  const groups = []
  const nodes = []
  const links = []
  const nodeIds = new Set()
  try {
    const entries = await readdir(root, { withFileTypes: true })
    log('lingshu root ' + root + ' entries=' + entries.length)
  } catch (error) {
    log('lingshu root unreadable ' + root + ': ' + ((error && error.message) || error))
    return { base: null, collapsed: [...DEFAULT_COLLAPSED], error: String((error && error.message) || error) }
  }

  for (const [layer, label] of LAYERS) {
    const files = await listMd(join(root, layer))
    if (files.length === 0) continue
    const groupId = `ls-group-${layer}`
    groups.push({
      id: groupId,
      parent: null,
      title: `${label} · ${files.length}`,
      body: `灵枢 ${layer} 层，共 ${files.length} 条。内容来自 \`${root}\`。`,
      at: '',
      layer,
      readOnly: true,
    })
    files.sort()
    for (const file of files) {
      let text
      try {
        text = await readFile(file, 'utf8')
      } catch {
        continue
      }
      const { meta, body } = parseFrontmatter(text)
      const id = typeof meta.id === 'string' && meta.id.trim()
        ? meta.id.trim()
        : file.split(/[\\/]/).pop().replace(/\.md$/i, '')
      if (!nodeIds.has(id)) nodeIds.add(id)
      nodes.push({
        id,
        parent: groupId,
        title: titleOf(meta, body, id),
        body,
        at: stampOf(meta),
        layer,
        readOnly: true,
        meta: {
          layer: meta.layer ?? layer,
          verification_state: meta.verification_state ?? null,
          confidence: meta.confidence ?? null,
          importance: meta.importance ?? null,
          tags: asList(meta.tags),
          condition_space: meta.condition_space ?? null,
          access_count: meta.access_count ?? null,
          protected: meta.protected ?? null,
          edges: meta.edges ?? [],
        },
      })
      for (const edge of asList(meta.edges)) {
        const target = edge && typeof edge === 'object' ? edge.target : edge
        if (!target || target === id) continue
        links.push({ from: id, to: String(target), note: edge && typeof edge === 'object' && edge.note ? String(edge.note) : '' })
      }
    }
  }

  const base = {
    version: 1,
    id: LINGSHU_BASE_ID,
    name: LINGSHU_BASE_NAME,
    readOnly: true,
    source: 'lingshu',
    root,
    nodes: [...groups, ...nodes],
    links: links.filter((link) => nodeIds.has(link.from) && nodeIds.has(link.to)),
  }
  return { base, collapsed: [...DEFAULT_COLLAPSED] }
}

/** Whether a base id belongs to the lingshu projection. */
export function isLingshuBaseId(id) {
  return id === LINGSHU_BASE_ID
}
