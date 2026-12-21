// Trust answers reach every server of a repo, idle or not, and an untrusted repo neither fetches
// the schemas it names nor makes SwiftLint download a config.
import { type Server, createServer } from 'node:http'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assert, mountWorker, test } from 'orca/testing'
import { remoteSwiftlintConfig } from '../src/worker/lint.ts'
import { findExecutable, toolPath } from '../src/worker/env.ts'
import * as main from '../src/worker/main.ts'
import { Registry } from '../src/worker/registry.ts'
import { TrustStore, trustKey } from '../src/worker/trust.ts'
import { fakeServer, isAlive, killAll, waitFor } from './fake-server.ts'
import { type Opened, assertNoChildren, fixture, hostFor, itemsOf, query, sleep, until } from './support.ts'

const PATH = toolPath()

function registry() {
  return new Registry({
    path: process.env.PATH ?? '',
    log: () => {},
    maxServers: 6,
    fileTimeoutMs: 60_000,
    serverIdleMs: 60_000,
    post: { diagnostics: () => {}, status: () => {} }
  })
}

test('a server started under one trust answer is never reused under the other', async () => {
  const root = fixture('mood-trust-', { 'a.ts': 'export {}\n' })
  const fake = fakeServer()
  const reg = registry()
  const spec = (trusted: boolean) => ({ def: fake.def, languageId: 'typescript', workspaceRoot: root, path: join(root, 'a.ts'), trusted, trustKey: root })
  try {
    const first = await reg.open('p1', spec(true))
    await waitFor(() => reg.serverSummaries()[0]?.state === 'ready')
    reg.close(first.fileId)
    const [trustedPid] = fake.pids()
    assert.ok(isAlive(trustedPid), 'an idle main server waits to be reused')

    // The idle trusted server is not handed to a tab of a repo that is no longer trusted.
    await reg.open('p1', spec(false))
    assert.deepEqual(
      fake.starts.map((context) => context.trusted),
      [true, false]
    )
    assert.ok(await waitFor(() => !isAlive(trustedPid)), 'the trusted process stops')
    assert.equal(reg.serverSummaries().length, 1)
  } finally {
    await reg.stopAll()
    killAll(fake.pids())
  }
})

test('a changed trust answer also stops the idle servers of that repo', async () => {
  const root = fixture('mood-retrust-', { 'a.ts': 'export {}\n' })
  const fake = fakeServer()
  const reg = registry()
  try {
    const opened = await reg.open('p1', { def: fake.def, languageId: 'typescript', workspaceRoot: root, path: join(root, 'a.ts'), trusted: true, trustKey: root })
    await waitFor(() => reg.serverSummaries()[0]?.state === 'ready')
    reg.close(opened.fileId)
    assert.deepEqual(reg.trustKeys(), [root], 'an idle server still names its repo')
    reg.retrust(root, false)
    assert.deepEqual(reg.serverSummaries(), [])
    assert.ok(await waitFor(() => fake.alive().length === 0), 'the idle trusted process stops')
  } finally {
    await reg.stopAll()
    killAll(fake.pids())
  }
})

test('two trust answers given at once are both kept', async () => {
  let stored: Record<string, unknown> = {}
  const store = new TrustStore({
    get: async () => {
      await sleep(20)
      return stored.trust
    },
    set: async (_key, value) => {
      await sleep(5)
      stored = { trust: value }
    }
  })
  await Promise.all([store.set('/repo/a/.git', 'allow'), store.set('/repo/b/.git', 'deny'), store.set('/repo/c/.git', 'allow')])
  assert.deepEqual(stored.trust, { '/repo/a/.git': 'allow', '/repo/b/.git': 'deny', '/repo/c/.git': 'allow' })
  assert.equal(await store.get('/repo/b/.git'), 'deny')
})

test('SwiftLint waits for trust only when its config names a URL', () => {
  const root = fixture('mood-swiftlint-', {
    'App/.swiftlint.yml': 'parent_config: ../shared/base.yml\n',
    'shared/base.yml': 'parent_config: https://example.invalid/swiftlint.yml\n',
    'Plain/.swiftlint.yml': 'disabled_rules: [line_length]\n',
    'Plain/Main.swift': '',
    'App/Main.swift': ''
  })
  assert.equal(remoteSwiftlintConfig(root, join(root, 'App/Main.swift')), true)
  assert.equal(remoteSwiftlintConfig(root, join(root, 'Plain/Main.swift')), false)
  writeFileSync(join(root, '.swiftlint.yml'), "child_config: 'https://example.invalid/x.yml'\n")
  assert.equal(remoteSwiftlintConfig(root, join(root, 'Plain/Main.swift')), true)
})

async function schemaHost(): Promise<{ server: Server; url: string; hits: () => number }> {
  let hits = 0
  const server = createServer((_request, response) => {
    hits++
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ type: 'object', properties: { port: { type: 'string' } } }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as { port: number }
  return { server, url: `http://127.0.0.1:${address.port}/schema.json`, hits: () => hits }
}

const SCHEMA_CASES = [
  { server: 'vscode-json-language-server', file: 'conf/app.json', text: (url: string) => `{\n  "$schema": "${url}",\n  "port": 80\n}\n` },
  { server: 'yaml-language-server', file: 'conf/app.yaml', text: (url: string) => `# yaml-language-server: $schema=${url}\nport: 80\n` }
]

for (const entry of SCHEMA_CASES) {
  test(`${entry.server}: an untrusted repo's schema URL is not fetched; a trusted one's is`, async () => {
    if (!findExecutable(entry.server, PATH)) {
      console.log(`skipped: ${entry.server} not on PATH`)
      return
    }
    const schema = await schemaHost()
    try {
      for (const trusted of [false, true]) {
        const text = entry.text(schema.url)
        const root = fixture('mood-schema-', { [entry.file]: text })
        mkdirSync(join(root, '.git'))
        const storage = trusted ? { trust: { [trustKey(root)]: 'allow' } } : undefined
        const worker = await mountWorker(main, { host: hostFor(root, storage) })
        try {
          const opened = (await worker.request('open', query(text))) as Opened
          assert.equal(opened.mode, 'language')
          if (trusted) {
            await until(() => itemsOf(worker, opened.fileId).some((item) => /string/i.test(item.message)), 30_000)
            assert.ok(schema.hits() > 0)
          } else {
            await until(() => worker.posts.some((post) => post.event === 'diagnostics'), 30_000)
            await sleep(1500)
            assert.equal(schema.hits(), 0, JSON.stringify(itemsOf(worker, opened.fileId)))
          }
        } finally {
          await worker.deactivate()
        }
      }
    } finally {
      schema.server.close()
    }
    await assertNoChildren()
  })
}
