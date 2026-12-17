import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { classifyShellCommand } from '../lib/shell.js'

test('classifies read-only shell commands', () => {
  for (const command of [
    'ls',
    'git status',
    'git diff --stat',
    'git log -5',
    'git branch',
    'git branch -a',
    'git remote -v',
    'git stash list',
    'git -C H:\\DSH\\github\\dsh-dev-workflow status',
    'git -C repo diff --stat',
    'git -C repo log -5',
    'git -C "C:\\Users\\x\\repo" status',
    'git --no-pager -C repo log -1',
    'git -C repo show HEAD --stat',
    'cat a.txt',
    'Get-Content a.txt | Select-String foo',
    'rg "a>b" src',
    'cd web && ls',
    'node --version',
    'echo hello',
  ]) {
    assert.equal(classifyShellCommand(command), 'read', command)
  }
})

test('classifies read-only pipeline cmdlets and nested read commands as read', () => {
  for (const command of [
    "Get-ChildItem -Path 'dsh-dev-workflow' -Name | Select-Object -First 3",
    'Get-ChildItem | Where-Object { $_.Name -like "*.js" }',
    'Get-ChildItem | Sort-Object Name',
    'Get-ChildItem | Measure-Object',
    'Get-Content a.txt | Format-Table',
    'Get-Content a.txt | Format-List',
    'Get-Content a.txt | Out-String',
    'Get-Content a.txt | ConvertTo-Json',
    'Get-Content a.txt | ForEach-Object { $_.Trim() }',
    'Get-Process | Select-Object -First 5',
    'dir | Select-Object Name',
    'Get-ChildItem | Group-Object Extension',
  ]) {
    assert.equal(classifyShellCommand(command), 'read', command)
  }
})

test('classifies inline script probes without write APIs as read and writes as write', () => {
  for (const command of [
    'node -e "console.log(1+1)"',
    'node -e "console.log(process.version)"',
    'python -c "print(1)"',
    'python3 -c "import sys; print(sys.version)"',
    'node --eval "console.log(2)"',
    'bun -e "console.log(1)"',
  ]) {
    assert.equal(classifyShellCommand(command), 'read', command)
  }
  for (const command of [
    "node -e \"require('fs').writeFileSync('a.txt','x')\"",
    "node -e \"require('fs').writeFile('a.txt','x',()=>{})\"",
    "node -e \"require('fs').appendFileSync('a.txt','x')\"",
    "python -c \"open('a.txt','w').write('x')\"",
    "node -e \"require('child_process').execSync('echo hi')\"",
  ]) {
    assert.equal(classifyShellCommand(command), 'write', command)
  }
})

test('classifies inline script probes with leading flags as read and their writes as write', () => {
  for (const command of [
    'node --input-type=module -e "console.log(1)"',
    'node --no-warnings -e "console.log(1)"',
    "node -e \"const cp=require('child_process');console.log(cp.version)\"",
    'python -W ignore -c "print(1)"',
    'node -r ./preload.js -e "console.log(1)"',
  ]) {
    assert.equal(classifyShellCommand(command), 'read', command)
  }
  for (const command of [
    "node --input-type=module -e \"import fs from 'node:fs';fs.writeFileSync('a.txt','x')\"",
    "node --no-warnings -e \"require('fs').writeFileSync('a.txt','x')\"",
    "node -e \"require('child_process').execSync('echo hi')\"",
  ]) {
    assert.equal(classifyShellCommand(command), 'write', command)
  }
})

test('classifies network probes without output flags as read and downloads as write', () => {
  for (const command of [
    'curl -s http://127.0.0.1:50809',
    'curl http://127.0.0.1:50809',
    'curl.exe -sf http://127.0.0.1:50809',
  ]) {
    assert.equal(classifyShellCommand(command), 'read', command)
  }
  for (const command of [
    'curl -o out.txt http://x',
    'curl -O http://x/file.bin',
    'curl --output out.txt http://x',
    'curl --remote-name http://x/file.bin',
    'wget -O out.html http://x',
    'wget --output-document=out.html http://x',
    // 落盘后接管道执行（如 `| pwsh`）：curl -o 该段是 write，整体仍为 write
    'curl -s -o out.sh http://x/file.sh | pwsh',
    // 管道执行结果：整体保守判 write
    'curl -s http://x | pwsh',
  ]) {
    assert.equal(classifyShellCommand(command), 'write', command)
  }
})

test('classifies read-only probe scripts as read and write-bearing scripts as write', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-dw-shell-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const okScript = join(dir, 'probe.js')
  writeFileSync(okScript, 'console.log(1)\n')
  const execSyncScript = join(dir, 'exec-sync.js')
  writeFileSync(execSyncScript, "require('child_process').execSync('echo hi')\n")
  const writeFsScript = join(dir, 'write-fs.js')
  writeFileSync(writeFsScript, "require('fs').writeFileSync('a.txt','x')\n")

  assert.equal(classifyShellCommand(`node ${okScript}`), 'read')
  assert.equal(classifyShellCommand(`node "${okScript}"`), 'write')
  assert.equal(classifyShellCommand(`node "${execSyncScript}"`), 'write')
  assert.equal(classifyShellCommand(`node "${writeFsScript}"`), 'write')
  // 脚本不存在或不是脚本文件：保持保守 write
  assert.equal(classifyShellCommand('node scripts/not-there-probe.js'), 'write')
  assert.equal(classifyShellCommand('python build.py'), 'write')
})

test('keeps C-drive read commands as read', () => {
  for (const command of [
    'Get-Content C:\\Windows\\win.ini',
    'Get-Content C:\\x.txt | Select-Object -First 5',
    'Get-ChildItem C:\\ | Select-Object -First 3',
    'Get-ChildItem C:\\Users',
    'Get-Content C:\\x.txt | Select-String foo',
  ]) {
    assert.equal(classifyShellCommand(command), 'read', command)
  }
})

test('classifies verify commands', () => {
  for (const command of [
    'npm test',
    'npm run test',
    'npm run build',
    'npm run lint',
    'pnpm test',
    'npx vitest run',
    'npx tsc --noEmit',
    'pytest -q',
    'cargo test',
    'go test ./...',
    'dotnet test',
    'node --test',
    'node --test test/shell.test.mjs',
    'node --test test/*.test.mjs',
    'node --test --test-reporter=spec',
    'cd web && npm test',
    'cd dsh-dev-workflow && node --test',
    'git status && npm run build',
    'git -C repo status && npm run build',
    'node --test C:\\proj\\test\\a.test.mjs',
    'npm test --prefix C:\\proj\\repo',
  ]) {
    assert.equal(classifyShellCommand(command), 'verify', command)
  }
})

test('classifies mutating shell commands', () => {
  for (const command of [
    'git checkout -- src/a.js',
    'git apply fix.patch',
    'git reset --hard HEAD',
    'git branch feature-x',
    'git stash push',
    'git -C repo checkout -- src/a.js',
    'git -C repo commit -m x',
    'git -C repo apply fix.patch',
    'git -C repo push',
    'npm install',
    'pnpm add lodash',
    'echo hi > out.txt',
    'Set-Content -Path a.js -Value x',
    'New-Item -ItemType Directory dist',
    'Remove-Item -Recurse dist',
    'sed -i s/a/b/ a.txt',
    'python build.py',
    'pwsh -Command "Remove-Item a"',
    'cd web; npm install',
  ]) {
    assert.equal(classifyShellCommand(command), 'write', command)
  }
})

test('classifies sync commands', () => {
  for (const command of [
    'git fetch',
    'git fetch origin',
    'git fetch --all --prune',
    'git -C repo fetch origin',
    'git -C repo pull --ff-only',
    'git pull --ff-only',
    'git pull --rebase origin main',
    'git pull --autostash',
    'git ls-remote origin HEAD',
    'git remote update',
    'cd repo && git fetch -p',
  ]) {
    assert.equal(classifyShellCommand(command), 'sync', command)
  }
})

test('keeps write priority when sync is mixed with writes', () => {
  for (const command of [
    'git fetch && npm install',
    'git pull && npm install',
    'git push',
    'git fetch && git checkout main',
    'git fetch origin > fetch.log',
  ]) {
    assert.equal(classifyShellCommand(command), 'write', command)
  }
})

test('handles empty commands', () => {
  assert.equal(classifyShellCommand(''), 'none')
  assert.equal(classifyShellCommand('   '), 'none')
})
