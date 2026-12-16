// 测试用隔离辅助：所有临时目录和默认全局知识根都放到插件目录下的 F: 盘 test-artifacts/tmp，
// 绝不触碰真实 .dsh-dev-knowledge 或系统 C: 盘临时目录。由各测试脚本在开头调用 isolateProcess()。

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))
export const TEST_TMP_BASE = join(PLUGIN_ROOT, 'test-artifacts', 'tmp')

/** 在 test-artifacts/tmp 下建一个临时目录。 */
export function tempDir(prefix = 'tmp-') {
  mkdirSync(TEST_TMP_BASE, { recursive: true })
  return mkdtempSync(join(TEST_TMP_BASE, prefix))
}

/**
 * 隔离当前测试进程：把 os.tmpdir()/TMP/TEMP/TMPDIR 指到 F: 盘 test-artifacts/tmp，
 * 并把 DSH_DEV_KNOWLEDGE_ROOT 指到一个新的临时全局根本目录（进程退出时删除）。
 * 需要在第一次调用 mkdtemp/join(tmpdir(), ...) 之前调用。
 * @param {string} name - 临时前缀，用于识别来源测试
 * @returns {{globalRoot: string, tempDir: (prefix?: string) => string}}
 */
export function isolateProcess(name = 'test') {
  mkdirSync(TEST_TMP_BASE, { recursive: true })
  const old = { TMP: process.env.TMP, TEMP: process.env.TEMP, TMPDIR: process.env.TMPDIR }
  process.env.TMP = TEST_TMP_BASE
  process.env.TEMP = TEST_TMP_BASE
  process.env.TMPDIR = TEST_TMP_BASE
  const globalRoot = mkdtempSync(join(TEST_TMP_BASE, name + '-global-'))
  process.env.DSH_DEV_KNOWLEDGE_ROOT = globalRoot
  process.on('exit', () => {
    // 整个 test-artifacts/tmp 都在 F: 盘、由测试进程独占使用；进程退出时清掉本次运行的所有临时目录。
    try { rmSync(TEST_TMP_BASE, { recursive: true, force: true }) } catch { /* ignore */ }
    for (const key of ['TMP', 'TEMP', 'TMPDIR']) {
      if (old[key] === undefined) delete process.env[key]
      else process.env[key] = old[key]
    }
  })
  return { globalRoot, tempDir }
}
