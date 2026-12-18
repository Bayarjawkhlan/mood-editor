import type { Text } from '@codemirror/state'
import type { TextEdit } from '../diff.ts'
import type { TextChange } from '../protocol.ts'
import { toOffset } from './language/protocol.ts'

// Requests carry at most 64 KiB of JSON; 8k UTF-16 units stay under it even when every
// character escapes to \uXXXX.
export const UPLOAD_PART = 8000

// A change batch goes as JSON beside the file id; past this many bytes it goes up as an upload.
const MAX_CHANGE_BYTES = 56 * 1024

// The line ending most lines use, so one stray CRLF doesn't turn an LF file into a CRLF one.
export function lineBreakOf(text: string): '\n' | '\r\n' {
  let crlf = 0
  let lf = 0
  for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n', at + 1)) {
    if (at > 0 && text.charCodeAt(at - 1) === 13) {
      crlf++
    } else {
      lf++
    }
  }
  return crlf > lf ? '\r\n' : '\n'
}

// Server edits are all against the text the request saw; CodeMirror maps the cursor through them.
// The editor splits lines only on its own separator, so every break in the new text becomes it.
export function toChanges(doc: Text, edits: TextEdit[], lineBreak: string) {
  return edits
    .map((edit) => {
      const from = toOffset(doc, edit.range.start)
      const to = Math.max(from, toOffset(doc, edit.range.end))
      return { from, to, insert: edit.newText.replace(/\r?\n/g, lineBreak) }
    })
    .sort((a, b) => a.from - b.from)
}

// Slices of at most `size` units that never end between the halves of a surrogate pair.
export function uploadSlices(text: string, size = UPLOAD_PART): string[] {
  const slices: string[] = []
  let at = 0
  while (at < text.length) {
    let end = Math.min(text.length, at + size)
    const last = text.charCodeAt(end - 1)
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) {
      end--
    }
    slices.push(text.slice(at, end))
    at = end
  }
  return slices.length > 0 ? slices : ['']
}

export function fitsOneRequest(changes: TextChange[]): boolean {
  let units = 0
  for (const change of changes) {
    units += change.text.length + 64
  }
  // Typing is far below the limit; only a large batch is measured as the JSON it becomes.
  return units < 8192 || new TextEncoder().encode(JSON.stringify(changes)).length <= MAX_CHANGE_BYTES
}
