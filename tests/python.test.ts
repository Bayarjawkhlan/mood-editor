// Drives the real pyright and ruff through the worker's requests, as a Mood tab would, in a uv
// project with one installed package. Each part is skipped when its tool is missing.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { applyEdits } from '../src/diff.ts'
import { contentHash } from '../src/hash.ts'
import { findExecutable, toolPath } from '../src/worker/env.ts'
import * as main from '../src/worker/main.ts'
import { sitePackages } from '../src/worker/roots.ts'
import { trustKey } from '../src/worker/trust.ts'

const PATH = toolPath()
const pyrightInstalled = findExecutable('pyright-langserver', PATH) !== null
const ruffInstalled = findExecutable('ruff', PATH) !== null

const MAIN = [
  'import os',
  'import idna',
  'import not_a_real_module',
  '',
  'count: int = "three"',
  'print(idna.encode("example"), not_a_real_module)',
  ''
].join('\n')

const UGLY = "x = {  'a':1 }\ndef f( a ):\n  return a\n"
const UGLY_FORMATTED = 'x = {"a": 1}\n\n\ndef f(a):\n    return a\n'

// `uv add` needs the network; without it a hand-made venv holds a stand-in idna.
function uvProject(): { root: string; how: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mood-py-')))
  const run = (command: string, args: string[]) =>
    execFileSync(command, args, { cwd: root, env: { ...process.env, PATH }, stdio: 'pipe', timeout: 120_000 })
  run('uv', ['init', '--bare', '--no-workspace', '--vcs', 'none', '--name', 'fixture'])
  let how = 'uv add idna'
  try {
    run('uv', ['add', 'idna'])
  } catch {
    how = 'hand-made .venv'
    run('uv', ['venv', '.venv'])
    const site = sitePackages(join(root, '.venv'))[0]
    mkdirSync(join(site, 'idna'), { recursive: true })
    writeFileSync(join(site, 'idna/__init__.py'), 'from .core import encode\n')
    writeFileSync(join(site, 'idna/core.py'), 'def encode(s: str) -> bytes:\n    return s.encode()\n')
  }
  mkdirSync(join(root, 'app'))
  writeFileSync(join(root, 'app/main.py'), MAIN)
  writeFileSync(join(root, 'app/ugly.py'), UGLY)
  return { root, how }
}

function hostFor(root: string, storage?: Record<string, unknown>) {
  return mockHost({
    results: {
      'workspace.list': {
        workspaces: [{ id: 'w1', kind: 'folder', name: 'w', path: root, branch: null, hostId: null }],
        truncated: false
      },
      'workspace.readContext': { workspaceId: 'w1', branch: '', displayName: 'w', terminals: [] },
      'editor.open': { opened: true }
    },
    ...(storage ? { storage: storage as Record<string, never> } : {})
  })
}

function query(text: string) {
  const bytes = Buffer.from(text)
  return { hash: contentHash(bytes), bytes: bytes.length }
}

async function until<T>(read: () => T | undefined | null | false, ms = 60_000): Promise<T> {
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

type Opened = { mode: 'language'; fileId: string; path: string; root: string; languageId: string; readOnly: boolean; trust: string; reveal?: unknown }
type Item = { message: string; source?: string; code?: string; severity: string }
type Location = { uri?: string; targetUri?: string; range?: Range; targetSelectionRange?: Range }
type Range = { start: { line: number; character: number }; end: { line: number; character: number } }

function latestItems(worker: { posts: readonly { event: string; payload?: unknown }[] }): Item[] {
  const post = [...worker.posts].reverse().find((entry) => entry.event === 'diagnostics')
  return (post?.payload as { items: Item[] } | undefined)?.items ?? []
}

async function definition(worker: Awaited<ReturnType<typeof mountWorker>>, fileId: string, line: number, character: number) {
  const answer = (await worker.request('lsp', {
    fileId,
    method: 'textDocument/definition',
    params: { position: { line, character } }
  })) as Location[] | Location
  const target = Array.isArray(answer) ? answer[0] : answer
  return { uri: (target.targetUri ?? target.uri) as string, range: (target.targetSelectionRange ?? target.range) as Range }
}

test('pyright and ruff: wrong import, type error, lint, format, and definitions read-only', async () => {
  if (!pyrightInstalled || !ruffInstalled || !findExecutable('uv', PATH)) {
    console.log('skipped: pyright-langserver, ruff or uv is not on PATH')
    return
  }
  const { root, how } = uvProject()
  console.log(`fixture: ${how}`)
  const host = hostFor(root)
  const worker = await mountWorker(main, { host })
  try {
    const opened = (await worker.request('open', query(MAIN), { panel: 'python' })) as Opened
    assert.equal(opened.mode, 'language')
    assert.equal(opened.path, join(root, 'app/main.py'))
    assert.equal(opened.root, root)
    assert.equal(opened.languageId, 'python')
    assert.equal(opened.readOnly, false)
    assert.equal(opened.trust, 'ask')

    const items = await until(() => {
      const all = latestItems(worker)
      const ready =
        all.some((item) => /not_a_real_module/.test(item.message)) &&
        all.some((item) => /"three"|Literal\['three'\]/.test(item.message)) &&
        all.some((item) => item.source === 'Ruff')
      return ready ? all : null
    })
    // An untrusted repo still sees the venv's packages, as plain search paths.
    assert.ok(!items.some((item) => /"idna" could not be resolved/.test(item.message)), JSON.stringify(items))
    assert.ok(items.some((item) => item.source === 'Ruff' && item.code === 'F401' && /`os`/.test(item.message)))
    const unresolved = items.find((item) => /not_a_real_module/.test(item.message) && item.source !== 'Ruff')
    assert.equal(unresolved?.severity, 'error')

    // Cmd+Click into an installed package: a tab opens in the workspace, read-only.
    const intoPackage = await definition(worker, opened.fileId, 5, 11)
    const packageFile = fileURLToPath(intoPackage.uri)
    assert.match(relative(root, packageFile), /^\.venv\/lib\/python[\d.]+\/site-packages\/idna\//)
    const navigated = await worker.request('navigate', { fileId: opened.fileId, uri: intoPackage.uri, range: intoPackage.range })
    assert.deepEqual(navigated, { opened: 'tab' })
    assert.deepEqual(host.callsOf('editor.open'), [{ workspaceId: 'w1', path: relative(root, packageFile) }])
    const claimed = (await worker.request('open', query(readFileSync(packageFile, 'utf8')), { panel: 'python' })) as Opened
    assert.equal(claimed.path, packageFile)
    assert.equal(claimed.readOnly, true)
    assert.equal(claimed.root, root)
    assert.deepEqual(claimed.reveal, intoPackage.range)

    // Cmd+Click into the stdlib lands in pyright's bundled typeshed, outside every workspace.
    const intoStdlib = await definition(worker, opened.fileId, 5, 1)
    assert.match(fileURLToPath(intoStdlib.uri), /typeshed-fallback\/stdlib\/builtins\.pyi$/)
    const peek = (await worker.request('navigate', { fileId: opened.fileId, uri: intoStdlib.uri, range: intoStdlib.range })) as {
      opened: string
      text: string
    }
    assert.equal(peek.opened, 'peek')
    assert.match(peek.text, /def print\(/)

    const ugly = (await worker.request('open', query(UGLY), { panel: 'python' })) as Opened
    const formatted = (await worker.request('format', {
      fileId: ugly.fileId,
      options: { tabSize: 4, insertSpaces: true }
    })) as { edits: never[]; by?: string; skipped?: string }
    assert.equal(formatted.by, 'ruff', formatted.skipped)
    assert.equal(applyEdits(UGLY, formatted.edits), UGLY_FORMATTED)

    // A Source tab's save of a file no Mood tab holds goes through the same ruff.
    await worker.request('close', { fileId: ugly.fileId })
    const saved = await worker.hooks.fire('editor.save.before', { workspaceId: 'w1', path: 'app/ugly.py', text: UGLY })
    assert.equal(saved.kind === 'continue' ? saved.event.text : '', UGLY_FORMATTED)

    // Fixing the type error clears it.
    await worker.request('change', {
      fileId: opened.fileId,
      version: 2,
      changes: [{ range: { start: { line: 4, character: 13 }, end: { line: 4, character: 20 } }, text: '3' }],
      length: MAIN.replace('"three"', '3').length
    })
    await until(() => {
      const all = latestItems(worker)
      return all.some((item) => /not_a_real_module/.test(item.message)) && !all.some((item) => /"three"/.test(item.message))
    })
  } catch (error) {
    console.log(worker.logs.join('\n'), JSON.stringify(worker.posts).slice(0, 4000))
    throw error
  } finally {
    await worker.deactivate()
  }
})

test("a trusted repo runs pyright on the project's own venv interpreter", async () => {
  if (!pyrightInstalled || !findExecutable('uv', PATH)) {
    console.log('skipped: pyright-langserver or uv is not on PATH')
    return
  }
  const { root } = uvProject()
  const worker = await mountWorker(main, { host: hostFor(root, { trust: { [trustKey(root)]: 'allow' } }) })
  try {
    const opened = (await worker.request('open', query(MAIN), { panel: 'python' })) as Opened
    assert.equal(opened.trust, 'allow')
    // Trusted, pyright gets no extra search paths, so idna resolves only through python.pythonPath.
    const items = await until(() => {
      const all = latestItems(worker)
      return all.some((item) => /not_a_real_module/.test(item.message)) ? all : null
    })
    assert.ok(!items.some((item) => /"idna" could not be resolved/.test(item.message)), JSON.stringify(items))
    const intoPackage = await definition(worker, opened.fileId, 5, 11)
    assert.match(relative(root, fileURLToPath(intoPackage.uri)), /^\.venv\/lib\/python[\d.]+\/site-packages\/idna\//)
  } catch (error) {
    console.log(worker.logs.join('\n'))
    throw error
  } finally {
    await worker.deactivate()
  }
})

test('a Python tab that locate cannot place still highlights as Python', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mood-py-')))
  const worker = await mountWorker(main, { host: hostFor(root) })
  try {
    const result = await worker.request('open', query('print("nowhere")\n'), { panel: 'python' })
    assert.deepEqual(result, { mode: 'single-file', reason: 'not-found', candidates: [], languageId: 'python' })
  } finally {
    await worker.deactivate()
  }
})
