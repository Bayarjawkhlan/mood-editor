import { spawn } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, extname, isAbsolute, join, resolve } from 'node:path'
import type { DiagnosticItem, Severity } from '../protocol.ts'
import { findExecutable } from './env.ts'
import type { ServerContext } from './lsp/servers.ts'
import { foldersBetween } from './roots.ts'

// Linters with no language server: they run on the saved file and report JSON. Ported from
// mood-code's src-tauri/src/lsp/lint.rs.
export type SaveLinter = {
  id: string
  name: string
  // Like ServerDef.needsTrust; neither of these runs code from the repo.
  needsTrust: boolean
  extensions: string[]
  // `untrusted`: this repo's config would make the linter do something only a trusted repo may.
  command(context: ServerContext): { command: string; args: string[] } | { missing: string } | { untrusted: string }
  parse(output: string, file: string, cwd: string): Finding[]
}

// 1-based, as the linters report them.
export type Finding = { line: number; column: number | null; severity: Severity; message: string; code?: string }

const LINT_TIMEOUT_MS = 30_000

const KTLINT_INSTALL = 'brew install ktlint'

const ktlint: SaveLinter = {
  id: 'ktlint',
  name: 'ktlint',
  needsTrust: false,
  extensions: ['.kt', '.kts'],
  command({ path, file }) {
    const command = findExecutable('ktlint', path)
    // ktlint 2 logs to stdout, ahead of the report, unless told not to.
    return command
      ? { command, args: ['--log-level=none', '--reporter=json', file] }
      : { missing: `ktlint is not on PATH. Install it with: ${KTLINT_INSTALL}` }
  },
  parse(output, file, cwd) {
    const found: Finding[] = []
    for (const entry of asArray(jsonOf(output))) {
      if (!sameFile(String(entry.file ?? ''), cwd, file)) {
        continue
      }
      for (const error of asArray(entry.errors)) {
        const line = positive(error.line)
        if (line === null) {
          continue
        }
        found.push({
          line,
          column: positive(error.column),
          severity: 'warning',
          message: String(error.message ?? ''),
          ...(typeof error.rule === 'string' ? { code: error.rule } : {})
        })
      }
    }
    return found
  }
}

const SWIFTLINT_INSTALL = 'brew install swiftlint'

const swiftlint: SaveLinter = {
  id: 'swiftlint',
  name: 'SwiftLint',
  needsTrust: false,
  extensions: ['.swift'],
  command({ path, file, root, trusted }) {
    const command = findExecutable('swiftlint', path)
    if (command && !trusted && remoteSwiftlintConfig(root, file)) {
      return { untrusted: 'SwiftLint runs once you allow this repo: its .swiftlint.yml fetches a config from the network.' }
    }
    return command
      ? { command, args: ['lint', '--reporter', 'json', '--quiet', file] }
      : { missing: `swiftlint is not on PATH. Install it with: ${SWIFTLINT_INSTALL}` }
  },
  parse(output, file, cwd) {
    const found: Finding[] = []
    for (const entry of asArray(jsonOf(output))) {
      const line = positive(entry.line)
      if (line === null || (entry.file && !sameFile(String(entry.file), cwd, file))) {
        continue
      }
      found.push({
        line,
        column: positive(entry.character),
        severity: severityOf(String(entry.severity ?? '')),
        message: String(entry.reason ?? ''),
        ...(typeof entry.rule_id === 'string' ? { code: entry.rule_id } : {})
      })
    }
    return found
  }
}

const SWIFTLINT_CONFIGS = ['.swiftlint.yml', '.swiftlint.yaml']

// parent_config and child_config may name a URL, which SwiftLint downloads; a local one is followed.
export function remoteSwiftlintConfig(root: string, file: string): boolean {
  const queue = foldersBetween(root, file).flatMap((dir) => SWIFTLINT_CONFIGS.map((name) => join(dir, name)))
  const seen = new Set<string>()
  while (queue.length > 0 && seen.size < 50) {
    const config = queue.shift() as string
    if (seen.has(config)) {
      continue
    }
    seen.add(config)
    let text: string
    try {
      text = readFileSync(config, 'utf8')
    } catch {
      continue
    }
    for (const match of text.matchAll(/^\s*(?:parent|child)_config\s*:\s*["']?([^"'#\s]+)/gm)) {
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(match[1])) {
        return true
      }
      queue.push(resolve(dirname(config), match[1]))
    }
  }
  return false
}

export const SAVE_LINTERS: SaveLinter[] = [ktlint, swiftlint]

export function saveLintersFor(context: ServerContext): SaveLinter[] {
  const extension = extname(context.file)
  return SAVE_LINTERS.filter((linter) => linter.extensions.includes(extension) && (context.trusted || !linter.needsTrust))
}

// Runs in the server root, where the linter's config usually sits, and maps the findings onto
// the text it linted.
export async function runSaveLinter(
  linter: SaveLinter,
  command: { command: string; args: string[] },
  context: ServerContext
): Promise<DiagnosticItem[]> {
  const output = await run(command, context.root, context.path)
  const findings = linter.parse(output, context.file, context.root)
  const text = await readFile(context.file, 'utf8').catch(() => '')
  return toDiagnostics(findings, text, linter.name)
}

export function toDiagnostics(findings: Finding[], text: string, source: string): DiagnosticItem[] {
  const lines = text.split('\n')
  return findings.map((finding) => {
    const line = finding.line - 1
    const content = (lines[line] ?? '').replace(/\r$/, '')
    let start: number
    let end: number
    if (finding.column === null) {
      start = content.length - content.trimStart().length
      end = content.length
    } else {
      start = Math.min(finding.column - 1, content.length)
      const word = /^\w+/.exec(content.slice(start))?.[0].length ?? 0
      end = Math.min(content.length, start + Math.max(word, 1))
    }
    return {
      range: { start: { line, character: start }, end: { line, character: Math.max(start, end) } },
      severity: finding.severity,
      message: finding.message,
      source,
      ...(finding.code ? { code: finding.code } : {})
    }
  })
}

// Both exit non-zero when they find something, so only a report that does not parse fails.
function run(command: { command: string; args: string[] }, cwd: string, path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command.command, command.args, {
      cwd,
      env: { ...process.env, PATH: path },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    const out: Buffer[] = []
    const err: Buffer[] = []
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`${command.command} took longer than ${LINT_TIMEOUT_MS} ms`))
    }, LINT_TIMEOUT_MS)
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk))
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      const stdout = Buffer.concat(out).toString('utf8')
      if (code === 0 || jsonStart(stdout) >= 0) {
        resolve(stdout)
        return
      }
      const message = Buffer.concat(err).toString('utf8').trim().split('\n')[0]
      reject(new Error(`${command.command} exited with ${code}${message ? `: ${message}` : ''}`))
    })
  })
}

// The report opens on a line of its own; a log line before it may hold brackets too.
function jsonStart(output: string): number {
  return /^\s*[[{]/m.exec(output)?.index ?? -1
}

function jsonOf(output: string): unknown {
  const start = jsonStart(output)
  if (start < 0) {
    return []
  }
  return JSON.parse(output.slice(start))
}

type Entry = Record<string, unknown>

function asArray(value: unknown): Entry[] {
  return Array.isArray(value) ? value.filter((item): item is Entry => typeof item === 'object' && item !== null) : []
}

function positive(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null
}

function severityOf(text: string): Severity {
  const lower = text.toLowerCase()
  return lower === 'error' ? 'error' : lower === 'info' || lower === 'information' ? 'info' : 'warning'
}

function sameFile(reported: string, cwd: string, file: string): boolean {
  const absolute = isAbsolute(reported) ? reported : join(cwd, reported)
  if (absolute === file) {
    return true
  }
  try {
    return realpathSync(absolute) === realpathSync(file)
  } catch {
    return false
  }
}
