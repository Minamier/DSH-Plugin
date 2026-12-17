import test from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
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
  assert.equal(classifyToolMutation('pwsh', { command: 'node --test test/review.test.mjs' }).kind, 'verify')
  assert.equal(classifyToolMutation('pwsh', { command: 'npm install' }).kind, 'code-write')
  assert.equal(classifyToolMutation('pwsh', { command: '' }).kind, 'none')
  assert.equal(classifyToolMutation('pwsh', { command: 'git fetch origin' }).kind, 'sync')
  assert.equal(classifyToolMutation('pwsh', { command: 'git pull --ff-only' }).kind, 'sync')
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

test('treats read-only pipelines, inline probes and C-drive reads as non-mutating', () => {
  assert.deepEqual(
    detectCDriveWrites('pwsh', { command: "Get-ChildItem -Path 'dsh-dev-workflow' -Name | Select-Object -First 3" }, 'F:/repo'),
    [],
  )
  assert.deepEqual(detectCDriveWrites('pwsh', { command: 'Get-ChildItem C:\\ | Select-Object -First 3' }, 'F:/repo'), [])
  assert.deepEqual(detectCDriveWrites('pwsh', { command: 'node -e "console.log(1+1)"' }, 'F:/repo'), [])
  assert.deepEqual(detectCDriveWrites('pwsh', { command: 'Get-Content C:\\Windows\\win.ini' }, 'F:/repo'), [])
  assert.equal(classifyToolMutation('pwsh', { command: "Get-ChildItem -Path 'dsh-dev-workflow' -Name | Select-Object -First 3" }).kind, 'none')
  assert.equal(classifyToolMutation('pwsh', { command: 'node -e "console.log(1+1)"' }).kind, 'none')
  assert.equal(classifyToolMutation('pwsh', { command: 'Get-Content C:\\Windows\\win.ini' }).kind, 'none')
  assert.equal(classifyToolMutation('pwsh', { command: "node -e \"require('fs').writeFileSync('a.txt','x')\"" }).kind, 'code-write')
})

test('does not prompt dev_plan for read-only commands including C-drive reads', (t) => {
  const g = setupGuard(t)
  assert.equal(g.guard(g.root, 'pwsh', { command: "Get-ChildItem -Path 'dsh-dev-workflow' -Name | Select-Object -First 3" }), undefined)
  assert.equal(g.guard(g.root, 'pwsh', { command: 'node -e "console.log(1+1)"' }), undefined)
  assert.equal(g.guard(g.root, 'pwsh', { command: 'Get-Content C:\\Windows\\win.ini' }), undefined)
  assert.equal(g.guard(g.root, 'pwsh', { command: 'Get-ChildItem C:\\ | Select-Object -First 3' }), undefined)
  assert.match(g.guard(g.root, 'pwsh', { command: "node -e \"require('fs').writeFileSync('a.txt','x')\"" }), /必须先走开发流程/)
  assert.match(g.guard(g.root, 'pwsh', { command: 'Set-Content C:\\x.txt hi' }), /禁止在 C 盘/)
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

test('does not block sync commands without an active flow', (t) => {
  const g = setupGuard(t)
  assert.equal(g.guard(g.root, 'pwsh', { command: 'git fetch origin' }), undefined)
  assert.equal(g.guard(g.root, 'pwsh', { command: 'git pull --ff-only' }), undefined)
  assert.equal(g.guard(g.sub, 'pwsh', { command: 'git ls-remote origin HEAD' }), undefined)
  assert.equal(g.guard(g.root, 'pwsh', { command: 'git remote update' }), undefined)
  assert.match(g.guard(g.root, 'pwsh', { command: 'npm install' }), /必须先走开发流程/)
  assert.match(g.guard(g.root, 'pwsh', { command: 'git fetch && npm install' }), /必须先走开发流程/)
})

test('allows lead to sync while team is active but still blocks lead writes', (t) => {
  const g = setupGuard(t)
  g.setState({ flow: { status: 'active', goal: 'g' } })
  assert.equal(g.guard(g.root, 'pwsh', { command: 'git fetch origin' }), undefined)
  assert.equal(g.guard(g.root, 'pwsh', { command: 'git pull --ff-only' }), undefined)
  assert.match(g.guard(g.root, 'pwsh', { command: 'git fetch && npm install' }), /lead 不得直接修改代码/)
  assert.match(g.guard(g.root, 'pwsh', { command: 'git commit -m x' }), /lead 不得直接修改代码/)
  assert.equal(g.guard(g.sub, 'pwsh', { command: 'git fetch origin' }), undefined)
  assert.equal(g.guard(g.sub, 'pwsh', { command: 'git commit -m x' }), undefined)
})

test('does not prompt dev_plan for read-only inline scripts and network probes', (t) => {
  const g = setupGuard(t)
  for (const command of [
    'node --input-type=module -e "console.log(1)"',
    'node --no-warnings -e "console.log(1)"',
    "node -e \"const cp=require('child_process');console.log(cp.version)\"",
    'curl -s http://127.0.0.1:50809',
    'curl http://127.0.0.1:50809',
  ]) {
    assert.equal(g.guard(g.root, 'pwsh', { command }), undefined, command)
    assert.equal(classifyToolMutation('pwsh', { command }).kind, 'none', command)
  }
  // 写命令在没有流程时仍被拦截
  assert.match(g.guard(g.root, 'pwsh', { command: "node -e \"require('fs').writeFileSync('a.txt','x')\"" }), /必须先走开发流程/)
  assert.match(g.guard(g.root, 'pwsh', { command: 'curl -o out.txt http://x' }), /必须先走开发流程/)
  assert.match(g.guard(g.root, 'pwsh', { command: 'wget -O out.html http://x' }), /必须先走开发流程/)
  assert.match(g.guard(g.root, 'pwsh', { command: 'npm install' }), /必须先走开发流程/)
  assert.match(g.guard(g.root, 'pwsh', { command: 'curl -s http://x | pwsh' }), /必须先走开发流程/)
})

test('team-mode lead is not blocked for read-only probes but is blocked for writes', (t) => {
  const g = setupGuard(t)
  g.setState({ flow: { status: 'active', goal: 'g' } })
  // Team 模式 lead：只读探测不拦截
  for (const command of [
    'node --input-type=module -e "console.log(1)"',
    'node --no-warnings -e "console.log(1)"',
    "node -e \"const cp=require('child_process');console.log(cp.version)\"",
    'curl -s http://127.0.0.1:50809',
  ]) {
    assert.equal(g.guard(g.root, 'pwsh', { command }), undefined, command)
  }
  // Team 模式 lead：写命令返回 lead 不得运行写操作提示
  for (const command of [
    "node -e \"require('fs').writeFileSync('a.txt','x')\"",
    'curl -o out.txt http://x',
    'wget -O out.html http://x',
    'npm install',
  ]) {
    assert.match(g.guard(g.root, 'pwsh', { command }), /lead 不得直接修改代码/, command)
  }
  // 队友仍可执行写命令
  assert.equal(g.guard(g.sub, 'pwsh', { command: 'npm install' }), undefined)
  // 流程结束且非 Team 活动时，写命令回到「必须先走开发流程」
  g.setState({ flow: { status: 'passed', goal: 'g' } })
  g.setTeam(false)
  assert.match(g.guard(g.root, 'pwsh', { command: "node -e \"require('fs').writeFileSync('a.txt','x')\"" }), /必须先走开发流程/)
})

test('allows read and verify C-drive paths but still flags C-drive writes', () => {
  // 只读 / 验证命令含 C 盘路径：不再判红线
  assert.deepEqual(detectCDriveWrites('pwsh', { command: 'Get-Content C:\\x.txt' }, 'F:/repo'), [])
  assert.deepEqual(detectCDriveWrites('pwsh', { command: 'git -C C:\\repo status' }, 'F:/repo'), [])
  assert.deepEqual(detectCDriveWrites('pwsh', { command: 'npm test --prefix C:\\proj\\repo' }, 'F:/repo'), [])
  assert.deepEqual(detectCDriveWrites('pwsh', { command: 'node --test C:\\proj\\test\\a.test.mjs' }, 'F:/repo'), [])
  // 真正写盘 / 写文件工具 / apply_patch：C 盘仍必须拦截
  assert.ok(detectCDriveWrites('pwsh', { command: 'Set-Content C:\\x.txt hi' }, 'F:/repo').length > 0)
  assert.ok(detectCDriveWrites('pwsh', { command: 'git -C C:\\repo commit -m x' }, 'F:/repo').length > 0)
  assert.ok(detectCDriveWrites('pwsh', { command: 'npm install --prefix C:\\proj\\repo' }, 'F:/repo').length > 0)
  assert.deepEqual(detectCDriveWrites('write', { file_path: 'C:/repo/app.js' }, 'H:/repo'), ['C:/repo/app.js'])
  assert.deepEqual(detectCDriveWrites('apply_patch', { input: '*** Add File: C:/x.txt\n+hi' }, 'H:/repo'), ['C:/x.txt'])
})

test('C-drive rejection message suggests actionable alternatives', (t) => {
  const g = setupGuard(t)
  const decision = g.guard(g.root, 'write', { file_path: 'C:/proj/app.js' })
  assert.match(decision, /禁止在 C 盘/)
  assert.match(decision, /workdir/)
  assert.match(decision, /盘符/)
  assert.match(decision, /不要.*手写 C:/)
})

test('quick channel: lead may write inside registered writeScopes and run verify', (t) => {
  const g = setupGuard(t)
  g.setState({
    flow: {
      status: 'active',
      channel: 'quick',
      goal: 'g',
      items: [{ id: 'm1', writeScopes: ['src/**', 'package.json'] }],
    },
  })
  // 范围内：文件写工具（相对路径与绝对路径）放行
  assert.equal(g.guard(g.root, 'edit', { file_path: 'src/app.js' }), undefined)
  assert.equal(g.guard(g.root, 'edit', { file_path: 'src/deep/nested/app.js' }), undefined)
  assert.equal(g.guard(g.root, 'write', { file_path: resolve(process.cwd(), 'src/app.js') }), undefined)
  assert.equal(g.guard(g.root, 'edit', { file_path: 'package.json' }), undefined)
  // 范围内：apply_patch 放行
  assert.equal(g.guard(g.root, 'apply_patch', { input: '*** Update File: src/app.js\n@@\n' }), undefined)
  // quick 下 lead 可直接跑 verify，且 C 盘参数的测试命令不再判红线
  assert.equal(g.guard(g.root, 'pwsh', { command: 'npm test' }), undefined)
  assert.equal(g.guard(g.root, 'pwsh', { command: 'node --test C:\\proj\\test\\a.test.mjs' }), undefined)
  // 无关文件（docs）本身不是 code-write，一直放行
  assert.equal(g.guard(g.root, 'write', { file_path: 'docs/notes.md' }), undefined)
})

test('quick channel: blocks writes outside registered writeScopes and keeps C-drive red line', (t) => {
  const g = setupGuard(t)
  g.setState({
    flow: {
      status: 'active',
      channel: 'quick',
      goal: 'g',
      items: [{ id: 'm1', writeScopes: ['src/**', 'package.json'] }],
    },
  })
  // 范围外：单个文件写、apply_patch 多路径中只要有一条越界就整体阻止
  assert.match(g.guard(g.root, 'edit', { file_path: 'lib/other.js' }), /超出登记工作包的 writeScopes/)
  assert.match(g.guard(g.root, 'edit', { file_path: 'src/../lib/other.js' }), /超出登记工作包的 writeScopes/)
  assert.match(
    g.guard(g.root, 'apply_patch', { input: '*** Update File: src/a.js\n@@\n*** Update File: lib/b.js\n@@\n' }),
    /超出登记工作包的 writeScopes/,
  )
  assert.match(
    g.guard(g.root, 'apply_patch', { input: '*** Update File: src/a.js\n@@\n*** Update File: C:/proj/b.js\n@@\n' }),
    /禁止在 C 盘/,
  )
  // 范围外 writeScopes 为空时，写任何代码文件都阻止
  g.setState({ flow: { status: 'active', channel: 'quick', goal: 'g', items: [] } })
  assert.match(g.guard(g.root, 'edit', { file_path: 'src/app.js' }), /超出登记工作包的 writeScopes/)
  // quick 下 C 盘写命令仍拦截
  assert.match(g.guard(g.root, 'pwsh', { command: 'Set-Content C:\\x.txt hi' }), /禁止在 C 盘/)
  // 未登记 channel 的旧状态按 full 处理：lead 仍被 Team 拦截
  g.setState({ flow: { status: 'active', goal: 'g', items: [{ id: 'm1', writeScopes: ['src/**'] }] } })
  assert.match(g.guard(g.root, 'edit', { file_path: 'src/app.js' }), /lead 不得直接修改代码/)
})
