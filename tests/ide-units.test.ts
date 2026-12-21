import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import type { DiagnosticItem } from '../src/protocol.ts'
import { mergeCompletions, mergeHovers, typedPrefix, untagCompletion } from '../src/worker/answers.ts'
import { formatText, projectFormatter } from '../src/worker/format.ts'
import { extrasFor } from '../src/worker/lsp/servers.ts'
import { MAX_PROBLEM_ITEMS, buildProblems } from '../src/worker/problems.ts'
import { preview } from '../src/worker/references.ts'
import { statusBarItem } from '../src/worker/status-bar.ts'
import { fixture } from './support.ts'

const range = (line: number, character = 0) => ({ start: { line, character }, end: { line, character: character + 3 } })
const item = (severity: DiagnosticItem['severity'], line: number): DiagnosticItem => ({ range: range(line), severity, message: `${severity} ${line}` })

test('merged completions keep each list defaults and tag the extra server items', () => {
  const main = {
    isIncomplete: false,
    itemDefaults: { editRange: range(1), insertTextFormat: 2, data: { from: 'html' } },
    items: [{ label: 'div' }]
  }
  const extra = { isIncomplete: true, items: [{ label: 'bg-red-500', data: { kind: 'class' } }, { label: 'flex' }] }
  const merged = mergeCompletions(main, [{ server: 'tailwind', result: extra }]) as {
    isIncomplete: boolean
    items: { label: string; textEdit?: unknown; insertTextFormat?: number; data?: unknown }[]
  }
  assert.equal(merged.isIncomplete, true)
  assert.deepEqual(merged.items[0], { label: 'div', textEdit: { newText: 'div', range: range(1) }, insertTextFormat: 2, data: { from: 'html' } })
  assert.deepEqual(merged.items[1].data, { moodServer: 'tailwind', data: { kind: 'class' } })
  assert.deepEqual(untagCompletion(merged.items[1]), { server: 'tailwind', item: { label: 'bg-red-500', data: { kind: 'class' } } })
  assert.deepEqual(untagCompletion(merged.items[2]), { server: 'tailwind', item: { label: 'flex' } })
  assert.equal(untagCompletion(merged.items[0]), null)
  assert.equal(mergeCompletions(main, [{ server: 'tailwind', result: { items: [] } }]), main, 'nothing extra leaves the answer alone')
})

test('hovers from two servers become one card', () => {
  assert.equal(mergeHovers([null, null]), null)
  const one = { contents: { kind: 'markdown', value: 'a' } }
  assert.equal(mergeHovers([one, null]), one)
  assert.deepEqual(mergeHovers([one, { contents: { language: 'css', value: '.p-4 {}' } }]), {
    contents: { kind: 'markdown', value: 'a\n\n---\n\n```css\n.p-4 {}\n```' }
  })
})

test('the typed prefix includes dashes, for CSS names and Tailwind classes', () => {
  assert.equal(typedPrefix('<div class="bg-re', { line: 0, character: 17 }), 'bg-re')
})

test('reference previews drop indentation and keep a window around a long line', () => {
  assert.deepEqual(preview('    const users = new UserService()', 22), { preview: 'const users = new UserService()', previewStart: 4 })
  const long = `${'x'.repeat(300)}needle${'y'.repeat(300)}`
  const cut = preview(long, 300)
  assert.equal(cut.previewStart, 260)
  assert.equal(cut.preview.slice(300 - cut.previewStart, 306 - cut.previewStart), 'needle')
  assert.ok(cut.preview.length <= 160)
})

test('Problems: the focused workspace, no hints, errors first, a cap', () => {
  const workspaces = [
    { id: 'w1', name: 'mono', path: '/repo' },
    { id: 'w2', name: 'other', path: '/other' }
  ]
  const files = [
    { path: '/repo/b.ts', open: true, items: [item('warning', 3), item('hint', 1)] },
    { path: '/repo/a.ts', open: true, items: [item('warning', 9), item('error', 2)] },
    { path: '/repo/c.ts', open: true, items: [item('hint', 1)] },
    { path: '/other/d.rs', open: false, items: [item('error', 0)] }
  ]
  const servers = [
    { id: 'typescript', name: 'tsls', root: '/repo', workspaceRoot: '/repo', state: 'ready' as const },
    { id: 'rust-analyzer', name: 'ra', root: '/other', workspaceRoot: '/other', state: 'ready' as const }
  ]
  const focused = buildProblems(files, servers, { scope: 'workspace', workspaces, focused: workspaces[0] })
  assert.deepEqual(
    focused.files.map((file) => [file.label, file.items.map((entry) => entry.message)]),
    [
      ['a.ts', ['error 2', 'warning 9']],
      ['b.ts', ['warning 3']]
    ]
  )
  assert.deepEqual(focused.counts, { error: 1, warning: 2, info: 0 })
  assert.deepEqual(focused.servers, [{ id: 'typescript', name: 'tsls', root: '/repo', state: 'ready' }])
  assert.deepEqual(focused.workspace, { name: 'mono', path: '/repo' })

  const all = buildProblems(files, servers, { scope: 'all', workspaces, focused: workspaces[0] })
  assert.deepEqual(all.files.map((file) => file.label), ['mono: a.ts', 'other: d.rs', 'mono: b.ts'])
  assert.equal(all.servers.length, 2)

  const many = [{ path: '/repo/big.ts', open: true, items: Array.from({ length: MAX_PROBLEM_ITEMS + 5 }, (_, line) => item('error', line)) }]
  const capped = buildProblems(many, [], { scope: 'workspace', workspaces, focused: workspaces[0] })
  assert.equal(capped.files[0].items.length, MAX_PROBLEM_ITEMS)
  assert.equal(capped.counts.error, MAX_PROBLEM_ITEMS + 5)
  assert.equal(capped.truncated, true)
})

test('the status bar item: one mark per kind of server, worst state wins, hidden with none', () => {
  assert.equal(statusBarItem([], null).visible, false)
  const item = statusBarItem(
    [
      { id: 'typescript', name: 'typescript-language-server', root: '/a', state: 'ready' },
      { id: 'typescript', name: 'typescript-language-server', root: '/b', state: 'starting' },
      { id: 'pyright', name: 'pyright', root: '/a', state: 'ready', progress: 'indexing' },
      { id: 'rust-analyzer', name: 'rust-analyzer', root: '/a', state: 'missing', detail: 'not installed' }
    ],
    'mono'
  )
  assert.equal(item.text, 'TS … · Py indexing · Rust ✗')
  assert.equal(item.tone, 'danger')
  assert.match(item.tooltip, /^Language servers in mono:\n/)
  assert.match(item.tooltip, /rust-analyzer: missing \(not installed\)/)
  const crowded = statusBarItem(
    ['typescript', 'eslint', 'oxlint', 'pyright', 'ruff', 'rust-analyzer', 'taplo', 'json', 'css', 'html', 'yaml', 'tailwind'].map(
      (id) => ({ id, name: id, root: '/a', state: 'ready' as const })
    ),
    null
  )
  assert.ok(crowded.text.length <= 64)
  assert.match(crowded.text, /\+\d+$/)
})

test('Tailwind joins CSS, HTML and TSX files only in a trusted project that uses it', () => {
  const root = fixture('mood-twu-', {
    'package.json': JSON.stringify({ devDependencies: { tailwindcss: '^4.1.0' } }),
    'src/app.css': '@import "tailwindcss";\n'
  })
  const plain = fixture('mood-twp-', { 'package.json': '{}', 'src/app.css': '' })
  const context = (workspaceRoot: string, file: string, trusted: boolean) => ({ workspaceRoot, root: workspaceRoot, file, path: '', trusted })
  const ids = (defs: { id: string }[]) => defs.map((def) => def.id)
  assert.deepEqual(ids(extrasFor(context(root, join(root, 'src/app.css'), true))), ['tailwind'])
  assert.deepEqual(ids(extrasFor(context(root, join(root, 'src/page.tsx'), true))), ['tailwind'])
  assert.deepEqual(ids(extrasFor(context(root, join(root, 'src/app.css'), false))), [])
  assert.deepEqual(ids(extrasFor(context(plain, join(plain, 'src/app.css'), true))), [])
  assert.deepEqual(ids(extrasFor(context(root, join(root, 'deploy.yaml'), true))), [])
})

test('oxfmt and Prettier format JSON, CSS, HTML and YAML; Biome JSON and CSS; lockfiles are left alone', async () => {
  const root = fixture('mood-fmt-', { '.prettierrc': '{}', 'web/biome.json': '{}', 'ox/.oxfmtrc.json': '{}' })
  for (const name of ['prettier', 'biome', 'oxfmt']) {
    mkdirSync(join(root, 'node_modules/.bin'), { recursive: true })
    writeFileSync(join(root, 'node_modules/.bin', name), '#!/bin/sh\ncat\n')
    chmodSync(join(root, 'node_modules/.bin', name), 0o755)
  }
  for (const file of ['a.json', 'a.css', 'a.scss', 'a.html', 'a.yaml', 'a.yml']) {
    assert.equal(projectFormatter(root, join(root, file))?.kind, 'prettier', file)
    assert.equal(projectFormatter(root, join(root, 'ox', file))?.kind, 'oxfmt', file)
  }
  assert.equal(projectFormatter(root, join(root, 'web/a.json'))?.kind, 'biome')
  assert.equal(projectFormatter(root, join(root, 'web/a.yaml'))?.kind, 'prettier', 'Biome does not format YAML')
  const result = await formatText({
    workspaceRoot: root,
    root,
    file: join(root, 'pnpm-lock.yaml'),
    text: 'a:  1\n',
    trusted: true,
    path: '',
    timeoutMs: 1000,
    lsp: () => Promise.reject(new Error('not asked'))
  })
  assert.deepEqual(result.edits, [])
})
