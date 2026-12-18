// The exit check for IDE features: find references on a service in a pnpm monorepo lists its uses
// in every app, and the Problems panel's data shows the errors of the open files.
import { mkdirSync, readFileSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { assert, mountWorker, test } from 'orca/testing'
import type { ProblemsResult, ReferencesResult } from '../src/protocol.ts'
import { findExecutable, toolPath } from '../src/worker/env.ts'
import { globalTsserver } from '../src/worker/lsp/servers.ts'
import * as main from '../src/worker/main.ts'
import { type Opened, assertNoChildren, eventually, fixture, hostFor, query } from './support.ts'

const PATH = toolPath()
const installed = findExecutable('typescript-language-server', PATH) !== null && globalTsserver(PATH) !== null

const COMPILER = { strict: true, target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', composite: true, outDir: 'dist' }

const SERVICE = [
  'export class UserService {',
  '  find(id: number): string {',
  '    return `user ${id}`',
  '  }',
  '}',
  ''
].join('\n')

const API = [
  "import { UserService } from '@mono/shared'",
  '',
  'const users = new UserService()',
  'export const name: number = users.find(1)',
  ''
].join('\n')

const WEB = [
  "import { UserService } from '@mono/shared'",
  '',
  'export function page(service: UserService): string {',
  '  return service.find(2) + missing',
  '}',
  ''
].join('\n')

function monorepo(): string {
  const app = (name: string) => ({
    [`apps/${name}/package.json`]: JSON.stringify({ name: `@mono/${name}`, type: 'module', dependencies: { '@mono/shared': 'workspace:*' } }),
    [`apps/${name}/tsconfig.json`]: JSON.stringify({ compilerOptions: COMPILER, include: ['src'], references: [{ path: '../../packages/shared' }] })
  })
  const root = fixture('mood-mono-', {
    'pnpm-workspace.yaml': "packages:\n  - 'apps/*'\n  - 'packages/*'\n",
    'package.json': JSON.stringify({ name: 'mono', private: true }),
    'tsconfig.json': JSON.stringify({
      files: [],
      references: [{ path: 'packages/shared' }, { path: 'apps/api' }, { path: 'apps/web' }]
    }),
    'packages/shared/package.json': JSON.stringify({
      name: '@mono/shared',
      type: 'module',
      exports: { '.': { types: './src/service.ts', default: './dist/service.js' } }
    }),
    'packages/shared/tsconfig.json': JSON.stringify({ compilerOptions: COMPILER, include: ['src'] }),
    'packages/shared/src/service.ts': SERVICE,
    ...app('api'),
    'apps/api/src/main.ts': API,
    ...app('web'),
    'apps/web/src/page.ts': WEB
  })
  // What `pnpm install` would link.
  for (const name of ['api', 'web']) {
    mkdirSync(join(root, `apps/${name}/node_modules/@mono`), { recursive: true })
    symlinkSync('../../../../packages/shared', join(root, `apps/${name}/node_modules/@mono/shared`))
  }
  return root
}

async function openFile(worker: Awaited<ReturnType<typeof mountWorker>>, root: string, path: string, panel: string) {
  return (await worker.request('open', { ...query(readFileSync(join(root, path), 'utf8')), path: join(root, path) }, { panel })) as Opened
}

test('find references on a monorepo service lists both apps; Problems shows two open files', async () => {
  if (!installed) {
    console.log('skipped: typescript-language-server or the global TypeScript is not on PATH')
    return
  }
  const root = monorepo()
  const worker = await mountWorker(main, { host: hostFor(root) })
  try {
    const service = await openFile(worker, root, 'packages/shared/src/service.ts', 'tab-service')
    assert.equal(service.mode, 'language')

    const position = { line: 0, character: SERVICE.indexOf('UserService') }
    const references = await eventually(async () => {
      const answer = (await worker.request('lsp', {
        fileId: service.fileId,
        method: 'textDocument/references',
        params: { position, context: { includeDeclaration: true } }
      })) as ReferencesResult
      const apps = new Set(answer.items.flatMap((item) => (/apps\/(api|web)\//.exec(item.path)?.[1] ?? [])))
      return apps.size === 2 ? answer : null
    }, 90_000)
    const api = references.items.find((item) => item.path.endsWith('apps/api/src/main.ts') && item.range.start.line === 2)
    assert.ok(api, 'the use in apps/api is listed')
    assert.equal(api.preview, 'const users = new UserService()')
    assert.equal(api.preview.slice(api.range.start.character - api.previewStart, api.range.end.character - api.previewStart), 'UserService')
    const web = references.items.find((item) => item.path.endsWith('apps/web/src/page.ts') && item.range.start.line === 2)
    assert.ok(web, 'the use in apps/web is listed')
    assert.equal(web.preview, 'export function page(service: UserService): string {')
    assert.ok(references.items.some((item) => item.path.endsWith('packages/shared/src/service.ts')), 'the declaration is listed')
    assert.equal(references.truncated, false)

    await openFile(worker, root, 'apps/api/src/main.ts', 'tab-api')
    const webTab = await openFile(worker, root, 'apps/web/src/page.ts', 'tab-web')
    const problems = await eventually(async () => {
      const answer = (await worker.request('problems', { scope: 'workspace' })) as ProblemsResult
      return answer.files.length === 2 ? answer : null
    }, 90_000)
    assert.deepEqual(problems.files.map((file) => file.label).sort(), ['apps/api/src/main.ts', 'apps/web/src/page.ts'])
    const apiErrors = problems.files.find((file) => file.label === 'apps/api/src/main.ts')
    assert.ok(apiErrors?.items.some((item) => item.severity === 'error' && item.code === '2322'))
    const webErrors = problems.files.find((file) => file.label === 'apps/web/src/page.ts')
    assert.ok(webErrors)
    assert.ok(webErrors.items.some((item) => item.severity === 'error' && item.code === '2304'))
    assert.equal(problems.counts.error, 2)
    assert.equal(problems.workspace?.path, root)
    assert.ok(problems.servers.some((server) => server.id === 'typescript' && server.state === 'ready'))
    assert.ok(worker.posts.some((post) => post.event === 'problems.changed'), 'the panel hears of changes')

    await worker.request('problems.open', { path: join(root, 'apps/web/src/page.ts'), range: webErrors.items[0].range })
    assert.deepEqual(worker.host.callsOf('editor.open').at(-1), { workspaceId: 'w1', path: 'apps/web/src/page.ts' })
    assert.ok(
      worker.posts.some((post) => post.event === 'reveal' && (post.payload as { fileId: string }).fileId === webTab.fileId),
      'the tab that shows the file moves to the problem'
    )

    await worker.emit('workspace.changed', { context: { workspaceId: 'w1', branch: '', displayName: 'w', terminals: [] } })
    const bar = worker.host.callsOf('statusBar.update').at(-1) as { id: string; text?: string; visible?: boolean }
    assert.equal(bar.id, 'servers')
    assert.equal(bar.text, 'TS ✓')
  } finally {
    await worker.deactivate()
    await assertNoChildren()
  }
})
