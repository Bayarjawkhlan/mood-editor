import { type Hunk, diffLines, splitLines } from './diff.ts'

type Side = 'outside' | 'mine'

type Change = Hunk & { side: Side }

// Line-based 3-way merge for a file written on disk while the tab has unsaved typing. Changes on
// different lines all land; where both sides changed the same lines differently, the typing wins,
// since that is what the person sees and will save.
export function merge3(base: string, outside: string, mine: string): string {
  if (outside === mine || base === outside) {
    return mine
  }
  if (base === mine) {
    return outside
  }
  const baseLines = splitLines(base)
  const sides: Record<Side, string[]> = { outside: splitLines(outside), mine: splitLines(mine) }
  const changes: Change[] = [
    ...diffLines(baseLines, sides.outside).map((hunk) => ({ ...hunk, side: 'outside' as const })),
    ...diffLines(baseLines, sides.mine).map((hunk) => ({ ...hunk, side: 'mine' as const }))
  ].sort((a, b) => a.aStart - b.aStart || a.aEnd - b.aEnd)

  const result: string[] = []
  let at = 0
  let i = 0
  while (i < changes.length) {
    const group = [changes[i]]
    let start = changes[i].aStart
    let end = changes[i].aEnd
    i++
    while (i < changes.length && overlaps(start, end, changes[i])) {
      group.push(changes[i])
      start = Math.min(start, changes[i].aStart)
      end = Math.max(end, changes[i].aEnd)
      i++
    }
    result.push(...baseLines.slice(at, start))
    const mineText = sideText(baseLines, sides.mine, group, 'mine', start, end)
    const outsideText = sideText(baseLines, sides.outside, group, 'outside', start, end)
    result.push(...(group.some((change) => change.side === 'mine') ? mineText : outsideText))
    at = end
  }
  result.push(...baseLines.slice(at))
  return result.join('')
}

// Two insertions at one line, or a change that starts or sits inside another, touch the same
// lines; a change that only ends where the other begins does not.
function overlaps(start: number, end: number, change: Hunk): boolean {
  if (change.aStart === start) {
    return true
  }
  return change.aStart < end
}

function sideText(base: string[], lines: string[], group: Change[], side: Side, start: number, end: number): string[] {
  const out: string[] = []
  let at = start
  for (const change of group) {
    if (change.side !== side) {
      continue
    }
    out.push(...base.slice(at, change.aStart), ...lines.slice(change.bStart, change.bEnd))
    at = change.aEnd
  }
  out.push(...base.slice(at, end))
  return out
}
