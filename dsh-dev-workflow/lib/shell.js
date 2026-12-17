import { readFileSync } from 'node:fs'
import { resolve as resolvePath } from 'node:path'

export const SHELL_TOOL_NAMES = new Set(['pwsh', 'bash', 'terminal', 'shell'])

const VERIFY_PATTERN = new RegExp([
  '^(?:npm|pnpm|yarn)\\s+(?:test|t|run\\s+(?:test|tests|build|lint|lint:fix|typecheck|type-check|check|verify)|exec\\s+(?:tsc|jest|vitest|eslint|playwright|cypress)|audit|ls|list|outdated|why)\\b',
  '^node\\s+--test\\b',
  '^(?:npx\\s+)?(?:jest|vitest|tsc|eslint|prettier\\s+--check|mocha|playwright\\s+test|cypress|pytest|mypy|ruff\\s+check|pyright|tox)\\b',
  '^(?:cargo\\s+(?:test|build|check|clippy|bench|fmt\\s+--check))\\b',
  '^(?:go\\s+(?:test|build|vet|fmt\\s+-l))\\b',
  '^(?:dotnet\\s+(?:test|build|format\\s+--verify-no-changes))\\b',
  '^(?:mvn\\s+(?:test|verify|package|checkstyle)|gradlew?(?:\\.bat)?\\s+(?:test|check|build))\\b',
].join('|'), 'i')

// git 公共选项前缀：-C <path>（指定仓库目录）、-c key=value、--git-dir/--work-tree、--no-pager 等。
// `git -C <path> status` 与 `git status` 等价，应同样判为 read（写子命令仍由 WRITE_PATTERN/未知兜底判 write）。
const GIT_OPTS = '(?:-[Cc]\\s+\\S+\\s+|--(?:git-dir|work-tree)(?:=\\S+|\\s+\\S+)\\s+|--(?:no-pager|no-optional-locks|literal-pathspecs)\\s+)*'

// 只读命令：文件/目录查看、文本检索、进程与系统信息查询，
// 以及 PowerShell / Unix 常见的只读管道工具（Select-Object、ForEach-Object、Sort-Object 等）。
// 匹配针对「去掉引号内容后的段」进行，所以 C:\... 这类路径参数不会影响判定。
const READ_PATTERN = new RegExp([
  '^(?:cd|chdir|set-location|sl|pwd|get-location|gl|ls|dir|get-childitem|gci|tree|get-content|gc|cat|type|more|less|head|tail|get-item|gi|test-path|resolve-path|select-string|sls|findstr|rg|grep|where|which|get-command|gcm|echo|write-output|write-host|get-process|gps|get-date|get-help|help|man|whoami|hostname|get-variable|get-itemproperty|gp|get-filehash|split-path|join-path|convert-path|get-executionpolicy|get-service|gsv|get-nettcpconnection|netstat|nslookup|ping)\\b',
  // 管道/集合处理（只读）：对象筛选、排序、计量、格式化、转换
  '^(?:select-object|select|where-object|where|foreach-object|foreach|%|sort-object|sort|measure-object|measure|format-table|format-list|format-wide|format-custom|convertto-json|convertto-csv|convertto-xml|out-string|group-object|get-unique|join-object|compare-object|diff-object)\\b',
  '^(?:node|npm|pnpm|yarn|python|python3|deno|bun|git|go|rustc|cargo|dotnet|java|javac|php|ruby)\\s+(?:--version|-v|-V)\\b',
  // 只读网络探测：curl / wget 默认把响应写到 stdout，视为 read；
  // 带落盘参数（-o/-O/--output/--remote-name/--output-document）时判 write（见 hasFetchOutputFlag）。
  '^(?:curl|wget)(?:\\.exe)?(?=\\s|$)',
  `^git\\s+${GIT_OPTS}(?:status|diff|show|log|rev-parse|ls-files|blame|grep|show-ref|describe|shortlog|cat-file|ls-tree|check-ignore|version)\\b`,
  `^git\\s+${GIT_OPTS}remote\\s*(?:-v|--verbose)?\\s*$`,
  `^git\\s+${GIT_OPTS}tag\\s*(?:-l|--list)?\\s*$`,
  `^git\\s+${GIT_OPTS}branch\\s*(?:-[a-zA-Z]+\\s*)*$`,
  `^git\\s+${GIT_OPTS}stash\\s+(?:list|show)\\b`,
].join('|'), 'i')

// 管道段（ScriptBlock）里可能出现的只读 cmdlet：`... | ForEach-Object { $_.Name }`
// 这种段以 { 开头，按普通首词无法匹配，但脚本块整体仍属于只读管道操作。
const READ_INLINE_CMDLETS = /\b(?:select-object|where-object|sort-object|measure-object|format-table|format-list|format-wide|convertto-json|out-string|get-childitem|gci|get-content|gc|get-item|gi|test-path|select-string|sls|write-output|write-host|get-process|gps)\b/i

// 同步/拉取类：把远端更新拉到本地，会更新工作树但不属于「修改代码/项目配置」，
// 不触发 dev_plan 拦截（也不受 Team 模式 lead 限制）。git push 仍是 write。
export const SYNC_PATTERN = new RegExp([
  `^git\\s+${GIT_OPTS}fetch\\b`,
  `^git\\s+${GIT_OPTS}pull\\b`,
  `^git\\s+${GIT_OPTS}ls-remote\\b`,
  `^git\\s+${GIT_OPTS}remote\\s+update\\b`,
].join('|'), 'i')

const WRITE_PATTERN = new RegExp([
  '^(?:set-content|add-content|out-file|new-item|remove-item|ri|del|erase|rd|rmdir|move-item|mi|mv|copy-item|ci|cp|rename-item|rni|ren|clear-content|clc|expand-archive|compress-archive|tee-object|tee|start-process|invoke-webrequest|invoke-restmethod|iwr|irm|chmod|chown|ln|touch|mkdir|md|rm|truncate|dd|patch|stop-process|sps|kill|taskkill)\\b',
  '^(?:sed|perl)\\s+-i\\b',
  `^git\\s+${GIT_OPTS}(?:apply|am|checkout|switch|reset|restore|clean|commit|merge|rebase|push|cherry-pick|revert|init|clone|worktree|submodule|mv|rm|tag\\s+[^-\\s])\\b`,
  `^git\\s+${GIT_OPTS}branch\\s+[^-\\s]`,
  `^git\\s+${GIT_OPTS}stash\\s+(?!list\\b|show\\b)`,
  `^git\\s+${GIT_OPTS}config\\b(?!\\s+--(?:get|list|-get)\\b)`,
  '^(?:npm|pnpm|yarn)\\s+(?:install|i|ci|add|remove|uninstall|update|upgrade|publish|version|init|create)\\b',
  '^pip\\s+install\\b',
  '^python[3]?\\s+-m\\s+pip\\s+install\\b',
  '^go\\s+(?:mod|get|install)\\b',
  '^cargo\\s+(?:add|install|publish)\\b',
  '^dotnet\\s+(?:add|new|publish|run)\\b',
  '^(?:powershell|pwsh|cmd)(?:\\.exe)?\\s+(?:-command|-encodedcommand|/c)\\b',
  '^(?:make|cmake)\\b',
].join('|'), 'i')

// 只读内联脚本：node -e / python -c / python - 等。默认视为只读，
// 但脚本内容若包含写 API（fs.writeFile、Set-Content、os.remove…）则按 write 处理。
const INLINE_SCRIPT_PATTERN = /^(?:node|nodejs|deno|bun|python3?|py|perl|ruby|php)\b/i
// 内联脚本标志：node -e / python -c / python - （从 stdin 读脚本）。
// 用原始白名单而不是通用 `\b`，避免把 `git -C`、`node -v` 误判成内联脚本。
// 注意：解释器与标志之间可夹前导 flag（--input-type=…、--no-warnings、-r xxx 等），
// 所以匹配前先剥掉这些前导 flag，再判断第一个 token 是否内联标志。
const INLINE_SCRIPT_FLAG = /^(?:-[ecp]|--?eval|--?command|--?print|-(?:\s|$))/i
// 解释器后面的前导 flag：这些 flag 不带脚本，跳过后继续看是否还有 -e/-c。
//   --xxx=value  /  --xxx value（node：--input-type、--require、--experimental-* 等；
//   python：-W、-X、-u、-B 等） /  -r xxx、-C xxx、--require xxx。
// 先匹配带值的形态，避免 `-r xxx` 被当成无值短 flag 后把 `xxx` 误判成内联标志。
const LEADING_FLAGS = new RegExp([
  // 带值的 flag：--key=value / --key value / -x value / -Val value
  '^--[A-Za-z][A-Za-z0-9-]*=\\S+(?:\\s+|$)',
  '^-[A-Za-z][A-Za-z0-9-]*=\\S+(?:\\s+|$)',
  '^--[A-Za-z][A-Za-z0-9-]*\\s+[^\\s-]\\S*(?:\\s+|$)',
  '^-[A-Za-z]+\\s+[^\\s-]\\S*(?:\\s+|$)',
  // 无值 flag：--no-warnings / --enable-source-maps / -u / -B 等
  '^--[A-Za-z][A-Za-z0-9-]*(?=\\s|$)',
  '^-[A-Za-z]+(?=\\s|$)',
].join('|'), 'i')
// 内联脚本里的「写」迹象：只保留真正的文件/目录写 API（fs.write*/append*/rm/unlink/
// rename/copy/truncate/mkdir/chmod/chown/createWriteStream/openSync、open(...,'w'|'a'|'+')、
// subprocess 写文件、os.remove/rename/mkdir/rmdir、shutil.、File.write、IO.write、
// FileUtils.、Process.spawn/exec、system( 等）。
// child_process / spawn( / fetch( / axios / http.request 等「执行外部进程/网络请求」的词
// 不再单独判 write，纯探测（console.log、require('child_process') 只读调用、只读 fetch）放行 read。
// 例外：execSync/spawnSync/execFileSync 是「同步执行外部命令」（可用于写），保留为 write；
// 单次异步的 spawn(/exec( 不再单独判 write，避免误伤只读探测脚本。
const INLINE_SCRIPT_WRITE = /(?:fs\.(?:write|append|rm|unlink|rename|copy|truncate|mkdir|rmdir|chmod|chown|createWriteStream|openSync|writeFileSync|appendFileSync|rmSync|unlinkSync)|writeFile|appendFile|unlinkSync|unlink\(|rmSync|rmdir|rename|mkdir|copyFile|truncate|chmod|chown|openSync|createWriteStream|open\([^)]*['"][wa+][^)]*\)|os\.system|popen|os\.remove|os\.rename|os\.mkdir|os\.rmdir|shutil\.|Process\.spawn|Process\.exec|File\.write|IO\.write|FileUtils\.|system\(|execSync|spawnSync|execFileSync|set-content|add-content|out-file)/i

function stripQuoted(text) {
  return text.replace(/'(?:''|[^'])*'/g, "''").replace(/"(?:\\.|[^"\\])*"/g, '""')
}

function splitSegments(command) {
  const segments = []
  let current = ''
  let quote = null
  let escaped = false
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (quote === '"' && ch === '\\') {
      current += ch
      escaped = true
      continue
    }
    if (quote) {
      current += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      current += ch
      continue
    }
    if (ch === '\n' || ch === '\r') {
      if (current.trim() !== '') segments.push(current.trim())
      current = ''
      continue
    }
    if (ch === ';' || ch === '|') {
      if (current.trim() !== '') segments.push(current.trim())
      current = ''
      if (ch === '|' && command[i + 1] === '|') i += 1
      continue
    }
    if (ch === '&' && command[i + 1] === '&') {
      if (current.trim() !== '') segments.push(current.trim())
      current = ''
      i += 1
      continue
    }
    current += ch
  }
  if (current.trim() !== '') segments.push(current.trim())
  return segments
}

function hasRedirection(segment) {
  const withoutFdDup = segment.replace(/\d?>&\d/g, '')
  return />>|<</.test(withoutFdDup) ? /<</.test(withoutFdDup) || />>/.test(withoutFdDup) : /[^<]>/.test(withoutFdDup)
}

// text 是「原始段」（未去引号），既含可执行名也含 -e/-c 等标志。
// 解释器后面可能夹着前导 flag（--input-type=…、--no-warnings、-r xxx 等），
// 先跳过这些 flag，再看第一个有效 token 是否内联标志。
// 注意：必须先用 INLINE_SCRIPT_FLAG 判 `-e`/`-c` 本身，否则 LEADING_FLAGS 的
// 「-x value」分支会把 `-e "script..."` 当成「带值 flag + 值」整体吃掉，
// 把内联脚本误判成非内联（此前 `node -e "console.log(1)"` 就因此失效）。
function isInlineScript(text) {
  const trimmed = text.trim()
  if (!INLINE_SCRIPT_PATTERN.test(trimmed)) return false
  let rest = trimmed.replace(/^\S+\s*/, '')
  if (INLINE_SCRIPT_FLAG.test(rest)) return true
  while (rest) {
    rest = rest.trimStart()
    if (INLINE_SCRIPT_FLAG.test(rest)) return true
    const next = rest.replace(LEADING_FLAGS, '')
    if (next === rest) break
    rest = next
  }
  return INLINE_SCRIPT_FLAG.test(rest.trimStart())
}

function isInlineScriptWrite(rawSegment) {
  return isInlineScript(rawSegment) && INLINE_SCRIPT_WRITE.test(rawSegment)
}

// 网络抓取落盘：curl 的 -o/--output/-O/--remote-name，wget 的 -O/--output-document。
// 命中即 write，优先于 READ_PATTERN 的只读探测判定。
// 只看本段 token（splitSegments 已按管道/分隔符切段），所以 `curl ... | tee out.txt`、
// `curl ... | pwsh` 这类混合命令不受影响（落盘由后段命令自己判定）。
const FETCH_COMMAND = /^(?:curl|wget)(?:\.exe)?(?=\s|$)/i

function hasFetchOutputFlag(segment) {
  if (!FETCH_COMMAND.test(segment)) return false
  const tokens = segment.split(/\s+/)
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (token === '--') break
    // -o/--output：curl 后接文件；wget 是 --output=FILE（日志）。
    // -O/--remote-name/--output-document：落盘。
    if (/^(?:-o$|-o\S|--output$|--output=|--output\S+|-O$|-O\S|--remote-name$|--remote-name=|--output-document$|--output-document=|--output-document\S+)$/.test(token)) return true
  }
  return false
}

// 非内联脚本（node script.js / python script.py）的只读策略：
// 默认仍保守判 write；只有当脚本文件可读、扩展名在允许集合内、且脚本内容
// 不含写 API 时，才判 read。无法读取或不是脚本文件（如 python build.py 不在仓库）时保持 write。
const SCRIPT_RUNNER = /^(?:node|nodejs|deno|bun|python3?|py|perl|ruby|php)\b/i
const SCRIPT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.py', '.rb', '.pl'])
// 宁严勿松的「写」迹象：文件/目录写 API、外部进程执行、网络请求、Shell 写 cmdlet 等
const SCRIPT_WRITE_MARKERS = /(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|openSync|open\([^)]*['"][wa+]|rmSync|unlinkSync|unlink\(|renameSync|rename\(|rmdir|mkdir|mkdirSync|copyFile|truncate|chmod|chown|fs\.rm\b|os\.remove|os\.rename|os\.mkdir|os\.rmdir|os\.unlink|shutil\.|subprocess|os\.system|popen|child_process|execSync|spawnSync|\bspawn\(|\bexec\(|execFile|fetch\(|axios|http\.request|https\.request|process\.exit|Set-Content|Add-Content|Out-File|New-Item|Remove-Item|Invoke-WebRequest|Invoke-RestMethod|File\.write|IO\.write|FileUtils\.)/i

function scriptFilePath(segment) {
  if (!SCRIPT_RUNNER.test(segment)) return null
  const tokens = segment.split(/\s+/).slice(1)
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (token === '--') { i += 1; continue }
    if (token.startsWith('-') && token !== '-') {
      // 跳过带值 flag 的值 token（-r ./x.js、--require x、-W xxx）
      if (/^-[A-Za-z]+$/.test(token) || /^--(?:require|import|loader|experimental-)/.test(token)) i += 1
      continue
    }
    // 第一个非 flag token 视为脚本路径
    const candidate = token.replace(/^['"]|['"]$/g, '')
    const ext = candidate.slice(candidate.lastIndexOf('.')).toLowerCase()
    if (!SCRIPT_EXTENSIONS.has(ext)) return null
    // 脚本路径里出现 shell 元字符 / 重定向时，放弃按文件读取探测，保持保守 write。
    if (/[|&;<>`$"\n\r]/.test(candidate)) return null
    return candidate
  }
  return null
}

function isReadOnlyProbeScript(segment) {
  const candidate = scriptFilePath(segment)
  if (!candidate) return false
  let source
  try {
    source = readFileSync(resolvePath(candidate), 'utf8')
  } catch {
    return false
  }
  if (source.length > 200000) return false
  return !SCRIPT_WRITE_MARKERS.test(source)
}

export function classifyShellCommand(command) {
  if (typeof command !== 'string' || command.trim() === '') return 'none'
  const segments = splitSegments(command)
  if (segments.length === 0) return 'none'
  const kinds = new Set()
  for (const rawSegment of segments) {
    let segment = stripQuoted(rawSegment).trim()
    segment = segment.replace(/^[&.]\s+/, '').trim()
    if (!segment) continue
    if (hasRedirection(segment)) {
      kinds.add('write')
      continue
    }
    // 内联脚本：先判定是否有写 API，再走只读/写入分类
    if (isInlineScript(segment)) {
      if (isInlineScriptWrite(rawSegment)) {
        kinds.add('write')
      } else {
        kinds.add('read')
      }
      continue
    }
    // 网络抓取：curl/wget 带落盘参数（-o/-O/--output/--remote-name）判 write，
    // 否则由 READ_PATTERN 判 read。
    if (hasFetchOutputFlag(segment)) {
      kinds.add('write')
      continue
    }
    if (VERIFY_PATTERN.test(segment)) {
      kinds.add('verify')
    } else if (WRITE_PATTERN.test(segment)) {
      kinds.add('write')
    } else if (SYNC_PATTERN.test(segment)) {
      kinds.add('sync')
    } else if (READ_PATTERN.test(segment)) {
      kinds.add('read')
    } else if (isReadOnlyProbeScript(segment)) {
      // 非内联脚本：node script.js / python script.py 等，只有在脚本可读且
      // 内容无写 API 时才判 read；否则继续保持保守 write（未知命令默认 write）。
      kinds.add('read')
    } else if (rawSegment.trim().startsWith('{') && READ_INLINE_CMDLETS.test(rawSegment)) {
      // 形如 `... | ForEach-Object { $_.Name }` 的脚本块段：只读管道操作
      kinds.add('read')
    } else {
      // 未知命令保守视为写；但读取类/对象管道已在 READ_PATTERN 覆盖
      kinds.add('write')
    }
  }
  if (kinds.has('write')) return 'write'
  if (kinds.has('verify')) return 'verify'
  if (kinds.has('sync')) return 'sync'
  if (kinds.has('read')) return 'read'
  return 'none'
}
