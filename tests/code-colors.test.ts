// The expected colours are what Orca's Source view shows for this code under the Ocean theme.
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { assert, test } from 'orca/testing'

// Orca's test loader refuses packages imported from src/, so the module is bundled as it ships.
const outfile = join(mkdtempSync(join(tmpdir(), 'mood-colors-')), 'colors.mjs')
await build({
  stdin: {
    contents: [
      "export { ensureSyntaxTree } from '@codemirror/language'",
      "export { EditorState } from '@codemirror/state'",
      "export { highlightTree } from '@lezer/highlight'",
      "export { codeHighlighters, contextColors } from './src/editor/code-colors.ts'",
      "export { syntaxFor } from './src/editor/syntax.ts'"
    ].join('\n'),
    resolveDir: fileURLToPath(new URL('..', import.meta.url))
  },
  outfile,
  bundle: true,
  format: 'esm'
})
const { ensureSyntaxTree, EditorState, highlightTree, codeHighlighters, contextColors, syntaxFor } = (await import(
  pathToFileURL(outfile).href
)) as Pick<typeof import('@codemirror/language'), 'ensureSyntaxTree'> &
  Pick<typeof import('@codemirror/state'), 'EditorState'> &
  Pick<typeof import('@lezer/highlight'), 'highlightTree'> &
  typeof import('../src/editor/code-colors.ts') &
  Pick<typeof import('../src/editor/syntax.ts'), 'syntaxFor'>

function colorsOf(language: string, doc: string): (text: string, nth?: number) => string {
  const state = EditorState.create({ doc, extensions: [syntaxFor(language)] })
  const tree = ensureSyntaxTree(state, doc.length, 10_000)
  assert.ok(tree)
  const classes: string[] = Array.from({ length: doc.length }, () => 'none')
  highlightTree(tree, codeHighlighters, (from, to, name) => classes.fill(name.replace('tok-', ''), from, to))
  for (const range of contextColors(state, 0, doc.length)) {
    classes.fill(range.class.replace('code-', ''), range.from, range.to)
  }
  return (text, nth = 0) => {
    let at = doc.indexOf(text)
    for (let i = 0; i < nth; i++) {
      at = doc.indexOf(text, at + 1)
    }
    assert.ok(at >= 0, text)
    return classes[at]
  }
}

test('TypeScript is coloured as in the Source view', () => {
  const at = colorsOf(
    'typescriptreact',
    [
      "import { NotFoundError } from '@/errors'",
      'export const getRouter = () => {',
      '  const client = createClient()',
      '  const router = create({',
      '    ...client.defaults,',
      '    scroll: true, stale: 0, // text',
      '    error: RouteError,',
      '    dehydrate: () => ({ cache: JSON.stringify(client.extract()) }),',
      '    hydrate: (cache) => client.restore(cache as unknown)',
      '  })',
      '  return <Page title="x"><div /></Page>',
      '}',
      'interface Register { router: ReturnType<typeof getRouter> }'
    ].join('\n')
  )
  const expected: [string, string, number?][] = [
    ['import', 'keyword'], ['NotFoundError', 'type'], ["'@/errors'", 'string'], ['=>', 'keyword'],
    ['getRouter', 'variable'], ['client', 'variable'], ['createClient', 'function'], ['=', 'operator'],
    ['...', 'operator'], ['.defaults', 'plain'], ['defaults', 'property'], ['scroll', 'property'], ['true', 'constant'],
    ['0', 'constant'], ['// text', 'comment'], ['RouteError', 'type'], ['JSON', 'type'], ['stringify', 'function'],
    ['restore', 'function'], ['as unknown', 'keyword'], ['unknown', 'type'], ['return', 'keyword'], ['Page', 'type'],
    ['title', 'attribute'], ['"x"', 'string'], ['div', 'tag'], ['interface', 'keyword'], ['Register', 'type'],
    ['ReturnType', 'type'], ['<typeof', 'operator'], ['typeof', 'keyword'],
    ['{', 'bracket-0'], ['() => {', 'bracket-0'], ['{', 'bracket-0', 1], ['()\n', 'bracket-1'], ['({\n', 'bracket-1'], ['{\n    ...', 'bracket-2']
  ]
  for (const [text, color, nth] of expected) {
    assert.equal(at(text, nth), color, `${text} is ${at(text, nth)}`)
  }
})

test('brackets keep their depth when only the middle of a file is visible', () => {
  const doc = `const a = [\n${'  { b: [1] },\n'.repeat(50)}]\n`
  const state = EditorState.create({ doc, extensions: [syntaxFor('typescript')] })
  ensureSyntaxTree(state, doc.length, 10_000)
  const from = doc.indexOf('{', 300)
  const whole = contextColors(state, 0, doc.length).filter((range) => range.from >= from && range.to <= from + 40)
  assert.ok(whole.length > 4)
  assert.deepEqual(contextColors(state, from, from + 40), whole)
})

test('stylesheets, JSON and Python use the theme too', () => {
  const css = colorsOf('css', '.card:hover { color: red; width: 10px; }')
  assert.deepEqual(['card', 'hover', 'color', 'red', '10', 'px'].map((text) => css(text)), ['attribute', 'escape', 'plain', 'constant', 'constant', 'variable'])
  const json = colorsOf('json', '{ "key": "value", "on": true }')
  assert.deepEqual(['"key"', '"value"', 'true', '{'].map((text) => json(text)), ['property', 'string', 'constant', 'bracket-0'])
  const python = colorsOf('python', 'def run(x):\n    return print(x)\n')
  assert.deepEqual(['def', 'run', 'print'].map((text) => python(text)), ['keyword', 'function', 'function'])
})
