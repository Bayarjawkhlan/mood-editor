import { defineCheck } from 'orca/testing'

const range = (line: number) => ({ start: { line, character: 2 }, end: { line, character: 8 } })

export default defineCheck({
  empty: {
    results: {
      'workspace.list': {
        workspaces: [{ id: 'w1', kind: 'folder', name: 'mono', path: '/tmp/mood-check', branch: null, hostId: null }],
        truncated: false
      },
      'workspace.readContext': { workspaceId: 'w1', branch: '', displayName: 'mono', terminals: [] }
    }
  },
  'two files': {
    requests: {
      problems: {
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
            counts: { error: 0, warning: 1, info: 0 },
            items: [{ range: range(2), severity: 'warning', message: 'Unused variable.' }]
          }
        ],
        counts: { error: 1, warning: 1, info: 0 },
        truncated: false,
        servers: [{ id: 'yaml', name: 'YAML', root: '/repo', state: 'missing', detail: 'yaml-language-server is not on PATH.' }]
      }
    }
  }
})
