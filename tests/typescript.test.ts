// Drives the real typescript-language-server (and ESLint, Prettier when installed) through the
// worker's requests, as a Mood tab would. Each part is skipped when its tool is missing.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { applyEdits } from '../src/diff.ts'
import { contentHash } from '../src/hash.ts'
import { findExecutable, toolPath } from '../src/worker/env.ts'
import * as main from '../src/worker/main.ts'
import { trustKey } from '../src/worker/trust.ts'
import { assertFormatsWithoutDeadline, formatOnTime } from './support.ts'

const PATH = toolPath()
const typescriptInstalled = findExecutable('typescript-language-server', PATH) !== null

function tree(files: Record<string, string>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mood-ts-')))
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  return root
}

async function until<T>(read: () => T | undefined | null | false, ms = 30_000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const value = read()
    if (value) {
      return value
    }
    if (Date.now() > end) {
      throw new Error('timed out')
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

function hostFor(root: string, extra: { storage?: Record<string, never> | Record<string, unknown> } = {}) {
  return mockHost({
    results: {
      'workspace.list': {
        workspaces: [{ id: 'w1', kind: 'folder', name: 'w', path: root, branch: null, hostId: null }],
        truncated: false
      },
      'workspace.readContext': { workspaceId: 'w1', branch: '', displayName: 'w', terminals: [] },
      'editor.open': { opened: true }
    },
    ...(extra.storage ? { storage: extra.storage as Record<string, never> } : {})
  })
}

function query(text: string, path?: string) {
  const bytes = Buffer.from(text)
  return { hash: contentHash(bytes), bytes: bytes.length, ...(path ? { path } : {}) }
}

type Opened = { mode: 'language'; fileId: string; path: string; root: string; readOnly: boolean; trust: string; reveal?: unknown }

const MONOREPO = {
  'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
  'tsconfig.json': JSON.stringify({
    compilerOptions: {
      strict: true,
      target: 'es2022',
      module: 'esnext',
      moduleResolution: 'bundler',
      baseUrl: '.',
      paths: { '@fx/util': ['packages/util/src/index.ts'] }
    },
    include: ['packages']
  }),
  'packages/util/package.json': '{"name":"@fx/util"}',
  'packages/util/src/index.ts': [
    '/** Says hello. */',
    'export function greet(name: string): string {',
    '  return `hi ${name}`',
    '}',
    '',
    'export const answerToEverything = 42',
    ''
  ].join('\n'),
  'packages/app/package.json': '{"name":"@fx/app"}',
  'packages/app/src/main.ts': "import { greet } from '@fx/util'\n\nexport const message: string = greet('x')\n",
  'packages/app/src/auto.ts': 'export const value = answerTo\n',
  'packages/app/src/ugly.ts': 'const  x={a:1,b:[1,2]}\nexport   {x}\n'
}

test('hover, definition in another package, completion with auto-import, and formatting', async () => {
  if (!typescriptInstalled) {
    console.log('skipped: typescript-language-server is not on PATH')
    return
  }
  const root = tree(MONOREPO)
  const host = hostFor(root)
  const worker = await mountWorker(main, { host })
  try {
    const mainText = MONOREPO['packages/app/src/main.ts']
    const opened = (await worker.request('open', query(mainText))) as Opened
    assert.equal(opened.mode, 'language')
    assert.equal(opened.root, root)
    assert.equal(opened.readOnly, false)
    assert.equal(opened.trust, 'ask')
    // tsserver publishes diagnostics once the project has loaded; hover before that may not resolve imports.
    await until(() => worker.posts.find((post) => post.event === 'diagnostics'))

    const hover = (await worker.request('lsp', {
      fileId: opened.fileId,
      method: 'textDocument/hover',
      params: { position: { line: 2, character: 32 } }
    })) as { contents: { value: string } }
    assert.match(hover.contents.value, /greet\(name: string\): string/)
    assert.match(hover.contents.value, /Says hello/)

    const definition = (await worker.request('lsp', {
      fileId: opened.fileId,
      method: 'textDocument/definition',
      params: { position: { line: 2, character: 32 } }
    })) as { uri?: string; targetUri?: string; range?: { start: { line: number } }; targetSelectionRange?: { start: { line: number } } }[]
    const target = definition[0]
    const targetUri = target.targetUri ?? target.uri
    const utilPath = join(root, 'packages/util/src/index.ts')
    assert.equal(targetUri, pathToFileURL(utilPath).href)
    const targetRange = (target.targetSelectionRange ?? target.range) as { start: { line: number; character: number }; end: { line: number; character: number } }
    assert.equal(targetRange.start.line, 1)

    // Cmd+Click into the other file: the worker opens it in Orca and the new tab claims the intent.
    const navigated = await worker.request('navigate', { fileId: opened.fileId, uri: targetUri as string, range: targetRange })
    assert.deepEqual(navigated, { opened: 'tab' })
    assert.deepEqual(host.callsOf('editor.open'), [{ workspaceId: 'w1', path: 'packages/util/src/index.ts' }])
    const claimed = (await worker.request('open', query(readFileSync(utilPath, 'utf8')))) as Opened
    assert.equal(claimed.path, utilPath)
    assert.deepEqual(claimed.reveal, targetRange)

    const autoText = MONOREPO['packages/app/src/auto.ts']
    const auto = (await worker.request('open', query(autoText))) as Opened
    const list = (await worker.request('lsp', {
      fileId: auto.fileId,
      method: 'textDocument/completion',
      params: { position: { line: 0, character: 29 }, context: { triggerKind: 1 } }
    })) as { items: { label: string; data?: unknown; additionalTextEdits?: { newText: string }[] }[] }
    const item = list.items.find((candidate) => candidate.label === 'answerToEverything')
    assert.ok(item, 'answerToEverything is offered')
    const resolved = item.additionalTextEdits
      ? item
      : ((await worker.request('lsp', { fileId: auto.fileId, method: 'completionItem/resolve', params: item as never })) as {
          additionalTextEdits?: { newText: string }[]
        })
    assert.match(resolved.additionalTextEdits?.[0]?.newText ?? '', /import \{ answerToEverything \} from ['"]@fx\/util['"]/)

    const uglyText = MONOREPO['packages/app/src/ugly.ts']
    const ugly = (await worker.request('open', query(uglyText))) as Opened
    const formatted = (await worker.request('format', {
      fileId: ugly.fileId,
      options: { tabSize: 2, insertSpaces: true }
    })) as { edits: { range: never; newText: string }[]; by?: string }
    assert.equal(formatted.by, 'language server')
    assert.equal(applyEdits(uglyText, formatted.edits), 'const x = { a: 1, b: [1, 2] }\nexport { x }\n')

    // A Source tab's save of a file no Mood tab has open goes through the hook and the running server.
    worker.request('close', { fileId: ugly.fileId })
    const saved = await worker.hooks.fire('editor.save.before', {
      workspaceId: 'w1',
      path: join(root, 'packages/app/src/ugly.ts'),
      text: uglyText
    })
    assert.equal(saved.kind, 'continue')
    assert.equal(saved.kind === 'continue' ? saved.event.text : '', 'const x = { a: 1, b: [1, 2] }\nexport { x }\n')
  } catch (error) {
    console.log(worker.logs.join('\n'))
    throw error
  } finally {
    await worker.deactivate()
  }
})

test("a trusted repo formats with the project's own Prettier", async () => {
  const prettier = findExecutable('prettier', PATH)
  if (!typescriptInstalled || !prettier) {
    console.log('skipped: prettier or typescript-language-server is not on PATH')
    return
  }
  const root = tree({
    'tsconfig.json': '{}',
    '.prettierrc': '{"semi":false,"singleQuote":true}',
    'src/a.ts': 'const  a = "x";\nexport {a};\n'
  })
  mkdirSync(join(root, 'node_modules/.bin'), { recursive: true })
  symlinkSync(prettier, join(root, 'node_modules/.bin/prettier'))
  const worker = await mountWorker(main, { host: hostFor(root, { storage: { trust: { [trustKey(root)]: 'allow' } } }) })
  try {
    const text = 'const  a = "x";\nexport {a};\n'
    const opened = (await worker.request('open', query(text))) as Opened
    assert.equal(opened.trust, 'allow')
    const formatted = (await formatOnTime(worker, () =>
      worker.request('format', {
        fileId: opened.fileId,
        options: { tabSize: 2, insertSpaces: true }
      })
    )) as { edits: never[]; by?: string; skipped?: string } | null
    if (formatted) {
      assert.equal(formatted.by, 'prettier', formatted.skipped)
      assert.equal(applyEdits(text, formatted.edits), "const a = 'x'\nexport { a }\n")
    } else {
      const request = { workspaceRoot: root, root, file: join(root, 'src/a.ts'), text, trusted: true, path: PATH }
      await assertFormatsWithoutDeadline(request, 'prettier', "const a = 'x'\nexport { a }\n")
    }
  } catch (error) {
    console.log(worker.logs.join('\n'))
    throw error
  } finally {
    await worker.deactivate()
  }
})

test('ESLint diagnostics merge with TypeScript only once the repo is trusted', async () => {
  const eslintBin = findExecutable('eslint', PATH)
  if (!typescriptInstalled || !eslintBin || !findExecutable('vscode-eslint-language-server', PATH)) {
    console.log('skipped: eslint or vscode-eslint-language-server is not on PATH')
    return
  }
  const text = 'debugger\nconst n = 1\nn.toFixed(2)\nexport const s = n.nope\n'
  const root = tree({
    'jsconfig.json': '{"compilerOptions":{"checkJs":true}}',
    'eslint.config.mjs': "export default [{ files: ['**/*.js'], rules: { 'no-debugger': 'error' } }]\n",
    'package.json': '{"name":"lint-fixture","type":"module"}',
    'src/a.js': text
  })
  mkdirSync(join(root, 'node_modules'))
  symlinkSync(dirname(dirname(realpathSync(eslintBin))), join(root, 'node_modules/eslint'))
  const host = hostFor(root)
  const worker = await mountWorker(main, { host })
  const latest = () =>
    [...worker.posts].reverse().find((post) => post.event === 'diagnostics')?.payload as
      | { items: { source?: string; message: string }[] }
      | undefined
  try {
    const opened = (await worker.request('open', query(text))) as Opened
    assert.equal(opened.trust, 'ask')
    await until(() => latest()?.items.some((item) => /nope/.test(item.message)))
    assert.ok(!worker.posts.some((post) => post.event === 'status' && (post.payload as { server: string }).server === 'ESLint'))

    await worker.request('trust', { fileId: opened.fileId, allow: true })
    assert.deepEqual(host.data().storage.trust, { [trustKey(root)]: 'allow' })
    const merged = await until(() => {
      const items = latest()?.items ?? []
      return items.some((item) => item.source === 'eslint') && items.some((item) => /nope/.test(item.message)) ? items : null
    }, 60_000)
    assert.ok(merged.some((item) => item.source === 'eslint' && /debugger/i.test(item.message)))
  } catch (error) {
    console.log(worker.logs.join('\n'), JSON.stringify(worker.posts).slice(0, 4000))
    throw error
  } finally {
    await worker.deactivate()
  }
})

test('oxlint diagnostics show in a trusted repo that uses oxlint', async () => {
  if (!typescriptInstalled || !findExecutable('oxlint', PATH)) {
    console.log('skipped: oxlint is not on PATH')
    return
  }
  const text = 'debugger\nexport const n: number = 1\n'
  const root = tree({ 'tsconfig.json': '{}', '.oxlintrc.json': '{"rules":{"no-debugger":"error"}}', 'src/a.ts': text })
  const worker = await mountWorker(main, { host: hostFor(root, { storage: { trust: { [trustKey(root)]: 'allow' } } }) })
  try {
    const opened = (await worker.request('open', query(text))) as Opened
    const latest = () =>
      [...worker.posts].reverse().find((post) => post.event === 'diagnostics')?.payload as { items: { source?: string }[] } | undefined
    await until(() => latest()?.items.some((item) => item.source === 'oxc'))
    // oxlint takes whole texts; a change must reach it too.
    await worker.request('change', {
      fileId: opened.fileId,
      version: 2,
      changes: [{ range: { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } }, text: '' }],
      length: 'export const n: number = 1\n'.length
    })
    await until(() => latest() && !latest()?.items.some((item) => item.source === 'oxc'))
  } catch (error) {
    console.log(worker.logs.join('\n'))
    throw error
  } finally {
    await worker.deactivate()
  }
})
