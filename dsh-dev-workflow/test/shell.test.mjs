import test from 'node:test'
import assert from 'node:assert/strict'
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
    'cd web && npm test',
    'git status && npm run build',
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

test('handles empty commands', () => {
  assert.equal(classifyShellCommand(''), 'none')
  assert.equal(classifyShellCommand('   '), 'none')
})
