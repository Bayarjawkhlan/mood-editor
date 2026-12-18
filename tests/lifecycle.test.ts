// Server processes end with their server: a crash takes its children along, a wedged initialize
// is cut off, waiting requests can be cancelled, and stopping all of them is quick and complete.
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { assert, mountWorker, test } from 'orca/testing'
import { findExecutable, toolPath } from '../src/worker/env.ts'
import * as main from '../src/worker/main.ts'
import { Registry, type RegistryOptions, type StatusPost } from '../src/worker/registry.ts'
import { type FakeOptions, fakeServer, isAlive, killAll, waitFor } from './fake-server.ts'
import { fixture, hostFor, query, until } from './support.ts'

function setup(options: FakeOptions, registryOptions: Partial<RegistryOptions> = {}) {
  const root = fixture('mood-life-', { 'a.ts': 'export {}\n', 'b/b.ts': 'export {}\n' })
  const fake = fakeServer(options)
  const statuses: StatusPost[] = []
  const reg = new Registry({
    path: process.env.PATH ?? '',
    log: () => {},
    maxServers: 6,
    fileTimeoutMs: 60_000,
    serverIdleMs: 60_000,
    post: { diagnostics: () => {}, status: (_panel, _fileId, status) => statuses.push(status) },
    ...registryOptions
  })
  const open = (path = 'a.ts', workspaceRoot = root) =>
    reg.open('p1', { def: fake.def, languageId: 'typescript', workspaceRoot, path: join(root, path), trusted: false, trustKey: root })
  return { root, fake, reg, statuses, open }
}

test("a crashed server's children stop with it", async () => {
  const { fake, reg, open } = setup({ child: true, crashAfterMs: 300 }, { backoffMs: [60_000] })
  try {
    await open()
    await waitFor(() => fake.pids().length === 2)
    const [server, child] = fake.pids()
    assert.ok(await waitFor(() => !isAlive(server)), 'the server crashes')
    assert.ok(await waitFor(() => !isAlive(child), 3000), 'what it started goes too')
  } finally {
    await reg.stopAll()
    killAll(fake.pids())
  }
})

test('a server that never answers initialize is killed and restarted; a waiting request can be cancelled', async () => {
  const { fake, reg, statuses, open } = setup({ hangInitialize: true }, { initializeTimeoutMs: 1500, backoffMs: [50, 50] })
  try {
    const { fileId } = await open()
    const controller = new AbortController()
    const started = Date.now()
    const waiting = reg.request(fileId, 'textDocument/hover', { position: { line: 0, character: 0 } }, controller.signal)
    setTimeout(() => controller.abort(), 100)
    await assert.rejects(waiting, /cancelled/)
    assert.ok(Date.now() - started < 1000, 'the request did not wait for initialize')

    await waitFor(() => fake.pids().length >= 1)
    const [first] = fake.pids()
    assert.ok(await waitFor(() => !isAlive(first), 5000), 'the wedged server is killed')
    assert.ok(await waitFor(() => fake.pids().length >= 2, 5000), 'and started again')
    assert.ok(statuses.some((status) => status.detail?.startsWith('Restarting after a crash')))
  } finally {
    await reg.stopAll()
    killAll(fake.pids())
  }
})

test('a restarted server that answers shutdown but ignores exit is still stopped', async () => {
  const { fake, reg, open } = setup({ ignoreExit: true })
  try {
    await open()
    await waitFor(() => reg.serverSummaries()[0]?.state === 'ready')
    const [first] = fake.pids()
    reg.restartAll()
    assert.ok(await waitFor(() => !isAlive(first), 5000), 'the old process goes once the grace period ends')
  } finally {
    await reg.stopAll()
    killAll(fake.pids())
  }
})

test('stopAll ends every process group within 1.5 s, even servers that ignore exit or SIGTERM', async () => {
  const stubborn = setup({ ignoreExit: true, child: true })
  const deaf = setup({ ignoreTerm: true, ignoreExit: true })
  const all = () => [...stubborn.fake.pids(), ...deaf.fake.pids()]
  try {
    await stubborn.open()
    await deaf.open()
    await waitFor(() => stubborn.reg.serverSummaries()[0]?.state === 'ready' && deaf.reg.serverSummaries()[0]?.state === 'ready')
    assert.equal(all().length, 3)
    const started = Date.now()
    await Promise.all([stubborn.reg.stopAll(), deaf.reg.stopAll()])
    assert.ok(Date.now() - started < 1500, `stopAll took ${Date.now() - started} ms`)
    assert.ok(await waitFor(() => all().every((pid) => !isAlive(pid)), 500), `still running: ${all().filter(isAlive)}`)
  } finally {
    killAll(all())
  }
})

test('deactivate stops typescript-language-server and its tsserver within 1.5 s', async () => {
  if (!findExecutable('typescript-language-server', toolPath())) {
    console.log('skipped: typescript-language-server is not on PATH')
    return
  }
  const text = 'const n: number = "x"\nexport {}\n'
  const root = fixture('mood-deactivate-', { 'tsconfig.json': '{}', 'src/a.ts': text })
  const worker = await mountWorker(main, { host: hostFor(root) })
  const opened = (await worker.request('open', query(text))) as { fileId: string }
  await until(() => worker.posts.some((post) => post.event === 'diagnostics' && (post.payload as { fileId: string }).fileId === opened.fileId), 30_000)
  const leaders = pgrep(['-P', String(process.pid)])
  const group = leaders.flatMap((pid) => pgrep(['-g', String(pid)]))
  assert.ok(group.length > leaders.length, `tsserver runs in the server's group: ${group}`)

  const started = Date.now()
  await worker.deactivate()
  assert.ok(Date.now() - started < 1500, `deactivate took ${Date.now() - started} ms`)
  assert.ok(await waitFor(() => group.every((pid) => !isAlive(pid)), 500), `still running: ${group.filter(isAlive)}`)
})

function pgrep(args: string[]): number[] {
  try {
    return execFileSync('pgrep', args, { encoding: 'utf8' }).trim().split('\n').filter(Boolean).map(Number)
  } catch {
    return []
  }
}
