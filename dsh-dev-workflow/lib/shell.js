export const SHELL_TOOL_NAMES = new Set(['pwsh', 'bash', 'terminal', 'shell'])

const VERIFY_PATTERN = new RegExp([
  '^(?:npm|pnpm|yarn)\\s+(?:test|t|run\\s+(?:test|tests|build|lint|lint:fix|typecheck|type-check|check|verify)|exec\\s+(?:tsc|jest|vitest|eslint|playwright|cypress)|audit|ls|list|outdated|why)\\b',
  '^(?:npx\\s+)?(?:jest|vitest|tsc|eslint|prettier\\s+--check|mocha|playwright\\s+test|cypress|pytest|mypy|ruff\\s+check|pyright|tox)\\b',
  '^(?:cargo\\s+(?:test|build|check|clippy|bench|fmt\\s+--check))\\b',
  '^(?:go\\s+(?:test|build|vet|fmt\\s+-l))\\b',
  '^(?:dotnet\\s+(?:test|build|format\\s+--verify-no-changes))\\b',
  '^(?:mvn\\s+(?:test|verify|package|checkstyle)|gradlew?(?:\\.bat)?\\s+(?:test|check|build))\\b',
].join('|'), 'i')

const READ_PATTERN = new RegExp([
  '^(?:cd|chdir|set-location|sl|pwd|get-location|gl|ls|dir|get-childitem|gci|tree|get-content|gc|cat|type|more|less|head|tail|get-item|gi|test-path|resolve-path|select-string|sls|findstr|rg|grep|where|which|get-command|gcm|echo|write-output|write-host|get-process|gps|get-date|get-help|help|man|whoami|hostname|get-variable)\\b',
  '^(?:node|npm|pnpm|yarn|python|python3|deno|bun|git|go|rustc|cargo|dotnet|java|javac|php|ruby)\\s+(?:--version|-v|-V)\\b',
  '^git\\s+(?:status|diff|show|log|rev-parse|ls-files|blame|grep|show-ref|describe|shortlog|cat-file|ls-tree|check-ignore|version)\\b',
  '^git\\s+remote\\s*(?:-v|--verbose)?\\s*$',
  '^git\\s+tag\\s*(?:-l|--list)?\\s*$',
  '^git\\s+branch\\s*(?:-[a-zA-Z]+\\s*)*$',
  '^git\\s+stash\\s+(?:list|show)\\b',
].join('|'), 'i')

const WRITE_PATTERN = new RegExp([
  '^(?:set-content|add-content|out-file|new-item|remove-item|ri|del|erase|rd|rmdir|move-item|mi|mv|copy-item|ci|cp|rename-item|rni|ren|clear-content|clc|expand-archive|compress-archive|tee-object|tee|start-process|invoke-webrequest|invoke-restmethod|iwr|irm|chmod|chown|ln|touch|mkdir|md|rm|truncate|dd|patch)\\b',
  '^(?:sed|perl)\\s+-i\\b',
  '^git\\s+(?:apply|am|checkout|switch|reset|restore|clean|commit|merge|rebase|pull|push|cherry-pick|revert|init|clone|worktree|submodule|mv|rm|tag\\s+[^-\\s])\\b',
  '^git\\s+branch\\s+[^-\\s]',
  '^git\\s+stash\\s+(?!list\\b|show\\b)',
  '^git\\s+config\\b(?!\\s+--(?:get|list|-get)\\b)',
  '^(?:npm|pnpm|yarn)\\s+(?:install|i|ci|add|remove|uninstall|update|upgrade|publish|version|init|create)\\b',
  '^pip\\s+install\\b',
  '^python[3]?\\s+-m\\s+pip\\s+install\\b',
  '^go\\s+(?:mod|get|install)\\b',
  '^cargo\\s+(?:add|install|publish)\\b',
  '^dotnet\\s+(?:add|new|publish|run)\\b',
  '^(?:powershell|pwsh|cmd)(?:\\.exe)?\\s+(?:-command|-encodedcommand|/c)\\b',
  '^(?:make|cmake)\\b',
].join('|'), 'i')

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
    if (VERIFY_PATTERN.test(segment)) {
      kinds.add('verify')
    } else if (WRITE_PATTERN.test(segment)) {
      kinds.add('write')
    } else if (READ_PATTERN.test(segment)) {
      kinds.add('read')
    } else {
      kinds.add('write')
    }
  }
  if (kinds.has('write')) return 'write'
  if (kinds.has('verify')) return 'verify'
  if (kinds.has('read')) return 'read'
  return 'none'
}
