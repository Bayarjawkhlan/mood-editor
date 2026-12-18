import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { assert, test } from 'orca/testing'
import type { ServerDef } from '../src/worker/lsp/servers.ts'
import { Registry, type StatusPost, configurationSection } from '../src/worker/registry.ts'

function crashingServer(): ServerDef {
  return {
    id: 'crasher',
    name: 'crasher',
    role: 'main',
    needsTrust: false,
    install: '',
    extensions: { '.ts': 'typescript' },
    root: (workspaceRoot) => workspaceRoot,
    applies: () => true,
    command: () => ({ command: process.execPath, args: ['-e', 'process.exit(3)'] }),
    initializationOptions: () => ({}),
    settings: () => ({})
  }
}

test('a crashing server restarts with backoff, then gives up and says so', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mood-crash-')))
  writeFileSync(join(root, 'a.ts'), 'export {}\n')
  const statuses: StatusPost[] = []
  const registry = new Registry({
    path: process.env.PATH ?? '',
    log: () => {},
    maxServers: 6,
    fileTimeoutMs: 60_000,
    serverIdleMs: 60_000,
    backoffMs: [20, 40, 60],
    post: { diagnostics: () => {}, status: (_panel, _fileId, status) => statuses.push(status) }
  })
  try {
    await registry.open('p1', {
      def: crashingServer(),
      languageId: 'typescript',
      workspaceRoot: root,
      path: join(root, 'a.ts'),
      trusted: false,
      trustKey: root
    })
    const end = Date.now() + 10_000
    while (!statuses.some((status) => status.state === 'failed') && Date.now() < end) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    const attempts = statuses.filter((status) => status.detail?.startsWith('Restarting')).map((status) => status.detail)
    assert.deepEqual(attempts, [
      'Restarting after a crash (attempt 1 of 3)',
      'Restarting after a crash (attempt 2 of 3)',
      'Restarting after a crash (attempt 3 of 3)'
    ])
    const failed = statuses.find((status) => status.state === 'failed')
    assert.match(failed?.detail ?? '', /crashed 3 times/)
  } finally {
    registry.stopAll()
  }
})

test('workspace/configuration answers the asked section, or everything without one', () => {
  const settings = { validate: 'on', problems: { shortenToSingleLine: false } }
  assert.equal(configurationSection(settings, { section: '' }), settings)
  assert.deepEqual(configurationSection(settings, { section: 'problems' }), { shortenToSingleLine: false })
  assert.equal(configurationSection(settings, { section: 'problems.shortenToSingleLine' }), false)
  assert.equal(configurationSection(settings, { section: 'missing' }), null)
})

// Answers initialize, then pushes a finding for a file no tab has open, as cargo check does, and
// one for each file opened. It never clears a file on didClose, as rust-analyzer's check does not.
const PUSHING_SERVER = `
let buffer = Buffer.alloc(0)
const send = (message) => {
  const body = Buffer.from(JSON.stringify(message))
  process.stdout.write('Content-Length: ' + body.length + '\\r\\n\\r\\n')
  process.stdout.write(body)
}
const publish = (uri, message) => send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri, diagnostics: [
  { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, severity: 1, message }
] } })
process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk])
  for (;;) {
    const head = buffer.indexOf('\\r\\n\\r\\n')
    if (head < 0) return
    const length = Number(/Content-Length: (\\d+)/i.exec(buffer.subarray(0, head).toString())[1])
    if (buffer.length < head + 4 + length) return
    const message = JSON.parse(buffer.subarray(head + 4, head + 4 + length).toString())
    buffer = buffer.subarray(head + 4 + length)
    if (message.method === 'initialize') send({ jsonrpc: '2.0', id: message.id, result: { capabilities: { textDocumentSync: 2 } } })
    if (message.method === 'initialized') publish(process.env.OTHER_URI, 'checked without a tab')
    if (message.method === 'textDocument/didOpen') publish(message.params.textDocument.uri, 'checked in a tab')
    if (message.method === 'shutdown') send({ jsonrpc: '2.0', id: message.id, result: null })
    if (message.method === 'exit') process.exit(0)
  }
})
`

test('Problems keep what a server pushes for files without a tab, and drop it when the server stops', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mood-push-')))
  writeFileSync(join(root, 'a.ts'), 'export {}\n')
  writeFileSync(join(root, 'b.ts'), 'export {}\n')
  let changes = 0
  const def: ServerDef = {
    ...crashingServer(),
    id: 'pusher',
    name: 'pusher',
    command: () => ({ command: process.execPath, args: ['-e', PUSHING_SERVER] }),
    env: () => ({ OTHER_URI: pathToFileURL(join(root, 'b.ts')).href })
  }
  const registry = new Registry({
    path: process.env.PATH ?? '',
    log: () => {},
    maxServers: 6,
    fileTimeoutMs: 60_000,
    serverIdleMs: 60_000,
    post: { diagnostics: () => {}, status: () => {}, changed: () => changes++ }
  })
  const until = async (check: () => boolean) => {
    const end = Date.now() + 10_000
    while (!check() && Date.now() < end) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
  const summary = () => registry.problems().map((file) => [file.path.slice(root.length + 1), file.open, file.items[0]?.message])
  try {
    const opened = await registry.open('p1', { def, languageId: 'typescript', workspaceRoot: root, path: join(root, 'a.ts'), trusted: false, trustKey: root })
    await until(() => registry.problems().length === 2)
    assert.deepEqual(summary().sort(), [
      ['a.ts', true, 'checked in a tab'],
      ['b.ts', false, 'checked without a tab']
    ])
    assert.ok(changes > 0, 'the panel hears of the change')

    registry.close(opened.fileId)
    assert.deepEqual(summary().sort(), [
      ['a.ts', false, 'checked in a tab'],
      ['b.ts', false, 'checked without a tab']
    ])
    assert.deepEqual(registry.serverSummaries().map((server) => [server.id, server.state]), [['pusher', 'ready']])

    registry.stopAll()
    assert.deepEqual(registry.problems(), [])
  } finally {
    registry.stopAll()
  }
})
