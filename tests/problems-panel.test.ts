import { assert, mockHost, mount, test } from 'orca/testing'
import type { ProblemsResult } from '../src/protocol.ts'
import * as panel from '../src/panel/problems.tsx'

const range = (line: number) => ({ start: { line, character: 2 }, end: { line, character: 8 } })

const TWO_FILES: ProblemsResult = {
  scope: 'workspace',
  workspace: { name: 'mono', path: '/repo' },
  files: [
    {
      path: '/repo/apps/api/src/main.ts',
      label: 'apps/api/src/main.ts',
      open: true,
      counts: { error: 1, warning: 0, info: 0 },
      items: [{ range: range(4), severity: 'error', message: "Type 'string' is not assignable to type 'number'.", source: 'typescript', code: '2322' }]
    },
    {
      path: '/repo/apps/web/src/page.ts',
      label: 'apps/web/src/page.ts',
      open: true,
      counts: { error: 1, warning: 1, info: 0 },
      items: [
        { range: range(1), severity: 'error', message: "Cannot find name 'missing'.", source: 'typescript', code: '2304' },
        { range: range(2), severity: 'warning', message: 'Unused variable.' }
      ]
    }
  ],
  counts: { error: 2, warning: 1, info: 0 },
  truncated: false,
  servers: [{ id: 'typescript', name: 'typescript-language-server', root: '/repo', state: 'ready' }]
}

test('the Problems panel lists two files and opens a problem at its line', async () => {
  const scopes: string[] = []
  const opened: unknown[] = []
  const host = mockHost({
    requests: {
      problems: ({ scope }) => {
        scopes.push(scope)
        return scope === 'all' ? { ...TWO_FILES, scope: 'all', files: TWO_FILES.files.slice(0, 1) } : TWO_FILES
      },
      'problems.open': (input) => {
        opened.push(input)
        return { opened: 'tab' as const }
      }
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ label: 'apps/api/src/main.ts' }), 'the first file is listed')
  assert.ok(view.find({ label: 'apps/web/src/page.ts' }), 'the second file is listed')
  assert.ok(view.find({ text: '2 errors' }))
  assert.ok(view.find({ text: '1 warning' }))

  await view.press({ label: "Cannot find name 'missing'." })
  assert.deepEqual(opened, [{ path: '/repo/apps/web/src/page.ts', range: range(1) }])

  await view.toggle({ label: 'All workspaces' })
  assert.deepEqual(scopes.at(-1), 'all')
  assert.equal(view.find({ label: 'apps/web/src/page.ts' }), null)

  await view.post('problems.changed', { revision: 2 })
  assert.equal(scopes.length, 3, 'a change asks the worker again')
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('the Problems panel says when nothing is wrong and when a server is missing', async () => {
  const host = mockHost({
    requests: {
      problems: () => ({
        ...TWO_FILES,
        files: [],
        counts: { error: 0, warning: 0, info: 0 },
        servers: [{ id: 'yaml', name: 'YAML', root: '/repo', state: 'missing' as const, detail: 'yaml-language-server is not on PATH.' }]
      })
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ type: 'EmptyState' }))
  assert.ok(view.find({ text: /yaml-language-server is not on PATH/ }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})
