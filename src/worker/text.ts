import type { Position, TextChange } from '../protocol.ts'

export function offsetAt(text: string, position: Position): number {
  let line = 0
  let start = 0
  while (line < position.line) {
    const next = text.indexOf('\n', start)
    if (next < 0) {
      return text.length
    }
    start = next + 1
    line++
  }
  const end = text.indexOf('\n', start)
  const lineEnd = end < 0 ? text.length : end
  return Math.min(start + position.character, lineEnd)
}

// Changes apply in order, each against the text the previous one left, as LSP's
// didChange contentChanges do.
export function applyChanges(text: string, changes: TextChange[]): string {
  let result = text
  for (const change of changes) {
    const from = offsetAt(result, change.range.start)
    const to = offsetAt(result, change.range.end)
    result = result.slice(0, from) + change.text + result.slice(to)
  }
  return result
}
