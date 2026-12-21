import type { ChangeDesc, Text } from '@codemirror/state'
import type { DiagnosticItem } from '../../protocol.ts'
import type {
  DefinitionTarget,
  EditorDiagnostic,
  HoverContent,
  LspHover,
  LspLocation,
  LspLocationLink,
  LspMarkedString,
  LspPosition,
  Severity
} from './types.ts'

const LANGUAGE_IDS: Record<string, string> = {
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'typescriptreact',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascriptreact',
  py: 'python',
  pyi: 'python',
  rs: 'rust',
  toml: 'toml',
  kt: 'kotlin',
  kts: 'kotlin',
  swift: 'swift',
  json: 'json',
  jsonc: 'jsonc',
  css: 'css',
  scss: 'scss',
  less: 'less',
  html: 'html',
  htm: 'html',
  yaml: 'yaml',
  yml: 'yaml'
}

export const languageIdOf = (path: string) => {
  const name = path.slice(path.lastIndexOf('/') + 1)
  const dot = name.lastIndexOf('.')
  return dot > 0 ? (LANGUAGE_IDS[name.slice(dot + 1).toLowerCase()] ?? null) : null
}

// Each segment is encoded the way VS Code does, so `#`, `?`, `%` and spaces in a folder name survive the round trip.
export const uriFromPath = (path: string) => `file://${path.split('/').map(encodeURIComponent).join('/')}`

// A file inside a jar (kotlin-lsp's library sources) reads as `/…/x-sources.jar!/kotlin/Foo.kt`.
export const pathFromUri = (uri: string) => {
  const jar = /^jar:(?:file:)?\/+([^!]+)!\/(.+)$/.exec(uri)
  if (jar) {
    try {
      return `/${decodeURIComponent(jar[1])}!/${decodeURIComponent(jar[2])}`
    } catch {
      return null
    }
  }
  if (!uri.startsWith('file://')) return null
  try {
    return decodeURIComponent(uri.slice('file://'.length))
  } catch {
    return null
  }
}

// Positions past the end of a line or the document (a server answering about older text) clamp to the end.
export const toOffset = (doc: Text, position: LspPosition) => {
  const lineNumber = Math.min(Math.max(position.line, 0), doc.lines - 1) + 1
  const line = doc.line(lineNumber)
  if (position.line >= doc.lines) return doc.length
  return line.from + Math.min(Math.max(position.character, 0), line.length)
}

export const toPosition = (doc: Text, offset: number): LspPosition => {
  const line = doc.lineAt(Math.min(Math.max(offset, 0), doc.length))
  return { line: line.number - 1, character: Math.min(offset, doc.length) - line.from }
}

const SEVERITY_RANK: Record<Severity, number> = { error: 0, warning: 1, info: 2, hint: 3 }

export const worstSeverity = (severities: ReadonlyArray<Severity>) =>
  severities.reduce<Severity | null>(
    (worst, severity) => (worst === null || SEVERITY_RANK[severity] < SEVERITY_RANK[worst] ? severity : worst),
    null
  )

const UNNECESSARY_TAG = 1
const DEPRECATED_TAG = 2

const codeLabel = (diagnostic: DiagnosticItem) => {
  const source = diagnostic.source === 'typescript' ? 'ts' : diagnostic.source
  if (diagnostic.code === undefined) return source ?? null
  return source ? `${source} ${diagnostic.code}` : String(diagnostic.code)
}

export const toEditorDiagnostics = (doc: Text, items: ReadonlyArray<DiagnosticItem>): Array<EditorDiagnostic> =>
  items
    .map((item) => {
      const from = toOffset(doc, item.range.start)
      return {
        from,
        to: Math.max(from, toOffset(doc, item.range.end)),
        severity: item.severity,
        message: item.message,
        code: codeLabel(item),
        unnecessary: item.tags?.includes(UNNECESSARY_TAG) ?? false,
        deprecated: item.tags?.includes(DEPRECATED_TAG) ?? false
      }
    })
    .sort((a, b) => a.from - b.from || SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity])

// Text typed at either edge of a diagnostic stays outside it; a deleted range collapses to where it was.
export const mapDiagnostics = (diagnostics: ReadonlyArray<EditorDiagnostic>, changes: ChangeDesc) =>
  diagnostics.map((diagnostic) => {
    const from = changes.mapPos(diagnostic.from, 1)
    const to = Math.max(from, changes.mapPos(diagnostic.to, -1))
    return { ...diagnostic, from, to }
  })

export const diagnosticsAt = (diagnostics: ReadonlyArray<EditorDiagnostic>, pos: number) =>
  diagnostics.filter((diagnostic) => diagnostic.from <= pos && pos <= diagnostic.to)

// Wraps around the document, like F8 in VS Code; diagnostics that start at `pos` are passed over.
export const nextDiagnostic = (diagnostics: ReadonlyArray<EditorDiagnostic>, pos: number, step: 1 | -1) => {
  const sorted = [...diagnostics].sort((a, b) => a.from - b.from)
  if (step === 1) return sorted.find((diagnostic) => diagnostic.from > pos) ?? sorted[0] ?? null
  return sorted.findLast((diagnostic) => diagnostic.from < pos) ?? sorted.at(-1) ?? null
}

// An empty range still needs a character to underline: the one after it, else the one before.
export const markRange = (doc: Text, from: number, to: number) => {
  if (to > from) return { from, to }
  const line = doc.lineAt(from)
  if (from < line.to) return { from, to: from + 1 }
  if (from > line.from) return { from: from - 1, to: from }
  return null
}

const URL_PATTERN = /\bhttps?:\/\/[^\s'"`<>()[\]{}]+/g

const TRAILING_PUNCTUATION = /[.,;:!?]+$/

export const urlRangeAt = (text: string, offset: number) => {
  for (const match of text.matchAll(URL_PATTERN)) {
    const url = match[0].replace(TRAILING_PUNCTUATION, '')
    if (offset >= match.index && offset < match.index + url.length)
      return { from: match.index, to: match.index + url.length, url }
  }
  return null
}

const QUOTES = new Set(["'", '"', '`'])

// A one-line string literal's contents; `text` is the literal as written, starting at `from`.
export const stringContentRange = (text: string, from: number) => {
  if (text.includes('\n')) return null
  const quote = text[0]
  const quoted = quote !== undefined && QUOTES.has(quote) && text.length >= 2 && text.at(-1) === quote
  const range = quoted ? { from: from + 1, to: from + text.length - 1 } : { from, to: from + text.length }
  return range.to > range.from ? range : null
}

export const copyText = (diagnostic: Pick<EditorDiagnostic, 'message' | 'code'>) =>
  diagnostic.code ? `${diagnostic.message} (${diagnostic.code})` : diagnostic.message

const asMarkdown = (part: LspMarkedString) =>
  typeof part === 'string' ? part : `\`\`\`${part.language}\n${part.value}\n\`\`\``

const FENCE = /^\s*```([\w+-]+)?\n([\s\S]*?)\n```\s*/

// TypeScript puts the signature in a leading code fence; the rest is documentation.
export const splitHover = (hover: LspHover): HoverContent => {
  const { contents } = hover
  const text = Array.isArray(contents)
    ? contents.map(asMarkdown).join('\n\n')
    : typeof contents === 'object' && 'kind' in contents
      ? contents.kind === 'plaintext'
        ? contents.value.replace(/[\\`*_[\]<>]/g, '\\$&')
        : contents.value
      : asMarkdown(contents)
  const fence = FENCE.exec(text)
  if (!fence) return { signature: null, docs: text.trim() }
  const [whole, language, code] = fence
  return {
    signature: { code: code ?? '', language: language ?? 'typescript' },
    docs: text.slice(whole.length).trim()
  }
}

const isLink = (item: LspLocation | LspLocationLink): item is LspLocationLink => 'targetUri' in item

export const definitionTargets = (
  result: LspLocation | Array<LspLocation | LspLocationLink> | null | undefined
): Array<DefinitionTarget> => {
  const items = result ? (Array.isArray(result) ? result : [result]) : []
  const seen = new Set<string>()
  return items.flatMap((item) => {
    const uri = isLink(item) ? item.targetUri : item.uri
    const range = isLink(item) ? item.targetSelectionRange : item.range
    const path = pathFromUri(uri)
    const key = `${path}:${range.start.line}:${range.start.character}`
    if (!path || seen.has(key)) return []
    seen.add(key)
    return [{ path, uri, range }]
  })
}
