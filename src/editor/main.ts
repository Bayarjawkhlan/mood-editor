import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { javascript } from '@codemirror/lang-javascript'
import { bracketMatching, foldGutter, foldKeymap, indentOnInput, syntaxHighlighting } from '@codemirror/language'
import { type Diagnostic, lintGutter, lintKeymap, setDiagnostics } from '@codemirror/lint'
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
import { classHighlighter } from '@lezer/highlight'
import type { DiagnosticItem, OpenResult, Position, TextChange } from '../protocol.ts'
import { Bridge } from './bridge.ts'
import { applyTypography } from './theme.ts'

const outside = Annotation.define<boolean>()
const language = new Compartment()

const session = await orca.document!.session<string>()
const lineBreak = session.value.includes('\r\n') ? '\r\n' : '\n'

const status = document.getElementById('status') as HTMLElement
const notice = document.getElementById('notice') as HTMLElement

const view = new EditorView({
  parent: document.getElementById('editor') as HTMLElement,
  state: EditorState.create({
    doc: session.value,
    extensions: [
      EditorState.lineSeparator.of(lineBreak),
      EditorState.readOnly.of(session.readOnly),
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightSpecialChars(),
      history(),
      foldGutter(),
      drawSelection(),
      dropCursor(),
      EditorState.allowMultipleSelections.of(true),
      indentOnInput(),
      syntaxHighlighting(classHighlighter),
      bracketMatching(),
      closeBrackets(),
      autocompletion(),
      rectangularSelection(),
      crosshairCursor(),
      highlightActiveLine(),
      highlightSelectionMatches(),
      lintGutter(),
      language.of(javascript({ typescript: true, jsx: true })),
      keymap.of([
        ...closeBracketsKeymap,
        ...defaultKeymap,
        ...searchKeymap,
        ...historyKeymap,
        ...foldKeymap,
        ...completionKeymap,
        ...lintKeymap,
        indentWithTab
      ]),
      EditorView.updateListener.of((update) => {
        if (!update.docChanged) {
          return
        }
        const fromOutside = update.transactions.some((tr) => tr.annotation(outside))
        if (!fromOutside) {
          session.change(update.state.sliceDoc())
        }
        for (const tr of update.transactions) {
          if (tr.docChanged) {
            bridge.queue(lspChanges(tr))
          }
        }
      })
    ]
  })
})

const bridge = new Bridge(() => view.state.sliceDoc(), {
  opened: onOpened,
  diagnostics: (items) => view.dispatch(setDiagnostics(view.state, toDiagnostics(view.state.doc, items))),
  status: (server, state, detail) => {
    status.textContent = `${server}: ${state}`
    status.title = detail ?? ''
    status.dataset.state = state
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

applyTypography()
view.focus()
void bridge.open().catch((error: unknown) => {
  status.textContent = 'mood-editor: worker unavailable'
  console.warn('mood-editor: open failed', error)
})

function onOpened(result: OpenResult): void {
  if (result.mode === 'single-file') {
    const why =
      result.reason === 'tie'
        ? `The same text is in ${result.candidates.length} files, so mood-editor can't tell which one this is.`
        : "mood-editor can't find this file in a local workspace."
    notice.textContent = `Language features off. ${why}`
    notice.hidden = false
    status.textContent = 'single-file mode'
    return
  }
  notice.hidden = true
  const typescript = result.languageId.startsWith('typescript')
  const jsx = result.languageId.endsWith('react')
  view.dispatch({ effects: language.reconfigure(javascript({ typescript, jsx })) })
  status.title = result.path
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

function lspPosition(doc: Text, offset: number): Position {
  const line = doc.lineAt(offset)
  return { line: line.number - 1, character: offset - line.from }
}

function toDiagnostics(doc: Text, items: DiagnosticItem[]): Diagnostic[] {
  const offset = (position: Position) => {
    const lineNumber = Math.min(position.line + 1, doc.lines)
    const line = doc.line(lineNumber)
    return Math.min(line.from + position.character, line.to)
  }
  return items.map((item) => {
    const from = offset(item.range.start)
    const to = Math.max(from, offset(item.range.end))
    return {
      from,
      to,
      severity: item.severity === 'hint' ? 'hint' : item.severity,
      message: item.message,
      source: item.code ? `${item.source ?? ''} ${item.code}`.trim() : item.source
    }
  })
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
