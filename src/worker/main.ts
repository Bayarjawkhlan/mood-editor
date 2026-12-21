import type { OrcaWorkerApi, PanelCaller } from 'orca/worker'
import { realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type TextEdit, applyEdits } from '../diff.ts'
import { contentHash } from '../hash.ts'
import type { LspMethod, NavigateResult, OpenResult, Range, SingleFileReason } from '../protocol.ts'
import { assertFits, capCompletions, typedPrefix } from './answers.ts'
import { toolPath, withExtraPath } from './env.ts'
import { detectIndent, formatText, formatterAwaitingTrust } from './format.ts'
import { NavigationIntents } from './intents.ts'
import { parseJarUri, readZipEntry } from './jar.ts'
import { locate, sameContent } from './locate.ts'
import { extensionsForEditor, languageForEditor, mainServerFor } from './lsp/servers.ts'
import { NavigationTargets, peekFile, peekText } from './peek.ts'
import { buildProblems } from './problems.ts'
import { withPreviews } from './references.ts'
import { Registry } from './registry.ts'
import { type StatusBarItem, statusBarItem } from './status-bar.ts'
import { TrustStore, trustKey } from './trust.ts'
import {
  type LocalWorkspace,
  containingWorkspace,
  isInside,
  isReadOnlyPath,
  localWorkspaces,
  searchFiles,
  workspaceOf
} from './workspaces.ts'

const LOCATE_BUDGET_MS = 1500
const LOCATE_MAX_ENTRIES = 200_000
const SWEEP_MS = 30_000
export const MAX_FILE_BYTES = 2 * 1024 * 1024

// Orca waits 1 s for a Mood tab's flush; the frame gives the request 800 ms of it.
const TAB_FORMAT_MS = 700
// A save hook past 2 s is skipped; host calls come out of the same budget.
const HOOK_FORMAT_MS = 1600

const LSP_METHODS = new Set<LspMethod>([
  'textDocument/hover',
  'textDocument/definition',
  'textDocument/completion',
  'textDocument/signatureHelp',
  'completionItem/resolve',
  'textDocument/references'
])

// Posts share a cap of 200 per 10 s with every tab's diagnostics, so the panel hears at most one a second.
const PROBLEMS_POST_MS = 1000

const STATUS_BAR_ID = 'servers'

// The frame sends at most 8,000 UTF-16 units a part; a 2 MB file needs at most 263 parts.
const UPLOAD_PART_MAX = 8192
const UPLOAD_PARTS_MAX = Math.ceil(MAX_FILE_BYTES / 8000) + 1

type Settings = { serverCap: number; formatOnSave: boolean; extraPath: string }

let registry: Registry | null = null
let sweeper: ReturnType<typeof setInterval> | null = null
let stopChanges: (() => void) | null = null

type Upload = { parts: string[]; received: number }

export default function activate(orca: OrcaWorkerApi): void {
  const settings: Settings = { serverCap: 6, formatOnSave: true, extraPath: '' }
  let path = toolPath()
  const log = (message: string) => orca.log(message)
  let changeTimer: ReturnType<typeof setTimeout> | null = null
  let revision = 0
  const changed = () => {
    changeTimer ??= setTimeout(() => {
      changeTimer = null
      orca.panels.post('problems.changed', { revision: ++revision })
      void updateStatusBar()
    }, PROBLEMS_POST_MS)
  }
  const current = new Registry({
    path,
    log,
    maxServers: settings.serverCap,
    fileTimeoutMs: 3 * 60_000,
    serverIdleMs: 10 * 60_000,
    post: {
      diagnostics: (panel, fileId, items) => orca.panels.post('diagnostics', { fileId, items }, { panel }),
      status: (panel, fileId, status) => orca.panels.post('status', { fileId, ...status }, { panel }),
      changed
    }
  })
  registry = current
  const targets = new NavigationTargets()
  sweeper = setInterval(() => {
    current.sweep()
    targets.prune((fileId) => current.has(fileId))
    for (const fileId of uploads.keys()) {
      if (!current.has(fileId)) {
        uploads.delete(fileId)
      }
    }
  }, SWEEP_MS)
  stopChanges = () => changeTimer && clearTimeout(changeTimer)

  // The status bar follows the focused workspace, which workspace.changed reports.
  let focusedPath: string | null = null
  let focusedName: string | null = null
  let shown: StatusBarItem | null = null
  const refreshFocus = async () => {
    const { workspaces, focused } = await localWorkspaces(orca)
    focusedPath = focused ? workspaces[0].path : null
    focusedName = focused ? workspaces[0].name : null
  }
  const updateStatusBar = async () => {
    if (!orca.host.has('statusBar.update')) {
      return
    }
    const servers = current
      .serverSummaries()
      .filter((server) => focusedPath !== null && (isInside(server.workspaceRoot, focusedPath) || isInside(server.root, focusedPath)))
    const next = statusBarItem(servers, focusedName)
    if (shown && JSON.stringify(shown) === JSON.stringify(next)) {
      return
    }
    shown = next
    await orca.host
      .call('statusBar.update', next.visible ? { id: STATUS_BAR_ID, icon: 'code', ...next } : { id: STATUS_BAR_ID, visible: false })
      .catch((error: Error) => log(`status bar: ${error.message}`))
  }
  const uploads = new Map<string, Upload>()
  const intents = new NavigationIntents()
  const trust = new TrustStore({
    get: (key) => orca.storage.get(key),
    set: (key, value) => orca.storage.set(key, value)
  })

  const openFile = async (
    panel: PanelCaller,
    file: string,
    workspaces: LocalWorkspace[],
    hash: string,
    reveal: Range | undefined
  ): Promise<OpenResult> => {
    const match = mainServerFor(file)
    if (!match) {
      return singleFile(panel, 'no-server')
    }
    const workspace = workspaceOf(file, workspaces)
    if (!workspace) {
      return singleFile(panel, 'not-local')
    }
    const root = match.def.root(workspace.path, file)
    const key = trustKey(root)
    const answer = await trust.get(key)
    const notice = match.def.notice?.(root)
    const opened = await current.open(panel.id, {
      def: match.def,
      languageId: match.languageId,
      workspaceRoot: workspace.path,
      path: file,
      trusted: answer === 'allow',
      trustKey: key
    })
    return {
      mode: 'language',
      fileId: opened.fileId,
      path: file,
      root: opened.root,
      server: match.def.name,
      languageId: match.languageId,
      readOnly: isReadOnlyPath(file, workspace),
      trust: answer ?? 'ask',
      trustKey: key,
      synced: contentHash(Buffer.from(opened.text)) === hash,
      ...(reveal ? { reveal } : {}),
      ...(notice ? { notice } : {})
    }
  }

  orca.panels.handle('open', async ({ hash, bytes, path: known }, { panel }): Promise<OpenResult> => {
    if (bytes > MAX_FILE_BYTES) {
      return singleFile(panel, 'too-large')
    }
    const started = Date.now()
    const { workspaces } = await localWorkspaces(orca)
    const chosen = known ? await containingWorkspace(known, workspaces) : null
    if (chosen && (await isFile(chosen.path))) {
      return openFile(panel, chosen.path, workspaces, hash, undefined)
    }
    for (const intent of intents.pending()) {
      if ((await sameContent(intent.path, { hash, bytes })) && intents.take(intent)) {
        log(`open: claimed the navigation intent for ${intent.path}`)
        return openFile(panel, intent.path, workspaces, hash, intent.range)
      }
    }
    const outcome = await locate(
      { hash, bytes, extensions: extensionsForEditor(panel.contributionId) },
      workspaces.map((workspace) => workspace.path),
      { maxEntries: LOCATE_MAX_ENTRIES, deadline: started + LOCATE_BUDGET_MS }
    )
    log(`locate (${panel.contributionId}): ${outcome.kind} in ${Date.now() - started} ms`)
    if (outcome.kind === 'tie') {
      return singleFile(panel, 'tie', outcome.candidates)
    }
    if (outcome.kind === 'none') {
      return singleFile(panel, outcome.truncated ? 'search-limit' : 'not-found')
    }
    return openFile(panel, outcome.path, workspaces, hash, undefined)
  })

  orca.panels.handle('change', ({ fileId, changes, length }) => {
    const result = current.change(fileId, changes, length)
    if (result === 'unknown') {
      return { reopen: true as const }
    }
    return result === 'resync' ? { resync: true as const } : { ok: true as const }
  })

  orca.panels.handle('upload', ({ fileId, part, parts, text }) => {
    if (
      !Number.isInteger(parts) ||
      !Number.isInteger(part) ||
      parts < 1 ||
      parts > UPLOAD_PARTS_MAX ||
      part < 0 ||
      part >= parts ||
      typeof text !== 'string' ||
      text.length > UPLOAD_PART_MAX
    ) {
      throw Object.assign(new Error('upload parts must be whole numbers within the file size limit'), { code: 'invalid_params' })
    }
    if (!current.fileInfo(fileId)) {
      uploads.delete(fileId)
      return { reopen: true as const }
    }
    const upload = part === 0 ? { parts: new Array<string>(parts), received: 0 } : uploads.get(fileId)
    if (!upload || upload.parts.length !== parts) {
      return { reopen: true as const }
    }
    if (upload.parts[part] === undefined) {
      upload.received++
    }
    upload.parts[part] = text
    uploads.set(fileId, upload)
    if (upload.received < parts) {
      return { ok: true as const }
    }
    uploads.delete(fileId)
    return current.replace(fileId, upload.parts.join('')) === 'unknown' ? { reopen: true as const } : { ok: true as const }
  })

  orca.panels.handle('sync', ({ fileId, hash, length }) => {
    const text = current.fileInfo(fileId)?.text
    if (text === undefined) {
      return { reopen: true as const }
    }
    return text.length === length && contentHash(Buffer.from(text)) === hash ? { ok: true as const } : { resync: true as const }
  })

  orca.panels.handle('close', ({ fileId }) => {
    current.close(fileId)
    uploads.delete(fileId)
    targets.forget(fileId)
    return { ok: true as const }
  })

  orca.panels.handle('ping', ({ fileIds }) => ({ ok: true as const, ...current.ping(fileIds) }))

  orca.panels.handle('lsp', async ({ fileId, method, params }, { signal }) => {
    if (!LSP_METHODS.has(method)) {
      throw Object.assign(new Error(`${method} is not forwarded`), { code: 'invalid_params' })
    }
    const result = await current.request(fileId, method, params, signal)
    if (method === 'textDocument/definition' || method === 'textDocument/references') {
      await targets.record(fileId, result)
    }
    if (method === 'textDocument/references') {
      return (await withPreviews(result, (file) => current.textOf(file))) as never
    }
    if (method === 'textDocument/completion') {
      const text = current.fileInfo(fileId)?.text ?? ''
      const position = params.position as { line: number; character: number } | undefined
      return capCompletions(result, position ? typedPrefix(text, position) : '') as never
    }
    assertFits(result)
    return result as never
  })

  // Inside a workspace the target opens in a tab; outside, only a file this tab's own definition or
  // references answer named is read, and only around the target.
  orca.panels.handle('navigate', async ({ fileId, uri, range }): Promise<NavigateResult> => {
    if (!current.fileInfo(fileId)) {
      throw Object.assign(new Error('this file is not open'), { code: 'invalid_params' })
    }
    const jar = parseJarUri(uri)
    if (jar) {
      if (!(await targets.allows(fileId, uri))) {
        throw Object.assign(new Error('only a definition or reference this tab was given can be peeked'), { code: 'invalid_params' })
      }
      const entry = await readZipEntry(await realpath(jar.jar), jar.entry).catch(() => null)
      if (!entry) {
        throw Object.assign(new Error(`${jar.entry} is not in ${jar.jar}`), { code: 'invalid_params' })
      }
      return peekText(`${jar.jar}!/${jar.entry}`, entry.toString('utf8'), range)
    }
    const file = filePathOf(uri)
    if (!file || !(await isFile(file))) {
      throw Object.assign(new Error('only an existing file: URI can be opened'), { code: 'invalid_params' })
    }
    const { workspaces } = await localWorkspaces(orca)
    const inside = await containingWorkspace(file, workspaces)
    if (inside) {
      await openInTab(inside.path, range, inside.workspace)
      return { opened: 'tab' }
    }
    if (!(await targets.allows(fileId, uri))) {
      throw Object.assign(new Error('only a definition or reference this tab was given can be peeked'), { code: 'invalid_params' })
    }
    return peekFile(await realpath(file), range)
  })

  // A tab that already shows the file moves to the range; a new one claims the intent when it opens.
  const openInTab = async (file: string, range: Range, workspace: LocalWorkspace) => {
    intents.add(file, range)
    for (const open of current.filesOf(file)) {
      orca.panels.post('reveal', { fileId: open.fileId, range }, { panel: open.panel })
    }
    await orca.host.call('editor.open', { workspaceId: workspace.id, path: relative(workspace.path, file) })
  }

  orca.panels.handle('problems', async ({ scope }) => {
    const { workspaces, focused } = await localWorkspaces(orca)
    return buildProblems(current.problems(), current.serverSummaries(), {
      scope,
      workspaces,
      focused: focused ? workspaces[0] : null
    })
  })

  orca.panels.handle('problems.open', async ({ path: file, range }) => {
    const { workspaces } = await localWorkspaces(orca)
    const inside = await containingWorkspace(file, workspaces)
    if (!inside || !(await isFile(inside.path))) {
      throw Object.assign(new Error(`${file} is not a file in an open workspace`), { code: 'invalid_params' })
    }
    await openInTab(inside.path, range, inside.workspace)
    return { opened: 'tab' as const }
  })

  orca.panels.handle('restart', () => {
    current.restartAll()
    return { ok: true as const }
  })

  orca.panels.handle('search', async ({ query }, { panel }) => {
    const { workspaces } = await localWorkspaces(orca)
    const focused = workspaces[0]
    if (!focused) {
      return { root: null, paths: [], truncated: false }
    }
    const found = await searchFiles(focused.path, query, extensionsForEditor(panel.contributionId), {
      maxResults: 50,
      maxEntries: 50_000,
      deadline: Date.now() + 1000
    })
    return { root: focused.path, ...found }
  })

  orca.panels.handle('trust', async ({ fileId, allow }) => {
    const key = current.trustKeyOf(fileId)
    if (!key) {
      throw Object.assign(new Error('this file is not open'), { code: 'invalid_params' })
    }
    const answer = allow ? 'allow' : 'deny'
    await trust.set(key, answer)
    current.retrust(key, allow)
    log(`trust: ${answer} for ${key}`)
    orca.panels.post('trusted', { trustKey: key, trust: answer })
    return { ok: true as const }
  })

  orca.panels.handle('format', async ({ fileId, options }) => {
    if (!settings.formatOnSave) {
      return { edits: [] as [], skipped: 'format on save is off' }
    }
    const info = current.fileInfo(fileId)
    if (!info) {
      return { edits: [] as [], skipped: 'this file is not open' }
    }
    try {
      return await formatText({
        workspaceRoot: info.workspaceRoot,
        root: info.root,
        file: info.path,
        text: info.text,
        trusted: info.trusted,
        path,
        timeoutMs: TAB_FORMAT_MS,
        lsp: info.formatting
          ? () => current.request(fileId, 'textDocument/formatting', { options }) as Promise<TextEdit[] | null>
          : null
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      log(`format: ${message}`)
      return { edits: [] as [], skipped: message }
    }
  })

  const notified = new Set<string>()

  // Not awaited: a slow notification would use up the save's own budget.
  const reportUntrustedSave = (root: string, file: string, key: string, unanswered: boolean) => {
    const formatter = formatterAwaitingTrust(root, file)
    if (!formatter) {
      return
    }
    log(`save hook: ${file} saved without ${formatter}; ${key} is not trusted`)
    if (!unanswered || notified.has(key)) {
      return
    }
    notified.add(key)
    orca.host
      .call('notifications.show', {
        title: `${basename(file)} was saved without ${formatter}`,
        body: `To format on save in ${basename(root)}, switch the file from Source to Mood Editor and choose Allow.`
      })
      .catch((error: Error) => log(`notification: ${error.message}`))
  }

  // Source tabs only: a Mood tab formats itself before it saves, so its paths pass through.
  orca.hooks.on('editor.save.before', async (event, next) => {
    const started = Date.now()
    try {
      if (!settings.formatOnSave) {
        return
      }
      const { workspaces } = await localWorkspaces(orca)
      const base = workspaces.find((workspace) => workspace.id === event.workspaceId)?.path
      const given = isAbsolute(event.path) ? event.path : base ? join(base, event.path) : null
      const inside = given ? await containingWorkspace(given, workspaces) : null
      if (!inside || current.isOpen(inside.path)) {
        return
      }
      const { path: absolute, workspace } = inside
      const match = mainServerFor(absolute)
      if (!match || isReadOnlyPath(absolute, workspace)) {
        return
      }
      const root = match.def.root(workspace.path, absolute)
      const key = trustKey(root)
      const answer = await trust.get(key)
      const trusted = answer === 'allow'
      if (!trusted) {
        reportUntrustedSave(root, absolute, key, answer === null)
      }
      const remaining = () => Math.max(100, HOOK_FORMAT_MS - (Date.now() - started))
      const result = await formatText({
        workspaceRoot: workspace.path,
        root,
        file: absolute,
        text: event.text,
        trusted,
        path,
        timeoutMs: remaining(),
        lsp: () =>
          current.formatUnopened(match.def, root, absolute, match.languageId, event.text, detectIndent(event.text), remaining(), trusted)
      })
      if (result.edits.length === 0) {
        return
      }
      log(`save hook: formatted ${absolute} with ${'by' in result ? result.by : 'nothing'}`)
      return next({ ...event, text: applyEdits(event.text, result.edits) })
    } catch (error) {
      log(`save hook: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
  })

  orca.events.on('workspace.removed', ({ path: removed }) => current.stopUnder(removed))

  orca.events.on('workspace.changed', async () => {
    await refreshFocus().catch((error: Error) => log(`focus: ${error.message}`))
    await updateStatusBar()
  })

  orca.commands.register('restartServers', () => {
    current.restartAll()
    return 'Restarted the language servers.'
  })

  orca.commands.register('resetTrust', async () => {
    await trust.clear()
    notified.clear()
    for (const key of current.trustKeys()) {
      current.retrust(key, false)
      orca.panels.post('trusted', { trustKey: key, trust: 'ask' })
    }
    return 'Every repo will ask again before it runs its own tools.'
  })

  const loadSettings = async () => {
    const all = (await orca.settings.get().catch(() => ({}))) as Record<string, unknown>
    const cap = typeof all.serverCap === 'number' && all.serverCap >= 1 ? Math.floor(all.serverCap) : 6
    settings.serverCap = cap
    settings.formatOnSave = all.formatOnSave !== false
    settings.extraPath = typeof all.extraPath === 'string' ? all.extraPath : ''
    path = withExtraPath(toolPath(), settings.extraPath)
    current.setMaxServers(cap)
    current.setPath(path)
  }
  void loadSettings()
  orca.settings.onDidChange(() => void loadSettings())

  void refreshFocus()
    .then(updateStatusBar)
    .catch((error: Error) => log(`focus: ${error.message}`))

  log(`mood-editor worker started; PATH has ${path.split(':').length} folders`)
}

export async function deactivate(): Promise<void> {
  if (sweeper) {
    clearInterval(sweeper)
  }
  stopChanges?.()
  await registry?.stopAll()
}

function singleFile(panel: PanelCaller, reason: SingleFileReason, candidates: string[] = []): OpenResult {
  const languageId = languageForEditor(panel.contributionId)
  return { mode: 'single-file', reason, candidates, ...(languageId ? { languageId } : {}) }
}

function filePathOf(uri: string): string | null {
  if (!uri.startsWith('file:')) {
    return null
  }
  try {
    return fileURLToPath(uri)
  } catch {
    return null
  }
}

async function isFile(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isFile()
  } catch {
    return false
  }
}
