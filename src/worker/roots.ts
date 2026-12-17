import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { basename, dirname, join, relative, sep } from 'node:path'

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
