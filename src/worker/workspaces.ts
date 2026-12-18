import type { OrcaWorkerApi } from 'orca/worker'
import { readdir, realpath } from 'node:fs/promises'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'
import { SKIPPED_DIRS } from './locate.ts'

export type LocalWorkspace = { id: string; path: string; name: string }

// Focused workspace first. readContext names it by the id Orca's UI uses, which can differ from
// workspace.list's id, so fall back to matching the display name and branch.
export async function localWorkspaces(orca: OrcaWorkerApi): Promise<{ workspaces: LocalWorkspace[]; focused: boolean }> {
  const [list, context] = await Promise.all([
    orca.host.call('workspace.list', {}),
    orca.host.call('workspace.readContext', {}).catch(() => null)
  ])
  const local = list.workspaces.filter((workspace) => workspace.hostId === null || workspace.hostId === 'local')
  const focused = context
    ? local.find((workspace) => workspace.id === context.workspaceId) ??
      local.find((workspace) => workspace.name === context.displayName && workspace.branch === context.branch)
    : undefined
  const ordered = focused ? [focused, ...local.filter((workspace) => workspace !== focused)] : local
  return {
    workspaces: ordered.map((workspace) => ({ id: workspace.id, path: workspace.path, name: workspace.name })),
    focused: !!focused
  }
}

export function workspaceOf<W extends { path: string }>(file: string, workspaces: W[]): W | undefined {
  return workspaces
    .filter((workspace) => isInside(file, workspace.path))
    .sort((a, b) => b.path.length - a.path.length)[0]
}

export function isInside(file: string, folder: string): boolean {
  return file === folder || file.startsWith(folder.endsWith(sep) ? folder : folder + sep)
}

// The path with `..` and every symlink resolved; a file not written yet resolves through its folder.
export async function canonicalPath(file: string): Promise<string> {
  const absolute = resolve(file)
  try {
    return await realpath(absolute)
  } catch {
    try {
      return join(await realpath(dirname(absolute)), basename(absolute))
    } catch {
      return absolute
    }
  }
}

// The workspace that really holds the file, and the file's path spelled from that workspace's
// path, so `/ws/../elsewhere` and a symlink out of the workspace both fall outside it.
export async function containingWorkspace<W extends { path: string }>(
  file: string,
  workspaces: W[]
): Promise<{ workspace: W; path: string } | null> {
  const real = await canonicalPath(file)
  let best: { workspace: W; path: string; depth: number } | null = null
  for (const workspace of workspaces) {
    const folder = await canonicalPath(workspace.path)
    if (isInside(real, folder) && (!best || folder.length > best.depth)) {
      best = { workspace, path: join(workspace.path, relative(folder, real)), depth: folder.length }
    }
  }
  return best && { workspace: best.workspace, path: best.path }
}

const INSTALLED_DIRS = new Set(['node_modules', 'site-packages', '.venv'])

// Installed packages, virtualenvs, Python's stdlib, TypeScript's own declarations, crate sources,
// Rust's standard library, Gradle and Maven caches, SwiftPM checkouts and Xcode's SDKs and
// toolchains are not the person's code to edit.
export function isReadOnlyPath(file: string, workspace: { path: string } | undefined): boolean {
  if (!workspace) {
    return true
  }
  const parts = relative(workspace.path, file).split(sep)
  return (
    parts.some((part) => INSTALLED_DIRS.has(part)) ||
    /(^|\/)typescript\/lib\/lib\.[^/]*\.d\.ts$/.test(file) ||
    /\/lib\/python\d+(\.\d+)?t?\//.test(file) ||
    /\/\.cargo\/(registry\/src|git\/checkouts)\//.test(file) ||
    /\/lib\/rustlib\/src\//.test(file) ||
    /\/\.gradle\/caches\/|\/\.m2\/repository\//.test(file) ||
    /\/\.build\/checkouts\/|\/SourcePackages\/checkouts\//.test(file) ||
    /\.app\/Contents\/Developer\/|\/Library\/Developer\/(CommandLineTools|Toolchains)\//.test(file)
  )
}

export async function searchFiles(
  root: string,
  query: string,
  extensions: ReadonlySet<string>,
  limits: { maxResults: number; maxEntries: number; deadline: number }
): Promise<{ paths: string[]; truncated: boolean }> {
  const needle = query.toLowerCase().replace(/\s+/g, '')
  const scored: { path: string; score: number }[] = []
  const queue = [root]
  let entries = 0
  let truncated = false
  while (queue.length > 0) {
    if (entries > limits.maxEntries || Date.now() > limits.deadline) {
      truncated = true
      break
    }
    const dir = queue.shift() as string
    let names
    try {
      names = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    entries += names.length
    for (const entry of names) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) {
          queue.push(full)
        }
      } else if (entry.isFile() && extensions.has(extname(entry.name))) {
        const rel = relative(root, full)
        const score = matchScore(rel.toLowerCase(), needle)
        if (score !== null) {
          scored.push({ path: full, score })
        }
      }
    }
  }
  scored.sort((a, b) => a.score - b.score || a.path.length - b.path.length)
  return {
    paths: scored.slice(0, limits.maxResults).map((item) => item.path),
    truncated: truncated || scored.length > limits.maxResults
  }
}

// Lower is better: a match in the file name beats one spread over folders; null is no match.
export function matchScore(path: string, needle: string): number | null {
  if (needle === '') {
    return path.length
  }
  const name = path.slice(path.lastIndexOf('/') + 1)
  if (name.includes(needle)) {
    return name.indexOf(needle)
  }
  if (path.includes(needle)) {
    return 100 + path.indexOf(needle)
  }
  let at = -1
  let gaps = 0
  for (const char of needle) {
    const next = path.indexOf(char, at + 1)
    if (next < 0) {
      return null
    }
    gaps += next - at - 1
    at = next
  }
  return 1000 + gaps
}
