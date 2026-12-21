import { assert, test } from 'orca/testing'
import { MessageReader, encodeMessage } from '../src/worker/lsp/framing.ts'

function reader() {
  const messages: unknown[] = []
  const errors: string[] = []
  const r = new MessageReader(
    (message) => messages.push(message),
    (error) => errors.push(error.message)
  )
  return { r, messages, errors }
}

test('encode counts bytes, not characters', () => {
  const frame = encodeMessage({ text: 'é' }).toString('utf8')
  assert.ok(frame.startsWith('Content-Length: 13\r\n\r\n'))
})

test('a frame split anywhere waits for the rest', () => {
  const { r, messages } = reader()
  const frame = encodeMessage({ id: 1, result: 'ünïcode' })
  for (let i = 0; i < frame.length; i++) {
    r.push(frame.subarray(i, i + 1))
  }
  assert.deepEqual(messages, [{ id: 1, result: 'ünïcode' }])
})

test('several frames in one read come out in order', () => {
  const { r, messages } = reader()
  r.push(Buffer.concat([encodeMessage({ a: 1 }), encodeMessage({ b: 2 }), encodeMessage({ c: 3 })]))
  assert.deepEqual(messages, [{ a: 1 }, { b: 2 }, { c: 3 }])
})

test('header names ignore case and other headers are skipped', () => {
  const { r, messages } = reader()
  r.push(Buffer.from('Content-Type: application/vscode-jsonrpc\r\ncontent-length: 2\r\n\r\n{}'))
  assert.deepEqual(messages, [{}])
})

test('a header without a length is an error and reading goes on', () => {
  const { r, messages, errors } = reader()
  r.push(Buffer.from('X-Thing: 1\r\n\r\n'))
  r.push(encodeMessage({ ok: true }))
  assert.equal(errors.length, 1)
  assert.deepEqual(messages, [{ ok: true }])
})

test('endless bytes without a header end are dropped', () => {
  const { r, messages, errors } = reader()
  r.push(Buffer.alloc(9000, 'x'))
  r.push(encodeMessage({}))
  assert.equal(errors.length, 1)
  assert.deepEqual(messages, [{}])
})
