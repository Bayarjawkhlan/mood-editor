// The frame's side of document sync, against an in-memory worker: what reaches the worker, and
// how often, when edits race an upload, arrive from another tab, or are too large for a request.
import { Text } from '@codemirror/state'
import { assert, test } from 'orca/testing'
import { Bridge } from '../src/editor/bridge.ts'
import { fitsOneRequest, lineBreakOf, toChanges, uploadSlices } from '../src/editor/text-sync.ts'
import { contentHash } from '../src/hash.ts'
import type { TextChange } from '../src/protocol.ts'
import { applyChanges } from '../src/worker/text.ts'
import { sleep } from './support.ts'

type Sent = { name: string; input: Record<string, unknown>; bytes: number }

// One document shared by every tab, as the registry keeps it.
class FakeWorker {
  text: string
  sent: Sent[] = []
  resyncNext = false
  stopped = new Set<string>()
  private nextFile = 1
  private uploads = new Map<string, string[]>()

  constructor(
    private disk: string,
    private delayMs = 30
  ) {
    this.text = disk
  }

  async handle(name: string, input: Record<string, unknown>): Promise<unknown> {
    this.sent.push({ name, input, bytes: Buffer.byteLength(JSON.stringify(input)) })
    await sleep(this.delayMs)
    switch (name) {
      case 'open': {
        const fileId = `f${this.nextFile++}`
        return { mode: 'language', fileId, path: '/w/a.ts', root: '/w', server: 'fake', languageId: 'typescript', readOnly: false, trust: 'allow', trustKey: 'k', synced: input.hash === contentHash(Buffer.from(this.disk)) }
      }
      case 'change': {
        const next = applyChanges(this.text, input.changes as TextChange[])
        if (this.resyncNext || next.length !== input.length) {
          this.resyncNext = false
          return { resync: true }
        }
        this.text = next
        return { ok: true }
      }
      case 'sync':
        return this.text.length === input.length && contentHash(Buffer.from(this.text)) === input.hash ? { ok: true } : { resync: true }
      case 'upload': {
        const fileId = input.fileId as string
        const parts = input.part === 0 ? new Array<string>(input.parts as number) : (this.uploads.get(fileId) ?? [])
        parts[input.part as number] = input.text as string
        this.uploads.set(fileId, parts)
        if (parts.filter((part) => part !== undefined).length === input.parts) {
          this.text = parts.join('')
          this.uploads.delete(fileId)
        }
        return { ok: true }
      }
      case 'ping': {
        const ids = input.fileIds as string[]
        return { ok: true, unknown: [], stopped: ids.filter((id) => this.stopped.has(id)) }
      }
      default:
        return { ok: true }
    }
  }

  from(fileId: string): string[] {
    return this.sent.filter((entry) => entry.input.fileId === fileId).map((entry) => entry.name)
  }
}

// A tab: its text, its bridge, and edits made the way CodeMirror reports them.
class Tab {
  text: string
  fileId: string | null = null
  parked = 0
  readonly bridge: Bridge

  constructor(text: string, pingMs = 60_000) {
    this.text = text
    this.bridge = new Bridge(
      () => this.text,
      {
        opened: (result) => (this.fileId = result.mode === 'language' ? result.fileId : null),
        diagnostics: () => {},
        status: () => {},
        reveal: () => {},
        trusted: () => {},
        parked: () => this.parked++
      },
      pingMs
    )
  }

  edit(from: number, to: number, insert: string, outside = false): TextChange {
    const change = { range: { start: positionOf(this.text, from), end: positionOf(this.text, to) }, text: insert }
    this.text = this.text.slice(0, from) + insert + this.text.slice(to)
    this.bridge.queue([change], this.text.length, outside)
    return change
  }
}

function positionOf(text: string, offset: number) {
  const before = text.slice(0, offset).split('\n')
  return { line: before.length - 1, character: before[before.length - 1].length }
}

function install(worker: FakeWorker): void {
  ;(globalThis as unknown as { orca: unknown }).orca = {
    plugin: { on: () => {}, request: (name: string, input: Record<string, unknown>) => worker.handle(name, input) }
  }
}

const settle = () => sleep(700)

test('edits made while an upload is asked for go up in it, and are not applied again', async () => {
  const worker = new FakeWorker('abcdef\n', 100)
  install(worker)
  const tab = new Tab(worker.text)
  try {
    await tab.bridge.connect()
    worker.resyncNext = true
    tab.edit(0, 0, 'X')
    // The change goes out after 120 ms and the worker answers 100 ms later.
    await sleep(170)
    assert.equal(worker.sent.at(-1)?.name, 'change')
    // The change is with the worker, which will ask for a resync; meanwhile the length-neutral pair:
    tab.edit(0, 1, '')
    tab.edit(tab.text.length, tab.text.length, 'Q')
    await settle()
    assert.equal(worker.text, tab.text)
    assert.equal(worker.sent.filter((entry) => entry.name === 'upload').length, 1)
  } finally {
    tab.bridge.dispose()
  }
})

test("another tab's edits cost one hash check here, not deltas or an upload", async () => {
  const worker = new FakeWorker('const a = 1\n')
  install(worker)
  const a = new Tab(worker.text)
  const b = new Tab(worker.text)
  try {
    await a.bridge.connect()
    await b.bridge.connect()
    for (const key of ['x', 'y', 'z']) {
      const at = a.text.length - 1
      a.edit(at, at, key)
      // Orca hands the same edit to the other tab of the file.
      b.edit(at, at, key, true)
      await sleep(40)
    }
    await settle()
    assert.equal(worker.text, 'const a = 1xyz\n')
    assert.equal(b.text, worker.text)
    assert.deepEqual(worker.from(b.fileId as string), ['sync'])
    assert.ok(!worker.from(a.fileId as string).includes('upload'))
  } finally {
    a.bridge.dispose()
    b.bridge.dispose()
  }
})

test('an edit from outside with local edits still queued keeps both, in order', async () => {
  const worker = new FakeWorker('one\ntwo\n')
  install(worker)
  const tab = new Tab(worker.text)
  try {
    await tab.bridge.connect()
    tab.edit(0, 0, '1')
    // The file changed on disk before the typing went out.
    tab.edit(tab.text.length, tab.text.length, 'three\n', true)
    await settle()
    assert.equal(worker.text, '1one\ntwo\nthree\n')
    assert.deepEqual(
      worker.from(tab.fileId as string).filter((name) => name !== 'ping'),
      ['change', 'sync', 'upload']
    )
  } finally {
    tab.bridge.dispose()
  }
})

test('a paste too large for one request goes up as an upload, every request within 64 KiB', async () => {
  const worker = new FakeWorker('start\n')
  install(worker)
  const tab = new Tab(worker.text)
  try {
    await tab.bridge.connect()
    const paste = `${'é😀\u0001'.repeat(15_000)}\n`
    tab.edit(6, 6, paste)
    await settle()
    assert.equal(worker.text, tab.text)
    assert.ok(!worker.from(tab.fileId as string).includes('change'))
    assert.ok(worker.sent.every((entry) => entry.bytes <= 64 * 1024), `largest: ${Math.max(...worker.sent.map((entry) => entry.bytes))}`)
  } finally {
    tab.bridge.dispose()
  }
})

test('a tab the server cap stopped waits; typing starts it again, and closing says so', async () => {
  const worker = new FakeWorker('let a = 1\n')
  install(worker)
  const tab = new Tab(worker.text, 100)
  try {
    await tab.bridge.connect()
    const first = tab.fileId as string
    worker.stopped.add(first)
    await sleep(350)
    assert.equal(tab.parked, 1)
    assert.equal(worker.sent.filter((entry) => entry.name === 'open').length, 1, 'no reopen on its own')

    tab.edit(0, 0, '// ')
    await settle()
    assert.equal(worker.sent.filter((entry) => entry.name === 'open').length, 2)
    assert.notEqual(tab.fileId, first)
    assert.equal(worker.text, tab.text)

    const second = tab.fileId as string
    tab.bridge.dispose()
    await sleep(60)
    assert.deepEqual(worker.sent.at(-1), { name: 'close', input: { fileId: second }, bytes: Buffer.byteLength(JSON.stringify({ fileId: second })) })
  } finally {
    tab.bridge.dispose()
  }
})

test('upload slices never split a surrogate pair', () => {
  const text = `${'a'.repeat(7999)}😀${'b'.repeat(10)}😀`
  const slices = uploadSlices(text, 8000)
  assert.equal(slices.join(''), text)
  for (const slice of slices) {
    assert.ok(slice.length <= 8000)
    assert.ok(!/[\uD800-\uDBFF]$/.test(slice) && !/^[\uDC00-\uDFFF]/.test(slice), JSON.stringify(slice.slice(-2)))
  }
  assert.deepEqual(uploadSlices(''), [''])
  assert.ok(fitsOneRequest([{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, text: 'x'.repeat(8000) }]))
  assert.ok(!fitsOneRequest([{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, text: '\u0001'.repeat(12_000) }]))
})

test('the line ending most lines use wins, and formatter edits use it', () => {
  assert.equal(lineBreakOf('a\nb\nc\r\nd\n'), '\n')
  assert.equal(lineBreakOf('a\r\nb\r\nc\nd'), '\r\n')
  assert.equal(lineBreakOf('one line'), '\n')

  // CodeMirror splits only on the separator it was given, so a bare \n would stay inside a line.
  const doc = Text.of(['a', 'b'])
  const edit = { range: { start: { line: 0, character: 0 }, end: { line: 1, character: 1 } }, newText: 'x\ny\r\nz' }
  assert.deepEqual(toChanges(doc, [edit], '\r\n'), [{ from: 0, to: 3, insert: 'x\r\ny\r\nz' }])
  assert.deepEqual(toChanges(doc, [edit], '\n'), [{ from: 0, to: 3, insert: 'x\ny\nz' }])
})
