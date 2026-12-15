/**
 * 文档入库：把上传/导入的文件转成可检索的纯文本，并写入一个 doc-rag 节点。
 *
 * 支持范围（纯 Node，不引入依赖）：
 * - 文本类：md / markdown / txt / log / json / yaml / yml / csv / js / mjs / cjs / ts / py / html / xml / css
 * - Office：docx / xlsx / pptx（复用 `lib/office.js` 的纯 zlib 解包）
 * - 图片：仅登记为附件，不做 OCR；正文写占位说明
 * - PDF：不解析二进制，给出明确说明与解决路径（转文本后入库）
 *
 * 入库产物是一个节点：
 *   { title, body, type: 'doc-rag', layer, tags, source, source_path, bytes, content_hash }
 * 正文会截断到 MAX_BODY_CHARS，避免单个文档把节点文件撑爆；完整原文以附件保存到 assets/（可追溯）。
 */

import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { officeText } from '../office.js'
import { contentHashOf } from './write.js'

// contentHashOf 与写入管线共用同一算法（标题 + 正文归一化后 sha256），否则入库判重永远对不上。
export { contentHashOf }

/** 可当纯文本读取的扩展名。 */
export const TEXT_EXTS = new Set([
  'md', 'markdown', 'txt', 'text', 'log', 'json', 'yaml', 'yml', 'toml', 'ini', 'conf',
  'csv', 'tsv', 'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'py', 'rb', 'go', 'rs', 'java', 'c', 'h', 'cpp', 'cs',
  'html', 'htm', 'xml', 'css', 'scss', 'sql', 'sh', 'ps1', 'bat', 'vue', 'svelte',
])

/** 可解析的 Office 扩展名。 */
export const OFFICE_EXTS = new Set(['docx', 'xlsx', 'pptx'])

/** 仅登记的图片扩展名。 */
export const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'])

/** 正文最大字符数（超出截断，完整原文走附件）。 */
export const MAX_BODY_CHARS = 60_000

/** 单次入库文件大小上限（字节）。 */
export const MAX_UPLOAD_BYTES = 8 * 1024 * 1024

/** 从文件名推一个可读标题（去扩展名）。 */
export function titleFromFileName(name) {
  const base = basename(String(name || 'untitled'))
  const ext = extname(base)
  return (ext ? base.slice(0, -ext.length) : base).trim() || base
}

/**
 * 把上传文件转成入库内容。
 *
 * @param input { name, bytes?, base64?, text? }
 * @returns { name, title, ext, text, kind, bytes, warning? }
 */
export async function extractDocument(input) {
  const name = String(input && input.name ? input.name : 'untitled.txt')
  const ext = (extname(name).replace('.', '') || 'txt').toLowerCase()
  let bytes = null
  if (Buffer.isBuffer(input.bytes)) bytes = input.bytes
  else if (typeof input.base64 === 'string' && input.base64) bytes = Buffer.from(input.base64, 'base64')
  else if (typeof input.text === 'string') bytes = Buffer.from(input.text, 'utf8')

  if (bytes && bytes.length > MAX_UPLOAD_BYTES) {
    throw new Error(`文件 ${name} 超过 ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB 上限（${bytes.length} 字节）`)
  }

  let text = ''
  let kind = 'text'
  let warning = ''

  if (OFFICE_EXTS.has(ext)) {
    kind = 'office'
    if (!bytes || bytes.length === 0) throw new Error(`文件 ${name} 没有内容`)
    try {
      text = officeText(name, bytes) || ''
    } catch (error) {
      throw new Error(`解析 ${name} 失败：${(error && error.message) || error}。可另存为 .txt/.md 后重试`)
    }
    if (!text.trim()) {
      warning = `${name} 解析后没有可用文本（可能是扫描件/仅图片），已登记占位节点`
    }
  } else if (IMAGE_EXTS.has(ext)) {
    kind = 'image'
    text = ''
    warning = `${name} 是图片；已作为附件登记，未做 OCR，正文不参与检索`
  } else if (ext === 'pdf') {
    kind = 'pdf'
    text = ''
    warning = `${name} 是 PDF；本插件不解析 PDF 二进制，请先转为 .txt/.md 再入库，或把关键结论写成笔记`
  } else if (TEXT_EXTS.has(ext) || !ext) {
    kind = 'text'
    if (!bytes || bytes.length === 0) throw new Error(`文件 ${name} 没有内容`)
    text = bytes.toString('utf8')
  } else {
    // 未知二进制：尽量按 utf8 读，但提示可能乱码。
    kind = 'unknown'
    text = bytes ? bytes.toString('utf8') : ''
    warning = `${name} 的格式 .${ext} 未专门支持，已按纯文本尝试读取；若乱码请转文本后重入库`
  }

  // 统一换行与截断。
  text = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  if (text.length > MAX_BODY_CHARS) {
    text = text.slice(0, MAX_BODY_CHARS) + `\n\n…（已截断：原文 ${text.length} 字符，完整内容见附件 assets/）`
    warning = warning || `正文超过 ${MAX_BODY_CHARS} 字符已截断，完整内容作为附件保存`
  }

  const digest = bytes ? createHash('sha256').update(bytes).digest('hex') : createHash('sha256').update(text).digest('hex')
  const extOfSaved = ext && /^[a-z0-9]{1,12}$/i.test(ext) ? '.' + ext : '.txt'

  return {
    name,
    title: titleFromFileName(name),
    ext,
    kind,
    text,
    bytes: bytes ? bytes.length : Buffer.byteLength(text, 'utf8'),
    digest,
    assetExt: extOfSaved,
    warning,
  }
}

/**
 * 保存原文件为附件并返回相对路径 `assets/<hash16><ext>`。
 * 与 store.putImageBytes 同一内容寻址规则。
 */
export async function saveDocumentBytes(dir, bytes, ext) {
  const name = createHash('sha256').update(bytes).digest('hex').slice(0, 16) + ext
  const assetsDir = join(dir, 'assets')
  await mkdir(assetsDir, { recursive: true })
  const target = join(assetsDir, name)
  try {
    await readFile(target)
  } catch {
    await writeFile(target, bytes)
  }
  return 'assets/' + name
}
