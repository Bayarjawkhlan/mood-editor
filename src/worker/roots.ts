import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, sep } from 'node:path'
import { findExecutable, toolPath } from './env.ts'
import { isInside } from './workspaces.ts'

// Folders from the workspace root down to the file's own folder, topmost first.
export function foldersBetween(workspaceRoot: string, file: string): string[] {
  const rel = relative(workspaceRoot, dirname(file))
  if (rel.startsWith('..')) {
    return [dirname(file)]
  }
  const parts = rel === '' ? [] : rel.split(sep)
  return [workspaceRoot, ...parts.map((_, i) => join(workspaceRoot, ...parts.slice(0, i + 1)))]
}

// tsserver handles every tsconfig under one process, so the server root is the topmost folder
// that defines a TypeScript or package workspace; one server then sees every package.
export function typescriptRoot(workspaceRoot: string, file: string): string {
  const folders = foldersBetween(workspaceRoot, file)
  const workspaceMarker = folders.find(
    (dir) =>
      existsSync(join(dir, 'pnpm-workspace.yaml')) ||
      existsSync(join(dir, 'tsconfig.json')) ||
      hasPackageWorkspaces(join(dir, 'package.json'))
  )
  if (workspaceMarker) {
    return workspaceMarker
  }
  const nearestPackage = [...folders].reverse().find((dir) => existsSync(join(dir, 'package.json')))
  return nearestPackage ?? workspaceRoot
}

const PYTHON_MARKERS = ['pyproject.toml', 'pyrightconfig.json', 'setup.py']

// The uv workspace root holds the one .venv for every member, so pyright starts there; a file
// inside a virtualenv belongs to the project around that virtualenv.
export function pythonRoot(workspaceRoot: string, file: string): string {
  const all = foldersBetween(workspaceRoot, file)
  const venvAt = all.findIndex((dir) => isVirtualenv(dir))
  const folders = venvAt >= 0 ? all.slice(0, venvAt) : all
  const uvWorkspace = folders.find((dir) => isUvWorkspace(join(dir, 'pyproject.toml')))
  if (uvWorkspace) {
    return uvWorkspace
  }
  const nearest = [...folders].reverse().find((dir) => PYTHON_MARKERS.some((name) => existsSync(join(dir, name))))
  return nearest ?? workspaceRoot
}

// The nearest `.venv` from the server root up to the workspace root, as uv lays it out.
export function pythonVenv(workspaceRoot: string, root: string): string | null {
  for (const dir of foldersBetween(workspaceRoot, join(root, '_')).reverse()) {
    const venv = join(dir, '.venv')
    if (existsSync(join(venv, 'bin/python'))) {
      return venv
    }
  }
  return null
}

export function sitePackages(venv: string): string[] {
  try {
    return readdirSync(join(venv, 'lib'))
      .filter((name) => /^python\d/.test(name))
      .map((name) => join(venv, 'lib', name, 'site-packages'))
      .filter((dir) => existsSync(dir))
  } catch {
    return []
  }
}

function isVirtualenv(dir: string): boolean {
  return basename(dir) === 'site-packages' || existsSync(join(dir, 'pyvenv.cfg'))
}

function isUvWorkspace(pyproject: string): boolean {
  try {
    return /^\s*\[tool\.uv\.workspace\]/m.test(readFileSync(pyproject, 'utf8'))
  } catch {
    return false
  }
}

const RUST_ROOT_TTL_MS = 10_000
const rustRoots = new Map<string, { root: string; at: number }>()

// The cargo workspace root, so one rust-analyzer serves every member. Every open asks for the
// root more than once, so cargo's answer is kept for a few seconds.
export function rustRoot(workspaceRoot: string, file: string, path = toolPath()): string {
  const dir = dirname(file)
  const cached = rustRoots.get(dir)
  if (cached && Date.now() - cached.at < RUST_ROOT_TTL_MS) {
    return cached.root
  }
  const located = inWorkspace(cargoWorkspace(dir, path), workspaceRoot)
  const root =
    located ??
    [...foldersBetween(workspaceRoot, file)].reverse().find((folder) => existsSync(join(folder, 'Cargo.toml'))) ??
    workspaceRoot
  rustRoots.set(dir, { root, at: Date.now() })
  return root
}

// cargo answers with the real path; the workspace may be reached through a symlink (/var on macOS).
function inWorkspace(located: string | null, workspaceRoot: string): string | null {
  if (!located) {
    return null
  }
  if (isInside(located, workspaceRoot)) {
    return located
  }
  try {
    const real = realpathSync(workspaceRoot)
    return isInside(located, real) ? join(workspaceRoot, relative(real, located)) : null
  } catch {
    return null
  }
}

function cargoWorkspace(dir: string, path: string): string | null {
  const cargo = findExecutable('cargo', path)
  const nearest = nearestManifest(dir)
  if (!cargo || !nearest) {
    return null
  }
  try {
    // Run from outside the repo: rustup picks the toolchain by the working folder, and a repo's
    // rust-toolchain.toml can name a toolchain `path` inside the repo, whose cargo would run here.
    const manifest = execFileSync(cargo, ['locate-project', '--workspace', '--message-format', 'plain', '--manifest-path', nearest], {
      cwd: tmpdir(),
      env: { ...process.env, PATH: path, RUSTUP_AUTO_INSTALL: '0' },
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      encoding: 'utf8'
    }).trim()
    return manifest.endsWith('Cargo.toml') ? dirname(manifest) : null
  } catch {
    return null
  }
}

function nearestManifest(dir: string): string | null {
  for (let folder = dir; ; folder = dirname(folder)) {
    if (existsSync(join(folder, 'Cargo.toml'))) {
      return join(folder, 'Cargo.toml')
    }
    if (dirname(folder) === folder) {
      return null
    }
  }
}

// The edition `cargo fmt` would pass: the package's own, or its workspace's when it inherits.
export function cargoEdition(file: string, stopAt: string): string | null {
  const manifests = [...foldersBetween(stopAt, file)]
    .reverse()
    .map((dir) => join(dir, 'Cargo.toml'))
    .filter((manifest) => existsSync(manifest))
  const own = manifests[0]
  if (!own) {
    return null
  }
  const pkg = tomlSection(readText(own), 'package')
  if (pkg === null) {
    return null
  }
  const edition = /^\s*edition\s*=\s*["'](\d{4})["']/m.exec(pkg)?.[1]
  if (edition) {
    return edition
  }
  if (!/^\s*edition(\.workspace\s*=\s*true|\s*=\s*\{\s*workspace\s*=\s*true)/m.test(pkg)) {
    return '2015'
  }
  for (const manifest of manifests) {
    const inherited = /^\s*edition\s*=\s*["'](\d{4})["']/m.exec(tomlSection(readText(manifest), 'workspace.package') ?? '')?.[1]
    if (inherited) {
      return inherited
    }
  }
  return null
}

function tomlSection(text: string, name: string): string | null {
  const header = new RegExp(`^\\s*\\[${name.replace('.', '\\.')}\\]\\s*(#.*)?$`, 'm').exec(text)
  if (!header) {
    return null
  }
  const rest = text.slice(header.index + header[0].length)
  const next = /^\s*\[/m.exec(rest)
  return next ? rest.slice(0, next.index) : rest
}

function readText(file: string): string {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

const GRADLE_SETTINGS = ['settings.gradle.kts', 'settings.gradle']
const GRADLE_BUILDS = ['build.gradle.kts', 'build.gradle']

// Gradle imports a whole build from its settings file, so kotlin-lsp starts at the topmost one;
// an included build's own settings file would split the build into two servers.
export function gradleRoot(workspaceRoot: string, file: string): string {
  const folders = foldersBetween(workspaceRoot, file)
  const settings = folders.find((dir) => GRADLE_SETTINGS.some((name) => existsSync(join(dir, name))))
  if (settings) {
    return settings
  }
  const build = [...folders].reverse().find((dir) => GRADLE_BUILDS.some((name) => existsSync(join(dir, name))))
  return build ?? workspaceRoot
}

// sourcekit-lsp reads a package from its Package.swift and an Xcode project through the
// buildServer.json beside it, so the nearest folder holding either is the root.
export function swiftRoot(workspaceRoot: string, file: string): string {
  const folders = foldersBetween(workspaceRoot, file).reverse()
  return folders.find((dir) => existsSync(join(dir, 'Package.swift')) || xcodeProjects(dir).length > 0) ?? workspaceRoot
}

// Workspaces first: `xcode-build-server config` wants the workspace when a project has one.
export function xcodeProjects(dir: string): string[] {
  try {
    const names = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /\.(xcworkspace|xcodeproj)$/.test(entry.name))
      .map((entry) => entry.name)
    return [...names.filter((name) => name.endsWith('.xcworkspace')), ...names.filter((name) => name.endsWith('.xcodeproj'))]
  } catch {
    return []
  }
}

export function projectTypescript(root: string, file: string): string | null {
  for (const dir of foldersBetween(root, file).reverse()) {
    const lib = join(dir, 'node_modules/typescript/lib')
    if (existsSync(join(lib, 'tsserver.js'))) {
      return lib
    }
  }
  return null
}

function hasPackageWorkspaces(packageJson: string): boolean {
  try {
    const json = JSON.parse(readFileSync(packageJson, 'utf8')) as { workspaces?: unknown }
    return json.workspaces !== undefined
  } catch {
    return false
  }
}
