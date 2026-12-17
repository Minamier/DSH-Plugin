/**
 * JSON/text 原子写入与按 key 串行队列。
 *
 * 抽出自 `lib/state.js` 的 writeJson/serialize 行为：先写同目录临时文件，再 rename 覆盖目标；
 * 对 Windows 上常见的 EPERM/EACCES/EBUSY（杀毒/索引器短暂占用）退避重试，最多 6 次；
 * 失败时清理临时文件。按 key 的串行队列保证同一文件的读—改—写不会交错。
 *
 * 不引入第三方依赖，只用 node: 内置模块。
 */
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { setTimeout } from 'node:timers/promises'

const RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
const MAX_ATTEMPTS = 6

let temporaryCount = 0

/** 原子写入纯文本：临时文件 + rename（带重试），失败清理临时文件。 */
export async function writeText(path, text) {
  await mkdir(dirname(path), { recursive: true })
  temporaryCount += 1
  const temporary = `${path}.${process.pid}.${temporaryCount}.tmp`
  try {
    await writeFile(temporary, text, 'utf8')
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(temporary, path)
        break
      } catch (error) {
        if (attempt >= MAX_ATTEMPTS - 1 || !RETRY_CODES.has(error?.code)) throw error
        await setTimeout(10 * 2 ** attempt)
      }
    }
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}

/** 原子写入 JSON（2 空格缩进 + 结尾换行）。 */
export async function writeJson(path, value) {
  return writeText(path, JSON.stringify(value, null, 2) + '\n')
}

/** 读取 JSON；文件不存在或内容损坏时返回 undefined（与 state.js 的 readJson 一致）。 */
export async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return undefined
  }
}

const writeQueues = new Map()

/**
 * 按 key 串行执行写入任务。同一个 key 的任务按调用顺序逐个执行；
 * 前一个失败不会阻塞后一个。返回本次任务自己的 Promise（保留其成功值/错误）。
 */
export function serialize(key, job) {
  const previous = writeQueues.get(key) || Promise.resolve()
  const next = previous.then(job, job)
  writeQueues.set(key, next.then(() => undefined, () => undefined))
  return next
}
