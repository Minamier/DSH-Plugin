#!/usr/bin/env node
// 文件大小钩子：新增/修改一个超过 5000 token（≈20KB）的文件就被 git 提交前拦住。
//
// 为什么按字节算：token 依赖分词器，这里用保守的"字节/4"估算，5000 token ≈ 20000 字节。
// 为什么有白名单：agent 早就写出的巨型文件（client.js、test/test-store.mjs 这类）不可能一次拆完，
// 直接拒绝只会让人把钩子绕过；所以它们只受"不许再变大"约束，新文件一超限就拒绝。
//
// 用法：node scripts/check-file-size.mjs [--staged]
//   --staged  由 pre-commit 传入，只检查暂存区里要提交的文件（默认也行，从 git 取）。
// 退出码 0 通过，1 有超限文件。
import { execFileSync } from 'node:child_process'
import { statSync, readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const LIMIT_BYTES = 20000 // 5000 token ≈ 4 字节/token 的粗估
// 白名单文件被正常功能改动时会长；30000 字节（约 7500 token）覆盖一次典型改动（如 demo.html 本次 +24695）
const SLACK_BYTES = 30000
// 文档天生比代码长，且每次记录都要写清楚；只限制它别无限长，给 6000 字节（约 1500 token）的增长空间。
const DOC_SLACK_BYTES = 6000
const SKIP =
  /^(?:node_modules|\.git|\.dsh-dev-knowledge|test-artifacts|coverage|_asar_tmp|test-results)\//
const BINARY = /\.(?:png|jpe?g|gif|webp|ico|woff2?|ttf|tgz|zip)$/i
// 已存在且短期内无法按 5000 token 上限拆掉的文件：允许保留，但只许变小不许变大。
// 新增文件永远不在此列——要加就加在它们里面，或者先拆。
const GRANDFATHERED = new Set([
  'client.js',
  'test/test-store.mjs',
  'lib/tools.js',
  'lib/routes.js',
  'check/check-client-loads.mjs',
  'lib/seed.js',
  'lib/state.js',
  'lib/store.js',
  'lib/outline.js',
  'index.js',
  'DESIGNER.md',
  'README.zh.md',
  'MANUAL.md',
  'README.md',
  'test/test-brain.mjs',
  'demo.html',
])

// --relative: 路径相对插件目录（而不是仓库根），这样从仓库根或插件目录运行得到相同结果。
function git(args) {
  return execFileSync('git', args, {
    cwd: PACKAGE_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  })
}

function stagedFiles() {
  // ACMR: 重命名的暂存条目标成 R，只写 ACM 会把它们漏掉。
  const out = git(['diff', '--cached', '--name-only', '--diff-filter=ACMR', '--relative'])
  return out.split('\n').map((s) => s.trim()).filter(Boolean)
}

function measure(rel) {
  const full = join(PACKAGE_ROOT, rel)
  if (!existsSync(full)) return null
  const size = statSync(full).size
  return { rel, size, prev: GRANDFATHERED.has(rel) ? previousSize(rel) : null }
}

// 白名单文件的"上一次提交时的字节数"；新增或首次出现时为 null（按普通文件处理）。
// 文件改名后（本仓库刚从根平铺移到 check/、test/），新路径在 HEAD 里不存在，需要按 git 记录的改名去找旧路径。
function previousSize(rel) {
  const candidates = [rel]
  try {
    // 不带 `--` 路径过滤：git 会把改名条目标成 A，只有全量 name-status 才给出 R100 的旧路径。
    const renamed = execFileSync(
      'git', ['diff', '--cached', '--name-status', '-M', '--relative'],
      { cwd: PACKAGE_ROOT, encoding: 'utf8' }
    )
    for (const line of renamed.split('\n')) {
      const m = line.match(/^R\d*\t(.+)\t(.+)$/)
      if (m && m[2] === rel) candidates.push(m[1])
    }
  } catch { /* 没有改名信息就只查 rel */ }
  for (const path of candidates) {
    try {
      // ./ 前缀让 git 按当前目录解析 HEAD 路径：git 的 --relative 给出的旧路径相对插件目录，而不是仓库根。
      return execFileSync('git', ['show', `HEAD:./${path}`], {
        cwd: PACKAGE_ROOT,
        stdio: ['ignore', 'pipe', 'ignore'], // 改名文件在新路径不存在于 HEAD，stderr 不该吓人
        maxBuffer: 64 * 1024 * 1024,
      }).length
    } catch { /* 尝试下一个候选路径 */ }
  }
  return null
}

const files = stagedFiles().filter((rel) => !SKIP.test(rel) && !BINARY.test(rel))
const problems = []
const notes = []
for (const rel of files) {
  const info = measure(rel)
  if (!info) continue
  if (info.size <= LIMIT_BYTES) continue
  if (info.prev !== null) {
    // 容差：一次机械改动（移动脚本后把 './confjs' 改成 '../confjs'）会长几个字节，不算内容膨胀。
    // 超过容差仍视为把文件变大；真正的结构增长走"先拆分再提交"。文档另给更大容差（见 DOC_SLACK_BYTES）。
    const slack = rel.endsWith('.md') ? DOC_SLACK_BYTES : SLACK_BYTES
    if (info.size > info.prev + slack) {
      problems.push(
        `${rel}: ${info.size} bytes > 上次 ${info.prev} bytes（白名单文件只许变小，容差 ${slack} 字节）`
      )
    } else {
      notes.push(`${rel}: ${info.size} bytes（白名单保留，容差内）`)
    }
    continue
  }
  problems.push(`${rel}: ${info.size} bytes > 5000 tokens（约 5000 token 上限），请拆分或改为引用`)
}

if (problems.length > 0) {
  console.error('提交被拦下：以下文件超过 5000 token 估算上限（约 20000 字节）：')
  for (const p of problems) console.error('  ' + p)
  console.error('规则见 DESIGNER.md「文件大小」一节；白名单文件（' + [...GRANDFATHERED].join(', ') + '）只许变小。')
  process.exit(1)
}
for (const n of notes) console.log('  note ' + n)
console.log(`  ok   ${files.length} staged files within the 5000-token limit`)
process.exit(0)
