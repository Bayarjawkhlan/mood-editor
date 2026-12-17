import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'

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
