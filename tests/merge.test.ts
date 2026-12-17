import { assert, test } from 'orca/testing'
import { applyEdits, diffLines, splitLines, textEdits } from '../src/diff.ts'
import { merge3 } from '../src/merge.ts'

const lines = (...items: string[]) => items.map((item) => `${item}\n`).join('')

test('lines keep their breaks and join back to the text', () => {
  assert.deepEqual(splitLines('a\r\nb\nc'), ['a\r\n', 'b\n', 'c'])
  assert.deepEqual(splitLines(''), [])
  assert.deepEqual(splitLines('a\n'), ['a\n'])
})

test('a line diff finds the changed lines only', () => {
  const hunks = diffLines(['a', 'b', 'c', 'd'], ['a', 'B', 'c', 'd', 'e'])
  assert.deepEqual(hunks, [
    { aStart: 1, aEnd: 2, bStart: 1, bEnd: 2 },
    { aStart: 4, aEnd: 4, bStart: 4, bEnd: 5 }
  ])
})

test('text edits are trimmed to the characters that changed and reproduce the result', () => {
  const before = 'const a = {b:1}\nconst c=2\nexport {}\n'
  const after = 'const a = { b: 1 }\nconst c = 2\nexport {}\n'
  const edits = textEdits(before, after)
  assert.equal(applyEdits(before, edits), after)
  assert.deepEqual(edits[1], { range: { start: { line: 1, character: 7 }, end: { line: 1, character: 8 } }, newText: ' = ' })
})

test('edits at the end of a file without a final newline apply cleanly', () => {
  const before = 'let x=1'
  const after = 'let x = 1;\n'
  assert.equal(applyEdits(before, textEdits(before, after)), after)
})

test('a write on disk and unsaved typing on other lines both survive', () => {
  const base = lines('import a from "a"', '', 'function f() {', '  return 1', '}', '', 'export {}')
  const outside = lines('import a from "a"', 'import b from "b"', '', 'function f() {', '  return 1', '}', '', 'export {}')
  const mine = lines('import a from "a"', '', 'function f() {', '  return 2', '}', '', 'export { f }')
  assert.equal(
    merge3(base, outside, mine),
    lines('import a from "a"', 'import b from "b"', '', 'function f() {', '  return 2', '}', '', 'export { f }')
  )
})

test('when both sides change the same line, the typing wins', () => {
  const base = lines('a', 'b', 'c')
  const outside = lines('a', 'B from agent', 'c', 'd')
  const mine = lines('a', 'b typed', 'c')
  assert.equal(merge3(base, outside, mine), lines('a', 'b typed', 'c', 'd'))
})

test('insertions at the same place keep the typing; identical changes merge once', () => {
  const base = lines('a', 'c')
  assert.equal(merge3(base, lines('a', 'x', 'c'), lines('a', 'y', 'c')), lines('a', 'y', 'c'))
  assert.equal(merge3(base, lines('a', 'b', 'c'), lines('a', 'b', 'c')), lines('a', 'b', 'c'))
})

test('a change ending where the other begins is not a conflict', () => {
  const base = lines('1', '2', '3', '4')
  assert.equal(merge3(base, lines('1', 'two', '3', '4'), lines('1', '2', 'three', '4')), lines('1', 'two', 'three', '4'))
})

test('when only one side changed, that side is the result', () => {
  const base = lines('a')
  assert.equal(merge3(base, base, lines('b')), lines('b'))
  assert.equal(merge3(base, lines('c'), base), lines('c'))
})

test('CRLF files merge without touching their line breaks', () => {
  const base = 'a\r\nb\r\nc\r\n'
  assert.equal(merge3(base, 'a\r\nb\r\nc\r\nd\r\n', 'A\r\nb\r\nc\r\n'), 'A\r\nb\r\nc\r\nd\r\n')
})

test('very different texts still diff into edits that reproduce the result', () => {
  const before = Array.from({ length: 3000 }, (_, i) => `line ${i}`).join('\n')
  const after = Array.from({ length: 3000 }, (_, i) => `other ${i}`).join('\n')
  assert.equal(applyEdits(before, textEdits(before, after)), after)
})
