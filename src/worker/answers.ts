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

// `-` belongs to names in CSS, HTML and YAML and to Tailwind classes (`bg-red-500`).
export function typedPrefix(text: string, position: Position): string {
  const offset = offsetAt(text, position)
  return /[\p{L}\p{N}_$-]*$/u.exec(text.slice(Math.max(0, offset - 200), offset))?.[0] ?? ''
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

type LspItem = { label: string; data?: unknown; textEdit?: unknown; textEditText?: string; insertText?: string; [key: string]: unknown }

type LspList = { isIncomplete?: boolean; items: LspItem[]; itemDefaults?: Record<string, unknown> }

const MOOD_SERVER = 'moodServer'

// An extra server's items carry its id, so completionItem/resolve goes back to the server that made them.
export function tagCompletion(item: unknown, server: string): unknown {
  if (!item || typeof item !== 'object') {
    return item
  }
  return { ...(item as LspItem), data: { [MOOD_SERVER]: server, data: (item as LspItem).data ?? null } }
}

export function untagCompletion(item: unknown): { server: string; item: LspItem } | null {
  if (!item || typeof item !== 'object') {
    return null
  }
  const { data, ...rest } = item as LspItem
  const tag = data as Record<string, unknown> | null | undefined
  if (!tag || typeof tag !== 'object' || typeof tag[MOOD_SERVER] !== 'string') {
    return null
  }
  return { server: tag[MOOD_SERVER] as string, item: (tag.data === null ? rest : { ...rest, data: tag.data }) as LspItem }
}

function asList(result: unknown): LspList {
  if (!result) {
    return { isIncomplete: false, items: [] }
  }
  return Array.isArray(result) ? { isIncomplete: false, items: result as LspItem[] } : (result as LspList)
}

// Each list's itemDefaults (LSP 3.17) apply to its own items only, so they move onto the items
// before two lists become one.
function withDefaults(list: LspList): LspItem[] {
  const defaults = list.itemDefaults
  if (!defaults) {
    return list.items
  }
  return list.items.map((item) => {
    const next: LspItem = { ...item }
    const editRange = defaults.editRange as { insert?: unknown; replace?: unknown } | undefined
    if (editRange && next.textEdit === undefined) {
      const newText = next.textEditText ?? next.insertText ?? next.label
      next.textEdit = 'insert' in editRange ? { newText, insert: editRange.insert, replace: editRange.replace } : { newText, range: editRange }
    }
    for (const key of ['commitCharacters', 'insertTextFormat', 'insertTextMode', 'data']) {
      if (defaults[key] !== undefined && next[key] === undefined) {
        next[key] = defaults[key]
      }
    }
    return next
  })
}

export function mergeCompletions(main: unknown, extras: { server: string; result: unknown }[]): unknown {
  const answered = extras.filter((extra) => asList(extra.result).items.length > 0)
  if (answered.length === 0) {
    return main
  }
  const lists = [asList(main), ...answered.map((extra) => asList(extra.result))]
  return {
    isIncomplete: lists.some((list) => list.isIncomplete === true),
    items: [
      ...withDefaults(lists[0]),
      ...answered.flatMap((extra) => withDefaults(asList(extra.result)).map((item) => tagCompletion(item, extra.server) as LspItem))
    ]
  }
}

type LspHover = { contents: unknown; range?: unknown }

function hoverMarkdown(contents: unknown): string {
  if (Array.isArray(contents)) {
    return contents.map(hoverMarkdown).filter(Boolean).join('\n\n')
  }
  if (typeof contents === 'string') {
    return contents
  }
  if (contents && typeof contents === 'object') {
    const value = (contents as { value?: unknown }).value
    const language = (contents as { language?: unknown }).language
    if (typeof value === 'string') {
      return typeof language === 'string' ? `\`\`\`${language}\n${value}\n\`\`\`` : value
    }
  }
  return ''
}

export function mergeHovers(results: unknown[]): unknown {
  const hovers = results.filter((result): result is LspHover => !!result && hoverMarkdown((result as LspHover).contents) !== '')
  if (hovers.length <= 1) {
    return hovers[0] ?? null
  }
  return {
    contents: { kind: 'markdown', value: hovers.map((hover) => hoverMarkdown(hover.contents)).join('\n\n---\n\n') },
    ...(hovers[0].range ? { range: hovers[0].range } : {})
  }
}
