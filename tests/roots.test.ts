import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { assert, test } from 'orca/testing'
import { projectTypescript, typescriptRoot } from '../src/worker/roots.ts'

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'mood-roots-'))
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  return root
}

test('a pnpm monorepo gets one root for every package', () => {
  const root = tree({
    'pnpm-workspace.yaml': 'packages: [apps/*]',
    'apps/api/package.json': '{}',
    'apps/api/tsconfig.json': '{}',
    'apps/api/src/main.ts': ''
  })
  assert.equal(typescriptRoot(root, join(root, 'apps/api/src/main.ts')), root)
})

test('a root tsconfig makes the workspace folder the root', () => {
  const root = tree({ 'tsconfig.json': '{}', 'packages/a/package.json': '{}', 'packages/a/index.ts': '' })
  assert.equal(typescriptRoot(root, join(root, 'packages/a/index.ts')), root)
})

test('unrelated projects in one folder each get their own root', () => {
  const root = tree({ 'one/package.json': '{}', 'one/a.ts': '', 'two/tsconfig.json': '{}', 'two/b.ts': '' })
  assert.equal(typescriptRoot(root, join(root, 'one/a.ts')), join(root, 'one'))
  assert.equal(typescriptRoot(root, join(root, 'two/b.ts')), join(root, 'two'))
})

test('the nearest project typescript wins', () => {
  const root = tree({
    'node_modules/typescript/lib/tsserver.js': '',
    'apps/web/node_modules/typescript/lib/tsserver.js': '',
    'apps/web/src/main.ts': ''
  })
  assert.equal(projectTypescript(root, join(root, 'apps/web/src/main.ts')), join(root, 'apps/web/node_modules/typescript/lib'))
})
