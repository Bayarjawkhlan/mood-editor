import type { Position } from '../protocol.ts'
import { offsetAt } from './text.ts'

// A request's answer may be at most 1 MiB of JSON; keep a margin for the envelope.
export const MAX_ANSWER_BYTES = 1024 * 1024 - 16 * 1024

// tsserver lists every global in scope; past this many the frame could not show them usefully.
export const MAX_COMPLETIONS = 1000

type CompletionItem = { label: string; filterText?: string; sortText?: string }

type CompletionList = { isIncomplete?: boolean; items: CompletionItem[]; truncated?: number }

export function byteSize(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? 'null')
}

export function typedPrefix(text: string, position: Position): string {
  const offset = offsetAt(text, position)
  return /[\p{L}\p{N}_$]*$/u.exec(text.slice(Math.max(0, offset - 200), offset))?.[0] ?? ''
}

// Items that start with what was typed go first. A cut list is marked incomplete, so the editor
// asks again as the person types, and `truncated` says how many items the server had.
export function capCompletions(result: unknown, typed: string, maxItems = MAX_COMPLETIONS, maxBytes = MAX_ANSWER_BYTES): unknown {
  if (!result) {
    return result
  }
  const list: CompletionList = Array.isArray(result)
    ? { isIncomplete: false, items: result as CompletionItem[] }
    : (result as CompletionList)
  const total = list.items.length
  let limit = Math.min(maxItems, total)
  if (limit === total && byteSize(result) <= maxBytes) {
    return result
  }
  const needle = typed.toLowerCase()
  const rank = (item: CompletionItem) => (startsWith(item, needle) ? 0 : 1)
  const ranked = needle ? [...list.items].sort((a, b) => rank(a) - rank(b)) : list.items
  for (;;) {
    const capped = { ...list, isIncomplete: true, items: ranked.slice(0, limit), truncated: total }
    if (byteSize(capped) <= maxBytes || limit <= 1) {
      return capped
    }
    limit = Math.floor(limit / 2)
  }
}

function startsWith(item: CompletionItem, needle: string): boolean {
  return (item.filterText ?? item.label).toLowerCase().startsWith(needle)
}

export function assertFits(value: unknown): void {
  if (byteSize(value) > MAX_ANSWER_BYTES) {
    throw Object.assign(new Error('the language server answered with more than 1 MiB'), { code: 'too_large' })
  }
}
