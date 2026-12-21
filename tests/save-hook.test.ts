// A Source tab cannot ask for trust, so a save that skips the project's formatter has to say so.
import { chmodSync } from 'node:fs'
import { join } from 'node:path'
import { assert, mountWorker, test } from 'orca/testing'
import * as main from '../src/worker/main.ts'
import { trustKey } from '../src/worker/trust.ts'
import { fixture, hostFor } from './support.ts'

function oxfmtRepo(): string {
  const root = fixture('mood-save-', {
    '.oxfmtrc.json': '{}',
    'node_modules/.bin/oxfmt': '#!/bin/sh\ntr a-z A-Z\n',
    'a.ts': '',
    'b.css': '',
    'pnpm-lock.yaml': '',
    'c.py': ''
  })
  chmodSync(join(root, 'node_modules/.bin/oxfmt'), 0o755)
  return root
}

const save = (worker: Awaited<ReturnType<typeof mountWorker>>, path: string) =>
  worker.hooks.fire('editor.save.before', { workspaceId: 'w1', path, text: 'text\n' })

test('the first save that waits for trust notifies once per repo, and each one is logged', async () => {
  const root = oxfmtRepo()
  const host = hostFor(root)
  const worker = await mountWorker(main, { host })
  try {
    await save(worker, 'pnpm-lock.yaml')
    await save(worker, 'c.py')
    assert.equal(host.callsOf('notifications.show').length, 0, 'no project formatter was skipped')

    const saved = await save(worker, 'a.ts')
    assert.equal(saved.kind === 'continue' ? saved.event.text : '', 'text\n', 'the repo ran nothing')
    await save(worker, 'b.css')
    const shown = host.callsOf('notifications.show') as { title: string; body: string }[]
    assert.equal(shown.length, 1)
    assert.equal(shown[0].title, 'a.ts was saved without oxfmt')
    assert.match(shown[0].body, /Mood Editor and choose Allow/)
    assert.equal(worker.logs.filter((line) => line.includes('saved without oxfmt')).length, 2)
  } finally {
    await worker.deactivate()
  }
})

test('a denied repo is logged but not notified about; an allowed one formats', async () => {
  const root = oxfmtRepo()
  for (const answer of ['deny', 'allow']) {
    const host = hostFor(root, { trust: { [trustKey(root)]: answer } })
    const worker = await mountWorker(main, { host })
    try {
      const saved = await save(worker, 'b.css')
      const text = saved.kind === 'continue' ? saved.event.text : ''
      assert.equal(text, answer === 'allow' ? 'TEXT\n' : 'text\n')
      assert.equal(host.callsOf('notifications.show').length, 0)
      assert.equal(worker.logs.some((line) => line.includes('saved without oxfmt')), answer === 'deny')
    } finally {
      await worker.deactivate()
    }
  }
})
