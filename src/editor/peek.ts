import { javascript } from '@codemirror/lang-javascript'
import { syntaxHighlighting } from '@codemirror/language'
import { EditorState } from '@codemirror/state'
import { EditorView, keymap, lineNumbers } from '@codemirror/view'
import { classHighlighter } from '@lezer/highlight'
import type { NavigateResult } from '../protocol.ts'

type Peek = Extract<NavigateResult, { opened: 'peek' }>

let open: { view: EditorView; dom: HTMLElement } | null = null

export function closePeek(): void {
  open?.view.destroy()
  open?.dom.remove()
  open = null
}

// Orca opens tabs only for files inside a workspace; a definition elsewhere (the global
// TypeScript's lib files, say) shows here, read-only, over the editor.
export function showPeek(peek: Peek, onClose: () => void): void {
  closePeek()
  const dom = document.createElement('div')
  dom.id = 'peek'
  const header = document.createElement('div')
  header.className = 'peek-header'
  const title = document.createElement('span')
  title.className = 'peek-title'
  title.textContent = peek.path
  title.title = peek.path
  const note = document.createElement('span')
  note.className = 'peek-note'
  note.textContent = peek.truncated ? 'read-only · part of the file' : 'read-only'
  const close = document.createElement('button')
  close.type = 'button'
  close.className = 'bar-button'
  close.textContent = 'Close'
  const done = () => {
    closePeek()
    onClose()
  }
  close.addEventListener('click', done)
  header.append(title, note, close)
  const body = document.createElement('div')
  body.className = 'peek-body'
  dom.append(header, body)
  document.getElementById('editor')?.append(dom)

  const typescript = /\.[mc]?tsx?$/.test(peek.path)
  const view = new EditorView({
    parent: body,
    state: EditorState.create({
      doc: peek.text,
      extensions: [
        EditorState.readOnly.of(true),
        lineNumbers({ formatNumber: (line) => String(line + peek.firstLine) }),
        syntaxHighlighting(classHighlighter),
        javascript({ typescript, jsx: /x$/.test(peek.path) }),
        keymap.of([{ key: 'Escape', run: () => (done(), true) }])
      ]
    })
  })
  open = { view, dom }
  const line = Math.min(Math.max(peek.range.start.line - peek.firstLine + 1, 1), view.state.doc.lines)
  const from = view.state.doc.line(line).from + peek.range.start.character
  view.dispatch({
    selection: { anchor: Math.min(from, view.state.doc.length) },
    effects: EditorView.scrollIntoView(Math.min(from, view.state.doc.length), { y: 'center' })
  })
  view.focus()
}
