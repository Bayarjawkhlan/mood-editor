import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  indentOnInput,
  indentUnit
} from '@codemirror/language'
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search'
import { Annotation, Compartment, EditorState, type Text, type Transaction } from '@codemirror/state'
import {
  EditorView,
  crosshairCursor,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection
} from '@codemirror/view'
import type { TextEdit } from '../diff.ts'
import { merge3 } from '../merge.ts'
import type { OpenResult, Position, Range, ReferenceItem, ReferencesResult, ServerFeatures, ServerState, TextChange } from '../protocol.ts'
import { hideBar, showBar, showSingleFile } from './bars.ts'
import { Bridge } from './bridge.ts'
import { codeColors } from './code-colors.ts'
import { mapStoredDiagnostics, setClient, setDiagnostics } from './language/client.ts'
import { completionFeatures } from './language/completion-extension.tsx'
import { languageFeatures, languageKeymap, showMessage } from './language/extensions.tsx'
import { toOffset, toPosition, uriFromPath } from './language/protocol.ts'
import type { DefinitionTarget } from './language/types.ts'
import { closePeek, showPeek } from './peek.ts'
import { closeReferences, showReferences } from './references.ts'
import { entryLanguage, syntaxFor } from './syntax.ts'
import { lineBreakOf, toChanges } from './text-sync.ts'
import { applyTypography } from './theme.ts'

const outside = Annotation.define<boolean>()
const language = new Compartment()
const features = new Compartment()
const readOnly = new Compartment()

// What a tab goes without until its repo is trusted; null when trust changes nothing.
const UNTRUSTED: Record<string, string | null> = {
  python: 'global Python',
  rust: 'highlighting and rustfmt only',
  toml: null,
  kotlin: 'highlighting, ktfmt and ktlint only',
  swift: 'highlighting, swift-format and SwiftLint only',
  json: 'no project formatter',
  jsonc: 'no project formatter',
  yaml: 'no project formatter',
  css: 'no Tailwind or project formatter',
  scss: 'no Tailwind or project formatter',
  less: 'no Tailwind or project formatter',
  html: 'no Tailwind or project formatter'
}

// Orca waits 1 s for the flush before a save; formatting gets most of it.
const FORMAT_BUDGET_MS = 800

const session = await orca.document!.session<string>({ merge: merge3 })
const lineBreak = lineBreakOf(session.value)

const status = document.getElementById('status') as HTMLElement

const servers = new Map<string, { state: ServerState; detail?: string; progress?: string }>()
let serverFeatures: ServerFeatures | null = null
let opened: Extract<OpenResult, { mode: 'language' }> | null = null
let parked = false

const view = new EditorView({
  parent: document.getElementById('editor') as HTMLElement,
  state: EditorState.create({
    doc: session.value,
    extensions: [
      EditorState.lineSeparator.of(lineBreak),
      readOnly.of(EditorState.readOnly.of(session.readOnly)),
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightSpecialChars(),
      history(),
      foldGutter(),
      drawSelection(),
      dropCursor(),
      EditorState.allowMultipleSelections.of(true),
      indentOnInput(),
      codeColors,
      bracketMatching(),
      closeBrackets(),
      rectangularSelection(),
      crosshairCursor(),
      highlightActiveLine(),
      EditorView.editorAttributes.of((current) =>
        current.state.selection.ranges.some((range) => !range.empty) ? { class: 'has-selection' } : null
      ),
      highlightSelectionMatches(),
      language.of(syntaxFor(entryLanguage())),
      features.of(completionFeatures({ path: '', project: '', documents: () => [] })),
      languageKeymap,
      keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...foldKeymap, indentWithTab]),
      EditorView.updateListener.of((update) => {
        if (!update.docChanged) {
          return
        }
        mapStoredDiagnostics(update.changes)
        const fromOutside = update.transactions.some((tr) => tr.annotation(outside))
        if (!fromOutside) {
          session.change(update.state.sliceDoc())
        }
        for (const tr of update.transactions) {
          if (tr.docChanged) {
            bridge.queue(lspChanges(tr), lspLength(tr.newDoc), tr.annotation(outside) === true)
          }
        }
      })
    ]
  })
})

const bridge = new Bridge(() => view.state.sliceDoc(), {
  opened: onOpened,
  diagnostics: (items) => setDiagnostics(items),
  status: (server, state, detail, next, progress) => {
    servers.set(server, { state, ...(detail ? { detail } : {}), ...(progress ? { progress } : {}) })
    if (next) {
      serverFeatures = next
    } else if (server === opened?.server && state !== 'ready') {
      serverFeatures = null
    }
    renderStatus()
  },
  reveal: (range) => revealRange(range),
  parked: () => {
    parked = true
    renderStatus()
  },
  trusted: (trust) => {
    if (opened) {
      opened = { ...opened, trust }
    }
    if (trust === 'ask') {
      askTrust()
    } else {
      hideBar('trust')
    }
    renderStatus()
  }
})

session.onReplace((value) => {
  const current = view.state.sliceDoc()
  if (value === current) {
    return
  }
  const { from, to, insert } = minimalReplace(current, value)
  view.dispatch({
    changes: { from: offsetToDoc(current, from), to: offsetToDoc(current, to), insert: view.state.toText(insert) },
    annotations: [outside.of(true)]
  })
})

// The session answers editor.flush itself; this handler runs beside it and Orca waits for both,
// so the formatted text is what gets saved.
orca.on('editor.flush', async () => {
  if (!opened || view.state.readOnly || session.readOnly) {
    return
  }
  const before = view.state.doc
  const unit = view.state.facet(indentUnit)
  const tabs = unit.includes('\t')
  const edits = await bridge
    .format({ tabSize: tabs ? view.state.tabSize : unit.length, insertSpaces: !tabs }, FORMAT_BUDGET_MS)
    .catch((error: unknown) => {
      console.warn('mood-editor: format failed', error)
      return [] as TextEdit[]
    })
  // Typing during the request moved the text on; those edits no longer fit it.
  if (edits.length === 0 || view.state.doc !== before) {
    return
  }
  view.dispatch({ changes: toChanges(before, edits, lineBreak), userEvent: 'format' })
  await session.flush()
})

// A stopped server (the server cap) starts again on a click on the status line.
status.addEventListener('click', () => {
  if (!opened || !(parked || servers.get(opened.server)?.state === 'stopped')) {
    return
  }
  parked = false
  void bridge.restart().catch((error: unknown) => console.warn('mood-editor: reopen failed', error))
})

let disposed = false
const dispose = (event: Event) => {
  if (disposed || (event instanceof PageTransitionEvent && event.persisted)) {
    return
  }
  disposed = true
  bridge.dispose()
}
window.addEventListener('pagehide', dispose)
window.addEventListener('beforeunload', dispose)

applyTypography()
view.focus()
void bridge.connect().catch((error: unknown) => {
  status.textContent = 'mood-editor: worker unavailable'
  console.warn('mood-editor: open failed', error)
})

function onOpened(result: OpenResult): void {
  if (result.mode === 'single-file') {
    opened = null
    setClient(null)
    closeReferences()
    view.dispatch({
      effects: [
        ...(result.languageId ? [language.reconfigure(syntaxFor(result.languageId))] : []),
        features.reconfigure(completionFeatures({ path: '', project: '', documents: () => [] }))
      ]
    })
    showSingleFile(result.reason, result.candidates, {
      search: (query) => bridge.search(query),
      choose: (path) => {
        hideBar('single-file')
        void bridge.choose(path).catch((error: unknown) => console.warn('mood-editor: open failed', error))
      }
    })
    status.textContent = 'single-file mode'
    status.dataset.state = 'single-file'
    return
  }
  opened = result
  parked = false
  hideBar('single-file')
  servers.clear()
  setClient({
    path: result.path,
    root: result.root,
    doc: () => view.state.doc,
    request: (method, params, signal) => bridge.request(method, params, signal),
    features: () => serverFeatures
  })
  view.dispatch({
    effects: [
      language.reconfigure(syntaxFor(result.languageId)),
      features.reconfigure([
        languageFeatures(result.path, reveal, (_view, pos) => void findReferences(pos)),
        completionFeatures({ path: result.path, project: result.root, documents: () => [] })
      ]),
      readOnly.reconfigure(EditorState.readOnly.of(session.readOnly || result.readOnly))
    ]
  })
  if (result.readOnly) {
    showBar('read-only', 'Read-only: an installed package or a file outside the workspace.')
  } else {
    hideBar('read-only')
  }
  if (result.trust === 'ask') {
    askTrust()
  } else {
    hideBar('trust')
  }
  if (result.notice) {
    showBar('notice', result.notice, [{ label: 'Dismiss', run: () => hideBar('notice') }])
  } else {
    hideBar('notice')
  }
  if (result.reveal) {
    revealRange(result.reveal)
  }
  renderStatus()
}

function askTrust(): void {
  const answer = (allow: boolean) => {
    hideBar('trust')
    void bridge.answerTrust(allow).catch((error: unknown) => console.warn('mood-editor: trust failed', error))
  }
  showBar('trust', "Allow this repo to run its own tools (TypeScript, ESLint, formatters, the project's Python, Cargo build scripts, proc macros and clippy, Gradle builds, Swift packages)?", [
    { label: 'Allow', run: () => answer(true), primary: true },
    { label: 'Not now', run: () => answer(false) }
  ])
}

function reveal(target: DefinitionTarget): void {
  // A jar entry has no file: URI of its own; the worker reads it from the server's.
  void bridge
    .navigate(target.uri.startsWith('file:') ? uriFromPath(target.path) : target.uri, target.range)
    .then((result) => {
      if (result?.opened === 'peek') {
        showPeek(result, () => view.focus())
      }
    })
    .catch((error: unknown) => console.warn('mood-editor: could not open the definition', error))
}

async function findReferences(pos: number): Promise<void> {
  const current = opened
  if (!current) {
    return
  }
  const word = view.state.wordAt(pos)
  const name = word ? view.state.sliceDoc(word.from, word.to) : 'this symbol'
  let result: ReferencesResult | null
  try {
    result = await bridge.request<ReferencesResult | null>('textDocument/references', {
      position: toPosition(view.state.doc, pos),
      context: { includeDeclaration: true }
    })
  } catch (error) {
    showMessage(view, pos, `Could not find references: ${error instanceof Error ? error.message : String(error)}`)
    return
  }
  showReferences(result ?? { items: [], total: 0, truncated: false }, {
    name,
    root: current.root,
    open: (item) => openReference(item),
    onClose: () => view.focus()
  })
}

function openReference(item: ReferenceItem): void {
  if (item.path === opened?.path) {
    revealRange(item.range)
    return
  }
  reveal({ uri: item.uri, path: item.path, range: item.range })
}

function revealRange(range: Range): void {
  closePeek()
  const doc = view.state.doc
  const from = toOffset(doc, range.start)
  const to = Math.max(from, toOffset(doc, range.end))
  view.dispatch({
    selection: { anchor: from, head: to },
    effects: EditorView.scrollIntoView(from, { y: 'center' }),
    userEvent: 'select.definition'
  })
  view.focus()
}

function renderStatus(): void {
  if (!opened) {
    return
  }
  const parts = [...servers].map(([server, { state, progress }]) => `${server}: ${state === 'untrusted' ? 'off' : (progress ?? state)}`)
  const fallback = opened.languageId in UNTRUSTED ? UNTRUSTED[opened.languageId] : 'global TypeScript'
  const trust = opened.trust === 'allow' || fallback === null ? '' : ` · ${fallback} (repo not trusted)`
  const main = servers.get(opened.server)
  if (parked || main?.state === 'stopped') {
    status.textContent = `${opened.server}: stopped · type or click here to start it`
    status.dataset.state = 'stopped'
    status.title = [opened.path, ...(main?.detail ? [main.detail] : [])].join('\n')
    return
  }
  status.textContent = (parts.join(' · ') || opened.server) + trust
  const worst = [...servers.values()].find((entry) => entry.state === 'failed' || entry.state === 'missing')
  status.dataset.state = worst?.state ?? servers.get(opened.server)?.state ?? 'starting'
  status.title = [opened.path, ...[...servers.values()].flatMap((entry) => (entry.detail ? [entry.detail] : []))].join('\n')
}

// LSP counts positions within a line, so CRLF files need no offset fix-up here.
function lspChanges(tr: Transaction): TextChange[] {
  const changes: TextChange[] = []
  const before = tr.startState.doc
  tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    changes.push({
      range: { start: lspPosition(before, fromA), end: lspPosition(before, toA) },
      text: inserted.sliceString(0, inserted.length, lineBreak)
    })
  })
  return changes.reverse()
}

// The length the worker counts: sliceDoc() joins lines with the file's own line break.
function lspLength(doc: Text): number {
  return doc.length + (doc.lines - 1) * (lineBreak.length - 1)
}

function lspPosition(doc: Text, offset: number): Position {
  const line = doc.lineAt(offset)
  return { line: line.number - 1, character: offset - line.from }
}

function minimalReplace(before: string, after: string): { from: number; to: number; insert: string } {
  let start = 0
  const max = Math.min(before.length, after.length)
  while (start < max && before[start] === after[start]) {
    start++
  }
  let end = 0
  while (end < max - start && before[before.length - 1 - end] === after[after.length - 1 - end]) {
    end++
  }
  return { from: start, to: before.length - end, insert: after.slice(start, after.length - end) }
}

// sliceDoc() offsets count a CRLF as two characters; document offsets count it as one.
function offsetToDoc(text: string, offset: number): number {
  if (lineBreak === '\n') {
    return offset
  }
  let crlf = 0
  for (let i = text.indexOf('\r\n'); i >= 0 && i < offset - 1; i = text.indexOf('\r\n', i + 2)) {
    crlf++
  }
  return offset - crlf
}
