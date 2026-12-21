import { syntaxHighlighting, syntaxTree } from '@codemirror/language'
import type { EditorState, Extension } from '@codemirror/state'
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view'
import { tagHighlighter, tags as t } from '@lezer/highlight'

type SyntaxNode = ReturnType<typeof syntaxTree>['topNode']
type NodeType = SyntaxNode['type']

const isStylesheet = (top: NodeType) => top.name === 'StyleSheet' || top.name === 'Styles'

const code = tagHighlighter(
  [
    { tag: [t.keyword, t.function(t.punctuation), t.special(t.brace)], class: 'tok-keyword' },
    { tag: [t.typeName, t.className, t.namespace, t.self], class: 'tok-type' },
    { tag: [t.function(t.variableName), t.function(t.propertyName), t.macroName], class: 'tok-function' },
    { tag: [t.variableName, t.labelName], class: 'tok-variable' },
    { tag: t.propertyName, class: 'tok-property' },
    { tag: [t.string, t.attributeValue], class: 'tok-string' },
    { tag: t.regexp, class: 'tok-regexp' },
    { tag: t.escape, class: 'tok-escape' },
    { tag: [t.number, t.bool, t.null, t.atom], class: 'tok-constant' },
    { tag: t.comment, class: 'tok-comment' },
    { tag: t.operator, class: 'tok-operator' },
    // A child of `operator` in Lezer, but plain punctuation in the theme.
    { tag: t.derefOperator, class: 'tok-plain' },
    { tag: t.tagName, class: 'tok-tag' },
    { tag: t.attributeName, class: 'tok-attribute' },
    { tag: t.invalid, class: 'tok-invalid' }
  ],
  { scope: (top) => !isStylesheet(top) }
)

const stylesheet = tagHighlighter(
  [
    { tag: [t.keyword, t.operatorKeyword], class: 'tok-keyword' },
    { tag: t.tagName, class: 'tok-tag' },
    { tag: t.className, class: 'tok-attribute' },
    { tag: t.constant(t.className), class: 'tok-escape' },
    { tag: [t.labelName, t.function(t.variableName)], class: 'tok-function' },
    { tag: [t.variableName, t.unit], class: 'tok-variable' },
    { tag: t.propertyName, class: 'tok-plain' },
    { tag: t.string, class: 'tok-string' },
    { tag: [t.number, t.atom, t.color], class: 'tok-constant' },
    { tag: t.comment, class: 'tok-comment' },
    { tag: t.logicOperator, class: 'tok-operator' },
    { tag: t.invalid, class: 'tok-invalid' }
  ],
  { scope: isStylesheet }
)

export const codeHighlighters = [code, stylesheet]

const OPENING = new Set(['(', '[', '{'])
const CLOSING = new Set([')', ']', '}'])
const BRACKET_COLORS = 3
const NAMES = new Set(['VariableName', 'VariableDefinition', 'JSXIdentifier'])

export type ColorRange = { from: number; to: number; class: string }

// Only what a grammar's tags cannot say: how deep a bracket is nested, and that a capitalised
// name is coloured as a type.
export function contextColors(state: EditorState, from: number, to: number): ColorRange[] {
  const tree = syntaxTree(state)
  const ranges: ColorRange[] = []
  let depth = bracketsOpenAt(tree.resolveInner(from, -1), from)
  tree.iterate({
    from,
    to,
    enter: (node) => {
      if (node.to <= from || node.from >= to) {
        return
      }
      if (OPENING.has(node.name)) {
        ranges.push({ from: node.from, to: node.to, class: bracketClass(depth++) })
      } else if (CLOSING.has(node.name)) {
        depth = Math.max(0, depth - 1)
        ranges.push({ from: node.from, to: node.to, class: bracketClass(depth) })
      } else if (node.name === 'Spread' || ((node.name === '<' || node.name === '>') && /^Type(Arg|Param)List$/.test(node.node.parent?.name ?? ''))) {
        ranges.push({ from: node.from, to: node.to, class: 'code-operator' })
      } else if (NAMES.has(node.name) && /^_*[A-Z]/.test(state.sliceDoc(node.from, Math.min(node.to, node.from + 16)))) {
        ranges.push({ from: node.from, to: node.to, class: 'code-type' })
      }
    }
  })
  return ranges
}

const bracketClass = (depth: number) => `code-bracket-${depth % BRACKET_COLORS}`

function bracketsOpenAt(inner: SyntaxNode, pos: number): number {
  let open = 0
  for (let node: SyntaxNode | null = inner; node; node = node.parent) {
    // The top node can have a child per line of the file and never holds a bracket itself.
    if (!node.parent) {
      break
    }
    let unclosed = 0
    for (let child = node.firstChild; child && child.to <= pos; child = child.nextSibling) {
      if (OPENING.has(child.name)) {
        unclosed++
      } else if (CLOSING.has(child.name)) {
        unclosed--
      }
    }
    open += Math.max(0, unclosed)
  }
  return open
}

function decorate(view: EditorView): DecorationSet {
  return Decoration.set(
    view.visibleRanges.flatMap(({ from, to }) =>
      contextColors(view.state, from, to).map((range) => Decoration.mark({ class: range.class }).range(range.from, range.to))
    )
  )
}

const contextPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet
    constructor(view: EditorView) {
      this.decorations = decorate(view)
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.viewportChanged || syntaxTree(update.startState) !== syntaxTree(update.state)) {
        this.decorations = decorate(update.view)
      }
    }
  },
  { decorations: (plugin) => plugin.decorations }
)

export const codeColors: Extension = [...codeHighlighters.map((highlighter) => syntaxHighlighting(highlighter)), contextPlugin]
