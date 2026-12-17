import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
