import {
  acceptCompletion,
  autocompletion,
  closeCompletion,
  completionStatus,
  insertCompletionText,
  pickedCompletion,
  snippet
} from '@codemirror/autocomplete'
import type { Completion, CompletionContext, CompletionInfo, CompletionResult } from '@codemirror/autocomplete'
import { language as languageFacet, syntaxTree } from '@codemirror/language'
import { Facet, Prec, StateEffect, StateField } from '@codemirror/state'
import type { EditorState, Extension, Text } from '@codemirror/state'
import { EditorView, ViewPlugin, keymap, showTooltip } from '@codemirror/view'
import type { Tooltip, ViewUpdate } from '@codemirror/view'
import {
  BoxIcon,
  BracesIcon,
  CircleDotIcon,
  CodeIcon,
  ComponentIcon,
  FileIcon,
  FolderIcon,
  HashIcon,
  KeyRoundIcon,
  LinkIcon,
  ListIcon,
  PaletteIcon,
  PuzzleIcon,
  ShapesIcon,
  SigmaIcon,
  SquareFunctionIcon,
  TextIcon,
  TypeIcon,
  VariableIcon,
  WrenchIcon,
  ZapIcon
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import {
  codeMirrorSnippet,
  completionTrigger,
  createRecentCompletions,
  isTypedWord,
  keywordNames,
  markupText,
  orderCompletions,
  parseSnippet,
  signatureHint,
  snippetCursor,
  typedLength,
  wordsIn
} from './completion.ts'
import type { Rankable } from './completion.ts'
import { HoverCard } from './components/hover-card.tsx'
import { SignatureHintCard } from './components/signature-hint-card.tsx'
import { languageIdOf, toOffset } from './protocol.ts'
import { renderInto } from './render.tsx'
import type { LspCompletionItem, LspCompletionList, LspRange, LspTextEdit, SignatureHint } from './types.ts'
import {
  canResolveCompletion,
  completionTriggersFor,
  requestCompletions,
  resolveCompletion,
  signatureHelpAt,
  signatureTriggersFor
} from './client.ts'

// Long enough that typing a word sends one request, short enough that the hint follows the typing.
const SYNC_DELAY_MS = 250

type CompletionHost = { path: string; project: string; documents: () => Iterable<Text> }

const completionHost = Facet.define<CompletionHost, CompletionHost | null>({
  combine: (values) => values[0] ?? null
})

const recent = createRecentCompletions()

const HIGHLIGHT_LANGUAGES: Record<string, string> = { typescriptreact: 'tsx', javascriptreact: 'jsx' }

const highlightLanguage = (path: string) => {
  const id = languageIdOf(path) ?? 'text'
  return HIGHLIGHT_LANGUAGES[id] ?? id
}

type Tone = 'function' | 'variable' | 'type' | 'keyword' | 'constant' | 'plain'

const KINDS: Record<number, { type: string; icon: LucideIcon; tone: Tone }> = {
  1: { type: 'text', icon: TextIcon, tone: 'plain' },
  2: { type: 'method', icon: BoxIcon, tone: 'function' },
  3: { type: 'function', icon: SquareFunctionIcon, tone: 'function' },
  4: { type: 'constructor', icon: BoxIcon, tone: 'function' },
  5: { type: 'field', icon: WrenchIcon, tone: 'variable' },
  6: { type: 'variable', icon: VariableIcon, tone: 'variable' },
  7: { type: 'class', icon: ComponentIcon, tone: 'type' },
  8: { type: 'interface', icon: PuzzleIcon, tone: 'type' },
  9: { type: 'module', icon: BracesIcon, tone: 'type' },
  10: { type: 'property', icon: WrenchIcon, tone: 'variable' },
  11: { type: 'unit', icon: HashIcon, tone: 'constant' },
  12: { type: 'value', icon: HashIcon, tone: 'constant' },
  13: { type: 'enum', icon: ListIcon, tone: 'type' },
  14: { type: 'keyword', icon: KeyRoundIcon, tone: 'keyword' },
  15: { type: 'snippet', icon: CodeIcon, tone: 'plain' },
  16: { type: 'color', icon: PaletteIcon, tone: 'constant' },
  17: { type: 'file', icon: FileIcon, tone: 'plain' },
  18: { type: 'reference', icon: LinkIcon, tone: 'plain' },
  19: { type: 'folder', icon: FolderIcon, tone: 'plain' },
  20: { type: 'enummember', icon: CircleDotIcon, tone: 'constant' },
  21: { type: 'constant', icon: CircleDotIcon, tone: 'constant' },
  22: { type: 'struct', icon: ShapesIcon, tone: 'type' },
  23: { type: 'event', icon: ZapIcon, tone: 'function' },
  24: { type: 'operator', icon: SigmaIcon, tone: 'keyword' },
  25: { type: 'typeparameter', icon: TypeIcon, tone: 'type' }
}

const WORD_KIND = 1

const KEYWORD_KIND = 14

const kindByType = new Map(Object.values(KINDS).map((kind) => [kind.type, kind]))

const iconMarkup = new Map<string, string>()

const kindIcon = (completion: Completion) => {
  const kind = kindByType.get(completion.type ?? '') ?? KINDS[WORD_KIND]
  const wrap = document.createElement('span')
  wrap.className = `cm-completion-kind cm-completion-kind-${kind?.tone ?? 'plain'}`
  if (!kind) return wrap
  let markup = iconMarkup.get(kind.type)
  if (markup === undefined) {
    const Icon = kind.icon
    const scratch = document.createElement('span')
    const unmount = renderInto(scratch, <Icon aria-hidden />)
    markup = scratch.innerHTML
    unmount()
    iconMarkup.set(kind.type, markup)
  }
  wrap.innerHTML = markup
  return wrap
}

type Candidate = Rankable & { completion: Completion }

const rankedResult = (
  candidates: ReadonlyArray<Candidate>,
  from: number,
  typed: string,
  project: string,
  isIncomplete: boolean
): CompletionResult => {
  const ranked = orderCompletions(candidates, typed, recent.ranks(project))
  const matched = new Map(ranked.map(({ item, matched: ranges }) => [item.completion, ranges]))
  return {
    from,
    options: ranked.map(({ item }) => item.completion),
    filter: false,
    getMatch: (completion) => matched.get(completion) ?? [],
    update: (_current, nextFrom, _to, context) => {
      const nextTyped = context.state.sliceDoc(nextFrom, context.pos)
      if (isIncomplete || context.pos < nextFrom || !isTypedWord(nextTyped)) return null
      return rankedResult(candidates, nextFrom, nextTyped, project, isIncomplete)
    }
  }
}

const COMMENT_OR_STRING = /comment|string/i

const isInCommentOrString = (state: EditorState, pos: number) =>
  COMMENT_OR_STRING.test(syntaxTree(state).resolveInner(pos, -1).type.name)

const lineBefore = (state: EditorState, pos: number) => {
  const line = state.doc.lineAt(pos)
  return line.text.slice(0, pos - line.from)
}

const clamp = (doc: Text, pos: number) => Math.min(Math.max(pos, 0), doc.length)

type Change = { from: number; to: number; insert: string }

// Extra edits (an auto-import) land above the completion; they apply only while the text above is as it was asked.
const editsAbove = (
  edits: ReadonlyArray<LspTextEdit> | undefined,
  requestDoc: Text,
  requestFrom: number,
  doc: Text,
  from: number
): Array<Change> => {
  if (!edits?.length || doc.sliceString(0, from) !== requestDoc.sliceString(0, requestFrom)) return []
  return edits.flatMap((edit) => {
    const start = toOffset(requestDoc, edit.range.start)
    const end = Math.max(start, toOffset(requestDoc, edit.range.end))
    return end <= requestFrom ? [{ from: start, to: end, insert: edit.newText }] : []
  })
}

const insertText = (
  view: EditorView,
  completion: Completion,
  text: string,
  isSnippet: boolean,
  range: { from: number; to: number },
  extra: ReadonlyArray<Change>
) => {
  const parsed = isSnippet ? parseSnippet(text) : null
  const template = parsed ? codeMirrorSnippet(parsed) : null
  if (template !== null) {
    snippet(template)(view, completion, range.from, range.to)
    if (extra.length > 0) view.dispatch({ changes: extra, userEvent: 'input.complete' })
    return
  }
  const transaction = view.state.update(
    insertCompletionText(view.state, parsed ? parsed.text : text, range.from, range.to),
    { changes: [...extra], annotations: pickedCompletion.of(completion) }
  )
  view.dispatch(transaction)
  if (parsed)
    view.dispatch({ selection: { anchor: transaction.changes.mapPos(range.from, -1) + snippetCursor(parsed) } })
}

type Prepared = {
  host: CompletionHost
  item: LspCompletionItem
  text: string
  isSnippet: boolean
  // The item's own range, relative to the start of the typed name and to the cursor when it was asked for.
  fromDelta: number
  toDelta: number
  requestDoc: Text
  requestFrom: number
}

const resolving = new WeakMap<Prepared, { promise: Promise<LspCompletionItem>; cancel: () => void }>()

const resolvedItem = (prepared: Prepared) => {
  const known = resolving.get(prepared)
  if (known) return known
  const request = canResolveCompletion(prepared.host.path) ? resolveCompletion(prepared.host.path, prepared.item) : null
  if (!request) return { promise: Promise.resolve(prepared.item), cancel: () => {} }
  const entry = {
    promise: request.promise.then(
      (item) => {
        if (item === null) resolving.delete(prepared)
        return item ?? prepared.item
      },
      (error: unknown) => {
        resolving.delete(prepared)
        console.error('Could not resolve the completion', error)
        return prepared.item
      }
    ),
    cancel: request.cancel
  }
  resolving.set(prepared, entry)
  return entry
}

let shownInfo: { prepared: Prepared; cancel: () => void } | null = null

const infoOf = (prepared: Prepared) => async (): Promise<CompletionInfo> => {
  if (shownInfo && shownInfo.prepared !== prepared) shownInfo.cancel()
  const pending = resolvedItem(prepared)
  shownInfo = { prepared, cancel: pending.cancel }
  const item = await pending.promise
  const detail = item.detail?.trim()
  const docs = markupText(item.documentation).trim()
  if (!detail && !docs) return null
  const content = { signature: detail ? { code: detail, language: highlightLanguage(prepared.host.path) } : null, docs }
  const dom = document.createElement('div')
  const destroy = renderInto(dom, <HoverCard content={content} diagnostics={[]} onClose={() => {}} />)
  return { dom, destroy }
}

const applyResolvedEdits = async (view: EditorView, prepared: Prepared, from: number) => {
  const item = await resolvedItem(prepared).promise
  if (!view.dom.isConnected) return
  const extra = editsAbove(item.additionalTextEdits, prepared.requestDoc, prepared.requestFrom, view.state.doc, from)
  if (extra.length > 0) view.dispatch({ changes: extra, userEvent: 'input.complete' })
}

const applyServerItem =
  (prepared: Prepared) => (view: EditorView, completion: Completion, from: number, to: number) => {
    const { doc } = view.state
    const start = clamp(doc, from + prepared.fromDelta)
    const end = clamp(doc, Math.max(start, to + prepared.toDelta))
    const { additionalTextEdits } = prepared.item
    const extra = editsAbove(additionalTextEdits, prepared.requestDoc, prepared.requestFrom, doc, from)
    insertText(view, completion, prepared.text, prepared.isSnippet, { from: start, to: end }, extra)
    recent.record(prepared.host.project, completion.label)
    if (!additionalTextEdits) void applyResolvedEdits(view, prepared, from)
  }

const editRangeOf = (item: LspCompletionItem, list: LspCompletionList): LspRange | null => {
  const edit = item.textEdit ?? null
  if (edit) return 'range' in edit ? edit.range : edit.insert
  const defaults = list.itemDefaults?.editRange
  if (!defaults) return null
  return 'insert' in defaults ? defaults.insert : defaults
}

const serverCandidate = (
  host: CompletionHost,
  item: LspCompletionItem,
  list: LspCompletionList,
  doc: Text,
  from: number,
  pos: number
): Candidate => {
  const range = editRangeOf(item, list)
  const start = range ? toOffset(doc, range.start) : from
  const end = range ? Math.max(start, toOffset(doc, range.end)) : pos
  const prepared: Prepared = {
    host,
    item:
      item.data === undefined && list.itemDefaults?.data !== undefined
        ? { ...item, data: list.itemDefaults.data }
        : item,
    text: item.textEdit?.newText ?? (range ? item.textEditText : undefined) ?? item.insertText ?? item.label,
    isSnippet: (item.insertTextFormat ?? list.itemDefaults?.insertTextFormat) === 2,
    fromDelta: start - from,
    toDelta: end - pos,
    requestDoc: doc,
    requestFrom: from
  }
  const detail = item.labelDetails?.description ?? item.detail ?? item.labelDetails?.detail
  return {
    label: item.label,
    filterText: item.filterText ?? item.label,
    sortText: item.sortText ?? item.label,
    completion: {
      label: item.label,
      detail: detail?.split('\n')[0],
      type: KINDS[item.kind ?? WORD_KIND]?.type ?? 'text',
      apply: applyServerItem(prepared),
      info: infoOf(prepared)
    }
  }
}

const serverCompletions = async (
  context: CompletionContext,
  host: CompletionHost,
  triggerCharacters: ReadonlyArray<string>
): Promise<CompletionResult | null> => {
  const { state, pos } = context
  const before = lineBefore(state, pos)
  const trigger = completionTrigger({
    explicit: context.explicit,
    before,
    triggerCharacters,
    inCommentOrString: isInCommentOrString(state, pos)
  })
  if (!trigger) return null
  const request = requestCompletions(
    host.path,
    pos,
    trigger.kind === 'character' ? { triggerKind: 2, triggerCharacter: trigger.character } : { triggerKind: 1 }
  )
  if (!request) return wordCompletions(context, host)
  context.addEventListener('abort', request.cancel, { onDocChange: true })
  let response: Awaited<typeof request.promise>
  try {
    response = await request.promise
  } catch (error) {
    console.error('Could not get completions', error)
    return null
  }
  if (!response || context.aborted) return null
  const list = Array.isArray(response) ? { isIncomplete: false, items: response } : response
  if (list.truncated) console.info(`mood-editor: showing ${list.items.length} of ${list.truncated} completions`)
  const from = pos - typedLength(before)
  const candidates = list.items.map((item) => serverCandidate(host, item, list, state.doc, from, pos))
  return rankedResult(candidates, from, state.sliceDoc(from, pos), host.project, list.isIncomplete)
}

const wordCache = new WeakMap<Text, Set<string>>()

const wordsOf = (doc: Text) => {
  const known = wordCache.get(doc)
  if (known) return known
  const words = wordsIn(doc.toString())
  wordCache.set(doc, words)
  return words
}

type NodeTypes = { nodeSet?: { types: ReadonlyArray<{ name: string }> } }

const grammarKeywords = new WeakMap<object, Array<string>>()

const NAME = /^[\p{L}_$][\p{L}\p{N}_$]*$/u

// The grammar's keyword tokens, plus any fixed word list a legacy mode declares as its language data.
const keywordsAt = (state: EditorState, pos: number) => {
  const language = state.facet(languageFacet)
  if (!language) return []
  let keywords = grammarKeywords.get(language)
  if (!keywords) {
    const types = (language.parser as NodeTypes).nodeSet?.types ?? []
    keywords = keywordNames(types.map((type) => type.name))
    grammarKeywords.set(language, keywords)
  }
  const listed = state
    .languageDataAt<unknown>('autocomplete', pos)
    .flatMap((entry) => (Array.isArray(entry) ? (entry as Array<unknown>) : []))
    .flatMap((entry) => {
      const label = typeof entry === 'object' && entry !== null && 'label' in entry ? entry.label : entry
      return typeof label === 'string' && NAME.test(label) ? [label] : []
    })
  return [...new Set([...keywords, ...listed])]
}

const insertWord = (project: string) => (view: EditorView, completion: Completion, from: number, to: number) => {
  view.dispatch({
    ...insertCompletionText(view.state, completion.label, from, to),
    annotations: pickedCompletion.of(completion)
  })
  recent.record(project, completion.label)
}

const wordCompletions = (context: CompletionContext, host: CompletionHost): CompletionResult | null => {
  const { state, pos } = context
  const before = lineBefore(state, pos)
  const trigger = completionTrigger({
    explicit: context.explicit,
    before,
    triggerCharacters: [],
    inCommentOrString: isInCommentOrString(state, pos)
  })
  if (!trigger) return null
  const from = pos - typedLength(before)
  const typed = state.sliceDoc(from, pos)
  const keywords = keywordsAt(state, pos)
  const words = new Set<string>()
  for (const doc of [state.doc, ...host.documents()]) for (const word of wordsOf(doc)) words.add(word)
  words.delete(typed)
  for (const keyword of keywords) words.delete(keyword)
  const apply = insertWord(host.project)
  const candidate = (label: string, kind: number): Candidate => ({
    label,
    filterText: label,
    sortText: label,
    completion: { label, type: KINDS[kind]?.type, apply }
  })
  const candidates = [
    ...keywords.map((keyword) => candidate(keyword, KEYWORD_KIND)),
    ...[...words].map((word) => candidate(word, WORD_KIND))
  ]
  return rankedResult(candidates, from, typed, host.project, false)
}

const completionSource = (context: CompletionContext) => {
  const host = context.state.facet(completionHost)
  if (!host) return null
  const triggers = completionTriggersFor(host.path)
  return triggers ? serverCompletions(context, host, triggers) : wordCompletions(context, host)
}

type HintState = { hint: SignatureHint; tooltip: Tooltip } | null

const setHint = StateEffect.define<{ hint: SignatureHint; pos: number } | null>()

const hintTooltip = (hint: SignatureHint, pos: number, language: string): Tooltip => ({
  pos,
  above: true,
  create: () => {
    const dom = document.createElement('div')
    dom.className = 'cm-lsp-card'
    const destroy = renderInto(dom, <SignatureHintCard hint={hint} language={language} />)
    return { dom, destroy }
  }
})

const hintField = StateField.define<HintState>({
  create: () => null,
  update: (value, transaction) => {
    for (const effect of transaction.effects) {
      if (!effect.is(setHint)) continue
      if (!effect.value) return null
      const path = transaction.state.facet(completionHost)?.path ?? ''
      return {
        hint: effect.value.hint,
        tooltip: hintTooltip(effect.value.hint, effect.value.pos, highlightLanguage(path))
      }
    }
    if (!value || !transaction.docChanged) return value
    return { ...value, tooltip: { ...value.tooltip, pos: transaction.changes.mapPos(value.tooltip.pos) } }
  },
  provide: (field) => showTooltip.from(field, (value) => value?.tooltip ?? null)
})

const typedText = (update: ViewUpdate) => {
  let text = ''
  for (const transaction of update.transactions) {
    if (!transaction.isUserEvent('input.type')) continue
    transaction.changes.iterChanges((_fromA, _toA, _fromB, _toB, inserted) => {
      text += inserted.toString()
    })
  }
  return text
}

type HintContext = { triggerKind: 2 | 3; triggerCharacter?: string; isRetrigger: boolean }

const signaturePlugin = ViewPlugin.fromClass(
  class {
    timer: ReturnType<typeof setTimeout> | undefined
    cancel: (() => void) | null = null
    serial = 0

    constructor(readonly view: EditorView) {}

    update(update: ViewUpdate) {
      if (!update.docChanged && !update.selectionSet) return
      const host = update.state.facet(completionHost)
      const isOpen = update.state.field(hintField) !== null
      const triggers = host ? signatureTriggersFor(host.path) : null
      if (!triggers) {
        if (isOpen) this.close()
        return
      }
      const typed = typedText(update)
      // Closing brackets type `()` as one insertion, so the trigger may be anywhere in it.
      const trigger = [...triggers.triggers, ...(isOpen ? triggers.retriggers : [])].findLast((character) =>
        typed.includes(character)
      )
      if (trigger) this.schedule(0, { triggerKind: 2, triggerCharacter: trigger, isRetrigger: isOpen })
      else if (isOpen) this.schedule(SYNC_DELAY_MS, { triggerKind: 3, isRetrigger: true })
    }

    schedule(delay: number, context: HintContext) {
      clearTimeout(this.timer)
      this.timer = setTimeout(() => this.start(context), delay)
    }

    start(context: HintContext) {
      const host = this.view.state.facet(completionHost)
      this.cancel?.()
      const pos = this.view.state.selection.main.head
      const request = host ? signatureHelpAt(host.path, pos, context) : null
      if (!request) return this.close()
      const serial = ++this.serial
      this.cancel = request.cancel
      const current = this.view.state.field(hintField)
      request.promise.then(
        (help) => {
          if (serial !== this.serial || !this.view.dom.isConnected) return
          const hint = signatureHint(help)
          if (!hint) return this.close()
          const anchor = current && context.isRetrigger ? current.tooltip.pos : pos
          this.view.dispatch({ effects: setHint.of({ hint, pos: anchor }) })
        },
        (error: unknown) => console.error('Could not get the signature', error)
      )
    }

    close() {
      clearTimeout(this.timer)
      this.cancel?.()
      this.serial++
      // A view may not dispatch during its own update.
      queueMicrotask(() => {
        if (this.view.dom.isConnected && this.view.state.field(hintField))
          this.view.dispatch({ effects: setHint.of(null) })
      })
    }

    destroy() {
      clearTimeout(this.timer)
      this.cancel?.()
    }
  }
)

// Typing `)` over an auto-closed bracket only moves the cursor, so the key itself closes the card.
const closeHintKeys = Prec.high(
  EditorView.domEventHandlers({
    keydown: (event, view) => {
      if (!view.state.field(hintField)) return false
      if (event.key === ')') {
        view.plugin(signaturePlugin)?.close()
        return false
      }
      if (event.key !== 'Escape' || completionStatus(view.state) !== null) return false
      view.plugin(signaturePlugin)?.close()
      return true
    }
  })
)

const theme = EditorView.theme({
  '.cm-tooltip.cm-tooltip-autocomplete': {
    borderRadius: '6px',
    overflow: 'hidden',
    boxShadow: '0 4px 16px rgb(0 0 0 / 0.2)'
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul': {
    fontFamily: 'var(--font-mono)',
    fontSize: '12px',
    maxHeight: '18rem',
    minWidth: '16rem',
    maxWidth: 'min(40rem, 70vw)'
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li': {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    padding: '2px 8px',
    lineHeight: '20px'
  },
  '.cm-completion-kind': { display: 'inline-flex', flexShrink: '0' },
  '.cm-completion-kind svg': { width: '14px', height: '14px' },
  '.cm-completion-kind-function': { color: 'var(--code-function)' },
  '.cm-completion-kind-variable': { color: 'var(--code-variable)' },
  '.cm-completion-kind-type': { color: 'var(--code-type)' },
  '.cm-completion-kind-keyword': { color: 'var(--code-keyword)' },
  '.cm-completion-kind-constant': { color: 'var(--code-number)' },
  '.cm-completion-kind-plain': { color: 'var(--muted-foreground)' },
  '.cm-completionLabel': { flexShrink: '0' },
  '.cm-completionMatchedText': { textDecoration: 'none', fontWeight: '700' },
  '.cm-completionDetail': {
    marginLeft: 'auto',
    paddingLeft: '16px',
    fontStyle: 'normal',
    color: 'var(--muted-foreground)',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    minWidth: '0'
  },
  '.cm-tooltip-autocomplete ul li[aria-selected] .cm-completionDetail': { color: 'inherit', opacity: '0.75' },
  '.cm-tooltip.cm-completionInfo': {
    padding: '0',
    borderRadius: '6px',
    overflow: 'hidden',
    boxShadow: '0 4px 16px rgb(0 0 0 / 0.2)',
    fontFamily: 'var(--font-sans)'
  }
})

const PROSE_EXTENSIONS = /\.(md|mdx|markdown|txt|text)$/i

const isProse = (path: string) => {
  const name = path.slice(path.lastIndexOf('/') + 1)
  return PROSE_EXTENSIONS.test(name) || (!name.includes('.') && languageIdOf(path) === null)
}

// In prose Enter must always start a new line, so only Tab accepts there.
const enterInProse = (view: EditorView) => {
  const host = view.state.facet(completionHost)
  if (host && isProse(host.path) && completionStatus(view.state) === 'active') closeCompletion(view)
  return false
}

export const completionFeatures = (host: CompletionHost): Extension => [
  completionHost.of(host),
  autocompletion({
    override: [completionSource],
    icons: false,
    addToOptions: [{ render: kindIcon, position: 20 }]
  }),
  // Ahead of indenting and snippet fields, so Tab accepts an open list first.
  Prec.highest(
    keymap.of([
      { key: 'Tab', run: acceptCompletion },
      { key: 'Enter', run: enterInProse }
    ])
  ),
  hintField,
  signaturePlugin,
  closeHintKeys,
  theme
]
