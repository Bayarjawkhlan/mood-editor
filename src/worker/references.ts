import { readFile, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Range, ReferenceItem, ReferencesResult } from '../protocol.ts'
import { MAX_ANSWER_BYTES, byteSize } from './answers.ts'

export const MAX_REFERENCES = 2000

const PREVIEW_CHARS = 160
const PREVIEW_BEFORE = 40

// Previews come from lines of the file, so a minified bundle or a data dump is not read for one.
const MAX_PREVIEW_FILE_BYTES = 4 * 1024 * 1024

type Location = { uri: string; range: Range }

// An open document's text is what the server answered about; any other file is read from disk.
export async function withPreviews(result: unknown, openText: (path: string) => string | null): Promise<ReferencesResult> {
  const locations = (Array.isArray(result) ? result : []).filter(
    (entry): entry is Location => typeof entry?.uri === 'string' && typeof entry?.range === 'object'
  )
  const kept = locations.slice(0, MAX_REFERENCES)
  const lines = new Map<string, Promise<string[] | null>>()
  const linesOf = (path: string) => {
    let entry = lines.get(path)
    if (!entry) {
      entry = readLines(path, openText)
      lines.set(path, entry)
    }
    return entry
  }
  const items: ReferenceItem[] = []
  for (const location of kept) {
    const path = pathOf(location.uri)
    const text = path ? ((await linesOf(path))?.[location.range.start.line] ?? '') : ''
    items.push({ uri: location.uri, path: path ?? location.uri, range: location.range, ...preview(text, location.range.start.character) })
  }
  items.sort((a, b) => a.path.localeCompare(b.path) || a.range.start.line - b.range.start.line || a.range.start.character - b.range.start.character)
  let answer: ReferencesResult = { items, total: locations.length, truncated: kept.length < locations.length }
  while (byteSize(answer) > MAX_ANSWER_BYTES && answer.items.length > 1) {
    answer = { ...answer, items: answer.items.slice(0, Math.floor(answer.items.length / 2)), truncated: true }
  }
  return answer
}

function pathOf(uri: string): string | null {
  if (!uri.startsWith('file:')) {
    return null
  }
  try {
    return fileURLToPath(uri)
  } catch {
    return null
  }
}

async function readLines(path: string, openText: (path: string) => string | null): Promise<string[] | null> {
  const open = openText(path)
  if (open !== null) {
    return open.split('\n')
  }
  try {
    if ((await stat(path)).size > MAX_PREVIEW_FILE_BYTES) {
      return null
    }
    return (await readFile(path, 'utf8')).split('\n')
  } catch {
    return null
  }
}

// Leading indentation is dropped; a long line keeps a window around the match.
export function preview(line: string, character: number): { preview: string; previewStart: number } {
  const text = line.replace(/\r$/, '')
  const indent = text.length - text.trimStart().length
  const start = Math.max(indent, Math.min(character - PREVIEW_BEFORE, text.length - PREVIEW_CHARS))
  const from = Math.max(0, Math.min(start, character))
  return { preview: text.slice(from, from + PREVIEW_CHARS).trimEnd(), previewStart: from }
}
