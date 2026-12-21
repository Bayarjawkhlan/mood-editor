import { relative } from 'node:path'
import type {
  DiagnosticItem,
  ProblemCounts,
  ProblemFile,
  ProblemsResult,
  ProblemsScope,
  ServerSummary,
  Severity
} from '../protocol.ts'
import { type LocalWorkspace, isInside, workspaceOf } from './workspaces.ts'

// A components panel refuses a render past 5,000 nodes, and each problem draws a few.
export const MAX_PROBLEM_ITEMS = 1000

const RANK: Record<Severity, number> = { error: 0, warning: 1, info: 2, hint: 3 }

export type ProblemSource = { path: string; open: boolean; items: DiagnosticItem[] }

export type ServerSource = ServerSummary & { workspaceRoot: string }

// Hints only fade unused code in the editor, so the panel leaves them out, as VS Code does.
export function buildProblems(
  files: ProblemSource[],
  servers: ServerSource[],
  options: { scope: ProblemsScope; workspaces: LocalWorkspace[]; focused: LocalWorkspace | null }
): ProblemsResult {
  const within = options.scope === 'workspace' ? options.focused : null
  const counts = emptyCounts()
  const all: ProblemFile[] = []
  for (const file of files) {
    if (within && !isInside(file.path, within.path)) {
      continue
    }
    const items = file.items
      .filter((item) => item.severity !== 'hint')
      .sort((a, b) => RANK[a.severity] - RANK[b.severity] || a.range.start.line - b.range.start.line)
    if (items.length === 0) {
      continue
    }
    const fileCounts = countOf(items)
    counts.error += fileCounts.error
    counts.warning += fileCounts.warning
    counts.info += fileCounts.info
    all.push({
      path: file.path,
      label: labelOf(file.path, options.workspaces, within === null && options.workspaces.length > 1),
      open: file.open,
      counts: fileCounts,
      items
    })
  }
  all.sort((a, b) => b.counts.error - a.counts.error || a.label.localeCompare(b.label))

  let left = MAX_PROBLEM_ITEMS
  const kept: ProblemFile[] = []
  for (const file of all) {
    if (left <= 0) {
      break
    }
    kept.push(file.items.length > left ? { ...file, items: file.items.slice(0, left) } : file)
    left -= file.items.length
  }
  return {
    scope: options.scope,
    workspace: options.focused ? { name: options.focused.name, path: options.focused.path } : null,
    files: kept,
    counts,
    truncated: left < 0 || kept.length < all.length,
    servers: servers
      .filter((server) => !within || isInside(server.workspaceRoot, within.path) || isInside(server.root, within.path))
      .map(({ workspaceRoot: _, ...server }) => server)
  }
}

function emptyCounts(): ProblemCounts {
  return { error: 0, warning: 0, info: 0 }
}

function countOf(items: DiagnosticItem[]): ProblemCounts {
  const counts = emptyCounts()
  for (const item of items) {
    if (item.severity !== 'hint') {
      counts[item.severity]++
    }
  }
  return counts
}

function labelOf(path: string, workspaces: LocalWorkspace[], named: boolean): string {
  const workspace = workspaceOf(path, workspaces)
  if (!workspace) {
    return path
  }
  const inside = relative(workspace.path, path)
  return named ? `${workspace.name}: ${inside}` : inside
}
