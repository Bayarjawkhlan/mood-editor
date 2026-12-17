import type { OrcaWorkerApi } from 'orca/worker'
import { sep } from 'node:path'
import type { OpenResult } from '../protocol.ts'
import { toolPath } from './env.ts'
import { locate } from './locate.ts'
import { extensionsForHint, serverFor } from './lsp/servers.ts'
import { Registry } from './registry.ts'

const LOCATE_BUDGET_MS = 1500
const LOCATE_MAX_ENTRIES = 200_000
const SWEEP_MS = 30_000

let registry: Registry | null = null
let sweeper: ReturnType<typeof setInterval> | null = null

type Upload = { parts: string[]; received: number }

export default function activate(orca: OrcaWorkerApi): void {
  const path = toolPath()
  const log = (message: string) => orca.log(message)
  const current = new Registry({
    path,
    log,
    maxServers: 6,
    fileTimeoutMs: 3 * 60_000,
    serverIdleMs: 10 * 60_000,
    post: {
      diagnostics: (panel, fileId, items) => orca.panels.post('diagnostics', { fileId, items }, { panel }),
      status: (panel, fileId, server, state, detail) =>
        orca.panels.post('status', { fileId, server, state, ...(detail ? { detail } : {}) }, { panel })
    }
  })
  registry = current
  sweeper = setInterval(() => current.sweep(), SWEEP_MS)
  const uploads = new Map<string, Upload>()

  orca.panels.handle('open', async ({ hash, bytes, languageHint }, { panel }): Promise<OpenResult> => {
    const started = Date.now()
    const workspaces = await localWorkspaces(orca)
    const outcome = await locate(
      { hash, bytes, extensions: extensionsForHint(languageHint) },
      workspaces.map((workspace) => workspace.path),
      { maxEntries: LOCATE_MAX_ENTRIES, deadline: started + LOCATE_BUDGET_MS }
    )
    log(`locate: ${outcome.kind} in ${Date.now() - started} ms`)
    if (outcome.kind === 'tie') {
      return { mode: 'single-file', reason: 'tie', candidates: outcome.candidates }
    }
    if (outcome.kind === 'none') {
      return { mode: 'single-file', reason: outcome.truncated ? 'search-limit' : 'not-found', candidates: [] }
    }
    const file = outcome.path
    const match = serverFor(file)
    if (!match) {
      return { mode: 'single-file', reason: 'no-server', candidates: [] }
    }
    const workspaceRoot = workspaceOf(file, workspaces) ?? file
    const opened = await current.open(panel.id, match.def, workspaceRoot, file, match.languageId)
    return {
      mode: 'language',
      fileId: opened.fileId,
      path: file,
      root: opened.root,
      server: match.def.name,
      languageId: match.languageId
    }
  })

  orca.panels.handle('change', ({ fileId, changes, length }) => {
    const result = current.change(fileId, changes, length)
    if (result === 'unknown') {
      return { reopen: true as const }
    }
    return result === 'resync' ? { resync: true as const } : { ok: true as const }
  })

  orca.panels.handle('upload', ({ fileId, part, parts, text }) => {
    const upload = part === 0 ? { parts: new Array<string>(parts), received: 0 } : uploads.get(fileId)
    if (!upload || upload.parts.length !== parts) {
      return { reopen: true as const }
    }
    upload.parts[part] = text
    upload.received++
    uploads.set(fileId, upload)
    if (upload.received < parts) {
      return { ok: true as const }
    }
    uploads.delete(fileId)
    return current.replace(fileId, upload.parts.join('')) === 'unknown' ? { reopen: true as const } : { ok: true as const }
  })

  orca.panels.handle('close', ({ fileId }) => {
    current.close(fileId)
    return { ok: true as const }
  })

  orca.panels.handle('ping', ({ fileIds }) => ({ ok: true as const, unknown: current.ping(fileIds) }))

  log(`mood-editor worker started; PATH has ${path.split(':').length} folders`)
}

export function deactivate(): void {
  if (sweeper) {
    clearInterval(sweeper)
  }
  registry?.stopAll()
}

type LocalWorkspace = { id: string; path: string }

// Focused workspace first. readContext names it by the id Orca's UI uses, which can differ from
// workspace.list's id, so fall back to matching the display name and branch.
async function localWorkspaces(orca: OrcaWorkerApi): Promise<LocalWorkspace[]> {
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
  return ordered.map((workspace) => ({ id: workspace.id, path: workspace.path }))
}

function workspaceOf(file: string, workspaces: LocalWorkspace[]): string | undefined {
  return workspaces
    .map((workspace) => workspace.path)
    .filter((root) => file === root || file.startsWith(root.endsWith(sep) ? root : root + sep))
    .sort((a, b) => b.length - a.length)[0]
}
