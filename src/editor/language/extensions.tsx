import { syntaxTree } from '@codemirror/language'
import { Facet, Prec, RangeSet, StateEffect, StateField } from '@codemirror/state'
import type { EditorState, Extension, Range } from '@codemirror/state'
import {
  Decoration,
  EditorView,
  GutterMarker,
  ViewPlugin,
  closeHoverTooltips,
  gutter,
  hasHoverTooltips,
  hoverTooltip,
  keymap,
  showTooltip
} from '@codemirror/view'
import type { DecorationSet, Tooltip, ViewUpdate } from '@codemirror/view'
import type { ReactNode } from 'react'
import { DefinitionPicker } from './components/definition-picker.tsx'
import { HoverCard } from './components/hover-card.tsx'
import {
  diagnosticsAt,
  mapDiagnostics,
  markRange,
  nextDiagnostic,
  stringContentRange,
  toOffset,
  urlRangeAt,
  worstSeverity
} from './protocol.ts'
import { renderInto } from './render.tsx'
import type { DefinitionTarget, EditorDiagnostic, HoverContent, Severity } from './types.ts'
import { definitionsAt, diagnosticsFor, hoverAt, isEnabled, onDiagnostics, serverRootOf } from './client.ts'

const HOVER_DELAY_MS = 300

// `reveal` opens a target in another file; the worker decides between a new tab and a read-only peek.
type LanguageContext = {
  path: string
  reveal: (target: DefinitionTarget) => void
  references: (view: EditorView, pos: number) => void
}

const languageContext = Facet.define<LanguageContext, LanguageContext | null>({
  combine: (values) => values[0] ?? null
})

const reactTooltip = (pos: number, end: number, render: (view: EditorView) => ReactNode): Tooltip => ({
  pos,
  end,
  above: true,
  create: (view) => {
    const dom = document.createElement('div')
    dom.className = 'cm-lsp-card'
    const unmount = renderInto(dom, render(view))
    return { dom, destroy: unmount }
  }
})

const setPinned = StateEffect.define<Tooltip | null>()

// A card opened by a command or F8 rather than the pointer; any edit or cursor move closes it.
const pinnedTooltip = StateField.define<Tooltip | null>({
  create: () => null,
  update: (value, transaction) => {
    for (const effect of transaction.effects) if (effect.is(setPinned)) return effect.value
    return transaction.docChanged || transaction.selection ? null : value
  },
  provide: (field) => showTooltip.from(field)
})

const closeCards = (view: EditorView) => {
  view.dispatch({ effects: [setPinned.of(null), closeHoverTooltips] })
  view.focus()
}

const cardTooltip = (
  from: number,
  to: number,
  content: HoverContent | null,
  problems: ReadonlyArray<EditorDiagnostic>
): Tooltip =>
  reactTooltip(from, to, (view) => (
    <HoverCard content={content} diagnostics={problems} onClose={() => closeCards(view)} />
  ))

const hasContent = (content: HoverContent | null) => Boolean(content?.signature ?? content?.docs)

const hoverCardAt = async (view: EditorView, pos: number) => {
  const context = view.state.facet(languageContext)
  if (!context || !isEnabled()) return null
  const problems = diagnosticsAt(diagnosticsFor(context.path), pos)
  const content = await hoverAt(context.path, pos).catch(() => null)
  if (!hasContent(content) && problems.length === 0) return null
  const word = view.state.wordAt(pos)
  const from = Math.min(word?.from ?? pos, ...problems.map((problem) => problem.from))
  const to = Math.max(word?.to ?? pos, ...problems.map((problem) => problem.to))
  return cardTooltip(from, to, hasContent(content) ? content : null, problems)
}

export const showMessage = (view: EditorView, pos: number, text: string) =>
  view.dispatch({
    effects: setPinned.of(reactTooltip(pos, pos, () => <p className='lsp-message'>{text}</p>))
  })

const showCardAt = async (view: EditorView, pos: number) => {
  const tooltip = await hoverCardAt(view, pos)
  if (tooltip) view.dispatch({ effects: setPinned.of(tooltip) })
}

const SEVERITY_ORDER: Record<Severity, number> = { error: 0, warning: 1, info: 2, hint: 3 }

const markOf = (diagnostic: EditorDiagnostic) =>
  Decoration.mark({
    class: [
      `cm-diagnostic cm-diagnostic-${diagnostic.severity}`,
      diagnostic.unnecessary ? 'cm-diagnostic-unnecessary' : '',
      diagnostic.deprecated ? 'cm-diagnostic-deprecated' : ''
    ].join(' ')
  })

class SeverityMarker extends GutterMarker {
  constructor(readonly severity: Severity) {
    super()
  }

  eq(other: SeverityMarker) {
    return other.severity === this.severity
  }

  toDOM() {
    const dot = document.createElement('span')
    dot.className = `cm-diagnostic-dot cm-diagnostic-dot-${this.severity}`
    return dot
  }
}

const MARKERS: Record<Severity, SeverityMarker> = {
  error: new SeverityMarker('error'),
  warning: new SeverityMarker('warning'),
  info: new SeverityMarker('info'),
  hint: new SeverityMarker('hint')
}

const refreshDiagnostics = StateEffect.define<null>()

// Hints and unused code only fade the text; the gutter and the scrollbar mark real problems.
const isProblem = (diagnostic: EditorDiagnostic) => diagnostic.severity !== 'hint'

const diagnosticsPlugin = ViewPlugin.fromClass(
  class {
    items: ReadonlyArray<EditorDiagnostic>
    decorations: DecorationSet = Decoration.none
    markers: RangeSet<GutterMarker> = RangeSet.empty
    ruler: HTMLElement
    stop: () => void
    isDestroyed = false

    constructor(readonly view: EditorView) {
      const path = view.state.facet(languageContext)?.path ?? null
      this.items = path ? diagnosticsFor(path) : []
      this.ruler = document.createElement('div')
      this.ruler.className = 'cm-diagnostic-ruler'
      this.ruler.setAttribute('aria-hidden', 'true')
      view.dom.appendChild(this.ruler)
      this.build()
      this.stop = onDiagnostics((changed) => {
        if (changed !== path) return
        // Diagnostics arrive outside any editor update, but a listener may still run inside one.
        queueMicrotask(() => {
          if (!this.isDestroyed) view.dispatch({ effects: refreshDiagnostics.of(null) })
        })
      })
    }

    update(update: ViewUpdate) {
      const refreshed = update.transactions.some((tr) => tr.effects.some((effect) => effect.is(refreshDiagnostics)))
      if (refreshed) {
        const path = update.state.facet(languageContext)?.path
        this.items = path ? diagnosticsFor(path) : []
      } else if (update.docChanged) {
        this.items = mapDiagnostics(this.items, update.changes)
      } else {
        return
      }
      this.build()
    }

    build() {
      const { doc } = this.view.state
      const marks: Array<Range<Decoration>> = []
      const worst = new Map<number, Severity>()
      for (const item of this.items) {
        const range = markRange(doc, item.from, item.to)
        if (range) marks.push(markOf(item).range(range.from, range.to))
        if (!isProblem(item)) continue
        const line = doc.lineAt(item.from).from
        worst.set(line, worstSeverity([item.severity, worst.get(line) ?? item.severity]) ?? item.severity)
      }
      this.decorations = Decoration.set(marks, true)
      this.markers = RangeSet.of(
        [...worst].map(([line, severity]) => MARKERS[severity].range(line)),
        true
      )
      const problems = this.items
        .filter(isProblem)
        .sort((a, b) => SEVERITY_ORDER[b.severity] - SEVERITY_ORDER[a.severity])
      this.ruler.replaceChildren(
        ...problems.map((item) => {
          const mark = document.createElement('div')
          mark.className = `cm-diagnostic-ruler-mark cm-diagnostic-ruler-${item.severity}`
          mark.style.top = `${((doc.lineAt(item.from).number - 1) / Math.max(doc.lines, 1)) * 100}%`
          return mark
        })
      )
    }

    destroy() {
      this.isDestroyed = true
      this.stop()
      this.ruler.remove()
    }
  },
  { decorations: (plugin) => plugin.decorations }
)

const diagnosticsGutter = Prec.high(
  gutter({
    class: 'cm-diagnostic-gutter',
    markers: (view) => view.plugin(diagnosticsPlugin)?.markers ?? RangeSet.empty,
    initialSpacer: () => MARKERS.error
  })
)

const setLink = StateEffect.define<{ from: number; to: number } | null>()

const linkMark = Decoration.mark({ class: 'cm-definition-link' })

const linkField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update: (value, transaction) => {
    for (const effect of transaction.effects) {
      if (effect.is(setLink))
        return effect.value ? Decoration.set([linkMark.range(effect.value.from, effect.value.to)]) : Decoration.none
    }
    return transaction.docChanged ? Decoration.none : value
  },
  provide: (field) => EditorView.decorations.from(field)
})

const STRING_NODE = /string/i

const urlAt = (state: EditorState, pos: number) => {
  const line = state.doc.lineAt(pos)
  const match = urlRangeAt(line.text, pos - line.from)
  return match ? { from: line.from + match.from, to: line.from + match.to, url: match.url } : null
}

// The whole target under the pointer: a URL, a module or path string, else the name.
const linkRangeAt = (state: EditorState, pos: number) => {
  const url = urlAt(state, pos)
  if (url) return url
  for (let node = syntaxTree(state).resolveInner(pos, 1); node.parent; node = node.parent) {
    if (!STRING_NODE.test(node.type.name)) continue
    const range = stringContentRange(state.sliceDoc(node.from, node.to), node.from)
    if (range && range.from <= pos && pos <= range.to) return range
    break
  }
  return state.wordAt(pos)
}

// Holding ⌘ turns the target under the pointer into a link, as in VS Code.
const linkPlugin = ViewPlugin.fromClass(
  class {
    pointer: { x: number; y: number } | null = null
    isMetaDown = false
    shown: string | null = null

    constructor(readonly view: EditorView) {
      window.addEventListener('keydown', this.handleKey)
      window.addEventListener('keyup', this.handleKey)
      window.addEventListener('blur', this.handleBlur)
    }

    handleKey = (event: KeyboardEvent) => {
      if (event.key !== 'Meta') return
      this.isMetaDown = event.type === 'keydown'
      this.sync()
    }

    handleBlur = () => {
      this.isMetaDown = false
      this.sync()
    }

    sync() {
      const pos = this.isMetaDown && this.pointer ? this.view.posAtCoords(this.pointer) : null
      const link = pos === null ? null : linkRangeAt(this.view.state, pos)
      const key = link ? `${link.from}:${link.to}` : null
      if (key === this.shown) return
      this.shown = key
      this.view.dispatch({ effects: setLink.of(link ? { from: link.from, to: link.to } : null) })
    }

    destroy() {
      window.removeEventListener('keydown', this.handleKey)
      window.removeEventListener('keyup', this.handleKey)
      window.removeEventListener('blur', this.handleBlur)
    }
  },
  {
    eventHandlers: {
      mousemove(event) {
        this.pointer = { x: event.clientX, y: event.clientY }
        this.isMetaDown = event.metaKey
        this.sync()
      },
      mouseleave() {
        this.pointer = null
        this.sync()
      }
    }
  }
)

const relativeLabel = (root: string | null, path: string) =>
  root && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path

const openTarget = (view: EditorView, context: LanguageContext, target: DefinitionTarget) => {
  if (target.path !== context.path) {
    context.reveal(target)
    return
  }
  const { doc } = view.state
  const from = toOffset(doc, target.range.start)
  const to = Math.max(from, toOffset(doc, target.range.end))
  view.dispatch({
    selection: { anchor: from, head: to },
    effects: EditorView.scrollIntoView(from, { y: 'center' }),
    userEvent: 'select.definition'
  })
  view.focus()
}

const goToDefinition = async (view: EditorView, pos: number) => {
  const context = view.state.facet(languageContext)
  if (!context || !isEnabled()) return
  let targets: Array<DefinitionTarget>
  try {
    targets = await definitionsAt(context.path, pos)
  } catch (error) {
    const reason = String(error instanceof Error ? error.message : error)
    return showMessage(view, pos, `Could not find the definition: ${reason}`)
  }
  const [only] = targets
  if (!only) return showMessage(view, pos, 'No definition found')
  if (targets.length === 1) return openTarget(view, context, only)
  const root = serverRootOf(context.path)
  const items = targets.map((target) => ({
    label: relativeLabel(root, target.path),
    line: target.range.start.line + 1
  }))
  view.dispatch({
    effects: setPinned.of(
      reactTooltip(pos, pos, () => (
        <DefinitionPicker
          items={items}
          onPick={(index) => {
            const target = targets[index]
            view.dispatch({ effects: setPinned.of(null) })
            if (target) openTarget(view, context, target)
          }}
          onClose={() => closeCards(view)}
        />
      ))
    )
  })
}

export const goToDefinitionAtCursor = (view: EditorView) => void goToDefinition(view, view.state.selection.main.head)

export const hasLanguageFeatures = (view: EditorView) => view.state.facet(languageContext) !== null && isEnabled()

const definitionClick = Prec.high(
  EditorView.domEventHandlers({
    mousedown: (event, view) => {
      if (!event.metaKey || event.altKey || event.shiftKey || event.ctrlKey || event.button !== 0) return false
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY })
      const url = pos === null ? null : urlAt(view.state, pos)
      if (url) {
        event.preventDefault()
        orca.shell
          ?.openExternal(url.url)
          .catch((error: unknown) => showMessage(view, pos ?? 0, `Could not open the page: ${String(error)}`))
        return true
      }
      if (pos === null || !hasLanguageFeatures(view)) return false
      event.preventDefault()
      view.dispatch({ selection: { anchor: pos } })
      void goToDefinition(view, pos)
      return true
    },
    keydown: (event, view) => {
      if (event.key !== 'Escape') return false
      if (!view.state.field(pinnedTooltip, false) && !hasHoverTooltips(view.state)) return false
      closeCards(view)
      return true
    }
  })
)

const theme = EditorView.theme({
  '.cm-diagnostic-error': {
    textDecoration: 'underline wavy var(--code-error)',
    textDecorationSkipInk: 'none',
    textUnderlineOffset: '3px'
  },
  '.cm-diagnostic-warning': {
    textDecoration: 'underline wavy var(--code-warning)',
    textDecorationSkipInk: 'none',
    textUnderlineOffset: '3px'
  },
  '.cm-diagnostic-info': {
    textDecoration: 'underline wavy var(--code-info)',
    textDecorationSkipInk: 'none',
    textUnderlineOffset: '3px'
  },
  '.cm-diagnostic-hint:not(.cm-diagnostic-unnecessary)': {
    textDecoration: 'underline dotted var(--muted-foreground)',
    textUnderlineOffset: '3px'
  },
  '.cm-diagnostic-unnecessary': { opacity: '0.55' },
  '.cm-diagnostic-deprecated': { textDecoration: 'line-through' },
  '.cm-diagnostic-gutter .cm-gutterElement': { display: 'flex', alignItems: 'center', justifyContent: 'center' },
  '.cm-diagnostic-dot': { display: 'block', width: '7px', height: '7px', borderRadius: '50%' },
  '.cm-diagnostic-dot-error': { backgroundColor: 'var(--code-error)' },
  '.cm-diagnostic-dot-warning': { backgroundColor: 'var(--code-warning)' },
  '.cm-diagnostic-dot-info': { backgroundColor: 'var(--code-info)' },
  '.cm-diagnostic-ruler': {
    position: 'absolute',
    top: '0',
    right: '0',
    bottom: '0',
    width: '6px',
    pointerEvents: 'none',
    zIndex: '3'
  },
  '.cm-diagnostic-ruler-mark': { position: 'absolute', left: '0', right: '0', height: '3px' },
  '.cm-diagnostic-ruler-error': { backgroundColor: 'var(--code-error)' },
  '.cm-diagnostic-ruler-warning': { backgroundColor: 'var(--code-warning)' },
  '.cm-diagnostic-ruler-info': { backgroundColor: 'var(--code-info)' },
  '.cm-definition-link': { textDecoration: 'underline', cursor: 'pointer', color: 'var(--code-function)' },
  '.cm-tooltip:has(> .cm-lsp-card), .cm-tooltip.cm-lsp-card': {
    padding: '0',
    borderRadius: '6px',
    overflow: 'hidden',
    boxShadow: '0 4px 16px rgb(0 0 0 / 0.2)',
    fontFamily: 'var(--font-sans)'
  }
})

export const languageFeatures = (
  path: string,
  reveal: LanguageContext['reveal'],
  references: LanguageContext['references']
): Extension => [
  languageContext.of({ path, reveal, references }),
  hoverTooltip(hoverCardAt, { hoverTime: HOVER_DELAY_MS, hideOn: (transaction) => transaction.docChanged }),
  pinnedTooltip,
  diagnosticsPlugin,
  diagnosticsGutter,
  linkField,
  linkPlugin,
  definitionClick,
  theme
]

const moveToProblem = (view: EditorView, step: 1 | -1) => {
  const context = view.state.facet(languageContext)
  if (!context) return
  const problem = nextDiagnostic(diagnosticsFor(context.path).filter(isProblem), view.state.selection.main.head, step)
  if (!problem) return
  view.dispatch({
    selection: { anchor: problem.from },
    effects: EditorView.scrollIntoView(problem.from, { y: 'center' })
  })
  void showCardAt(view, problem.from)
}

// mood-code registers these as app commands; in a Mood tab the frame's own keymap is the only route.
const command = (action: (view: EditorView) => void) => (view: EditorView) => {
  if (!hasLanguageFeatures(view)) return false
  action(view)
  return true
}

export const languageKeymap = keymap.of([
  { key: 'F12', run: command(goToDefinitionAtCursor) },
  {
    key: 'Shift-F12',
    run: command((view) => view.state.facet(languageContext)?.references(view, view.state.selection.main.head))
  },
  { key: 'Mod-k Mod-i', run: command((view) => void showCardAt(view, view.state.selection.main.head)) },
  { key: 'F8', run: command((view) => moveToProblem(view, 1)) },
  { key: 'Shift-F8', run: command((view) => moveToProblem(view, -1)) }
])
