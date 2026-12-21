import { execFileSync } from 'node:child_process'
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { findExecutable, javaHome, xcrunFind } from '../env.ts'
import {
  foldersBetween,
  gradleRoot,
  projectTypescript,
  pythonRoot,
  pythonVenv,
  rustRoot,
  sitePackages,
  swiftRoot,
  typescriptRoot,
  xcodeProjects
} from '../roots.ts'

export type ServerContext = { workspaceRoot: string; root: string; file: string; path: string; trusted: boolean }

export type ServerDef = {
  id: string
  name: string
  // `main` answers hover, definition, completion and formatting; a `linter` only adds diagnostics;
  // an `assist` adds diagnostics and its completions and hovers join the main server's.
  role: 'main' | 'linter' | 'assist'
  // The server runs the repo's own code (linter config and plugins, Gradle scripts, SwiftPM
  // manifests), so it never starts in an untrusted repo.
  needsTrust: boolean
  // Sent textDocument/didSave when the file changes on disk: rust-analyzer runs clippy then.
  didSave?: boolean
  install: string
  extensions: Record<string, string>
  root(workspaceRoot: string, file: string): string
  applies(context: ServerContext): boolean
  // The program and its arguments, or why it can't start.
  command(context: ServerContext): { command: string; args: string[] } | { missing: string }
  initializationOptions(context: ServerContext): unknown
  settings(context: ServerContext): Record<string, unknown>
  env?(context: ServerContext): Record<string, string>
  // Notifications sent right after `initialized`.
  afterInitialized?(context: ServerContext): { method: string; params: unknown }[]
  // What the tab shows when the root lacks something the server needs.
  notice?(root: string): string | null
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

const RUST_ANALYZER_INSTALL = 'rustup component add rust-analyzer'

// Untrusted, it does not start: it runs `cargo metadata` and `rustc -vV` in the repo, so the
// repo's rust-toolchain.toml picks the binaries and its .cargo/config.toml can wrap rustc.
const rustAnalyzer: ServerDef = {
  id: 'rust-analyzer',
  name: 'rust-analyzer',
  role: 'main',
  needsTrust: true,
  didSave: true,
  install: RUST_ANALYZER_INSTALL,
  extensions: { '.rs': 'rust' },
  root: (workspaceRoot, file) => rustRoot(workspaceRoot, file),
  applies: () => true,
  command({ root, path }) {
    const command = findExecutable('rust-analyzer', path)
    if (!command || !rustupHas(command, 'rust-analyzer', root, path)) {
      return { missing: `rust-analyzer is not installed. Install it with: ${RUST_ANALYZER_INSTALL}` }
    }
    return { command, args: [] }
  },
  initializationOptions: ({ trusted }) => rustAnalyzerConfig(trusted),
  settings: ({ trusted }) => ({ 'rust-analyzer': rustAnalyzerConfig(trusted) })
}

// Build scripts, proc macros and clippy all compile and run the repo's own code.
function rustAnalyzerConfig(trusted: boolean): Record<string, unknown> {
  return {
    check: { command: 'clippy' },
    checkOnSave: trusted,
    cargo: { buildScripts: { enable: trusted } },
    procMacro: { enable: trusted }
  }
}

// ~/.cargo/bin holds rustup's proxy for rust-analyzer even when the component is not installed,
// and the proxy then exits at once.
function rustupHas(command: string, tool: string, cwd: string, path: string): boolean {
  const rustup = join(dirname(command), 'rustup')
  let proxy: boolean
  try {
    // rustup links its proxies to itself, by symlink or by hard link.
    proxy = basename(realpathSync(command)) === 'rustup' || statSync(command).ino === statSync(rustup).ino
  } catch {
    proxy = false
  }
  if (!proxy) {
    return true
  }
  try {
    execFileSync(rustup, ['which', tool], {
      cwd,
      env: { ...process.env, PATH: path, RUSTUP_AUTO_INSTALL: '0' },
      stdio: 'ignore',
      timeout: 5000
    })
    return true
  } catch {
    return false
  }
}

const TAPLO_INSTALL = 'brew install taplo'

const taplo: ServerDef = {
  id: 'taplo',
  name: 'Taplo',
  role: 'main',
  // Taplo reads the repo's .taplo.toml and schemas but runs none of its code.
  needsTrust: false,
  install: TAPLO_INSTALL,
  extensions: { '.toml': 'toml' },
  root: (workspaceRoot) => workspaceRoot,
  applies: () => true,
  command({ path }) {
    const command = findExecutable('taplo', path)
    return command ? { command, args: ['lsp', 'stdio'] } : { missing: `taplo is not on PATH. Install it with: ${TAPLO_INSTALL}` }
  },
  initializationOptions: () => ({}),
  settings: () => ({})
}

const KOTLIN_LSP_INSTALL = 'brew install JetBrains/utils/kotlin-lsp'

// Untrusted, it does not start: with Gradle import off (`buildTools: ""`) it analyses nothing.
const kotlinLsp: ServerDef = {
  id: 'kotlin-lsp',
  name: 'kotlin-lsp',
  role: 'main',
  needsTrust: true,
  install: KOTLIN_LSP_INSTALL,
  extensions: { '.kt': 'kotlin', '.kts': 'kotlin' },
  root: gradleRoot,
  applies: () => true,
  command({ path }) {
    const command = findExecutable('kotlin-lsp', path)
    return command
      ? { command, args: ['--stdio'] }
      : { missing: `kotlin-lsp is not on PATH. Install it with: ${KOTLIN_LSP_INSTALL}` }
  },
  initializationOptions: () => ({}),
  settings: () => ({}),
  env(): Record<string, string> {
    const home = javaHome()
    return home ? { JAVA_HOME: home } : {}
  }
}

const SOURCEKIT_INSTALL = 'Xcode, then: sudo xcode-select -s /Applications/Xcode.app'

// SwiftPM compiles and runs Package.swift, and a buildServer.json names a program to start.
const sourcekitLsp: ServerDef = {
  id: 'sourcekit-lsp',
  name: 'sourcekit-lsp',
  role: 'main',
  needsTrust: true,
  install: SOURCEKIT_INSTALL,
  extensions: { '.swift': 'swift' },
  root: swiftRoot,
  applies: () => true,
  command({ path }) {
    const xcrun = findExecutable('xcrun', path)
    if (xcrun && xcrunFind('sourcekit-lsp', path)) {
      return { command: xcrun, args: ['sourcekit-lsp'] }
    }
    const command = findExecutable('sourcekit-lsp', path)
    return command ? { command, args: [] } : { missing: `sourcekit-lsp is not installed. Install ${SOURCEKIT_INSTALL}` }
  },
  initializationOptions: () => ({}),
  settings: () => ({}),
  notice: xcodeNotice
}

// sourcekit-lsp sees an Xcode project's targets only through a build server; a package needs none.
export function xcodeNotice(root: string): string | null {
  if (['Package.swift', 'buildServer.json', '.bsp'].some((name) => existsSync(join(root, name)))) {
    return null
  }
  const project = xcodeProjects(root)[0]
  if (!project) {
    return null
  }
  const flag = project.endsWith('.xcworkspace') ? '-workspace' : '-project'
  const name = /^[\w.-]+$/.test(project) ? project : `'${project.replace(/'/g, "'\\''")}'`
  return (
    `This Xcode project has no buildServer.json, so sourcekit-lsp can't see its targets. In ${root}, run ` +
    `brew install xcode-build-server && xcode-build-server config ${flag} ${name} -scheme <scheme>, ` +
    'build the scheme once in Xcode, then reopen this tab.'
  )
}

const LANGSERVERS_INSTALL = 'npm i -g vscode-langservers-extracted'

// The vscode-langservers read their settings per language through workspace/configuration.
function langserver(
  id: string,
  name: string,
  binary: string,
  extensions: Record<string, string>,
  settings: (context: ServerContext) => Record<string, unknown>,
  initializationOptions: (context: ServerContext) => Record<string, unknown> = () => ({})
): ServerDef {
  return {
    id,
    name,
    role: 'main',
    needsTrust: false,
    install: LANGSERVERS_INSTALL,
    extensions,
    root: (workspaceRoot) => workspaceRoot,
    applies: () => true,
    command({ path }) {
      const command = findExecutable(binary, path)
      return command
        ? { command, args: ['--stdio'] }
        : { missing: `${binary} is not on PATH. Install it with: ${LANGSERVERS_INSTALL}` }
    },
    initializationOptions: (context) => ({ provideFormatter: true, ...initializationOptions(context) }),
    settings
  }
}

// A file's `$schema` URL is the repo's choice, so an untrusted repo's schemas load from disk only;
// the server asks the client (vscode/content) for any other, and the registry refuses it.
const json = langserver(
  'json',
  'JSON',
  'vscode-json-language-server',
  { '.json': 'json', '.jsonc': 'jsonc' },
  ({ trusted }) => ({
    json: { validate: { enable: true }, format: { enable: true }, schemas: [], schemaDownload: { enable: trusted } },
    http: { proxyStrictSSL: true }
  }),
  ({ trusted }) => (trusted ? {} : { handledSchemaProtocols: ['file'] })
)

const CSS_SETTINGS = { validate: true, lint: {}, format: { enable: true } }

const css = langserver(
  'css',
  'CSS',
  'vscode-css-language-server',
  { '.css': 'css', '.scss': 'scss', '.less': 'less' },
  () => ({ css: CSS_SETTINGS, scss: CSS_SETTINGS, less: CSS_SETTINGS })
)

// The HTML server checks only the CSS and JavaScript embedded in a page, not the markup itself.
const html = langserver(
  'html',
  'HTML',
  'vscode-html-language-server',
  { '.html': 'html', '.htm': 'html' },
  () => ({
    html: { validate: { scripts: true, styles: true }, format: { enable: true }, suggest: { html5: true } },
    css: CSS_SETTINGS,
    javascript: { validate: { enable: true } }
  }),
  () => ({ embeddedLanguages: { css: true, javascript: true } })
)

const YAML_INSTALL = 'npm i -g yaml-language-server'

const yaml: ServerDef = {
  id: 'yaml',
  name: 'YAML',
  role: 'main',
  needsTrust: false,
  install: YAML_INSTALL,
  extensions: { '.yaml': 'yaml', '.yml': 'yaml' },
  root: (workspaceRoot) => workspaceRoot,
  applies: () => true,
  command({ path }) {
    const command = findExecutable('yaml-language-server', path)
    return command
      ? { command, args: ['--stdio'] }
      : { missing: `yaml-language-server is not on PATH. Install it with: ${YAML_INSTALL}` }
  },
  initializationOptions: () => ({}),
  settings: ({ trusted }) => ({
    yaml: {
      validate: true,
      hover: true,
      completion: true,
      format: { enable: true },
      // The schema store maps file names (GitHub workflows, compose files) to schemas it downloads.
      schemaStore: { enable: trusted },
      schemas: {}
    },
    redhat: { telemetry: { enabled: false } }
  }),
  // A `# yaml-language-server: $schema=<url>` line is the repo's choice; untrusted, the server asks
  // the client for it (vscode/content), and the registry refuses.
  afterInitialized: ({ trusted }) => (trusted ? [] : [{ method: 'yaml/registerContentRequest', params: null }])
}

const TAILWIND_CONFIGS = ['js', 'cjs', 'mjs', 'ts', 'cts', 'mts'].map((extension) => `tailwind.config.${extension}`)

const TAILWIND_INSTALL = 'npm i -g @tailwindcss/language-server'

// It loads the project's tailwind.config.js and its tailwindcss package, both the repo's code.
const tailwind: ServerDef = {
  id: 'tailwind',
  name: 'Tailwind CSS',
  role: 'assist',
  needsTrust: true,
  install: TAILWIND_INSTALL,
  extensions: { ...SCRIPT_LANGUAGES, '.css': 'css', '.scss': 'scss', '.less': 'less', '.html': 'html', '.htm': 'html' },
  root: typescriptRoot,
  applies: ({ workspaceRoot, file }) =>
    foldersBetween(workspaceRoot, file).some(
      (dir) => TAILWIND_CONFIGS.some((name) => existsSync(join(dir, name))) || packageDependsOn(join(dir, 'package.json'), 'tailwindcss')
    ),
  command({ path }) {
    const command = findExecutable('tailwindcss-language-server', path)
    return command
      ? { command, args: ['--stdio'] }
      : { missing: `tailwindcss-language-server is not on PATH. Install it with: ${TAILWIND_INSTALL}` }
  },
  initializationOptions: () => ({}),
  // The server reads every one of these and fails on a missing section.
  settings: () => ({
    tailwindCSS: {
      emmetCompletions: false,
      includeLanguages: {},
      classAttributes: ['class', 'className', 'ngClass', 'class:list'],
      classFunctions: [],
      suggestions: true,
      hovers: true,
      codeActions: false,
      validate: true,
      showPixelEquivalents: true,
      rootFontSize: 16,
      colorDecorators: false,
      lint: {
        cssConflict: 'warning',
        invalidApply: 'error',
        invalidScreen: 'error',
        invalidVariant: 'error',
        invalidConfigPath: 'error',
        invalidTailwindDirective: 'error',
        invalidSourceDirective: 'error',
        recommendedVariantOrder: 'warning',
        usedBlocklistedClass: 'warning',
        suggestCanonicalClasses: 'warning'
      },
      experimental: { classRegex: [], configFile: null },
      files: { exclude: ['**/.git/**', '**/node_modules/**', '**/.hg/**', '**/.svn/**'] }
    },
    editor: { tabSize: 2 }
  })
}

export const SERVERS: ServerDef[] = [
  typescript,
  eslint,
  oxlint,
  pyright,
  ruff,
  rustAnalyzer,
  taplo,
  kotlinLsp,
  sourcekitLsp,
  json,
  css,
  html,
  yaml,
  tailwind
]

// customEditors ids in orca-plugin.json: which files a tab of each may hold, and the language it
// highlights before its file is known.
const EDITORS: Record<string, { server: ServerDef; languageId: string }> = {
  typescript: { server: typescript, languageId: 'typescriptreact' },
  python: { server: pyright, languageId: 'python' },
  rust: { server: rustAnalyzer, languageId: 'rust' },
  toml: { server: taplo, languageId: 'toml' },
  kotlin: { server: kotlinLsp, languageId: 'kotlin' },
  swift: { server: sourcekitLsp, languageId: 'swift' },
  json: { server: json, languageId: 'json' },
  css: { server: css, languageId: 'css' },
  html: { server: html, languageId: 'html' },
  yaml: { server: yaml, languageId: 'yaml' }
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

export function extrasFor(context: ServerContext): ServerDef[] {
  const extension = extname(context.file)
  return SERVERS.filter(
    (def) => def.role !== 'main' && def.extensions[extension] && (context.trusted || !def.needsTrust) && def.applies(context)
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

function packageDependsOn(packageJson: string, name: string): boolean {
  try {
    const json = JSON.parse(readFileSync(packageJson, 'utf8')) as Record<string, Record<string, unknown> | undefined>
    return ['dependencies', 'devDependencies', 'peerDependencies'].some((key) => json[key]?.[name] !== undefined)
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
