import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ServerContext, ServerDef } from '../src/worker/lsp/servers.ts'

// A language server in a few lines of Node. FAKE_PIDS gets its pid (and its child's); the other
// switches make it misbehave the ways real servers do.
const FAKE_SERVER = `
const { spawn } = require('node:child_process')
const { appendFileSync } = require('node:fs')
const env = process.env
const pids = (pid) => env.FAKE_PIDS && appendFileSync(env.FAKE_PIDS, pid + '\\n')
pids(process.pid)
if (env.FAKE_IGNORE_TERM) process.on('SIGTERM', () => {})
if (env.FAKE_CHILD) {
  const child = spawn('/bin/sleep', ['300'], { stdio: 'ignore' })
  pids(child.pid)
}
let buffer = Buffer.alloc(0)
const send = (message) => {
  const body = Buffer.from(JSON.stringify(message))
  process.stdout.write('Content-Length: ' + body.length + '\\r\\n\\r\\n')
  process.stdout.write(body)
}
process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk])
  for (;;) {
    const head = buffer.indexOf('\\r\\n\\r\\n')
    if (head < 0) return
    const length = Number(/Content-Length: (\\d+)/i.exec(buffer.subarray(0, head).toString())[1])
    if (buffer.length < head + 4 + length) return
    const message = JSON.parse(buffer.subarray(head + 4, head + 4 + length).toString())
    buffer = buffer.subarray(head + 4 + length)
    if (message.method === 'initialize' && !env.FAKE_HANG_INIT) {
      send({ jsonrpc: '2.0', id: message.id, result: { capabilities: { textDocumentSync: 2, hoverProvider: true } } })
      if (env.FAKE_CRASH_AFTER_MS) setTimeout(() => process.exit(7), Number(env.FAKE_CRASH_AFTER_MS))
    }
    if (message.method === 'textDocument/hover') send({ jsonrpc: '2.0', id: message.id, result: { contents: 'hi' } })
    if (message.method === 'shutdown') send({ jsonrpc: '2.0', id: message.id, result: null })
    if (message.method === 'exit' && !env.FAKE_IGNORE_EXIT) process.exit(0)
  }
})
`

export type FakeOptions = {
  hangInitialize?: boolean
  ignoreExit?: boolean
  ignoreTerm?: boolean
  child?: boolean
  crashAfterMs?: number
}

export function fakeServer(options: FakeOptions = {}, overrides: Partial<ServerDef> = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mood-fake-')))
  const pidFile = join(dir, 'pids')
  writeFileSync(pidFile, '')
  const starts: ServerContext[] = []
  const def: ServerDef = {
    id: 'fake',
    name: 'fake',
    role: 'main',
    needsTrust: false,
    install: '',
    extensions: { '.ts': 'typescript' },
    root: (workspaceRoot) => workspaceRoot,
    applies: () => true,
    command: (context) => {
      starts.push(context)
      return { command: process.execPath, args: ['-e', FAKE_SERVER] }
    },
    initializationOptions: () => ({}),
    settings: () => ({}),
    env: () => ({
      FAKE_PIDS: pidFile,
      ...(options.hangInitialize ? { FAKE_HANG_INIT: '1' } : {}),
      ...(options.ignoreExit ? { FAKE_IGNORE_EXIT: '1' } : {}),
      ...(options.ignoreTerm ? { FAKE_IGNORE_TERM: '1' } : {}),
      ...(options.child ? { FAKE_CHILD: '1' } : {}),
      ...(options.crashAfterMs ? { FAKE_CRASH_AFTER_MS: String(options.crashAfterMs) } : {})
    }),
    ...overrides
  }
  const pids = () =>
    existsSync(pidFile)
      ? readFileSync(pidFile, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map(Number)
      : []
  return { def, starts, pids, alive: () => pids().filter(isAlive) }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  // A child that exited but was not yet reaped by its parent still answers signal 0.
  try {
    return !execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim().startsWith('Z')
  } catch {
    return false
  }
}

export async function waitFor(check: () => boolean, ms = 10_000): Promise<boolean> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) {
      return false
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return true
}

export function killAll(pids: number[]): void {
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // gone
    }
  }
}
