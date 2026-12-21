import type { LspMarkup, LspSignatureHelp, SignatureHint, SnippetStop } from './types.ts'

const NAME_TAIL = /[\p{L}_$][\p{L}\p{N}_$]*$/u

const WORD_TAIL = /[\p{L}\p{N}_$]*$/u

const WORD_ONLY = /^[\p{L}\p{N}_$]*$/u

const DIGIT = /\p{N}/u

export type CompletionTrigger = { kind: 'invoked' } | { kind: 'character'; character: string } | { kind: 'name' } | null

type TriggerInput = {
  explicit: boolean
  // The line's text up to the cursor.
  before: string
  triggerCharacters: ReadonlyArray<string>
  inCommentOrString: boolean
}

export const completionTrigger = ({
  explicit,
  before,
  triggerCharacters,
  inCommentOrString
}: TriggerInput): CompletionTrigger => {
  if (explicit) return { kind: 'invoked' }
  const last = before.at(-1)
  if (last !== undefined && triggerCharacters.includes(last)) return { kind: 'character', character: last }
  if (inCommentOrString) return null
  const name = NAME_TAIL.exec(before)?.[0]
  if (!name) return null
  const previous = before[before.length - name.length - 1]
  return previous !== undefined && DIGIT.test(previous) ? null : { kind: 'name' }
}

// How many characters of the name being typed sit before the cursor.
export const typedLength = (before: string) => WORD_TAIL.exec(before)?.[0].length ?? 0

export const isTypedWord = (text: string) => WORD_ONLY.test(text)

const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u

const UPPER = /\p{Lu}/u

const LOWER = /\p{Ll}/u

const isWordStart = (text: string, index: number) => {
  const previous = text[index - 1]
  const char = text[index] ?? ''
  if (previous === undefined || !LETTER_OR_DIGIT.test(previous)) return true
  return UPPER.test(char) && LOWER.test(previous)
}

const sameLetter = (a: string | undefined, b: string | undefined) =>
  a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase()

const prefixPositions = (length: number) => Array.from({ length }, (_, index) => index)

// 3: starts with the typed text as typed; 2: ignoring case; 1: every letter continues the last one or starts a word
// (`fI` in `findIndex`); 0: in order anywhere after a first letter that starts a word.
export const fuzzyMatch = (text: string, typed: string) => {
  if (typed === '') return { rank: 0, positions: [] }
  if (text.startsWith(typed)) return { rank: 3, positions: prefixPositions(typed.length) }
  if (text.length >= typed.length && [...typed].every((char, index) => sameLetter(text[index], char)))
    return { rank: 2, positions: prefixPositions(typed.length) }
  const positions: Array<number> = []
  let isClean = true
  let last = -1
  for (const char of typed) {
    let found = -1
    if (positions.length > 0 && sameLetter(text[last + 1], char)) {
      found = last + 1
    } else {
      for (let index = last + 1; index < text.length && found === -1; index++)
        if (sameLetter(text[index], char) && isWordStart(text, index)) found = index
      if (found === -1 && positions.length > 0) {
        for (let index = last + 1; index < text.length && found === -1; index++)
          if (sameLetter(text[index], char)) found = index
        isClean = false
      }
    }
    if (found === -1) return null
    positions.push(found)
    last = found
  }
  return { rank: isClean ? 1 : 0, positions }
}

// CodeMirror's `getMatch` wants [from, to, from, to, …].
export const matchRanges = (positions: ReadonlyArray<number>) => {
  const ranges: Array<number> = []
  for (const position of positions) {
    if (ranges.at(-1) === position) ranges[ranges.length - 1] = position + 1
    else ranges.push(position, position + 1)
  }
  return ranges
}

export type Rankable = { label: string; filterText: string; sortText: string }

export type Ranked<T> = { item: T; matched: Array<number> }

const collator = new Intl.Collator('en')

const compareCodePoints = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

// No letters typed: alphabetical. Then: match quality, items accepted recently in the project, the server's order.
export const orderCompletions = <T extends Rankable>(
  items: ReadonlyArray<T>,
  typed: string,
  recent: ReadonlyMap<string, number>
): Array<Ranked<T>> => {
  if (typed === '')
    return [...items].sort((a, b) => collator.compare(a.label, b.label)).map((item) => ({ item, matched: [] }))
  const matches = items.flatMap((item) => {
    const match = fuzzyMatch(item.filterText, typed)
    if (!match) return []
    const onLabel = item.filterText === item.label ? match : fuzzyMatch(item.label, typed)
    return [{ item, rank: match.rank, matched: matchRanges(onLabel?.positions ?? []) }]
  })
  const recency = (item: T) => recent.get(item.label) ?? Number.MAX_SAFE_INTEGER
  return matches
    .sort(
      (a, b) =>
        b.rank - a.rank ||
        recency(a.item) - recency(b.item) ||
        compareCodePoints(a.item.sortText, b.item.sortText) ||
        collator.compare(a.item.label, b.item.label)
    )
    .map(({ item, matched }) => ({ item, matched }))
}

const RECENT_LIMIT = 100

// Labels accepted per project, most recent first; kept in memory only.
export const createRecentCompletions = () => {
  const byProject = new Map<string, Array<string>>()
  return {
    record: (project: string, label: string) => {
      const labels = (byProject.get(project) ?? []).filter((item) => item !== label)
      byProject.set(project, [label, ...labels].slice(0, RECENT_LIMIT))
    },
    ranks: (project: string): ReadonlyMap<string, number> =>
      new Map((byProject.get(project) ?? []).map((label, index) => [label, index]))
  }
}

export const markupText = (markup: LspMarkup | undefined) => {
  if (markup === undefined) return ''
  if (typeof markup === 'string' || markup.kind === 'plaintext') {
    const text = typeof markup === 'string' ? markup : markup.value
    return text.replace(/[\\`*_[\]<>]/g, '\\$&')
  }
  return markup.value
}

const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*/

// LSP snippet syntax: `$1`, `${1:default}`, `${1|one,two|}`, `$0`, variables and `\$` `\}` `\\` escapes. Variables
// take their default; tab stops nested in a placeholder are dropped, keeping its text.
export const parseSnippet = (source: string) => {
  const stops: Array<SnippetStop> = []
  let index = 0
  let depth = 0

  const readNumber = () => {
    const match = /^\d+/.exec(source.slice(index))
    if (!match) return null
    index += match[0].length
    return Number(match[0])
  }

  const addStop = (seq: number, from: number, to: number) => {
    if (depth === 0) stops.push({ seq, from, to })
  }

  const readChoice = () => {
    const options: Array<string> = ['']
    while (index < source.length) {
      const char = source[index] ?? ''
      const next = source[index + 1] ?? ''
      if (char === '\\' && '$}\\,|'.includes(next) && next !== '') {
        options[options.length - 1] += next
        index += 2
      } else if (char === '|' && next === '}') {
        index += 2
        return options[0] ?? ''
      } else if (char === ',') {
        options.push('')
        index++
      } else {
        options[options.length - 1] += char
        index++
      }
    }
    return null
  }

  const skipTransform = () => {
    while (index < source.length && source[index] !== '}') index += source[index] === '\\' ? 2 : 1
    if (index >= source.length) return false
    index++
    return true
  }

  // Called after a `$`; null when what follows is not snippet syntax, so the `$` is text.
  const readDollar = (at: number): string | null => {
    const seq = readNumber()
    if (seq !== null) {
      addStop(seq, at, at)
      return ''
    }
    const name = VARIABLE_NAME.exec(source.slice(index))?.[0]
    if (name) {
      index += name.length
      return ''
    }
    if (source[index] !== '{') return null
    index++
    const braced = readNumber()
    const variable = braced === null ? VARIABLE_NAME.exec(source.slice(index))?.[0] : undefined
    if (braced === null && !variable) return null
    if (variable) index += variable.length
    const separator = source[index]
    if (separator === '}') {
      index++
      if (braced !== null) addStop(braced, at, at)
      return ''
    }
    if (separator === ':') {
      index++
      depth++
      const inner = readText(at, true)
      depth--
      if (source[index] !== '}') return null
      index++
      if (braced !== null) addStop(braced, at, at + inner.length)
      return inner
    }
    if (separator === '|' && braced !== null) {
      index++
      const first = readChoice()
      if (first === null) return null
      addStop(braced, at, at + first.length)
      return first
    }
    if (separator === '/' && variable) return skipTransform() ? '' : null
    return null
  }

  const readText = (offset: number, isNested: boolean) => {
    let text = ''
    while (index < source.length) {
      const char = source[index] ?? ''
      const next = source[index + 1] ?? ''
      if (char === '\\' && next !== '' && '$}\\'.includes(next)) {
        text += next
        index += 2
      } else if (isNested && char === '}') {
        return text
      } else if (char === '$') {
        const start = index
        index++
        const element = readDollar(offset + text.length)
        if (element === null) {
          index = start + 1
          text += '$'
        } else {
          text += element
        }
      } else {
        text += char
        index++
      }
    }
    return text
  }

  const text = readText(0, false)
  return { text, stops: stops.sort((a, b) => a.from - b.from) }
}

type ParsedSnippet = ReturnType<typeof parseSnippet>

// CodeMirror reads `${` and `#{` as fields and has no escape for them, so text holding either goes in as plain text.
export const codeMirrorSnippet = ({ text, stops }: ParsedSnippet) => {
  if (stops.every((stop) => stop.seq === 0) || text.includes('${') || text.includes('#{')) return null
  let template = ''
  let at = 0
  for (const stop of stops) {
    if (stop.from < at) return null
    const placeholder = text.slice(stop.from, stop.to)
    if (/[{}]/.test(placeholder)) return null
    template += text.slice(at, stop.from) + (placeholder ? `\${${stop.seq}:${placeholder}}` : `\${${stop.seq}}`)
    at = stop.to
  }
  return template + text.slice(at)
}

// Where the cursor goes when a snippet is inserted as plain text: its first tab stop, else its end.
export const snippetCursor = ({ text, stops }: ParsedSnippet) => {
  const first = [...stops].sort((a, b) => (a.seq || Infinity) - (b.seq || Infinity))[0]
  return first ? first.from : text.length
}

export const signatureHint = (help: LspSignatureHelp | null | undefined): SignatureHint | null => {
  const count = help?.signatures.length ?? 0
  if (!help || count === 0) return null
  const index = Math.min(Math.max(help.activeSignature ?? 0, 0), count - 1)
  const signature = help.signatures[index]
  if (!signature) return null
  const parameterIndex = signature.activeParameter ?? help.activeParameter ?? 0
  const parameter = parameterIndex === null ? undefined : signature.parameters?.[parameterIndex]
  let active: SignatureHint['active'] = null
  if (parameter && Array.isArray(parameter.label)) {
    const [from, to] = parameter.label
    active = { from, to }
  } else if (parameter && typeof parameter.label === 'string' && parameter.label) {
    const open = Math.max(signature.label.indexOf('('), 0)
    const from = signature.label.indexOf(parameter.label, open)
    if (from !== -1) active = { from, to: from + parameter.label.length }
  }
  const docs = [markupText(parameter?.documentation), markupText(signature.documentation)].filter(Boolean)
  return { label: signature.label, active, docs: docs.join('\n\n'), index, count }
}

const KEYWORD_NAME = /^[a-z][a-z_]*[a-z]$/

// A Lezer grammar names each keyword token after the keyword itself; named nodes are capitalised.
export const keywordNames = (names: Iterable<string>) => [
  ...new Set([...names].filter((name) => KEYWORD_NAME.test(name)))
]

const WORD = /[\p{L}_$][\p{L}\p{N}_$]{2,}/gu

const MAX_SCANNED = 500_000

export const wordsIn = (text: string) => new Set(text.slice(0, MAX_SCANNED).match(WORD) ?? [])
