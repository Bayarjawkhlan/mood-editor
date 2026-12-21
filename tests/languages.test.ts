// JSON, CSS, HTML and YAML each against their real server: one diagnostic in, cleared after a fix.
// Tailwind's completions join the HTML server's in a project with a Tailwind config.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { assert, mountWorker, test } from 'orca/testing'
import { findExecutable, toolPath } from '../src/worker/env.ts'
import * as main from '../src/worker/main.ts'
import { trustKey } from '../src/worker/trust.ts'
import { type Opened, type Range, assertNoChildren, eventually, fixture, hostFor, itemsOf, query, until } from './support.ts'

const PATH = toolPath()

type Case = {
  server: string
  file: string
  text: string
  // The broken part and what replaces it.
  broken: string
  fixed: string
  expect: RegExp
}

const CASES: Case[] = [
  { server: 'vscode-json-language-server', file: 'config/settings.json', text: '{\n  "a": 1\n  "b": 2\n}\n', broken: '1\n', fixed: '1,\n', expect: /comma/i },
  { server: 'vscode-css-language-server', file: 'styles/site.css', text: '.card {\n  colr: red;\n}\n', broken: 'colr', fixed: 'color', expect: /unknown property/i },
  {
    server: 'vscode-html-language-server',
    file: 'site/index.html',
    text: '<!doctype html>\n<html>\n  <head>\n    <style>\n      .card { colr: red; }\n    </style>\n  </head>\n  <body></body>\n</html>\n',
    broken: 'colr',
    fixed: 'color',
    expect: /unknown property/i
  },
  { server: 'yaml-language-server', file: 'deploy/app.yaml', text: 'name: api\nname: web\n', broken: 'name: web', fixed: 'port: 80', expect: /unique/i }
]

function rangeOf(text: string, part: string): Range {
  const offset = text.indexOf(part)
  const before = text.slice(0, offset).split('\n')
  const start = { line: before.length - 1, character: before[before.length - 1].length }
  const lines = part.split('\n')
  const end =
    lines.length === 1
      ? { line: start.line, character: start.character + part.length }
      : { line: start.line + lines.length - 1, character: lines[lines.length - 1].length }
  return { start, end }
}

for (const entry of CASES) {
  test(`${entry.server}: one diagnostic, cleared after a fix`, async () => {
    if (!findExecutable(entry.server, PATH)) {
      console.log(`skipped: ${entry.server} not on PATH`)
      return
    }
    const root = fixture('mood-lang-', { [entry.file]: entry.text })
    const worker = await mountWorker(main, { host: hostFor(root) })
    try {
      const opened = (await worker.request('open', query(entry.text))) as Opened
      assert.equal(opened.mode, 'language')
      assert.equal(opened.path, join(root, entry.file))
      const found = await until(() => itemsOf(worker, opened.fileId).find((item) => entry.expect.test(item.message)), 60_000)
      assert.ok(found.severity === 'error' || found.severity === 'warning')

      const next = entry.text.replace(entry.broken, entry.fixed)
      const answer = await worker.request('change', {
        fileId: opened.fileId,
        version: 2,
        changes: [{ range: rangeOf(entry.text, entry.broken), text: entry.fixed }],
        length: next.length
      })
      assert.deepEqual(answer, { ok: true })
      await until(() => itemsOf(worker, opened.fileId).length === 0 && worker.posts.some((post) => post.event === 'diagnostics'), 60_000)
    } finally {
      await worker.deactivate()
      await assertNoChildren()
    }
  })
}

const PAGE = '<!doctype html>\n<html>\n  <body>\n    <div class="bg-"></div>\n  </body>\n</html>\n'

// Tailwind 4 keeps its config in CSS; without node_modules the server uses the tailwindcss it bundles.
test('Tailwind: its class completions join the HTML server in a trusted project with a config', async () => {
  if (!findExecutable('tailwindcss-language-server', PATH) || !findExecutable('vscode-html-language-server', PATH)) {
    console.log('skipped: tailwindcss-language-server or vscode-html-language-server not on PATH')
    return
  }
  const root = fixture('mood-tw-', {
    'package.json': JSON.stringify({ name: 'site', private: true, devDependencies: { tailwindcss: '^4.1.0' } }),
    'src/app.css': '@import "tailwindcss";\n',
    'src/index.html': PAGE
  })
  const worker = await mountWorker(main, { host: hostFor(root, { trust: { [trustKey(root)]: 'allow' } }) })
  try {
    const opened = (await worker.request('open', { ...query(PAGE), path: join(root, 'src/index.html') })) as Opened
    assert.equal(opened.mode, 'language')
    await until(() => worker.posts.some((post) => post.event === 'status' && (post.payload as { server: string; state: string }).server === 'Tailwind CSS' && (post.payload as { state: string }).state === 'ready'), 60_000)
    const position = { line: 3, character: PAGE.split('\n')[3].indexOf('bg-') + 3 }
    const list = await eventually(async () => {
      const answer = (await worker.request('lsp', {
        fileId: opened.fileId,
        method: 'textDocument/completion',
        params: { position, context: { triggerKind: 1 } }
      })) as { items: { label: string; data?: { moodServer?: string } }[] } | null
      return answer?.items.some((item) => item.label === 'bg-red-500') ? answer : null
    }, 90_000)
    const red = list.items.find((item) => item.label === 'bg-red-500')
    assert.equal(red?.data?.moodServer, 'tailwind', 'Tailwind items are tagged so resolve goes back to it')

    const resolved = (await worker.request('lsp', { fileId: opened.fileId, method: 'completionItem/resolve', params: red as never })) as {
      label: string
      data?: { moodServer?: string }
      documentation?: unknown
      detail?: string
    }
    assert.equal(resolved.label, 'bg-red-500')
    assert.equal(resolved.data?.moodServer, 'tailwind')
    assert.ok(resolved.documentation || resolved.detail, 'Tailwind resolves the item with its CSS')

    const status = [...worker.posts]
      .reverse()
      .find((post) => post.event === 'status' && (post.payload as { server: string }).server === 'HTML' && (post.payload as { features?: unknown }).features) as
      | { payload: { features: { completion: { triggers: string[] } } } }
      | undefined
    assert.ok(status?.payload.features.completion.triggers.includes('-'), "the tab's completion triggers include Tailwind's")
    assert.ok(readFileSync(join(root, 'src/index.html'), 'utf8') === PAGE)
  } finally {
    await worker.deactivate()
    await assertNoChildren()
  }
})
