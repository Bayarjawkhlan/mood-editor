// Starts the real typescript-language-server; skipped when it is not installed.
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { contentHash } from '../src/hash.ts'
import { findExecutable, toolPath } from '../src/worker/env.ts'
import * as main from '../src/worker/main.ts'

const installed = findExecutable('typescript-language-server', toolPath()) !== null

async function until<T>(read: () => T | undefined, ms = 20_000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const value = read()
    if (value !== undefined) {
      return value
    }
    if (Date.now() > end) {
      throw new Error('timed out')
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

test('a type error in a located file comes back as a diagnostic', async () => {
  if (!installed) {
    console.log('skipped: typescript-language-server is not on PATH')
    return
  }
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mood-worker-')))
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'tsconfig.json'), '{"compilerOptions":{"strict":true}}')
  const text = 'const n: number = "nope"\nexport {}\n'
  writeFileSync(join(root, 'src/bad.ts'), text)

  const host = mockHost({
    results: {
      'workspace.list': { workspaces: [{ id: 'w1', kind: 'folder', name: 'w', path: root, branch: null, hostId: null }], truncated: false },
      'workspace.readContext': { workspaceId: 'w1', branch: '', displayName: 'w', terminals: [] }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    const bytes = Buffer.from(text)
    const opened = await worker.request('open', { hash: contentHash(bytes), bytes: bytes.length, languageHint: 'typescript' })
    assert.equal(opened.mode, 'language')
    if (opened.mode !== 'language') return
    assert.equal(opened.path, join(root, 'src/bad.ts'))
    assert.equal(opened.root, root)

    const first = await until(() => worker.posts.find((post) => post.event === 'diagnostics' && (post.payload as { items: unknown[] }).items.length > 0))
    const items = (first.payload as { items: { message: string; range: { start: { line: number } } }[] }).items
    assert.match(items[0].message, /not assignable to type 'number'/)
    assert.equal(items[0].range.start.line, 0)

    const fixed = await worker.request('change', {
      fileId: opened.fileId,
      version: 1,
      changes: [{ range: { start: { line: 0, character: 18 }, end: { line: 0, character: 24 } }, text: '1' }],
      length: 'const n: number = 1\nexport {}\n'.length
    })
    assert.deepEqual(fixed, { ok: true })
    await until(() => {
      const last = [...worker.posts].reverse().find((post) => post.event === 'diagnostics')
      const items = last ? (last.payload as { items: { severity: string }[] }).items : []
      return last && !items.some((item) => item.severity === 'error') ? last : undefined
    })
  } catch (error) {
    console.log(worker.logs.join('\n'), JSON.stringify(worker.posts))
    throw error
  } finally {
    await worker.deactivate()
  }
})
