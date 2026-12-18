// What a frame can make the worker read: a peek outside the workspaces only for targets the tab's
// own answers named, containment through `..` and symlinks, and bounded reads of files and jars.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { assert, mountWorker, test } from 'orca/testing'
import { findExecutable, toolPath } from '../src/worker/env.ts'
import { readZipEntry } from '../src/worker/jar.ts'
import * as main from '../src/worker/main.ts'
import { PEEK_SCAN_MAX_BYTES, peekFile, peekText } from '../src/worker/peek.ts'
import { assertNoChildren, definitionWhenIndexed, hostFor, query } from './support.ts'

const tsInstalled = findExecutable('typescript-language-server', toolPath()) !== null
const range = (line: number) => ({ start: { line, character: 0 }, end: { line, character: 0 } })

// A workspace whose file imports from a sibling folder outside it, next to a file it never names.
function layout() {
  const top = realpathSync(mkdtempSync(join(tmpdir(), 'mood-nav-')))
  const ws = join(top, 'ws')
  mkdirSync(join(ws, 'src'), { recursive: true })
  mkdirSync(join(top, 'outside'))
  writeFileSync(join(ws, 'tsconfig.json'), '{"compilerOptions":{"strict":true}}')
  const app = "import { shared } from '../../outside/lib'\nexport const n: number = shared\n"
  writeFileSync(join(ws, 'src/app.ts'), app)
  writeFileSync(join(top, 'outside/lib.ts'), 'export const shared = 1\n')
  writeFileSync(join(top, 'outside/secret.json'), '{"token":"s3cret"}\n')
  symlinkSync(join(top, 'outside'), join(ws, 'link'))
  return { top, ws, app }
}

test('navigate peeks outside the workspace only at targets this tab was given', async () => {
  if (!tsInstalled) {
    console.log('skipped: typescript-language-server is not on PATH')
    return
  }
  const { top, ws, app } = layout()
  const worker = await mountWorker(main, { host: hostFor(ws) })
  try {
    const opened = (await worker.request('open', query(app), { panel: 'typescript' })) as { mode: string; fileId: string }
    assert.equal(opened.mode, 'language')
    const { fileId } = opened
    const secret = pathToFileURL(join(top, 'outside/secret.json')).href
    const lib = pathToFileURL(join(top, 'outside/lib.ts')).href

    await assert.rejects(worker.request('navigate', { fileId, uri: secret, range: range(0) }), /only a definition or reference/)
    await assert.rejects(worker.request('navigate', { fileId, uri: lib, range: range(0) }), /only a definition or reference/)
    // A symlink in the workspace that leads out of it is outside too.
    await assert.rejects(
      worker.request('navigate', { fileId, uri: pathToFileURL(join(ws, 'link/secret.json')).href, range: range(0) }),
      /only a definition or reference/
    )
    await assert.rejects(
      worker.request('navigate', { fileId, uri: `jar:file://${join(top, 'outside/x.jar')}!/a.kt`, range: range(0) }),
      /only a definition or reference/
    )
    await assert.rejects(worker.request('navigate', { fileId: 'f999', uri: lib, range: range(0) }), /not open/)

    // On the module specifier: tsserver answers with the file itself.
    const target = await definitionWhenIndexed(worker, fileId, 0, 30, 30_000)
    assert.equal(target.uri, lib)
    const peek = (await worker.request('navigate', { fileId, uri: target.uri, range: target.range })) as { opened: string; text: string }
    assert.equal(peek.opened, 'peek')
    assert.match(peek.text, /export const shared = 1/)
    // The frame spells a target through its own path; the same file still counts.
    const respelled = pathToFileURL(join(ws, 'link/lib.ts')).href
    assert.equal(((await worker.request('navigate', { fileId, uri: respelled, range: range(0) })) as { opened: string }).opened, 'peek')
    await assert.rejects(worker.request('navigate', { fileId, uri: secret, range: range(0) }), /only a definition or reference/)
  } catch (error) {
    console.log(worker.logs.join('\n').slice(-4000))
    throw error
  } finally {
    await worker.deactivate()
  }
  await assertNoChildren()
})

test('a path through .. or a symlink out of the workspace is not inside it', async () => {
  const { top, ws } = layout()
  const host = hostFor(ws)
  const worker = await mountWorker(main, { host })
  try {
    const text = readFileSync(join(top, 'outside/secret.json'), 'utf8')
    for (const path of [join(ws, '..', 'outside', 'secret.json'), `${ws}/../outside/secret.json`, join(ws, 'link/secret.json')]) {
      const opened = (await worker.request('open', { ...query(text), path }, { panel: 'json' })) as { mode: string; path?: string }
      assert.notEqual(opened.mode, 'language', `${path} opened as ${opened.path}`)
      await assert.rejects(worker.request('problems.open', { path, range: range(0) }), /not a file in an open workspace/)
    }
    assert.deepEqual(host.callsOf('editor.open'), [])
  } finally {
    await worker.deactivate()
  }
  await assertNoChildren()
})

test('a peek reads only the lines around the target, and never a FIFO', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mood-peek-')))
  const small = join(dir, 'small.ts')
  const text = Array.from({ length: 1500 }, (_, i) => `line ${i}`).join('\n') + '\n'
  writeFileSync(small, text)
  for (const line of [0, 5, 199, 200, 700, 1499, 1500, 4000]) {
    const { opened, ...fromDisk } = (await peekFile(small, range(line))) as { opened: string; text: string; truncated: boolean }
    const { opened: _, ...fromText } = peekText(small, text, range(line)) as { opened: string; text: string; truncated: boolean }
    if (line < 1500) {
      assert.deepEqual(fromDisk, fromText, `line ${line}`)
    } else {
      assert.equal(fromDisk.text, fromText.text, `line ${line}`)
    }
    assert.equal(opened, 'peek')
  }

  // A file past the scan limit: a target near the top is shown, one past the limit is not read for.
  const big = join(dir, 'big.txt')
  const row = `${'x'.repeat(1023)}\n`
  writeFileSync(big, row.repeat(Math.ceil((PEEK_SCAN_MAX_BYTES + 4 * 1024 * 1024) / row.length)))
  const near = (await peekFile(big, range(10))) as { text: string; truncated: boolean }
  assert.ok(near.text.length <= 256 * 1024 && near.text.length > 0 && near.truncated)
  const far = (await peekFile(big, range(PEEK_SCAN_MAX_BYTES / row.length + 1000))) as { text: string; truncated: boolean }
  assert.deepEqual([far.text, far.truncated], ['', true])

  const fifo = join(dir, 'pipe')
  execFileSync('mkfifo', [fifo])
  const started = Date.now()
  await assert.rejects(peekFile(fifo, range(0)), /not a regular file/)
  assert.ok(Date.now() - started < 1000)
})

test('a jar entry that inflates past its limit is refused, whatever its header claims', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mood-bomb-')))
  writeFileSync(join(dir, 'Bomb.kt'), Buffer.alloc(20 * 1024 * 1024, 0x61))
  const jar = join(dir, 'bomb.jar')
  execFileSync('zip', ['-q', jar, 'Bomb.kt'], { cwd: dir })
  assert.equal(await readZipEntry(jar, 'Bomb.kt'), null, 'an honest header over the limit')
  // Claim 100 bytes in the central directory, as a crafted archive would.
  const bytes = readFileSync(jar)
  const central = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
  bytes.writeUInt32LE(100, central + 24)
  writeFileSync(jar, bytes)
  await assert.rejects(readZipEntry(jar, 'Bomb.kt'), /Cannot create a Buffer larger than|maxOutputLength|larger than/i)
})
