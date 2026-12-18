import { constants } from 'node:fs'
import { type FileHandle, open } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { NavigateResult, Range } from '../protocol.ts'
import { parseJarUri } from './jar.ts'
import { canonicalPath } from './workspaces.ts'

const PEEK_LINES_BEFORE = 200
const PEEK_LINES_AFTER = 800
export const PEEK_MAX_BYTES = 256 * 1024
// How far into a file a peek looks for its first line; a definition deeper than this is not shown.
export const PEEK_SCAN_MAX_BYTES = 32 * 1024 * 1024
const SCAN_CHUNK = 64 * 1024

// Targets a tab's own definition and reference answers named, per file id. A peek outside every
// workspace reads only these, so a frame can't ask the worker for an arbitrary file.
export class NavigationTargets {
  private readonly byFile = new Map<string, Set<string>>()

  constructor(private readonly maxPerFile = 4000) {}

  async record(fileId: string, answer: unknown): Promise<void> {
    const uris = targetUris(answer)
    if (uris.length === 0) {
      return
    }
    const keys = (await Promise.all(uris.map((uri) => targetKey(uri)))).filter((key): key is string => key !== null)
    const set = this.byFile.get(fileId) ?? new Set<string>()
    for (const key of keys) {
      set.delete(key)
      set.add(key)
    }
    for (const oldest of set) {
      if (set.size <= this.maxPerFile) {
        break
      }
      set.delete(oldest)
    }
    this.byFile.set(fileId, set)
  }

  async allows(fileId: string, uri: string): Promise<boolean> {
    const key = await targetKey(uri)
    return key !== null && (this.byFile.get(fileId)?.has(key) ?? false)
  }

  forget(fileId: string): void {
    this.byFile.delete(fileId)
  }

  prune(known: (fileId: string) => boolean): void {
    for (const fileId of this.byFile.keys()) {
      if (!known(fileId)) {
        this.byFile.delete(fileId)
      }
    }
  }
}

// Location, Location[], LocationLink[] (definition) and Location[] (references).
function targetUris(answer: unknown): string[] {
  const entries = Array.isArray(answer) ? answer : answer ? [answer] : []
  return entries.flatMap((entry) => {
    if (typeof entry !== 'object' || entry === null) {
      return []
    }
    const { uri, targetUri } = entry as { uri?: unknown; targetUri?: unknown }
    return [uri, targetUri].filter((value): value is string => typeof value === 'string')
  })
}

// The same file however the server or the frame spells its URI: resolved, through symlinks.
export async function targetKey(uri: string): Promise<string | null> {
  const jar = parseJarUri(uri)
  if (jar) {
    return `jar:${await canonicalPath(jar.jar)}!/${jar.entry}`
  }
  if (!uri.startsWith('file:')) {
    return null
  }
  try {
    return await canonicalPath(fileURLToPath(uri))
  } catch {
    return null
  }
}

// O_NONBLOCK so a FIFO can't hang the open; only a regular file is read.
export async function openRegularFile(file: string): Promise<FileHandle> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK)
  if (!(await handle.stat()).isFile()) {
    await handle.close()
    throw new Error(`${file} is not a regular file`)
  }
  return handle
}

// Reads only the lines around the target, never the whole file.
export async function peekFile(file: string, range: Range): Promise<NavigateResult> {
  const firstLine = Math.max(0, range.start.line - PEEK_LINES_BEFORE)
  const wanted = range.start.line + PEEK_LINES_AFTER - firstLine
  const handle = await openRegularFile(file)
  try {
    const offset = await offsetOfLine(handle, firstLine)
    if (offset === null) {
      return { opened: 'peek', path: file, text: '', firstLine, range, truncated: true }
    }
    const buffer = Buffer.alloc(PEEK_MAX_BYTES + 1)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset)
    const capped = bytesRead > PEEK_MAX_BYTES
    const lines = buffer.toString('utf8', 0, Math.min(bytesRead, PEEK_MAX_BYTES)).split('\n')
    if (capped) {
      lines.pop()
    }
    const kept = lines.slice(0, wanted)
    return {
      opened: 'peek',
      path: file,
      text: kept.join('\n'),
      firstLine,
      range,
      truncated: firstLine > 0 || capped || lines.length > wanted
    }
  } finally {
    await handle.close()
  }
}

async function offsetOfLine(handle: FileHandle, line: number): Promise<number | null> {
  if (line === 0) {
    return 0
  }
  const chunk = Buffer.alloc(SCAN_CHUNK)
  let seen = 0
  for (let position = 0; position < PEEK_SCAN_MAX_BYTES; ) {
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, position)
    if (bytesRead === 0) {
      return null
    }
    for (let at = chunk.indexOf(0x0a); at >= 0 && at < bytesRead; at = chunk.indexOf(0x0a, at + 1)) {
      if (++seen === line) {
        return position + at + 1
      }
    }
    position += bytesRead
  }
  return null
}

// A slice of text already in memory, such as a jar entry, numbered from `firstLine`.
export function peekText(path: string, text: string, range: Range): NavigateResult {
  const lines = text.split('\n')
  const firstLine = Math.max(0, range.start.line - PEEK_LINES_BEFORE)
  const lastLine = Math.min(lines.length, range.start.line + PEEK_LINES_AFTER)
  const kept: string[] = []
  let bytes = 0
  for (let line = firstLine; line < lastLine; line++) {
    bytes += Buffer.byteLength(lines[line]) + 1
    if (bytes > PEEK_MAX_BYTES) {
      break
    }
    kept.push(lines[line])
  }
  return {
    opened: 'peek',
    path,
    text: kept.join('\n'),
    firstLine,
    range,
    truncated: firstLine > 0 || firstLine + kept.length < lines.length
  }
}
