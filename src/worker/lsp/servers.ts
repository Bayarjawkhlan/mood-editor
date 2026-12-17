import { accessSync, constants, existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, extname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { findExecutable } from '../env.ts'
import { foldersBetween, projectTypescript, pythonRoot, pythonVenv, sitePackages, typescriptRoot } from '../roots.ts'

export type ServerContext = { workspaceRoot: string; root: string; file: string; path: string; trusted: boolean }

export type ServerDef = {
  id: string
  name: string
  // `main` answers hover, definition, completion and formatting; a `linter` only adds diagnostics.
  role: 'main' | 'linter'
  // A linter runs the repo's own code (config, plugins), so it never starts in an untrusted repo.
  needsTrust: boolean
  install: string
  extensions: Record<string, string>
  root(workspaceRoot: string, file: string): string
  applies(context: ServerContext): boolean
  // The program and its arguments, or why it can't start.
  command(context: ServerContext): { command: string; args: string[] } | { missing: string }
  initializationOptions(context: ServerContext): unknown
  settings(context: ServerContext): Record<string, unknown>
}

const SCRIPT_LANGUAGES: Record<string, string> = {
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.tsx': 'typescriptreact',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'javascriptreact'
}

const TYPESCRIPT_INSTALL = 'npm i -g typescript-language-server typescript@6'

const typescript: ServerDef = {
  id: 'typescript',
  name: 'typescript-language-server',
  role: 'main',
  needsTrust: false,
  install: TYPESCRIPT_INSTALL,
  extensions: SCRIPT_LANGUAGES,
  root: typescriptRoot,
  applies: () => true,
  command({ path, trusted }) {
    const command = findExecutable('typescript-language-server', path)
    if (!command) {
      return { missing: `typescript-language-server is not on PATH. Install it with: ${TYPESCRIPT_INSTALL}` }
    }
    // Without a path, typescript-language-server loads the workspace's own TypeScript.
    if (!trusted && !globalTsserver(path)) {
      return { missing: `An untrusted repo uses the global TypeScript, and none is installed. Install it with: ${TYPESCRIPT_INSTALL}` }
    }
    return { command, args: ['--stdio'] }
  },
  initializationOptions({ workspaceRoot, file, path, trusted }) {
    const project = trusted ? projectTypescript(workspaceRoot, file) : null
    const fallback = globalTsserver(path)
    const chosen = project ? join(project, 'tsserver.js') : trusted ? null : fallback
    return {
      hostInfo: 'mood-editor',
      tsserver: {
        ...(chosen ? { path: chosen } : {}),
        ...(fallback ? { fallbackPath: fallback } : {})
      }
    }
  },
  settings: () => ({})
}

const ESLINT_CONFIGS = [
  'eslint.config.js',
  'eslint.config.mjs',
  'eslint.config.cjs',
  'eslint.config.ts',
  'eslint.config.mts',
  'eslint.config.cts',
  '.eslintrc',
  '.eslintrc.js',
  '.eslintrc.cjs',
  '.eslintrc.json',
  '.eslintrc.yaml',
  '.eslintrc.yml'
]

const ESLINT_INSTALL = 'npm i -g vscode-langservers-extracted'

const eslint: ServerDef = {
  id: 'eslint',
  name: 'ESLint',
  role: 'linter',
  needsTrust: true,
  install: ESLINT_INSTALL,
  extensions: SCRIPT_LANGUAGES,
  root: typescriptRoot,
  applies: ({ workspaceRoot, file }) =>
    foldersBetween(workspaceRoot, file).some(
      (dir) => ESLINT_CONFIGS.some((name) => existsSync(join(dir, name))) || packageHasKey(join(dir, 'package.json'), 'eslintConfig')
    ),
  command({ path }) {
    const command = findExecutable('vscode-eslint-language-server', path)
    return command
      ? { command, args: ['--stdio'] }
      : { missing: `vscode-eslint-language-server is not on PATH. Install it with: ${ESLINT_INSTALL}` }
  },
  initializationOptions: () => ({}),
  // vscode-eslint reads all of these through workspace/configuration and fails without them.
  settings: ({ root }) => ({
    validate: 'on',
    packageManager: 'npm',
    useESLintClass: false,
    experimental: {},
    codeAction: {
      disableRuleComment: { enable: false, location: 'separateLine' },
      showDocumentation: { enable: false }
    },
    codeActionOnSave: { enable: false, mode: 'all' },
    format: false,
    quiet: false,
    onIgnoredFiles: 'off',
    options: {},
    rulesCustomizations: [],
    run: 'onType',
    problems: { shortenToSingleLine: false },
    nodePath: null,
    workingDirectory: { mode: 'location' },
    workspaceFolder: { uri: pathToFileURL(root).href, name: root }
  })
}

const OXLINT_CONFIGS = ['.oxlintrc.json', 'oxlint.config.ts']

const OXLINT_INSTALL = 'pnpm add -D oxlint (in the project)'

const oxlint: ServerDef = {
  id: 'oxlint',
  name: 'oxlint',
  role: 'linter',
  needsTrust: true,
  install: OXLINT_INSTALL,
  extensions: SCRIPT_LANGUAGES,
  root: typescriptRoot,
  applies: ({ workspaceRoot, file }) =>
    foldersBetween(workspaceRoot, file).some((dir) => OXLINT_CONFIGS.some((name) => existsSync(join(dir, name)))),
  // The project's own oxlint first, so its version matches the config; older ones ship the
  // server as a separate binary.
  command({ root, file, path }) {
    for (const dir of foldersBetween(root, file).reverse()) {
      const bin = join(dir, 'node_modules/.bin')
      if (existsSync(join(bin, 'oxlint'))) {
        return { command: join(bin, 'oxlint'), args: ['--lsp'] }
      }
      if (existsSync(join(bin, 'oxc_language_server'))) {
        return { command: join(bin, 'oxc_language_server'), args: [] }
      }
    }
    const global = findExecutable('oxlint', path)
    return global ? { command: global, args: ['--lsp'] } : { missing: `oxlint is not installed. Install it with: ${OXLINT_INSTALL}` }
  },
  initializationOptions: ({ root }) => [{ workspaceUri: pathToFileURL(root).href, options: { run: 'onType' } }],
  settings: () => ({})
}

const PYTHON_LANGUAGES: Record<string, string> = { '.py': 'python', '.pyi': 'python' }

const PYRIGHT_INSTALL = 'npm i -g pyright'

// The project's interpreter is the uv venv's; pyright runs it to read sys.path, so it is used
// only in a trusted repo. An untrusted one gets the venv's site-packages as plain search paths.
const pyright: ServerDef = {
  id: 'pyright',
  name: 'pyright',
  role: 'main',
  needsTrust: false,
  install: PYRIGHT_INSTALL,
  extensions: PYTHON_LANGUAGES,
  root: pythonRoot,
  applies: () => true,
  command({ path }) {
    const command = findExecutable('pyright-langserver', path)
    return command
      ? { command, args: ['--stdio'] }
      : { missing: `pyright-langserver is not on PATH. Install it with: ${PYRIGHT_INSTALL}` }
  },
  initializationOptions: () => ({}),
  settings({ workspaceRoot, root, trusted }) {
    const venv = pythonVenv(workspaceRoot, root)
    return {
      python: {
        ...(venv && trusted ? { pythonPath: join(venv, 'bin/python') } : {}),
        analysis: {
          autoSearchPaths: true,
          useLibraryCodeForTypes: true,
          diagnosticMode: 'openFilesOnly',
          ...(venv && !trusted ? { extraPaths: sitePackages(venv) } : {})
        }
      }
    }
  }
}

const RUFF_INSTALL = 'uv tool install ruff'

const ruff: ServerDef = {
  id: 'ruff',
  name: 'Ruff',
  role: 'linter',
  // Ruff reads its config but runs no project code; untrusted, it also skips the uv backend.
  needsTrust: false,
  install: RUFF_INSTALL,
  extensions: PYTHON_LANGUAGES,
  root: pythonRoot,
  applies: () => true,
  command(context) {
    const command = ruffBinary(context)
    if (!command) {
      return { missing: `ruff is not on PATH. Install it with: ${RUFF_INSTALL}` }
    }
    return { command, args: context.trusted ? ['server'] : ['server', '--untrusted-workspace'] }
  },
  initializationOptions: () => ({}),
  settings: () => ({})
}

// The project's own ruff in a trusted repo, so its version matches the config; else PATH's.
export function ruffBinary(context: { workspaceRoot: string; root: string; trusted: boolean; path: string }): string | null {
  const venv = context.trusted ? pythonVenv(context.workspaceRoot, context.root) : null
  if (venv && isExecutable(join(venv, 'bin/ruff'))) {
    return join(venv, 'bin/ruff')
  }
  return findExecutable('ruff', context.path)
}

export const SERVERS: ServerDef[] = [typescript, eslint, oxlint, pyright, ruff]

// customEditors ids in orca-plugin.json: which files a tab of each may hold, and the language it
// highlights before its file is known.
const EDITORS: Record<string, { server: ServerDef; languageId: string }> = {
  typescript: { server: typescript, languageId: 'typescriptreact' },
  python: { server: pyright, languageId: 'python' }
}

export function extensionsForEditor(editor: string): Set<string> {
  const defs = EDITORS[editor] ? [EDITORS[editor].server] : SERVERS.filter((def) => def.role === 'main')
  return new Set(defs.flatMap((def) => Object.keys(def.extensions)))
}

export function languageForEditor(editor: string): string | undefined {
  return EDITORS[editor]?.languageId
}

export function mainServerFor(file: string): { def: ServerDef; languageId: string } | null {
  const extension = extname(file)
  for (const def of SERVERS) {
    const languageId = def.extensions[extension]
    if (def.role === 'main' && languageId) {
      return { def, languageId }
    }
  }
  return null
}

export function lintersFor(context: ServerContext): ServerDef[] {
  const extension = extname(context.file)
  return SERVERS.filter(
    (def) => def.role === 'linter' && def.extensions[extension] && (context.trusted || !def.needsTrust) && def.applies(context)
  )
}

function isExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function packageHasKey(packageJson: string, key: string): boolean {
  try {
    return (JSON.parse(readFileSync(packageJson, 'utf8')) as Record<string, unknown>)[key] !== undefined
  } catch {
    return false
  }
}

// TypeScript 7 ships no tsserver.js, so the fallback is the TypeScript installed beside the
// language server itself (the README installs typescript@6 globally for this).
export function globalTsserver(path: string): string | null {
  const cli = findExecutable('typescript-language-server', path)
  if (!cli) {
    return null
  }
  try {
    const packageDir = dirname(dirname(realpathSync(cli)))
    const candidate = join(dirname(packageDir), 'typescript/lib/tsserver.js')
    return existsSync(candidate) ? candidate : null
  } catch {
    return null
  }
}
