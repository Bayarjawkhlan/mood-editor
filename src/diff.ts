import type { Position, Range } from './protocol.ts'

// Line indexes, end exclusive: lines [aStart, aEnd) of `a` became lines [bStart, bEnd) of `b`.
export type Hunk = { aStart: number; aEnd: number; bStart: number; bEnd: number }

export type TextEdit = { range: Range; newText: string }

// Each line keeps its own line break, so joining the lines gives the text back exactly.
export function splitLines(text: string): string[] {
  const lines: string[] = []
  let start = 0
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', start)) {
    lines.push(text.slice(start, i + 1))
    start = i + 1
  }
  if (start < text.length) {
    lines.push(text.slice(start))
  }
  return lines
}

// Past this many differing lines the middle becomes one hunk; Myers' cost grows with the square.
const MAX_COST = 2000

export function diffLines(a: readonly string[], b: readonly string[]): Hunk[] {
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) {
    head++
  }
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) {
    tail++
  }
  const midA = a.slice(head, a.length - tail)
  const midB = b.slice(head, b.length - tail)
  if (midA.length === 0 && midB.length === 0) {
    return []
  }
  const matches = myers(midA, midB)
  if (!matches) {
    return [{ aStart: head, aEnd: a.length - tail, bStart: head, bEnd: b.length - tail }]
  }
  const hunks: Hunk[] = []
  let x = 0
  let y = 0
  for (const [mx, my] of [...matches, [midA.length, midB.length] as const]) {
    if (mx > x || my > y) {
      hunks.push({ aStart: head + x, aEnd: head + mx, bStart: head + y, bEnd: head + my })
    }
    x = mx + 1
    y = my + 1
  }
  return hunks
}

// Matched line pairs in order, or null when the inputs differ by more than MAX_COST lines.
function myers(a: readonly string[], b: readonly string[]): [number, number][] | null {
  const n = a.length
  const m = b.length
  const max = Math.min(n + m, MAX_COST)
  const offset = max + 1
  const v = new Int32Array(2 * max + 3)
  const trace: Int32Array[] = []
  let found = -1
  for (let d = 0; d <= max && found < 0; d++) {
    trace.push(v.slice(offset - d - 1, offset + d + 2))
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? v[offset + k + 1] : v[offset + k - 1] + 1
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) {
        x++
        y++
      }
      v[offset + k] = x
      if (x >= n && y >= m) {
        found = d
        break
      }
    }
  }
  if (found < 0) {
    return null
  }
  const matches: [number, number][] = []
  let x = n
  let y = m
  for (let d = found; d >= 0; d--) {
    const snapshot = trace[d]
    const at = (k: number) => snapshot[k + d + 1]
    const k = x - y
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1
    const prevX = at(prevK)
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) {
      x--
      y--
      matches.push([x, y])
    }
    x = prevX
    y = prevY
  }
  return matches.reverse()
}

// Small edits against `before`, each trimmed to the characters that differ, so a cursor or
// selection outside them stays where it was.
export function textEdits(before: string, after: string): TextEdit[] {
  if (before === after) {
    return []
  }
  const a = splitLines(before)
  const b = splitLines(after)
  const lineStarts = [0]
  for (const line of a) {
    lineStarts.push(lineStarts[lineStarts.length - 1] + line.length)
  }
  const edits: TextEdit[] = []
  for (const hunk of pairLines(diffLines(a, b))) {
    const from = lineStarts[hunk.aStart]
    const removed = a.slice(hunk.aStart, hunk.aEnd).join('')
    const inserted = b.slice(hunk.bStart, hunk.bEnd).join('')
    let head = 0
    while (head < removed.length && head < inserted.length && removed[head] === inserted[head]) {
      head++
    }
    let tail = 0
    while (
      tail < removed.length - head &&
      tail < inserted.length - head &&
      removed[removed.length - 1 - tail] === inserted[inserted.length - 1 - tail]
    ) {
      tail++
    }
    edits.push({
      range: { start: positionAt(a, lineStarts, from + head), end: positionAt(a, lineStarts, from + removed.length - tail) },
      newText: inserted.slice(head, inserted.length - tail)
    })
  }
  return edits
}

// A formatter mostly rewrites lines in place; one edit per line keeps the rest of the hunk intact.
function pairLines(hunks: Hunk[]): Hunk[] {
  return hunks.flatMap((hunk) =>
    hunk.aEnd - hunk.aStart === hunk.bEnd - hunk.bStart && hunk.aEnd - hunk.aStart > 1
      ? Array.from({ length: hunk.aEnd - hunk.aStart }, (_, i) => ({
          aStart: hunk.aStart + i,
          aEnd: hunk.aStart + i + 1,
          bStart: hunk.bStart + i,
          bEnd: hunk.bStart + i + 1
        }))
      : [hunk]
  )
}

function positionAt(lines: readonly string[], lineStarts: readonly number[], offset: number): Position {
  let low = 0
  let high = lines.length
  while (low < high) {
    const mid = (low + high + 1) >> 1
    if (lineStarts[mid] <= offset) {
      low = mid
    } else {
      high = mid - 1
    }
  }
  return { line: low, character: offset - lineStarts[low] }
}

// Edits as LSP sends them: every range against the original text, none overlapping.
export function applyEdits(text: string, edits: readonly TextEdit[]): string {
  const lineStarts = [0]
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) {
    lineStarts.push(i + 1)
  }
  const offset = (position: Position) => {
    if (position.line >= lineStarts.length) {
      return text.length
    }
    const start = lineStarts[position.line]
    const next = position.line + 1 < lineStarts.length ? lineStarts[position.line + 1] - 1 : text.length
    return Math.min(start + position.character, next)
  }
  const ordered = edits
    .map((edit) => ({ from: offset(edit.range.start), to: offset(edit.range.end), text: edit.newText }))
    .sort((x, y) => y.from - x.from || y.to - x.to)
  let result = text
  for (const edit of ordered) {
    result = result.slice(0, edit.from) + edit.text + result.slice(edit.to)
  }
  return result
}
