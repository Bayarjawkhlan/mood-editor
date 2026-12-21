import { readFile, readdir, stat } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { contentHash } from '../hash.ts'

export const SKIPPED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  '.expo',
  '.turbo',
  '.cache',
  '.venv',
  'venv',
  '__pycache__',
  'target',
  'Pods',
  'DerivedData',
  '.gradle',
  '.idea',
  '.orca',
  '.pnpm-store'
])

export type LocateQuery = { hash: string; bytes: number; extensions: ReadonlySet<string> }

export type LocateLimits = { maxEntries: number; deadline: number }

export type LocateOutcome =
  | { kind: 'found'; path: string }
  | { kind: 'tie'; candidates: string[] }
  | { kind: 'none'; truncated: boolean }

// Focused workspace first: a match there wins even when other worktrees hold the same text,
// because the tab most likely came from the workspace the person is looking at.
export async function locate(
  query: LocateQuery,
  workspaces: string[],
  limits: LocateLimits
): Promise<LocateOutcome> {
  let truncated = false
  for (const root of workspaces) {
    const found = await searchWorkspace(root, query, limits)
    truncated ||= found.truncated
    if (found.matches.length === 1) {
      return { kind: 'found', path: found.matches[0] }
    }
    if (found.matches.length > 1) {
      return { kind: 'tie', candidates: found.matches.slice(0, 20) }
    }
  }
  return { kind: 'none', truncated }
}

async function searchWorkspace(
  root: string,
  query: LocateQuery,
  limits: LocateLimits
): Promise<{ matches: string[]; truncated: boolean }> {
  const matches: string[] = []
  const queue = [root]
  let entries = 0
  while (queue.length > 0) {
    if (entries > limits.maxEntries || Date.now() > limits.deadline) {
      return { matches, truncated: true }
    }
    const dir = queue.shift() as string
    let names
    try {
      names = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    entries += names.length
    const files: string[] = []
    for (const entry of names) {
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) {
          queue.push(join(dir, entry.name))
        }
      } else if (entry.isFile() && query.extensions.has(extname(entry.name))) {
        files.push(join(dir, entry.name))
      }
    }
    for (const file of files) {
      if (await sameContent(file, query)) {
        matches.push(file)
      }
    }
  }
  return { matches, truncated: false }
}

export async function sameContent(file: string, query: { hash: string; bytes: number }): Promise<boolean> {
  try {
    if ((await stat(file)).size !== query.bytes) {
      return false
    }
    return contentHash(await readFile(file)) === query.hash
  } catch {
    return false
  }
}
