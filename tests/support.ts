import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { assert, mockHost, type mountWorker } from 'orca/testing'
import { applyEdits } from '../src/diff.ts'
import { contentHash } from '../src/hash.ts'
import { javaHome } from '../src/worker/env.ts'
import { type FormatRequest, formatText } from '../src/worker/format.ts'

export type Worker = Awaited<ReturnType<typeof mountWorker>>
export type Opened = {
  mode: 'language'
  fileId: string
  path: string
  root: string
  languageId: string
  readOnly: boolean
  trust: string
  notice?: string
}
export type Item = { message: string; source?: string; code?: string; severity: string; range: Range }
export type Range = { start: { line: number; character: number }; end: { line: number; character: number } }
type Location = { uri?: string; targetUri?: string; range?: Range; targetSelectionRange?: Range }

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export function fixture(prefix: string, files: Record<string, string>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  for (const [path, text] of Object.entries(files)) {
    if (path.endsWith('/')) {
      mkdirSync(join(root, path), { recursive: true })
      continue
    }
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  return root
}

export function hostFor(root: string, storage?: Record<string, unknown>) {
  return mockHost({
    results: {
      'workspace.list': {
        workspaces: [{ id: 'w1', kind: 'folder', name: 'w', path: root, branch: null, hostId: null }],
        truncated: false
      },
      'workspace.readContext': { workspaceId: 'w1', branch: '', displayName: 'w', terminals: [] },
      'editor.open': { opened: true }
    },
    ...(storage ? { storage: storage as Record<string, never> } : {})
  })
}

export function query(text: string) {
  const bytes = Buffer.from(text)
  return { hash: contentHash(bytes), bytes: bytes.length }
}

export async function until<T>(read: () => T | undefined | null | false, ms = 120_000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const value = read()
    if (value) {
      return value
    }
    if (Date.now() > end) {
      throw new Error('timed out')
    }
    await sleep(200)
  }
}

// A formatter past the worker's budget is skipped and the text saves unformatted, as in Orca. A JVM
// formatter (ktfmt) misses 700 ms on a loaded machine, so only that miss is retried; null means
// every attempt missed it, and the caller checks the output with assertFormatsWithoutDeadline.
export async function formatOnTime<T>(worker: Worker, run: () => Promise<T>, attempts = 4): Promise<T | null> {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const seen = worker.logs.length
    const result = await run()
    const late = worker.logs.slice(seen).find((line) => / took longer than \d+ ms/.test(line))
    if (!late) {
      return result
    }
    console.log(`attempt ${attempt} missed the budget: ${late}`)
    await sleep(500)
  }
  return null
}

export async function assertFormatsWithoutDeadline(
  request: Omit<FormatRequest, 'timeoutMs' | 'lsp'>,
  by: string,
  expected: string
): Promise<void> {
  const result = await formatText({ ...request, timeoutMs: 60_000, lsp: null })
  assert.equal('by' in result ? result.by : result.skipped, by)
  assert.equal(applyEdits(request.text, result.edits), expected)
}

export async function eventually<T>(read: () => Promise<T | undefined | null | false>, ms = 120_000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const value = await read().catch(() => null)
    if (value) {
      return value
    }
    if (Date.now() > end) {
      throw new Error('timed out')
    }
    await sleep(500)
  }
}

export function itemsOf(worker: Worker, fileId: string): Item[] {
  const post = [...worker.posts]
    .reverse()
    .find((entry) => entry.event === 'diagnostics' && (entry.payload as { fileId: string }).fileId === fileId)
  return (post?.payload as { items: Item[] } | undefined)?.items ?? []
}

export function statusOf(worker: Worker, fileId: string, server: string): { state: string; detail?: string } | undefined {
  const post = [...worker.posts]
    .reverse()
    .find(
      (entry) =>
        entry.event === 'status' &&
        (entry.payload as { fileId: string }).fileId === fileId &&
        (entry.payload as { server: string }).server === server
    )
  return post?.payload as { state: string; detail?: string } | undefined
}

export async function definition(worker: Worker, fileId: string, line: number, character: number) {
  const answer = (await worker.request('lsp', {
    fileId,
    method: 'textDocument/definition',
    params: { position: { line, character } }
  })) as Location[] | Location | null
  const target = Array.isArray(answer) ? answer[0] : answer
  if (!target) {
    throw new Error('no definition yet')
  }
  return { uri: (target.targetUri ?? target.uri) as string, range: (target.targetSelectionRange ?? target.range) as Range }
}

// Servers answer definition with nothing, or fail, until they have indexed.
export async function definitionWhenIndexed(worker: Worker, fileId: string, line: number, character: number, ms = 120_000) {
  const end = Date.now() + ms
  for (;;) {
    try {
      return await definition(worker, fileId, line, character)
    } catch (error) {
      if (Date.now() > end) {
        throw error
      }
      await sleep(1000)
    }
  }
}

// Servers run in their own process groups, so they outlive the test unless they stop.
export async function assertNoChildren(): Promise<void> {
  const children = () => {
    try {
      return execFileSync('pgrep', ['-P', String(process.pid)], { encoding: 'utf8' }).trim().split('\n').filter(Boolean)
    } catch {
      return []
    }
  }
  const end = Date.now() + 15_000
  while (children().length > 0 && Date.now() < end) {
    await sleep(250)
  }
  const left = children()
  for (const pid of left) {
    try {
      process.kill(-Number(pid), 'SIGKILL')
    } catch {
      // already gone
    }
  }
  assert.deepEqual(left, [], 'every language server stops when the worker does')
}

export function gradleDaemons(): Map<string, string> {
  const daemons = new Map<string, string>()
  let pids: string[]
  try {
    pids = execFileSync('pgrep', ['-f', 'GradleDaemon'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean)
  } catch {
    return daemons
  }
  for (const pid of pids) {
    try {
      const command = execFileSync('ps', ['-p', pid, '-o', 'command='], { encoding: 'utf8' })
      daemons.set(pid, /\S*gradle-daemon-main-\S*\.jar/.exec(command)?.[0] ?? '')
    } catch {
      // exited meanwhile
    }
  }
  return daemons
}

// kotlin-lsp's Gradle import leaves a daemon behind, as IntelliJ's does. Each new one stops through
// its own distribution's `gradle --stop`, unless a daemon of that version ran before the test.
export function stopNewGradleDaemons(before: Map<string, string>): string[] {
  const stopped: string[] = []
  for (const [pid, jar] of gradleDaemons()) {
    if (before.has(pid)) {
      continue
    }
    const gradle = jar ? join(dirname(dirname(jar)), 'bin/gradle') : ''
    if (gradle && existsSync(gradle) && ![...before.values()].includes(jar)) {
      execFileSync(gradle, ['--stop'], {
        env: { ...process.env, JAVA_HOME: javaHome() ?? '' },
        stdio: 'ignore',
        timeout: 60_000
      })
    } else {
      process.kill(Number(pid), 'SIGTERM')
    }
    stopped.push(pid)
  }
  return stopped
}
