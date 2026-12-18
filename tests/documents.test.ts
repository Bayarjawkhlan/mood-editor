// Documents in the worker: one per file however tabs race to open it, the server cap without
// reopen storms, the save hook's view of which tabs are still there, and checked uploads.
import { join } from 'node:path'
import { assert, mountWorker, test } from 'orca/testing'
import { contentHash } from '../src/hash.ts'
import { findExecutable, toolPath } from '../src/worker/env.ts'
import * as main from '../src/worker/main.ts'
import { Registry, type StatusPost } from '../src/worker/registry.ts'
import { fakeServer, killAll, waitFor } from './fake-server.ts'
import { type Opened, assertNoChildren, fixture, hostFor, query } from './support.ts'

function registry(maxServers = 6) {
  const statuses: { fileId: string; status: StatusPost }[] = []
  const logs: string[] = []
  const reg = new Registry({
    path: process.env.PATH ?? '',
    log: (line) => logs.push(line),
    maxServers,
    fileTimeoutMs: 60_000,
    serverIdleMs: 60_000,
    backoffMs: [],
    post: { diagnostics: () => {}, status: (_panel, fileId, status) => statuses.push({ fileId, status }) }
  })
  return { reg, statuses, logs }
}

test('two tabs opening one file at once share one document; a failed read leaves nothing behind', async () => {
  const root = fixture('mood-race-', { 'a.ts': 'export {}\n' })
  const fake = fakeServer()
  const { reg } = registry()
  const spec = (path: string) => ({ def: fake.def, languageId: 'typescript', workspaceRoot: root, path, trusted: false, trustKey: root })
  try {
    const [one, two] = await Promise.all([reg.open('p1', spec(join(root, 'a.ts'))), reg.open('p2', spec(join(root, 'a.ts')))])
    assert.deepEqual(
      reg.filesOf(join(root, 'a.ts')).map((file) => file.fileId).sort(),
      [one.fileId, two.fileId].sort()
    )
    assert.equal(fake.starts.length, 1)
    reg.close(one.fileId)
    assert.ok(reg.isOpen(join(root, 'a.ts')), 'the other tab still holds it')

    await assert.rejects(reg.open('p3', spec(join(root, 'missing.ts'))), /ENOENT/)
    const next = await reg.open('p3', spec(join(root, 'a.ts')))
    assert.equal(next.fileId, 'f3', 'the failed open took no file id')
  } finally {
    await reg.stopAll()
    killAll(fake.pids())
  }
})

test('a tab the server cap stopped waits for the person; failed servers do not count toward the cap', async () => {
  const first = fixture('mood-cap-a-', { 'a.ts': 'export {}\n' })
  const second = fixture('mood-cap-b-', { 'b.ts': 'export {}\n' })
  const third = fixture('mood-cap-c-', { 'c.ts': 'export {}\n' })
  const fake = fakeServer()
  const crasher = fakeServer({}, { id: 'crasher', command: () => ({ command: process.execPath, args: ['-e', 'process.exit(3)'] }) })
  const { reg, statuses, logs } = registry(1)
  const open = (def: typeof fake.def, root: string, name: string) =>
    reg.open('p1', { def, languageId: 'typescript', workspaceRoot: root, path: join(root, name), trusted: false, trustKey: root })
  try {
    const broken = await open(crasher.def, third, 'c.ts')
    await waitFor(() => reg.serverSummaries().some((server) => server.state === 'failed'))
    const a = await open(fake.def, first, 'a.ts')
    assert.ok(reg.has(broken.fileId), 'the failed server was not stopped to make room')
    assert.ok(!logs.some((line) => line.startsWith('server cap reached')))

    await open(fake.def, second, 'b.ts')
    assert.ok(logs.some((line) => line.startsWith('server cap reached')))
    assert.deepEqual(reg.ping([a.fileId]), { unknown: [], stopped: [a.fileId] })
    const told = statuses.filter((entry) => entry.fileId === a.fileId).at(-1)?.status
    assert.equal(told?.state, 'stopped')
    assert.match(told?.detail ?? '', /server cap/)
    assert.equal(reg.change(a.fileId, [], 10), 'unknown', 'an edit reopens the tab')
    reg.close(a.fileId)
    assert.deepEqual(reg.ping([a.fileId]), { unknown: [a.fileId], stopped: [] })
  } finally {
    await reg.stopAll()
    killAll([...fake.pids(), ...crasher.pids()])
  }
})

test('the save hook counts a file as open only while its tab keeps pinging', async () => {
  const root = fixture('mood-fresh-', { 'a.ts': 'export {}\n' })
  const fake = fakeServer()
  const { reg } = registry()
  try {
    const opened = await reg.open('p1', { def: fake.def, languageId: 'typescript', workspaceRoot: root, path: join(root, 'a.ts'), trusted: false, trustKey: root })
    assert.ok(reg.isOpen(join(root, 'a.ts')))
    assert.ok(!reg.isOpen(join(root, 'a.ts'), Date.now() + 46_000), 'a tab silent for 46 s may be gone')
    reg.ping([opened.fileId])
    assert.ok(reg.isOpen(join(root, 'a.ts'), Date.now() + 40_000))
  } finally {
    await reg.stopAll()
    killAll(fake.pids())
  }
})

test('uploads are checked, survive a repeated part, end on close, and sync answers by hash', async () => {
  if (!findExecutable('vscode-json-language-server', toolPath())) {
    console.log('skipped: vscode-json-language-server is not on PATH')
    return
  }
  const text = '{\n  "a": 1\n}\n'
  const root = fixture('mood-upload-', { 'a.json': text })
  const worker = await mountWorker(main, { host: hostFor(root) })
  try {
    const opened = (await worker.request('open', query(text))) as Opened
    const { fileId } = opened
    for (const bad of [
      { part: 2, parts: 2 },
      { part: -1, parts: 2 },
      { part: 0.5, parts: 2 },
      { part: 0, parts: 1e9 },
      { part: 0, parts: 0 }
    ]) {
      await assert.rejects(worker.request('upload', { fileId, version: 0, text: 'x', ...bad }), /whole numbers/)
    }
    await assert.rejects(worker.request('upload', { fileId, version: 0, part: 0, parts: 1, text: 'x'.repeat(9000) }), /whole numbers/)

    const next = '{\n  "b": 2\n}\n'
    const sync = () => worker.request('sync', { fileId, hash: contentHash(Buffer.from(next)), length: next.length })
    assert.deepEqual(await sync(), { resync: true })
    await worker.request('upload', { fileId, version: 0, part: 0, parts: 3, text: next.slice(0, 4) })
    await worker.request('upload', { fileId, version: 0, part: 0, parts: 3, text: next.slice(0, 4) })
    await worker.request('upload', { fileId, version: 0, part: 1, parts: 3, text: next.slice(4, 8) })
    assert.deepEqual(await sync(), { resync: true }, 'a repeated part does not complete the upload')
    await worker.request('upload', { fileId, version: 0, part: 2, parts: 3, text: next.slice(8) })
    assert.deepEqual(await sync(), { ok: true })

    await worker.request('upload', { fileId, version: 0, part: 0, parts: 2, text: 'stale' })
    await worker.request('close', { fileId })
    assert.deepEqual(await worker.request('upload', { fileId, version: 0, part: 1, parts: 2, text: 'tail' }), { reopen: true })
    assert.deepEqual(await sync(), { reopen: true })
  } finally {
    await worker.deactivate()
  }
  await assertNoChildren()
})
