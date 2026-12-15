import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyToolMutation, detectCDriveWrites, extractPatchPaths, registerGuards } from '../lib/guards.js'

test('extracts paths from apply_patch input', () => {
  const input = [
    '*** Begin Patch',
    '*** Add File: docs/readme.md',
    '+hello',
    '*** Update File: src/app.js',
    '@@',
    '*** Move to: src/moved.js',
    '*** Delete File: old/file.py',
    '*** End Patch',
  ].join('\n')
  assert.deepEqual(extractPatchPaths(input), ['docs/readme.md', 'src/app.js', 'src/moved.js', 'old/file.py'])
})

test('classifies file tool mutations', () => {
  assert.equal(classifyToolMutation('write', { file_path: 'src/app.js' }).kind, 'code-write')
  assert.equal(classifyToolMutation('edit', { file_path: 'C:/repo/package.json' }).kind, 'code-write')
  assert.equal(classifyToolMutation('write', { file_path: 'docs/notes.md' }).kind, 'none')
  assert.equal(classifyToolMutation('edit', { file_path: '.github/workflows/ci.yml' }).kind, 'code-write')
  assert.equal(classifyToolMutation('read_file', { file_path: 'src/app.js' }).kind, 'none')
})

test('classifies patch tool mutations', () => {
  assert.equal(classifyToolMutation('apply_patch', { input: '*** Add File: docs/a.md\n+x\n' }).kind, 'none')
  assert.equal(classifyToolMutation('apply_patch', { input: '*** Update File: src/a.js\n@@\n' }).kind, 'code-write')
  assert.equal(classifyToolMutation('apply_patch', { input: '*** Add File: docs/a.md\n*** Add File: src/a.js\n' }).kind, 'code-write')
  assert.equal(classifyToolMutation('apply_patch', { input: 'unparseable' }).kind, 'code-write')
})

test('classifies shell tool mutations', () => {
  assert.equal(classifyToolMutation('pwsh', { command: 'git status' }).kind, 'none')
  assert.equal(classifyToolMutation('bash', { command: 'npm test' }).kind, 'verify')
  assert.equal(classifyToolMutation('pwsh', { command: 'npm install' }).kind, 'code-write')
  assert.equal(classifyToolMutation('pwsh', { command: '' }).kind, 'none')
})

test('detects writes targeting the C drive', () => {
  assert.deepEqual(detectCDriveWrites('write', { file_path: 'C:/repo/app.js' }, 'F:/repo'), ['C:/repo/app.js'])
  assert.deepEqual(detectCDriveWrites('write', { file_path: 'src/app.js' }, 'C:/repo'), ['src/app.js'])
  assert.deepEqual(detectCDriveWrites('write', { file_path: 'docs/notes.md' }, 'F:/repo'), [])
  assert.deepEqual(detectCDriveWrites('apply_patch', { input: '*** Add File: C:/x.txt\n+hi' }, 'F:/repo'), ['C:/x.txt'])
  assert.ok(detectCDriveWrites('pwsh', { command: 'Set-Content C:\\x.txt hi' }, 'F:/repo').length > 0)
  assert.deepEqual(detectCDriveWrites('pwsh', { command: 'Get-Content C:\\x.txt' }, 'F:/repo'), [])
  assert.ok(detectCDriveWrites('pwsh', { command: 'npm test' }, 'C:/repo').length > 0)
})

function setupGuard(t) {
  const root = { id: 'root1' }
  const sub = { id: 'sub1' }
  let state = null
  let teamOn = true
  const manager = {
    config: { team: true },
    rootOf: () => root,
    teamEnabled: () => teamOn,
    store: { load: () => state },
  }
  const ctx = {
    tools: {
      guard(fn) {
        t.guardFn = fn
        return () => {}
      },
    },
  }
  registerGuards(ctx, manager)
  return {
    guard: (agent, name, args) => t.guardFn({ agent, name, arguments: args }),
    setState: (value) => {
      state = value
    },
    setTeam: (value) => {
      teamOn = value
    },
    root,
    sub,
  }
}

test('blocks code writes without an active flow', (t) => {
  const g = setupGuard(t)
  const decision = g.guard(g.root, 'write', { file_path: 'src/app.js' })
  assert.match(decision, /必须先走开发流程/)
  assert.match(decision, /dev_plan/)
  assert.equal(g.guard(g.root, 'write', { file_path: 'docs/notes.md' }), undefined)
})

test('blocks lead direct writes and verify commands when team is active', (t) => {
  const g = setupGuard(t)
  g.setState({ flow: { status: 'active', goal: 'g' } })
  assert.match(g.guard(g.root, 'edit', { file_path: 'src/app.js' }), /lead 不得直接修改代码/)
  assert.match(g.guard(g.root, 'pwsh', { command: 'npm test' }), /验证命令必须交给子agent/)
  assert.equal(g.guard(g.sub, 'edit', { file_path: 'src/app.js' }), undefined)
  assert.equal(g.guard(g.sub, 'pwsh', { command: 'npm test' }), undefined)
  assert.equal(g.guard(g.root, 'pwsh', { command: 'git status' }), undefined)
  g.setTeam(false)
  assert.equal(g.guard(g.root, 'edit', { file_path: 'src/app.js' }), undefined)
})

test('blocks writes after the flow has ended', (t) => {
  const g = setupGuard(t)
  g.setState({ flow: { status: 'passed', goal: 'g' } })
  assert.match(g.guard(g.root, 'write', { file_path: 'src/app.js' }), /必须先走开发流程/)
})

test('blocks all writes on the C drive even without an active flow and for subagents', (t) => {
  const g = setupGuard(t)
  assert.match(g.guard(g.root, 'write', { file_path: 'C:/Users/aimer/.dsh/x.yml' }), /禁止在 C 盘/)
  assert.match(g.guard(g.sub, 'write', { file_path: 'C:\\proj\\app.js' }), /禁止在 C 盘/)
  assert.match(g.guard(g.root, 'write', { file_path: 'C:/proj/docs/notes.md' }), /禁止在 C 盘/)
  assert.match(g.guard(g.root, 'apply_patch', { input: '*** Add File: C:/x.txt\n+hi' }), /禁止在 C 盘/)
  assert.equal(g.guard(g.root, 'write', { file_path: 'docs/notes.md' }), undefined)
  assert.equal(g.guard(g.root, 'pwsh', { command: 'Get-Content C:\\x.txt' }), undefined)
})
