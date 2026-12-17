import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, extname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { findExecutable } from '../env.ts'
import { foldersBetween, projectTypescript, typescriptRoot } from '../roots.ts'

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

export const SERVERS: ServerDef[] = [typescript, eslint, oxlint]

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

export function extensionsForHint(hint: string): Set<string> {
  const def = SERVERS.find((server) => server.id === hint) ?? typescript
  return new Set(Object.keys(def.extensions))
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
