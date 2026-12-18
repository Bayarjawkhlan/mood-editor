import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { assert, test } from 'orca/testing'
import { capCompletions, typedPrefix } from '../src/worker/answers.ts'
import { withExtraPath } from '../src/worker/env.ts'
import { detectIndent, formatterArgs, projectFormatter } from '../src/worker/format.ts'
import { NavigationIntents } from '../src/worker/intents.ts'
import { TrustStore, gitCommonDir, trustKey } from '../src/worker/trust.ts'
import { isReadOnlyPath, matchScore } from '../src/worker/workspaces.ts'

function tree(files: Record<string, string>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mood-units-')))
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text, { mode: path.includes('.bin/') ? 0o755 : 0o644 })
  }
  return root
}

const range = { start: { line: 3, character: 2 }, end: { line: 3, character: 8 } }

test('a navigation intent is claimed once, within 30 s', () => {
  let now = 1000
  const intents = new NavigationIntents(30_000, () => now)
  intents.add('/w/a.ts', range)
  const [pending] = intents.pending()
  assert.deepEqual(pending, { path: '/w/a.ts', range, until: 31_000 })
  assert.equal(intents.take(pending), true)
  assert.equal(intents.take(pending), false)
  assert.deepEqual(intents.pending(), [])
})

test('an intent older than 30 s is gone and can no longer be taken', () => {
  let now = 0
  const intents = new NavigationIntents(30_000, () => now)
  intents.add('/w/a.ts', range)
  const [pending] = intents.pending()
  now = 30_000
  assert.equal(intents.take(pending), false)
  assert.deepEqual(intents.pending(), [])
})

test('the newest intent comes first and replaces an older one for the same path', () => {
  let now = 0
  const intents = new NavigationIntents(30_000, () => now)
  intents.add('/w/a.ts', range)
  now = 10
  intents.add('/w/b.ts', range)
  now = 20
  const moved = { start: { line: 9, character: 0 }, end: { line: 9, character: 1 } }
  intents.add('/w/a.ts', moved)
  assert.deepEqual(
    intents.pending().map((intent) => [intent.path, intent.range.start.line]),
    [
      ['/w/a.ts', 9],
      ['/w/b.ts', 3]
    ]
  )
})

test('every worktree of a repo shares the trust key of its git common dir', () => {
  const root = tree({
    'repo/.git/HEAD': 'ref: refs/heads/main\n',
    'repo/.git/worktrees/feature/commondir': '../..\n',
    'feature/.git': '',
    'repo/apps/web/index.ts': '',
    'plain/index.ts': ''
  })
  writeFileSync(join(root, 'feature/.git'), `gitdir: ${join(root, 'repo/.git/worktrees/feature')}\n`)
  assert.equal(gitCommonDir(join(root, 'repo/apps/web')), join(root, 'repo/.git'))
  assert.equal(trustKey(join(root, 'feature')), join(root, 'repo/.git'))
  assert.equal(trustKey(join(root, 'repo')), trustKey(join(root, 'feature')))
})

test('a folder outside git is its own trust key', () => {
  const root = tree({ 'plain/index.ts': '' })
  const folder = join(root, 'plain')
  // tmpdir may itself sit inside a repo on some machines; only then is the key a .git folder.
  const key = trustKey(folder)
  assert.ok(key === folder || key.endsWith('.git'))
})

test('trust answers are stored per repo and can all be cleared', async () => {
  const data: Record<string, unknown> = {}
  const store = new TrustStore({
    get: async (key) => data[key] ?? null,
    set: async (key, value) => {
      data[key] = value
    }
  })
  assert.equal(await store.get('/r/.git'), null)
  await store.set('/r/.git', 'allow')
  await store.set('/s/.git', 'deny')
  assert.equal(await store.get('/r/.git'), 'allow')
  assert.equal(await store.get('/s/.git'), 'deny')
  await store.clear()
  assert.equal(await store.get('/r/.git'), null)
})

test('the nearest formatter config picks the formatter, and only an installed one runs', () => {
  const root = tree({
    '.prettierrc': '{}',
    'node_modules/.bin/prettier': '#!/bin/sh\n',
    'node_modules/.bin/oxfmt': '#!/bin/sh\n',
    'apps/api/.oxfmtrc.json': '{}',
    'apps/api/src/main.ts': '',
    'apps/web/src/app.tsx': '',
    'apps/docs/biome.json': '{"formatter":{"enabled":false}}',
    'apps/docs/index.ts': ''
  })
  assert.deepEqual(projectFormatter(root, join(root, 'apps/api/src/main.ts')), {
    kind: 'oxfmt',
    bin: join(root, 'node_modules/.bin/oxfmt'),
    cwd: join(root, 'apps/api')
  })
  assert.equal(projectFormatter(root, join(root, 'apps/web/src/app.tsx'))?.kind, 'prettier')
  // A Biome config with the formatter off does not count; the root's Prettier config does.
  assert.equal(projectFormatter(root, join(root, 'apps/docs/index.ts'))?.kind, 'prettier')
})

test('a config without the formatter installed falls back to the language server', () => {
  const root = tree({ 'biome.json': '{}', 'src/a.ts': '' })
  assert.equal(projectFormatter(root, join(root, 'src/a.ts')), null)
  const none = tree({ 'node_modules/.bin/prettier': '#!/bin/sh\n', 'src/a.ts': '' })
  assert.equal(projectFormatter(none, join(none, 'src/a.ts')), null)
})

test('a prettier key in package.json counts as a Prettier config', () => {
  const root = tree({ 'package.json': '{"prettier":{"semi":false}}', 'node_modules/.bin/prettier': '#!/bin/sh\n', 'a.ts': '' })
  assert.equal(projectFormatter(root, join(root, 'a.ts'))?.kind, 'prettier')
})

test('each formatter reads the text from stdin with the file path for its options', () => {
  assert.deepEqual(formatterArgs({ kind: 'oxfmt', bin: 'oxfmt', cwd: '/' }, '/p/a.ts'), ['--stdin-filepath=/p/a.ts'])
  assert.deepEqual(formatterArgs({ kind: 'biome', bin: 'biome', cwd: '/' }, '/p/a.ts'), ['format', '--stdin-file-path=/p/a.ts'])
  assert.deepEqual(formatterArgs({ kind: 'prettier', bin: 'prettier', cwd: '/' }, '/p/a.ts'), ['--stdin-filepath', '/p/a.ts'])
  assert.deepEqual(formatterArgs({ kind: 'rustfmt', bin: 'rustfmt', cwd: '/', edition: '2021' }, '/p/a.rs'), [
    '--emit',
    'stdout',
    '--edition',
    '2021'
  ])
  assert.deepEqual(formatterArgs({ kind: 'rustfmt', bin: 'rustfmt', cwd: '/' }, '/p/a.rs'), ['--emit', 'stdout'])
  assert.deepEqual(formatterArgs({ kind: 'taplo', bin: 'taplo', cwd: '/' }, '/p/Cargo.toml'), ['fmt', '-'])
})

test('the save hook reads indentation from the text', () => {
  assert.deepEqual(detectIndent('a\n\tb\n'), { tabSize: 4, insertSpaces: false })
  assert.deepEqual(detectIndent('a\n    b\n        c\n'), { tabSize: 4, insertSpaces: true })
  assert.deepEqual(detectIndent('a\n  b\n'), { tabSize: 2, insertSpaces: true })
})

test('a long completion list is cut, typed matches first, and marked incomplete', () => {
  const items = Array.from({ length: 3000 }, (_, i) => ({ label: i === 2999 ? 'useMemo' : `item${i}` }))
  const capped = capCompletions({ isIncomplete: false, items }, 'use', 100) as {
    isIncomplete: boolean
    items: { label: string }[]
    truncated: number
  }
  assert.equal(capped.items.length, 100)
  assert.equal(capped.items[0].label, 'useMemo')
  assert.equal(capped.isIncomplete, true)
  assert.equal(capped.truncated, 3000)
  const small = { isIncomplete: false, items: items.slice(0, 5) }
  assert.equal(capCompletions(small, ''), small)
})

test('a completion list over the byte budget halves until it fits', () => {
  const items = Array.from({ length: 200 }, (_, i) => ({ label: `x${i}`, documentation: 'd'.repeat(1000) }))
  const capped = capCompletions(items, '', 1000, 50_000) as { items: unknown[] }
  assert.ok(capped.items.length <= 50)
  assert.ok(JSON.stringify(capped).length <= 50_000)
})

test('the typed prefix is the name before the cursor', () => {
  assert.equal(typedPrefix('const x = use\n', { line: 0, character: 13 }), 'use')
  assert.equal(typedPrefix('a.\n', { line: 0, character: 2 }), '')
})

test('node_modules, TypeScript libs and files outside workspaces are read-only', () => {
  const workspace = { id: 'w', path: '/w' }
  assert.equal(isReadOnlyPath('/w/src/a.ts', workspace), false)
  assert.equal(isReadOnlyPath('/w/node_modules/x/index.d.ts', workspace), true)
  assert.equal(isReadOnlyPath('/w/node_modules/typescript/lib/lib.dom.d.ts', workspace), true)
  assert.equal(isReadOnlyPath('/elsewhere/a.ts', undefined), true)
})

test('virtualenvs, site-packages and the Python stdlib are read-only', () => {
  const workspace = { id: 'w', path: '/w' }
  assert.equal(isReadOnlyPath('/w/app/main.py', workspace), false)
  assert.equal(isReadOnlyPath('/w/.venv/lib/python3.13/site-packages/idna/core.py', workspace), true)
  assert.equal(isReadOnlyPath('/w/env/lib/python3.12/site-packages/x.py', workspace), true)
  assert.equal(isReadOnlyPath('/w/.local/share/uv/python/cpython-3.13/lib/python3.13/os.py', workspace), true)
  assert.equal(isReadOnlyPath('/w/lib/pythonic.py', workspace), false)
})

test('crate sources and the Rust standard library are read-only', () => {
  const home = { id: 'h', path: '/Users/me' }
  assert.equal(isReadOnlyPath('/Users/me/.cargo/registry/src/index.crates.io-1949cf8c6b5b557f/tauri-2.13.0/src/lib.rs', home), true)
  assert.equal(isReadOnlyPath('/Users/me/.cargo/git/checkouts/wry-1a2b/3c4d/src/lib.rs', home), true)
  assert.equal(
    isReadOnlyPath('/Users/me/.rustup/toolchains/stable-aarch64-apple-darwin/lib/rustlib/src/rust/library/alloc/src/string.rs', home),
    true
  )
  assert.equal(isReadOnlyPath('/Users/me/code/app/src/main.rs', home), false)
  assert.equal(isReadOnlyPath('/Users/me/.cargo/config.toml', home), false)
})

test('path search prefers the file name, then any order of the letters', () => {
  assert.ok((matchScore('src/user-service.ts', 'service') ?? 1e9) < (matchScore('service/index.ts', 'service') ?? 1e9))
  assert.notEqual(matchScore('apps/api/src/main.ts', 'apimain'), null)
  assert.equal(matchScore('a.ts', 'zzz'), null)
})

test('extra PATH entries come first, with ~ expanded', () => {
  assert.equal(withExtraPath('/usr/bin:/bin', '~/tools, /opt/x', '/home/me'), '/home/me/tools:/opt/x:/usr/bin:/bin')
  assert.equal(withExtraPath('/usr/bin', ''), '/usr/bin')
})
