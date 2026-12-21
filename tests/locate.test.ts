import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { assert, test } from 'orca/testing'
import { contentHash } from '../src/hash.ts'
import { locate } from '../src/worker/locate.ts'

const extensions = new Set(['.ts', '.tsx'])

function workspace(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'mood-locate-'))
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  return root
}

function query(text: string) {
  const bytes = Buffer.from(text, 'utf8')
  return { hash: contentHash(bytes), bytes: bytes.length, extensions }
}

const limits = () => ({ maxEntries: 10_000, deadline: Date.now() + 5000 })

test('finds the one file with exactly this text', async () => {
  const root = workspace({ 'src/a.ts': 'export const a = 1\n', 'src/b.ts': 'export const b = 2\n' })
  assert.deepEqual(await locate(query('export const b = 2\n'), [root], limits()), {
    kind: 'found',
    path: join(root, 'src/b.ts')
  })
})

test('skips node_modules and other extensions', async () => {
  const root = workspace({ 'node_modules/x/a.ts': 'same', 'notes.md': 'same', 'src/a.ts': 'same' })
  assert.deepEqual(await locate(query('same'), [root], limits()), { kind: 'found', path: join(root, 'src/a.ts') })
})

test('the focused workspace wins over another worktree with the same file', async () => {
  const focused = workspace({ 'a.ts': 'shared' })
  const other = workspace({ 'a.ts': 'shared' })
  assert.deepEqual(await locate(query('shared'), [focused, other], limits()), {
    kind: 'found',
    path: join(focused, 'a.ts')
  })
})

test('two matches in one workspace are a tie', async () => {
  const root = workspace({ 'a.ts': '', 'b.ts': '' })
  const outcome = await locate(query(''), [root], limits())
  assert.equal(outcome.kind, 'tie')
})

test('no match anywhere says so', async () => {
  const root = workspace({ 'a.ts': 'x' })
  assert.deepEqual(await locate(query('y'), [root], limits()), { kind: 'none', truncated: false })
})
