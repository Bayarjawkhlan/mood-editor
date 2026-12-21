import { execFileSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const MiB = 1024 * 1024

// A Git install copies every tracked file except .git, so the limits apply to `git ls-files`.
function tracked(): string[] | null {
  try {
    return execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean)
  } catch {
    return null
  }
}

test("what an install copies fits Orca's plugin limits", () => {
  const files = tracked()
  if (!files) {
    console.log('skipped: not a Git checkout')
    return
  }
  const sizes = new Map(files.map((file) => [file, statSync(join(ROOT, file)).size]))
  const total = [...sizes.values()].reduce((sum, size) => sum + size, 0)
  console.log(`${files.length} files, ${(total / MiB).toFixed(2)} MiB`)
  assert.ok(files.length <= 2000, `${files.length} files`)
  assert.ok(total <= 50 * MiB, `${total} bytes`)

  const stray = files.filter((file) => /(^|\/)(node_modules|\.orca|graft)\/|(^|\/)\.DS_Store$/.test(file))
  assert.deepEqual(stray, [])

  const manifest = JSON.parse(readFileSync(join(ROOT, 'orca-plugin.json'), 'utf8')) as {
    contributes: { customEditors: { entry: string }[]; panels: { entry: string }[] }
  }
  const entries = [...manifest.contributes.customEditors, ...manifest.contributes.panels].map((item) => item.entry)
  for (const entry of [...entries, 'editor/dist/main.js']) {
    assert.ok((sizes.get(entry) ?? Infinity) <= 10 * MiB, `${entry} is missing or over 10 MiB`)
  }
  for (const [file, size] of sizes) {
    if (['.ts', '.tsx', '.mts', '.jsx'].includes(extname(file))) {
      assert.ok(size <= MiB, `${file} is over 1 MiB`)
    }
  }
})

test('the worker and the panel import only node: builtins, orca and their own files', () => {
  const files = tracked()
  if (!files) {
    console.log('skipped: not a Git checkout')
    return
  }
  const shipped = files.filter((file) => /^src\/(worker\/.*|panel\/[^/]+|[^/]+)\.tsx?$/.test(file) && !file.endsWith('.check.ts'))
  const bad: string[] = []
  for (const file of shipped) {
    const text = readFileSync(join(ROOT, file), 'utf8')
    for (const match of text.matchAll(/^import\s+(type\s+)?[^'"]*?from\s+['"]([^'"]+)['"]|import\(['"]([^'"]+)['"]\)/gm)) {
      const isType = Boolean(match[1])
      const specifier = match[2] ?? match[3] ?? ''
      if (isType || specifier.startsWith('.') || specifier.startsWith('node:') || specifier === 'orca') {
        continue
      }
      bad.push(`${file}: ${specifier}`)
    }
  }
  assert.deepEqual(bad, [])
})
