import { assert, test } from 'orca/testing'
import { applyChanges, offsetAt } from '../src/worker/text.ts'

test('offsets count characters within a line', () => {
  assert.equal(offsetAt('ab\ncd\nef', { line: 1, character: 1 }), 4)
  assert.equal(offsetAt('ab\ncd', { line: 5, character: 0 }), 5)
  assert.equal(offsetAt('ab\ncd', { line: 0, character: 99 }), 2)
})

test('CRLF files keep their line ends', () => {
  const text = 'one\r\ntwo\r\n'
  const next = applyChanges(text, [{ range: { start: { line: 1, character: 0 }, end: { line: 1, character: 3 } }, text: 'TWO' }])
  assert.equal(next, 'one\r\nTWO\r\n')
})

test('changes sent from the end backwards all land on the original positions', () => {
  const text = 'const a = 1\nconst b = 2\n'
  const next = applyChanges(text, [
    { range: { start: { line: 1, character: 6 }, end: { line: 1, character: 7 } }, text: 'beta' },
    { range: { start: { line: 0, character: 6 }, end: { line: 0, character: 7 } }, text: 'alpha' }
  ])
  assert.equal(next, 'const alpha = 1\nconst beta = 2\n')
})
