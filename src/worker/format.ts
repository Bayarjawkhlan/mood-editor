import { spawn } from 'node:child_process'
import { accessSync, constants, existsSync, readFileSync } from 'node:fs'
import { dirname, extname, join } from 'node:path'
import { type TextEdit, textEdits } from '../diff.ts'
import { findExecutable } from './env.ts'
import { ruffBinary } from './lsp/servers.ts'
import { cargoEdition, foldersBetween } from './roots.ts'

export type ProjectFormatter = {
  kind: 'oxfmt' | 'biome' | 'prettier' | 'ruff' | 'rustfmt' | 'taplo'
  bin: string
  cwd: string
  edition?: string
}

type ScriptFormatter = Exclude<ProjectFormatter['kind'], 'ruff' | 'rustfmt' | 'taplo'>

const PYTHON_EXTENSIONS = ['.py', '.pyi']

const SCRIPT_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']

const CONFIGS: { kind: ScriptFormatter; files: string[]; extensions: string[] }[] = [
  {
    kind: 'oxfmt',
    files: ['.oxfmtrc.json', '.oxfmtrc.jsonc', 'oxfmt.config.ts', 'oxfmt.config.mts', 'oxfmt.config.js', 'oxfmt.config.mjs'],
    extensions: SCRIPT_EXTENSIONS
  },
  { kind: 'biome', files: ['biome.json', 'biome.jsonc'], extensions: SCRIPT_EXTENSIONS },
  {
    kind: 'prettier',
    files: [
      '.prettierrc',
      '.prettierrc.json',
      '.prettierrc.json5',
      '.prettierrc.yaml',
      '.prettierrc.yml',
      '.prettierrc.toml',
      '.prettierrc.js',
      '.prettierrc.cjs',
      '.prettierrc.mjs',
      '.prettierrc.ts',
      '.prettierrc.mts',
      '.prettierrc.cts',
      'prettier.config.js',
      'prettier.config.cjs',
      'prettier.config.mjs',
      'prettier.config.ts',
      'prettier.config.mts',
      'prettier.config.cts'
    ],
    extensions: SCRIPT_EXTENSIONS
  }
]

// The nearest folder with a formatter config decides; its binary must be the one the project
// installed, in a node_modules/.bin between the file and the server root.
export function projectFormatter(root: string, file: string): ProjectFormatter | null {
  const extension = extname(file)
  const folders = foldersBetween(root, file).reverse()
  for (const dir of folders) {
    const config = CONFIGS.find(
      (entry) => entry.extensions.includes(extension) && configured(dir, entry.kind, entry.files)
    )
    if (!config) {
      continue
    }
    const bin = installedBin(folders, config.kind)
    return bin ? { kind: config.kind, bin, cwd: dir } : null
  }
  return null
}

function configured(dir: string, kind: ScriptFormatter, files: string[]): boolean {
  if (kind === 'prettier' && packageHasPrettier(join(dir, 'package.json'))) {
    return true
  }
  const found = files.find((name) => existsSync(join(dir, name)))
  if (!found) {
    return false
  }
  return kind !== 'biome' || biomeFormats(join(dir, found))
}

function packageHasPrettier(packageJson: string): boolean {
  try {
    return (JSON.parse(readFileSync(packageJson, 'utf8')) as { prettier?: unknown }).prettier !== undefined
  } catch {
    return false
  }
}

// biome.jsonc may hold comments; when it does not parse, Biome's default (formatter on) holds.
function biomeFormats(config: string): boolean {
  try {
    const json = JSON.parse(readFileSync(config, 'utf8')) as { formatter?: { enabled?: unknown } }
    return json.formatter?.enabled !== false
  } catch {
    return true
  }
}

function installedBin(folders: string[], name: string): string | null {
  for (const dir of folders) {
    const candidate = join(dir, 'node_modules/.bin', name)
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // not installed here
    }
  }
  return null
}

export function formatterArgs(formatter: ProjectFormatter, file: string): string[] {
  switch (formatter.kind) {
    case 'oxfmt':
      return [`--stdin-filepath=${file}`]
    case 'biome':
      return ['format', `--stdin-file-path=${file}`]
    case 'prettier':
      return ['--stdin-filepath', file]
    case 'ruff':
      return ['format', '--stdin-filename', file, '-']
    case 'rustfmt':
      return ['--emit', 'stdout', ...(formatter.edition ? ['--edition', formatter.edition] : [])]
    case 'taplo':
      return ['fmt', '-']
  }
}

export function runFormatter(
  formatter: ProjectFormatter,
  file: string,
  text: string,
  options: { path: string; timeoutMs: number }
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(formatter.bin, formatterArgs(formatter, file), {
      cwd: formatter.cwd,
      env: { ...process.env, PATH: options.path },
      stdio: ['pipe', 'pipe', 'pipe']
    })
    const out: Buffer[] = []
    const err: Buffer[] = []
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`${formatter.kind} took longer than ${options.timeoutMs} ms`))
    }, options.timeoutMs)
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk))
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) {
        resolve(Buffer.concat(out).toString('utf8'))
      } else {
        const message = Buffer.concat(err).toString('utf8').trim().split('\n')[0]
        reject(new Error(`${formatter.kind} exited with ${code}${message ? `: ${message}` : ''}`))
      }
    })
    child.stdin.on('error', () => {})
    child.stdin.end(text)
  })
}

export type FormatRequest = {
  workspaceRoot: string
  root: string
  file: string
  text: string
  trusted: boolean
  path: string
  timeoutMs: number
  // The language server's textDocument/formatting for this text, when one is ready.
  lsp: (() => Promise<TextEdit[] | null>) | null
}

export type FormatResult = { edits: TextEdit[]; by: string } | { edits: []; skipped: string }

// One formatter for Mood tabs and the save hook, so both give the same output. A project's own
// formatter is the repo's code, so it runs only in a trusted repo; ruff, rustfmt and taplo run
// none, so they always may.
export async function formatText(request: FormatRequest): Promise<FormatResult> {
  const formatter = chooseFormatter(request)
  if (formatter) {
    const formatted = await runFormatter(formatter, request.file, request.text, {
      path: request.path,
      timeoutMs: request.timeoutMs
    })
    return { edits: textEdits(request.text, formatted), by: formatter.kind }
  }
  if (!request.lsp) {
    return { edits: [], skipped: 'no formatter ready' }
  }
  const edits = await request.lsp()
  return { edits: edits ?? [], by: 'language server' }
}

function chooseFormatter(request: FormatRequest): ProjectFormatter | null {
  const extension = extname(request.file)
  if (PYTHON_EXTENSIONS.includes(extension)) {
    const bin = ruffBinary(request)
    return bin ? { kind: 'ruff', bin, cwd: request.root } : null
  }
  // Both read their config from the folder they run in, upwards, as they do on the command line.
  if (extension === '.rs') {
    const bin = findExecutable('rustfmt', request.path)
    const edition = cargoEdition(request.file, request.workspaceRoot)
    return bin ? { kind: 'rustfmt', bin, cwd: dirname(request.file), ...(edition ? { edition } : {}) } : null
  }
  if (extension === '.toml') {
    const bin = findExecutable('taplo', request.path)
    return bin ? { kind: 'taplo', bin, cwd: dirname(request.file) } : null
  }
  return request.trusted ? projectFormatter(request.root, request.file) : null
}

// The hook gets no editor settings, so it reads the file's own indentation.
export function detectIndent(text: string): { tabSize: number; insertSpaces: boolean } {
  let smallest = 0
  for (const match of text.matchAll(/^([ \t]+)\S/gm)) {
    if (match[1].startsWith('\t')) {
      return { tabSize: 4, insertSpaces: false }
    }
    const width = match[1].length
    if (smallest === 0 || width < smallest) {
      smallest = width
    }
  }
  return { tabSize: smallest === 4 ? 4 : 2, insertSpaces: true }
}
