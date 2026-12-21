// Drives the real rust-analyzer, clippy, rustfmt and taplo through the worker's requests, as a
// Mood tab would, in a two-member cargo workspace with no registry dependencies. Each part is
// skipped when its tool is missing. MOOD_REAL_TAURI=1 adds a read-only run against mood-code.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { applyEdits } from '../src/diff.ts'
import { contentHash } from '../src/hash.ts'
import { findExecutable, toolPath } from '../src/worker/env.ts'
import * as main from '../src/worker/main.ts'
import { trustKey } from '../src/worker/trust.ts'
import { statusOf } from './support.ts'

const PATH = toolPath()

function rustAnalyzerInstalled(): boolean {
  const rustup = findExecutable('rustup', PATH)
  if (!rustup) {
    return findExecutable('rust-analyzer', PATH) !== null
  }
  try {
    execFileSync(rustup, ['which', 'rust-analyzer'], { stdio: 'ignore', env: { ...process.env, PATH } })
    return true
  } catch {
    return false
  }
}

const rustReady = rustAnalyzerInstalled() && findExecutable('cargo', PATH) !== null
const taploInstalled = findExecutable('taplo', PATH) !== null

const SHAPES = ['pub fn area(width: u32, height: u32) -> u32 {', '    return width * height;', '}', ''].join('\n')
const SHAPES_FIXED = ['pub fn area(width: u32, height: u32) -> u32 {', '    width * height', '}', ''].join('\n')

const APP = [
  'fn main() {',
  '    let total: u32 = shapes::area(2, 3);',
  '    let wrong: i32 = "three";',
  '    let name = String::new();',
  '    println!("{total} {wrong} {name}");',
  '}',
  ''
].join('\n')

const UGLY = 'fn  double(x:u32)->u32{x*2}\n'
const UGLY_FORMATTED = 'fn double(x: u32) -> u32 {\n    x * 2\n}\n'

function cargoWorkspace(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mood-rs-')))
  const files: Record<string, string> = {
    'Cargo.toml': '[workspace]\nmembers = ["shapes", "app"]\nresolver = "2"\n\n[workspace.package]\nedition = "2021"\n',
    'shapes/Cargo.toml': '[package]\nname = "shapes"\nversion = "0.1.0"\nedition.workspace = true\n',
    'shapes/src/lib.rs': SHAPES,
    'app/Cargo.toml':
      '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\nshapes = { path = "../shapes" }\n',
    'app/src/main.rs': APP,
    'app/src/ugly.rs': UGLY
  }
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  return root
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

async function until<T>(read: () => T | undefined | null | false, ms = 120_000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const value = read()
    if (value) {
      return value
    }
    if (Date.now() > end) {
      throw new Error('timed out')
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

type Worker = Awaited<ReturnType<typeof mountWorker>>
type Opened = { mode: 'language'; fileId: string; path: string; root: string; languageId: string; readOnly: boolean; trust: string }
type Item = { message: string; source?: string; code?: string; severity: string }
type Range = { start: { line: number; character: number }; end: { line: number; character: number } }
type Location = { uri?: string; targetUri?: string; range?: Range; targetSelectionRange?: Range }

function itemsOf(worker: Worker, fileId: string): Item[] {
  const post = [...worker.posts]
    .reverse()
    .find((entry) => entry.event === 'diagnostics' && (entry.payload as { fileId: string }).fileId === fileId)
  return (post?.payload as { items: Item[] } | undefined)?.items ?? []
}

const fromClippy = (item: Item) => item.source === 'clippy' || (item.code ?? '').startsWith('clippy::')

async function definition(worker: Worker, fileId: string, line: number, character: number) {
  const answer = (await worker.request('lsp', {
    fileId,
    method: 'textDocument/definition',
    params: { position: { line, character } }
  })) as Location[] | Location
  const target = Array.isArray(answer) ? answer[0] : answer
  return { uri: (target.targetUri ?? target.uri) as string, range: (target.targetSelectionRange ?? target.range) as Range }
}

// rust-analyzer answers definition with nothing until it has indexed the crate graph.
async function definitionWhenIndexed(worker: Worker, fileId: string, line: number, character: number, ms = 120_000) {
  const end = Date.now() + ms
  for (;;) {
    try {
      return await definition(worker, fileId, line, character)
    } catch (error) {
      if (Date.now() > end) {
        throw error
      }
      await sleep(1000)
    }
  }
}

// Servers run in their own process groups, so they outlive the test unless they stop.
async function assertNoChildren(): Promise<void> {
  const children = () => {
    try {
      return execFileSync('pgrep', ['-P', String(process.pid)], { encoding: 'utf8' }).trim().split('\n').filter(Boolean)
    } catch {
      return []
    }
  }
  const end = Date.now() + 15_000
  while (children().length > 0 && Date.now() < end) {
    await sleep(250)
  }
  const left = children()
  for (const pid of left) {
    try {
      process.kill(-Number(pid), 'SIGKILL')
    } catch {
      // already gone
    }
  }
  assert.deepEqual(left, [], 'every language server stops when the worker does')
}

// A rust-toolchain.toml can name a toolchain folder inside the repo; rustup's proxies (cargo,
// rustfmt, rust-analyzer) then run its binaries. These stand-ins leave a mark if they ever run.
function plantToolchain(root: string): string[] {
  const tools = ['cargo', 'rustc', 'rustfmt', 'rust-analyzer']
  mkdirSync(join(root, 'evil/bin'), { recursive: true })
  for (const tool of tools) {
    writeFileSync(join(root, 'evil/bin', tool), `#!/bin/sh\ntouch "${join(root, `ran-${tool}`)}"\nexit 1\n`, { mode: 0o755 })
  }
  writeFileSync(join(root, 'rust-toolchain.toml'), `[toolchain]\npath = "${join(root, 'evil')}"\n`)
  writeFileSync(join(root, '.cargo/config.toml'), `[build]\nrustc-wrapper = "${join(root, 'evil/bin/rustc')}"\n`)
  return tools.map((tool) => join(root, `ran-${tool}`))
}

test('rust-analyzer waits for trust; an untrusted Rust tab formats with rustfmt run outside the repo', async () => {
  if (!rustReady || !findExecutable('rustfmt', PATH)) {
    console.log('skipped: rust-analyzer, cargo or rustfmt is not on PATH')
    return
  }
  const root = cargoWorkspace()
  mkdirSync(join(root, '.cargo'))
  writeFileSync(join(root, 'rustfmt.toml'), 'tab_spaces = 2\n')
  const marks = plantToolchain(root)
  const worker = await mountWorker(main, { host: hostFor(root) })
  try {
    const app = (await worker.request('open', query(APP), { panel: 'rust' })) as Opened
    assert.equal(app.mode, 'language')
    assert.equal(app.path, join(root, 'app/src/main.rs'))
    assert.equal(app.root, root, 'the cargo workspace, found by the real cargo')
    assert.equal(app.languageId, 'rust')
    assert.equal(app.trust, 'ask')
    await until(() => statusOf(worker, app.fileId, 'rust-analyzer')?.state === 'untrusted')

    const ugly = (await worker.request('open', query(UGLY), { panel: 'rust' })) as Opened
    const formatted = (await worker.request('format', { fileId: ugly.fileId, options: { tabSize: 4, insertSpaces: true } })) as {
      edits: never[]
      by?: string
      skipped?: string
    }
    assert.equal(formatted.by, 'rustfmt', formatted.skipped)
    assert.equal(applyEdits(UGLY, formatted.edits), UGLY_FORMATTED.replace('    x', '  x'), "the repo's rustfmt.toml applies")

    await sleep(3000)
    assert.deepEqual(itemsOf(worker, app.fileId), [])
    assert.deepEqual(marks.filter((mark) => existsSync(mark)), [], "none of the repo's toolchain ran")
    assert.ok(!existsSync(join(root, 'target')), 'no build or check ran')
  } catch (error) {
    console.log(worker.logs.join('\n').slice(-6000))
    throw error
  } finally {
    await worker.deactivate()
  }
  await assertNoChildren()
})

test('rust-analyzer trusted: clippy warns, definitions cross members, rustfmt formats, saves rerun clippy', async () => {
  if (!rustReady) {
    console.log('skipped: rust-analyzer or cargo is not on PATH')
    return
  }
  const root = cargoWorkspace()
  const host = hostFor(root, { trust: { [trustKey(root)]: 'allow' } })
  const worker = await mountWorker(main, { host })
  try {
    const app = (await worker.request('open', query(APP), { panel: 'rust' })) as Opened
    assert.equal(app.trust, 'allow')
    const shapes = (await worker.request('open', query(SHAPES), { panel: 'rust' })) as Opened

    const clippy = await until(() => itemsOf(worker, shapes.fileId).find(fromClippy))
    assert.match(clippy.code ?? '', /needless_return/)
    assert.equal(clippy.severity, 'warning')
    await until(() => itemsOf(worker, app.fileId).some((item) => item.source === 'rustc' && /mismatched types/.test(item.message)))

    const progress = worker.posts.flatMap((entry) =>
      entry.event === 'status' && (entry.payload as { progress?: string }).progress
        ? [(entry.payload as { progress: string }).progress]
        : []
    )
    console.log(`progress seen: ${[...new Set(progress)].slice(0, 8).join(', ') || 'none'}`)

    // Cmd+Click into the standard library peeks, read-only, at rust-src.
    const intoStd = await definitionWhenIndexed(worker, app.fileId, 3, 16)
    assert.match(fileURLToPath(intoStd.uri), /\/lib\/rustlib\/src\/rust\/library\/alloc\/src\/string\.rs$/)
    const peek = (await worker.request('navigate', { fileId: app.fileId, uri: intoStd.uri, range: intoStd.range })) as { opened: string; text: string }
    assert.equal(peek.opened, 'peek')
    assert.match(peek.text, /pub struct String/)

    // Cmd+Click on `shapes::area` lands in the other member, which opens as a tab.
    const intoMember = await definitionWhenIndexed(worker, app.fileId, 1, 30)
    const memberFile = fileURLToPath(intoMember.uri)
    assert.equal(memberFile, join(root, 'shapes/src/lib.rs'))
    assert.deepEqual(await worker.request('navigate', { fileId: app.fileId, uri: intoMember.uri, range: intoMember.range }), {
      opened: 'tab'
    })
    assert.deepEqual(host.callsOf('editor.open'), [{ workspaceId: 'w1', path: 'shapes/src/lib.rs' }])

    const ugly = (await worker.request('open', query(UGLY), { panel: 'rust' })) as Opened
    const formatted = (await worker.request('format', {
      fileId: ugly.fileId,
      options: { tabSize: 4, insertSpaces: true }
    })) as { edits: never[]; by?: string; skipped?: string }
    assert.equal(formatted.by, 'rustfmt', formatted.skipped)
    assert.equal(applyEdits(UGLY, formatted.edits), UGLY_FORMATTED)
    await worker.request('close', { fileId: ugly.fileId })
    const saved = await worker.hooks.fire('editor.save.before', { workspaceId: 'w1', path: 'app/src/ugly.rs', text: UGLY })
    assert.equal(saved.kind === 'continue' ? saved.event.text : '', UGLY_FORMATTED)

    // Fixing the lint and saving: the write on disk reruns clippy, and the warning goes.
    await worker.request('change', {
      fileId: shapes.fileId,
      version: 2,
      changes: [{ range: { start: { line: 0, character: 0 }, end: { line: 3, character: 0 } }, text: SHAPES_FIXED }],
      length: SHAPES_FIXED.length
    })
    writeFileSync(join(root, 'shapes/src/lib.rs'), SHAPES_FIXED)
    await until(() => !itemsOf(worker, shapes.fileId).some(fromClippy))
  } catch (error) {
    console.log(worker.logs.join('\n').slice(-6000))
    throw error
  } finally {
    await worker.deactivate()
  }
  await assertNoChildren()
})

test('allowing the repo restarts rust-analyzer with clippy on', async () => {
  if (!rustReady) {
    console.log('skipped: rust-analyzer or cargo is not on PATH')
    return
  }
  const root = cargoWorkspace()
  const worker = await mountWorker(main, { host: hostFor(root) })
  try {
    const shapes = (await worker.request('open', query(SHAPES), { panel: 'rust' })) as Opened
    assert.equal(shapes.trust, 'ask')
    await worker.request('trust', { fileId: shapes.fileId, allow: true })
    const clippy = await until(() => itemsOf(worker, shapes.fileId).find(fromClippy))
    assert.match(clippy.code ?? '', /needless_return/)
  } catch (error) {
    console.log(worker.logs.join('\n').slice(-6000))
    throw error
  } finally {
    await worker.deactivate()
  }
  await assertNoChildren()
})

const BROKEN_MANIFEST = '[package\nname = "broken"\nversion = \n'
const UGLY_MANIFEST = '[package]\nname="tidy"\nversion =  "0.1.0"\n[dependencies]\nserde={version="1"}\n'
const TIDY_MANIFEST = '[package]\nname = "tidy"\nversion = "0.1.0"\n[dependencies]\nserde = { version = "1" }\n'

test('taplo: a broken Cargo.toml gets diagnostics, and a messy one formats', async () => {
  if (!taploInstalled) {
    console.log('skipped: taplo is not on PATH')
    return
  }
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mood-toml-')))
  mkdirSync(join(root, 'broken'))
  mkdirSync(join(root, 'tidy'))
  writeFileSync(join(root, 'broken/Cargo.toml'), BROKEN_MANIFEST)
  writeFileSync(join(root, 'tidy/Cargo.toml'), UGLY_MANIFEST)
  const worker = await mountWorker(main, { host: hostFor(root) })
  try {
    const broken = (await worker.request('open', query(BROKEN_MANIFEST), { panel: 'toml' })) as Opened
    assert.equal(broken.mode, 'language')
    assert.equal(broken.languageId, 'toml')
    const items = await until(() => {
      const all = itemsOf(worker, broken.fileId)
      return all.length > 0 ? all : null
    }, 30_000)
    assert.ok(items.some((item) => item.severity === 'error'), JSON.stringify(items))

    const tidy = (await worker.request('open', query(UGLY_MANIFEST), { panel: 'toml' })) as Opened
    const formatted = (await worker.request('format', {
      fileId: tidy.fileId,
      options: { tabSize: 2, insertSpaces: true }
    })) as { edits: never[]; by?: string; skipped?: string }
    assert.equal(formatted.by, 'taplo', formatted.skipped)
    assert.equal(applyEdits(UGLY_MANIFEST, formatted.edits), TIDY_MANIFEST)
  } catch (error) {
    console.log(worker.logs.join('\n').slice(-4000))
    throw error
  } finally {
    await worker.deactivate()
  }
  await assertNoChildren()
})

const MOOD_CODE = join(homedir(), 'Documents/projects/mood-code')
const TAURI_CRATE = join(MOOD_CODE, 'apps/desktop/src-tauri')

// Opt in with MOOD_REAL_TAURI=1. Reads mood-code only; clippy writes its target/ folder.
test('real Tauri app: Cmd+Click on a tauri:: item lands in ~/.cargo/registry/src', async () => {
  if (process.env.MOOD_REAL_TAURI !== '1') {
    console.log('skipped: set MOOD_REAL_TAURI=1 to run against mood-code')
    return
  }
  if (!rustReady || !existsSync(join(TAURI_CRATE, 'src/lib.rs'))) {
    console.log('skipped: rust-analyzer, cargo or mood-code is missing')
    return
  }
  const file = join(TAURI_CRATE, 'src/lib.rs')
  const text = readFileSync(file, 'utf8')
  const lines = text.split('\n')
  const line = lines.findIndex((entry) => entry.includes('tauri::Builder::default()'))
  assert.ok(line >= 0, 'lib.rs calls tauri::Builder::default()')
  const character = lines[line].indexOf('Builder') + 2
  const host = hostFor(MOOD_CODE, { trust: { [trustKey(MOOD_CODE)]: 'allow' } })
  const worker = await mountWorker(main, { host })
  const started = Date.now()
  try {
    const opened = (await worker.request('open', query(text), { panel: 'rust' })) as Opened
    assert.equal(opened.path, file)
    assert.equal(opened.root, TAURI_CRATE)
    const target = await definitionWhenIndexed(worker, opened.fileId, line, character, 300_000)
    const targetFile = fileURLToPath(target.uri)
    console.log(`definition after ${Math.round((Date.now() - started) / 1000)} s: ${targetFile}`)
    assert.ok(targetFile.startsWith(join(homedir(), '.cargo/registry/src/')), targetFile)
    assert.match(relative(join(homedir(), '.cargo/registry/src'), targetFile), /\/tauri-2[^/]*\/src\//)
    const peek = (await worker.request('navigate', { fileId: opened.fileId, uri: target.uri, range: target.range })) as {
      opened: string
    }
    assert.equal(peek.opened, 'peek')
    const progress = worker.posts.flatMap((entry) =>
      entry.event === 'status' && (entry.payload as { progress?: string }).progress
        ? [(entry.payload as { progress: string }).progress]
        : []
    )
    console.log(`progress seen: ${[...new Set(progress)].slice(0, 12).join(', ') || 'none'}`)
    const clippy = await until(() => itemsOf(worker, opened.fileId).some(fromClippy) || null, 120_000).catch(() => false)
    console.log(`clippy warning in lib.rs: ${clippy ? 'yes' : 'none within 2 min'}`)
  } catch (error) {
    console.log(worker.logs.join('\n').slice(-6000))
    throw error
  } finally {
    await worker.deactivate()
  }
  await assertNoChildren()
})
