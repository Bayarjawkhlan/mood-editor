import { spawn } from 'node:child_process'
import { type FSWatcher, watch } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, dirname, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { TextEdit } from '../diff.ts'
import type { DiagnosticItem, ServerFeatures, ServerState, ServerSummary, Severity, TextChange } from '../protocol.ts'
import { mergeCompletions, mergeHovers, tagCompletion, untagCompletion } from './answers.ts'
import { type SaveLinter, runSaveLinter, saveLintersFor } from './lint.ts'
import { LspConnection } from './lsp/connection.ts'
import { type ServerContext, type ServerDef, extrasFor } from './lsp/servers.ts'
import { applyChanges } from './text.ts'

export type StatusPost = {
  server: string
  state: ServerState
  detail?: string
  features?: ServerFeatures
  progress?: string
}

export type Post = {
  diagnostics(panel: string, fileId: string, items: DiagnosticItem[]): void
  status(panel: string, fileId: string, status: StatusPost): void
  // Some file's diagnostics or some server's state changed.
  changed?(): void
}

type Server = {
  key: string
  def: ServerDef
  context: ServerContext
  trustKey: string
  connection: LspConnection | null
  ready: Promise<void>
  state: ServerState
  detail?: string
  capabilities: Capabilities | null
  // Signals the server's whole process group; a no-op for a server with no process.
  kill: (signal?: NodeJS.Signals) => void
  exited: Promise<void>
  docs: Set<string>
  lastUsed: number
  idleSince: number | null
  startedAt: number
  crashes: number
  restartTimer: ReturnType<typeof setTimeout> | null
  progress: Map<string, Progress>
  progressTimer: ReturnType<typeof setTimeout> | null
  // Diagnostics the server pushed for files no tab has open, such as rust-analyzer's cargo check.
  outside: Map<string, DiagnosticItem[]>
}

type Progress = { title: string; percentage?: number; at: number }

type DirWatch = { watcher: FSWatcher; docs: Map<string, Doc> }

type Doc = {
  uri: string
  path: string
  languageId: string
  version: number
  text: string
  workspaceRoot: string
  main: ServerDef
  trusted: boolean
  trustKey: string
  servers: Server[]
  opened: Set<Server>
  files: Set<string>
  // Pulled and pushed diagnostics are kept apart: rust-analyzer answers pulls with its own
  // and pushes clippy's.
  diagnostics: Map<Server, { pull?: DiagnosticItem[]; push?: DiagnosticItem[] }>
  saveLinters: SaveLinter[]
  lints: Map<string, DiagnosticItem[]>
  lintStatus: Map<string, StatusPost>
  // Only the latest run's findings land; an older one finishing late is dropped.
  lintRun: number
  postTimer: ReturnType<typeof setTimeout> | null
}

type OpenFile = { fileId: string; panel: string; uri: string; lastPing: number }

export type OpenSpec = {
  def: ServerDef
  languageId: string
  workspaceRoot: string
  path: string
  trusted: boolean
  trustKey: string
}

export type RegistryOptions = {
  path: string
  post: Post
  log: (message: string) => void
  maxServers: number
  fileTimeoutMs: number
  serverIdleMs: number
  backoffMs?: number[]
  initializeTimeoutMs?: number
}

type Capabilities = {
  completionProvider?: { triggerCharacters?: string[]; resolveProvider?: boolean }
  signatureHelpProvider?: { triggerCharacters?: string[]; retriggerCharacters?: string[] }
  documentFormattingProvider?: unknown
  diagnosticProvider?: unknown
  hoverProvider?: unknown
  textDocumentSync?: number | { change?: number }
}

const SEVERITIES: Severity[] = ['error', 'warning', 'info', 'hint']

const BACKOFF_MS = [1000, 5000, 30_000]

// A server that ran this long before crashing counts as healthy again.
const HEALTHY_MS = 60_000

const REQUEST_TIMEOUT_MS = 20_000

// A server that has not answered initialize by then is wedged; it is killed and restarted.
const INITIALIZE_TIMEOUT_MS = 60_000

// How long shutdown and exit get before SIGTERM, and SIGTERM before SIGKILL.
const HALT_GRACE_MS = 2000

// Orca waits 2 s for deactivate; stopAll takes at most the sum of these.
const STOP_GRACE_MS = 400
const STOP_TERM_MS = 700

const DIAGNOSTICS_DELAY_MS = 100

// Servers that only answer pull requests (vscode-eslint) are asked this long after a change.
const PULL_DELAY_MS = 200
const PULL_RETRY_MS = 500
const PULL_RETRY_MAX_MS = 5000

const SERVER_CANCELLED = -32802
const CONTENT_MODIFIED = -32801

// Posts are capped at 256 KiB; errors come first when a file has more than this.
const MAX_DIAGNOSTICS = 500

// Files a server may report without a tab; cargo check on a large workspace stays bounded.
const MAX_OUTSIDE_FILES = 2000

// An extra server's completions and hovers join the main server's only if they come this fast.
const ASSIST_TIMEOUT_MS = 1500

// Posts are capped at 200 per 10 s per plugin, and rust-analyzer reports progress per crate.
const PROGRESS_POST_MS = 1000

// An editor save writes the file once; a formatter or a git checkout can write it several times.
const SAVE_SETTLE_MS = 300

// Tabs ping every 20 s; one that missed two pings may be closed without having said so.
const OPEN_FRESH_MS = 45_000

const CAP_DETAIL = 'Stopped to stay under the server cap. Type or click here to start it again.'
// Tabs whose server the cap stopped; they wait for the person instead of reopening on their own.
const MAX_EVICTED = 1000

export class Registry {
  private readonly servers = new Map<string, Server>()
  private readonly docs = new Map<string, Doc>()
  private readonly files = new Map<string, OpenFile>()
  private readonly pulls = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly watches = new Map<string, DirWatch>()
  private readonly saves = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly loading = new Map<string, Promise<Doc>>()
  private readonly evicted = new Set<string>()
  // Every spawned process until it exits, including halted ones still shutting down.
  private readonly processes = new Map<number, { exited: Promise<void>; kill: (signal: NodeJS.Signals) => void }>()
  private nextFile = 1

  constructor(private readonly options: RegistryOptions) {}

  setMaxServers(max: number): void {
    this.options.maxServers = max
  }

  setPath(path: string): void {
    this.options.path = path
  }

  async open(panel: string, spec: OpenSpec): Promise<{ fileId: string; root: string; text: string }> {
    const root = spec.def.root(spec.workspaceRoot, spec.path)
    const uri = pathToFileURL(spec.path).href
    let doc = this.docs.get(uri)
    // A second tab of the file while the first is still reading it shares its document.
    for (let tries = 0; !doc && tries < 3; tries++) {
      let loading = this.loading.get(uri)
      if (!loading) {
        loading = this.load(uri, spec).finally(() => this.loading.delete(uri))
        this.loading.set(uri, loading)
      }
      const loaded = await loading
      doc = this.docs.get(uri) === loaded ? loaded : undefined
    }
    if (!doc) {
      throw Object.assign(new Error(`${spec.path} closed while it opened`), { code: 'unavailable' })
    }
    const fileId = `f${this.nextFile++}`
    this.files.set(fileId, { fileId, panel, uri, lastPing: Date.now() })
    doc.files.add(fileId)
    for (const server of doc.servers) {
      server.lastUsed = Date.now()
      this.options.post.status(panel, fileId, this.statusOf(server, doc))
    }
    for (const status of doc.lintStatus.values()) {
      this.options.post.status(panel, fileId, status)
    }
    const items = this.mergedDiagnostics(doc)
    if (items.length > 0) {
      this.options.post.diagnostics(panel, fileId, items)
    }
    return { fileId, root, text: doc.text }
  }

  private async load(uri: string, spec: OpenSpec): Promise<Doc> {
    const text = await readFile(spec.path, 'utf8')
    const existing = this.docs.get(uri)
    if (existing) {
      return existing
    }
    const doc: Doc = {
      uri,
      path: spec.path,
      languageId: spec.languageId,
      version: 1,
      text,
      workspaceRoot: spec.workspaceRoot,
      main: spec.def,
      trusted: spec.trusted,
      trustKey: spec.trustKey,
      servers: [],
      opened: new Set(),
      files: new Set(),
      diagnostics: new Map(),
      saveLinters: [],
      lints: new Map(),
      lintStatus: new Map(),
      lintRun: 0,
      postTimer: null
    }
    this.docs.set(uri, doc)
    this.attach(doc)
    return doc
  }

  change(fileId: string, changes: TextChange[], length: number): 'ok' | 'resync' | 'unknown' {
    const doc = this.docOf(fileId)
    if (!doc) {
      return 'unknown'
    }
    const next = applyChanges(doc.text, changes)
    if (next.length !== length) {
      return 'resync'
    }
    this.commit(doc, next, changes)
    return 'ok'
  }

  replace(fileId: string, text: string): 'ok' | 'unknown' {
    const doc = this.docOf(fileId)
    if (!doc) {
      return 'unknown'
    }
    if (text !== doc.text) {
      this.commit(doc, text, [{ text }])
    }
    return 'ok'
  }

  close(fileId: string): void {
    this.evicted.delete(fileId)
    const file = this.files.get(fileId)
    if (!file) {
      return
    }
    this.files.delete(fileId)
    const doc = this.docs.get(file.uri)
    if (!doc) {
      return
    }
    doc.files.delete(fileId)
    if (doc.files.size === 0) {
      this.dropDoc(doc)
    }
  }

  // `stopped`: tabs whose server the cap stopped, which wait for the person to type or click.
  ping(fileIds: string[]): { unknown: string[]; stopped: string[] } {
    const unknown: string[] = []
    const stopped: string[] = []
    const now = Date.now()
    for (const fileId of fileIds) {
      const file = this.files.get(fileId)
      if (file) {
        file.lastPing = now
      } else if (this.evicted.has(fileId)) {
        stopped.push(fileId)
      } else {
        unknown.push(fileId)
      }
    }
    return { unknown, stopped }
  }

  sweep(now = Date.now()): void {
    for (const file of [...this.files.values()]) {
      if (now - file.lastPing > this.options.fileTimeoutMs) {
        this.close(file.fileId)
      }
    }
    for (const server of [...this.servers.values()]) {
      if (server.idleSince !== null && now - server.idleSince > this.options.serverIdleMs) {
        this.stop(server)
      }
    }
  }

  // Asks every server to shut down, then signals every process group, and settles within
  // STOP_GRACE_MS + STOP_TERM_MS: the servers run detached, so they would outlive the worker.
  async stopAll(): Promise<void> {
    for (const timer of this.pulls.values()) {
      clearTimeout(timer)
    }
    this.pulls.clear()
    for (const server of [...this.servers.values()]) {
      this.stop(server)
    }
    const all = [...this.processes.values()]
    if (all.length === 0) {
      return
    }
    const exited = Promise.all(all.map((entry) => entry.exited))
    await settle(exited, STOP_GRACE_MS)
    for (const entry of all) {
      entry.kill('SIGTERM')
    }
    await settle(exited, STOP_TERM_MS)
    for (const entry of all) {
      entry.kill('SIGKILL')
    }
  }

  // The workspace is gone, so its tabs are too; anything still open there reopens through ping.
  stopUnder(folder: string): void {
    const prefix = folder.endsWith(sep) ? folder : folder + sep
    for (const server of [...this.servers.values()]) {
      if (server.context.root === folder || server.context.root.startsWith(prefix)) {
        this.stop(server)
      }
    }
  }

  // Answers for a file's main server, with the document's URI filled in. Completions and hovers
  // also ask the file's assist servers (Tailwind) and merge what they answer in time.
  async request(fileId: string, method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const doc = this.docOf(fileId)
    if (!doc) {
      throw Object.assign(new Error('this file is not open'), { code: 'invalid_params' })
    }
    const main = doc.servers[0]
    if (method === 'completionItem/resolve') {
      const tagged = untagCompletion(params)
      if (tagged) {
        const server = doc.servers.find((candidate) => candidate.def.id === tagged.server)
        if (!server?.capabilities?.completionProvider || !resolves(server.capabilities)) {
          return params
        }
        return tagCompletion((await this.ask(doc, server, method, tagged.item, signal)) ?? tagged.item, tagged.server)
      }
      if (main.state === 'ready' && !resolves(main.capabilities)) {
        return params
      }
    }
    const first = this.ask(doc, main, method, params, signal)
    const assists =
      method === 'textDocument/completion' || method === 'textDocument/hover'
        ? doc.servers.filter(
            (server) =>
              server.def.role === 'assist' &&
              server.state === 'ready' &&
              doc.opened.has(server) &&
              !!(method === 'textDocument/hover' ? server.capabilities?.hoverProvider : server.capabilities?.completionProvider)
          )
        : []
    if (assists.length === 0) {
      return first
    }
    const extras = assists.map((server) =>
      withTimeout(this.ask(doc, server, method, params, signal), ASSIST_TIMEOUT_MS).then(
        (result) => (result ? { server: server.def.id, result } : null),
        (error: Error) => {
          this.options.log(`[${server.def.id}] ${method}: ${error.message}`)
          return null
        }
      )
    )
    const [answer, ...rest] = await Promise.allSettled([first, ...extras])
    const answered = rest.flatMap((entry) => (entry.status === 'fulfilled' && entry.value ? [entry.value] : []))
    if (answer.status === 'rejected' && answered.length === 0) {
      throw answer.reason
    }
    const base = answer.status === 'fulfilled' ? answer.value : null
    return method === 'textDocument/completion'
      ? mergeCompletions(base, answered)
      : mergeHovers([base, ...answered.map((entry) => entry.result)])
  }

  private async ask(doc: Doc, server: Server, method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    await abortable(server.ready, signal, method)
    if (server.state !== 'ready' || !server.connection?.running || !doc.opened.has(server)) {
      throw Object.assign(new Error(`${server.def.name} is ${server.state}`), { code: 'unavailable' })
    }
    server.lastUsed = Date.now()
    const withDocument = method.startsWith('textDocument/') ? { ...params, textDocument: { uri: doc.uri } } : params
    return server.connection.request(method, withDocument, { signal, timeoutMs: REQUEST_TIMEOUT_MS })
  }

  // Every file with diagnostics: open documents first-hand, then what servers pushed for others.
  problems(): { path: string; open: boolean; items: DiagnosticItem[] }[] {
    const files = new Map<string, { path: string; open: boolean; items: DiagnosticItem[] }>()
    for (const doc of this.docs.values()) {
      files.set(doc.uri, { path: doc.path, open: true, items: this.mergedDiagnostics(doc) })
    }
    for (const server of this.servers.values()) {
      for (const [uri, items] of server.outside) {
        if (this.docs.has(uri)) {
          continue
        }
        const entry = files.get(uri) ?? { path: pathOf(uri), open: false, items: [] }
        entry.items = uniqueDiagnostics([...entry.items, ...items])
        files.set(uri, entry)
      }
    }
    return [...files.values()].filter((file) => file.path !== '' && file.items.length > 0)
  }

  serverSummaries(): (ServerSummary & { workspaceRoot: string })[] {
    return [...this.servers.values()]
      .filter((server) => server.state !== 'stopped')
      .map((server) => {
        const status = this.statusOf(server)
        return {
          id: server.def.id,
          name: server.def.name,
          root: server.context.root,
          workspaceRoot: server.context.workspaceRoot,
          state: server.state,
          ...(status.detail ? { detail: status.detail } : {}),
          ...(status.progress ? { progress: status.progress } : {})
        }
      })
  }

  fileInfo(
    fileId: string
  ): {
    path: string
    workspaceRoot: string
    root: string
    text: string
    trusted: boolean
    formatting: boolean
    languageId: string
  } | null {
    const doc = this.docOf(fileId)
    if (!doc) {
      return null
    }
    const main = doc.servers[0]
    return {
      path: doc.path,
      workspaceRoot: doc.workspaceRoot,
      root: main.context.root,
      text: doc.text,
      trusted: doc.trusted,
      formatting: main.state === 'ready' && !!main.capabilities?.documentFormattingProvider,
      languageId: doc.languageId
    }
  }

  // Unlike the other lookups, this does not count as hearing from the tab.
  has(fileId: string): boolean {
    return this.files.has(fileId)
  }

  textOf(path: string): string | null {
    return this.docs.get(pathToFileURL(path).href)?.text ?? null
  }

  // Open in a Mood tab that is still there: a tab closed without saying so stops pinging.
  isOpen(path: string, now = Date.now()): boolean {
    const doc = this.docs.get(pathToFileURL(path).href)
    return [...(doc?.files ?? [])].some((fileId) => now - (this.files.get(fileId)?.lastPing ?? 0) <= OPEN_FRESH_MS)
  }

  filesOf(path: string): { fileId: string; panel: string }[] {
    const doc = this.docs.get(pathToFileURL(path).href)
    return [...(doc?.files ?? [])].flatMap((fileId) => {
      const file = this.files.get(fileId)
      return file ? [{ fileId, panel: file.panel }] : []
    })
  }

  trustKeyOf(fileId: string): string | null {
    return this.docOf(fileId)?.trustKey ?? null
  }

  trustKeys(): string[] {
    return [...new Set([...[...this.docs.values()].map((doc) => doc.trustKey), ...[...this.servers.values()].map((server) => server.trustKey)])]
  }

  // A Source tab's save: format through a running server without keeping the file open in it.
  async formatUnopened(
    def: ServerDef,
    root: string,
    path: string,
    languageId: string,
    text: string,
    options: { tabSize: number; insertSpaces: boolean },
    timeoutMs: number,
    trusted: boolean
  ): Promise<TextEdit[] | null> {
    const server = this.servers.get(`${def.id}\0${root}`)
    if (
      !server ||
      server.context.trusted !== trusted ||
      server.state !== 'ready' ||
      !server.connection?.running ||
      !server.capabilities?.documentFormattingProvider
    ) {
      return null
    }
    const connection = server.connection
    const uri = pathToFileURL(path).href
    connection.notify('textDocument/didOpen', { textDocument: { uri, languageId, version: 1, text } })
    try {
      return await connection.request<TextEdit[] | null>(
        'textDocument/formatting',
        { textDocument: { uri }, options },
        { timeoutMs }
      )
    } finally {
      connection.notify('textDocument/didClose', { textDocument: { uri } })
    }
  }

  // The trust answer changed: every server of that repo restarts with the new answer, which can
  // add or remove linters and switch TypeScript between the project's and the global one.
  retrust(trustKey: string, trusted: boolean): number {
    const docs = [...this.docs.values()].filter((doc) => doc.trustKey === trustKey && doc.trusted !== trusted)
    for (const doc of docs) {
      doc.trusted = trusted
    }
    // An idle server would otherwise keep the old answer until it is reused.
    for (const server of [...this.servers.values()]) {
      if (server.trustKey === trustKey && server.docs.size === 0 && server.context.trusted !== trusted) {
        this.stop(server)
      }
    }
    this.reattach(docs)
    return docs.length
  }

  restartAll(): void {
    this.reattach([...this.docs.values()])
  }

  private reattach(docs: Doc[]): void {
    const servers = new Set(docs.flatMap((doc) => doc.servers))
    for (const server of servers) {
      this.halt(server)
    }
    for (const doc of docs) {
      doc.servers = []
      doc.opened.clear()
      doc.diagnostics.clear()
      this.attach(doc)
      this.schedulePost(doc)
      for (const server of doc.servers) {
        this.broadcast(server)
      }
    }
  }

  private attach(doc: Doc): void {
    const root = doc.main.root(doc.workspaceRoot, doc.path)
    const context: ServerContext = {
      workspaceRoot: doc.workspaceRoot,
      root,
      file: doc.path,
      path: this.options.path,
      trusted: doc.trusted
    }
    for (const def of [doc.main, ...extrasFor(context)]) {
      const server = this.serverFor(def, context, doc.trustKey)
      server.docs.add(doc.uri)
      server.idleSince = null
      doc.servers.push(server)
      this.sendOpen(server, doc)
    }
    doc.saveLinters = saveLintersFor(context)
    doc.lints.clear()
    doc.lintStatus.clear()
    if (doc.servers.some((server) => server.def.didSave) || doc.saveLinters.length > 0) {
      this.watch(doc)
    }
    this.lint(doc)
  }

  // Save linters read the file on disk, so they run when the tab opens and after each save.
  private lint(doc: Doc): void {
    if (doc.saveLinters.length === 0) {
      return
    }
    const run = ++doc.lintRun
    const context: ServerContext = {
      workspaceRoot: doc.workspaceRoot,
      root: doc.main.root(doc.workspaceRoot, doc.path),
      file: doc.path,
      path: this.options.path,
      trusted: doc.trusted
    }
    const current = () => this.docs.get(doc.uri) === doc && doc.lintRun === run
    for (const linter of doc.saveLinters) {
      const command = linter.command(context)
      if ('missing' in command) {
        this.setLintStatus(doc, linter, { server: linter.name, state: 'missing', detail: command.missing })
        continue
      }
      if ('untrusted' in command) {
        doc.lints.delete(linter.id)
        this.setLintStatus(doc, linter, { server: linter.name, state: 'untrusted', detail: command.untrusted })
        continue
      }
      if (!doc.lintStatus.has(linter.id)) {
        this.setLintStatus(doc, linter, { server: linter.name, state: 'starting' })
      }
      runSaveLinter(linter, command, context)
        .then((items) => {
          if (!current()) {
            return
          }
          doc.lints.set(linter.id, items)
          this.setLintStatus(doc, linter, { server: linter.name, state: 'ready' })
          this.schedulePost(doc)
        })
        .catch((error: Error) => {
          if (!current()) {
            return
          }
          this.options.log(`[${linter.id}] ${error.message}`)
          doc.lints.delete(linter.id)
          this.setLintStatus(doc, linter, { server: linter.name, state: 'failed', detail: error.message })
          this.schedulePost(doc)
        })
    }
  }

  private setLintStatus(doc: Doc, linter: SaveLinter, status: StatusPost): void {
    doc.lintStatus.set(linter.id, status)
    for (const fileId of doc.files) {
      const file = this.files.get(fileId)
      if (file) {
        this.options.post.status(file.panel, fileId, status)
      }
    }
  }

  // Orca tells the worker nothing about saves, so a change on disk stands in for one. The folder
  // is watched rather than the file, since a save can replace the file.
  private watch(doc: Doc): void {
    const dir = dirname(doc.path)
    let entry = this.watches.get(dir)
    if (!entry) {
      let watcher: FSWatcher
      try {
        watcher = watch(dir, (_event, name) => this.onDiskChange(dir, name))
      } catch (error) {
        this.options.log(`cannot watch ${dir}: ${(error as Error).message}`)
        return
      }
      watcher.on('error', () => this.unwatchDir(dir))
      entry = { watcher, docs: new Map() }
      this.watches.set(dir, entry)
    }
    entry.docs.set(basename(doc.path), doc)
  }

  private unwatch(doc: Doc): void {
    const dir = dirname(doc.path)
    const entry = this.watches.get(dir)
    if (entry?.docs.get(basename(doc.path)) === doc) {
      entry.docs.delete(basename(doc.path))
      if (entry.docs.size === 0) {
        this.unwatchDir(dir)
      }
    }
    clearTimeout(this.saves.get(doc.uri))
    this.saves.delete(doc.uri)
  }

  private unwatchDir(dir: string): void {
    this.watches.get(dir)?.watcher.close()
    this.watches.delete(dir)
  }

  private onDiskChange(dir: string, name: string | null): void {
    const entry = this.watches.get(dir)
    const docs = name ? [entry?.docs.get(name)] : [...(entry?.docs.values() ?? [])]
    for (const doc of docs) {
      if (!doc) {
        continue
      }
      clearTimeout(this.saves.get(doc.uri))
      this.saves.set(
        doc.uri,
        setTimeout(() => {
          this.saves.delete(doc.uri)
          if (this.docs.get(doc.uri) !== doc) {
            return
          }
          for (const server of doc.servers) {
            if (server.def.didSave && doc.opened.has(server) && server.connection?.running) {
              server.connection.notify('textDocument/didSave', { textDocument: { uri: doc.uri } })
            }
          }
          this.lint(doc)
        }, SAVE_SETTLE_MS)
      )
    }
  }

  private sendOpen(server: Server, doc: Doc): void {
    void server.ready.then(() => {
      if (!server.connection?.running || !server.docs.has(doc.uri) || this.docs.get(doc.uri) !== doc || doc.opened.has(server)) {
        return
      }
      doc.opened.add(server)
      server.connection.notify('textDocument/didOpen', {
        textDocument: { uri: doc.uri, languageId: doc.languageId, version: doc.version, text: doc.text }
      })
      this.schedulePull(server, doc)
    })
  }

  private schedulePull(server: Server, doc: Doc, retry = 0): void {
    if (!server.capabilities?.diagnosticProvider) {
      return
    }
    const key = `${server.key}\0${doc.uri}`
    clearTimeout(this.pulls.get(key))
    this.pulls.set(
      key,
      setTimeout(() => {
        this.pulls.delete(key)
        const connection = server.connection
        if (!connection?.running || !doc.opened.has(server) || this.docs.get(doc.uri) !== doc) {
          return
        }
        connection
          .request<{ kind?: string; items?: LspPublishDiagnostics['diagnostics'] }>(
            'textDocument/diagnostic',
            { textDocument: { uri: doc.uri } },
            { timeoutMs: REQUEST_TIMEOUT_MS }
          )
          .then((report) => {
            if (report?.kind === 'full' && report.items) {
              this.onDiagnostics(server, { uri: doc.uri, diagnostics: report.items }, 'pull')
            }
          })
          .catch((error: Error & { code?: number }) => {
            // rust-analyzer cancels pulls until it has indexed; LSP asks the client to ask again.
            if (error.code === SERVER_CANCELLED || error.code === CONTENT_MODIFIED) {
              if (!this.pulls.has(key)) {
                this.schedulePull(server, doc, retry + 1)
              }
              return
            }
            this.options.log(`[${server.def.id}] ${error.message}`)
          })
      }, retry === 0 ? PULL_DELAY_MS : Math.min(PULL_RETRY_MS * 2 ** (retry - 1), PULL_RETRY_MAX_MS))
    )
  }

  private docOf(fileId: string): Doc | undefined {
    const file = this.files.get(fileId)
    if (file) {
      file.lastPing = Date.now()
    }
    return file ? this.docs.get(file.uri) : undefined
  }

  // A server that has not had didOpen yet gets the latest text in it, so it skips changes.
  private commit(doc: Doc, text: string, changes: (TextChange | { text: string })[]): void {
    doc.text = text
    doc.version++
    for (const server of doc.servers) {
      server.lastUsed = Date.now()
      if (doc.opened.has(server) && server.connection?.running) {
        server.connection.notify('textDocument/didChange', {
          textDocument: { uri: doc.uri, version: doc.version },
          contentChanges: wantsFullText(server.capabilities) ? [{ text }] : changes
        })
        this.schedulePull(server, doc)
      }
    }
  }

  private dropDoc(doc: Doc): void {
    this.docs.delete(doc.uri)
    this.unwatch(doc)
    if (doc.postTimer) {
      clearTimeout(doc.postTimer)
    }
    for (const fileId of doc.files) {
      this.files.delete(fileId)
    }
    for (const server of doc.servers) {
      server.docs.delete(doc.uri)
      // cargo check's findings outlive the tab; servers that only check open files clear theirs on didClose.
      const pushed = doc.diagnostics.get(server)?.push
      if (pushed?.length && server.state === 'ready') {
        this.setOutside(server, doc.uri, pushed)
      }
      if (doc.opened.has(server)) {
        server.connection?.notify('textDocument/didClose', { textDocument: { uri: doc.uri } })
      }
      if (server.docs.size === 0) {
        if (server.def.role !== 'main') {
          this.stop(server)
        } else {
          server.idleSince = Date.now()
        }
      }
    }
  }

  private serverFor(def: ServerDef, context: ServerContext, trustKey: string): Server {
    const key = `${def.id}\0${context.root}`
    const existing = this.servers.get(key)
    // A server started under the other trust answer runs with the wrong tools and settings.
    const sameTrust = existing?.context.trusted === context.trusted
    if (existing && sameTrust && (existing.state === 'starting' || existing.state === 'ready' || existing.state === 'untrusted')) {
      return existing
    }
    if (existing && sameTrust && existing.restartTimer) {
      return existing
    }
    if (existing) {
      this.halt(existing)
    }
    if (def.role === 'main') {
      this.evictFor(key)
    }
    const server = this.start(def, context, key, trustKey, 0)
    this.servers.set(key, server)
    if (existing) {
      this.move(existing, server)
    }
    return server
  }

  // The cap counts main servers that have or will have a process; a repo's linters stop with the
  // files they lint. The one used least recently goes first. Its tabs don't reopen on their own,
  // which would stop the next server in turn, but when the person types or clicks.
  private evictFor(key: string): void {
    const live = [...this.servers.values()].filter(
      (server) =>
        server.key !== key &&
        server.def.role === 'main' &&
        server.state !== 'missing' &&
        server.state !== 'untrusted' &&
        server.state !== 'failed'
    )
    while (live.length >= this.options.maxServers) {
      live.sort((a, b) => a.lastUsed - b.lastUsed)
      const victim = live.shift() as Server
      this.options.log(`server cap reached; stopping ${victim.def.id} at ${victim.context.root}`)
      for (const uri of victim.docs) {
        for (const fileId of this.docs.get(uri)?.files ?? []) {
          this.evicted.add(fileId)
        }
      }
      for (const oldest of this.evicted) {
        if (this.evicted.size <= MAX_EVICTED) {
          break
        }
        this.evicted.delete(oldest)
      }
      victim.detail = CAP_DETAIL
      this.stop(victim)
    }
  }

  private start(def: ServerDef, context: ServerContext, key: string, trustKey: string, crashes: number): Server {
    const server: Server = {
      key,
      def,
      context: { ...context, path: this.options.path },
      trustKey,
      connection: null,
      ready: Promise.resolve(),
      state: 'starting',
      capabilities: null,
      kill: () => {},
      exited: Promise.resolve(),
      docs: new Set(),
      lastUsed: Date.now(),
      idleSince: null,
      startedAt: Date.now(),
      crashes,
      restartTimer: null,
      progress: new Map(),
      progressTimer: null,
      outside: new Map()
    }
    if (def.needsTrust && !context.trusted) {
      server.state = 'untrusted'
      server.detail = `${def.name} starts once you allow this repo to run its own tools.`
      return server
    }
    const command = def.command(server.context)
    if ('missing' in command) {
      server.state = 'missing'
      server.detail = command.missing
      this.options.log(command.missing)
      return server
    }
    const child = spawn(command.command, command.args, {
      cwd: context.root,
      env: { ...process.env, PATH: this.options.path, ...def.env?.(server.context) },
      // Its own process group, so stopping it also stops the tsserver it starts.
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe']
    })
    child.stderr.on('data', (chunk: Buffer) => this.options.log(`[${def.id}] ${chunk.toString().trimEnd()}`))
    const pid = child.pid
    server.kill = (signal = 'SIGTERM') => {
      if (pid === undefined) {
        return
      }
      try {
        process.kill(-pid, signal)
      } catch {
        child.kill(signal)
      }
    }
    server.exited = new Promise((resolve) => {
      child.once('exit', () => resolve())
      child.once('error', () => child.pid === undefined && resolve())
    })
    if (pid !== undefined) {
      this.processes.set(pid, { exited: server.exited, kill: server.kill })
      void server.exited.then(() => this.processes.delete(pid))
    }
    child.on('error', (error) => {
      this.options.log(`${command.command} failed to start: ${error.message}`)
    })
    child.on('exit', (code, signal) => {
      // What the server started (tsserver) shares its group and would outlive it.
      server.kill('SIGTERM')
      if (server.state === 'stopped') {
        return
      }
      this.options.log(`${def.id} at ${context.root} exited (${signal ?? code})`)
      this.crashed(server)
    })
    const connection = new LspConnection(child, (message) => this.options.log(`[${def.id}] ${message}`))
    server.connection = connection
    connection.onNotification('textDocument/publishDiagnostics', (params) =>
      this.onDiagnostics(server, params as LspPublishDiagnostics, 'push')
    )
    connection.onNotification('$/progress', (params) => this.onProgress(server, params as LspProgress))
    connection.onNotification('window/logMessage', (params) => {
      const { type, message } = params as { type: number; message: string }
      if (type <= 2) {
        this.options.log(`[${def.id}] ${message}`)
      }
    })
    connection.onRequest('workspace/diagnostic/refresh', () => {
      for (const uri of server.docs) {
        const doc = this.docs.get(uri)
        if (doc) {
          this.schedulePull(server, doc)
        }
      }
      return null
    })
    // Servers ask for schemas over the network through this only in an untrusted repo.
    connection.onRequest('vscode/content', () => {
      throw new Error('Schemas from the network load once you allow this repo to run its own tools.')
    })
    connection.onRequest('workspace/configuration', (params) =>
      ((params as { items?: unknown[] }).items ?? []).map((item) => configurationSection(def.settings(server.context), item))
    )
    server.ready = connection
      .request<{ capabilities?: Capabilities }>('initialize', {
        processId: process.pid,
        clientInfo: { name: 'mood-editor' },
        rootUri: pathToFileURL(context.root).href,
        workspaceFolders: [{ uri: pathToFileURL(context.root).href, name: context.root }],
        capabilities: CLIENT_CAPABILITIES,
        initializationOptions: def.initializationOptions(server.context)
      }, { timeoutMs: this.options.initializeTimeoutMs ?? INITIALIZE_TIMEOUT_MS })
      .then((result) => {
        server.capabilities = result?.capabilities ?? {}
        connection.notify('initialized', {})
        for (const { method, params } of def.afterInitialized?.(server.context) ?? []) {
          connection.notify(method, params)
        }
        connection.notify('workspace/didChangeConfiguration', { settings: def.settings(server.context) })
        server.state = 'ready'
        server.detail = undefined
        this.broadcast(server)
      })
      .catch((error: Error) => {
        if (server.state === 'stopped') {
          return
        }
        this.options.log(`${def.id} initialize failed: ${error.message}`)
        this.crashed(server)
      })
    return server
  }

  private crashed(server: Server): void {
    if (server.state === 'stopped' || server.restartTimer || this.servers.get(server.key) !== server) {
      return
    }
    // A wedged server is still running, and a dead one can leave its children behind.
    this.terminate(server)
    server.connection = null
    const crashes = Date.now() - server.startedAt > HEALTHY_MS ? 1 : server.crashes + 1
    const backoff = this.options.backoffMs ?? BACKOFF_MS
    if (crashes > backoff.length) {
      server.state = 'failed'
      server.detail = `It crashed ${backoff.length} times in a row. Run "Mood Editor: Restart language servers" to try again.`
      this.broadcast(server)
      return
    }
    server.crashes = crashes
    server.state = 'starting'
    server.detail = `Restarting after a crash (attempt ${crashes} of ${backoff.length})`
    this.broadcast(server)
    server.restartTimer = setTimeout(() => {
      server.restartTimer = null
      if (this.servers.get(server.key) !== server || server.docs.size === 0) {
        this.servers.delete(server.key)
        return
      }
      const next = this.start(server.def, server.context, server.key, server.trustKey, crashes)
      this.servers.set(server.key, next)
      this.move(server, next)
    }, backoff[crashes - 1])
  }

  private move(from: Server, to: Server): void {
    for (const uri of from.docs) {
      const doc = this.docs.get(uri)
      if (!doc) {
        continue
      }
      doc.servers = doc.servers.map((server) => (server === from ? to : server))
      doc.opened.delete(from)
      doc.diagnostics.delete(from)
      to.docs.add(uri)
      this.sendOpen(to, doc)
      this.schedulePost(doc)
    }
    from.docs.clear()
    this.broadcast(to)
  }

  private statusOf(server: Server, doc?: Doc): StatusPost {
    const progress = server.state === 'ready' ? describeProgress(server.progress) : null
    const assists = (doc?.servers ?? []).filter((other) => other.def.role === 'assist' && other.state === 'ready')
    return {
      server: server.def.name,
      state: server.state,
      ...(server.detail ? { detail: server.detail } : {}),
      ...(server.def.role === 'main' && server.state === 'ready'
        ? { features: featuresOf(server.capabilities, assists.map((other) => other.capabilities)) }
        : {}),
      ...(progress ? { progress } : {})
    }
  }

  private onProgress(server: Server, params: LspProgress): void {
    const token = String(params?.token)
    const value = params?.value
    if (!value || typeof value !== 'object') {
      return
    }
    if (value.kind === 'end') {
      server.progress.delete(token)
    } else {
      const previous = server.progress.get(token)
      const title = value.title ?? previous?.title
      if (!title) {
        return
      }
      const percentage = typeof value.percentage === 'number' ? Math.round(value.percentage) : previous?.percentage
      server.progress.set(token, { title, ...(percentage !== undefined ? { percentage } : {}), at: Date.now() })
    }
    if (!server.progressTimer) {
      server.progressTimer = setTimeout(() => {
        server.progressTimer = null
        if (server.state === 'ready') {
          this.broadcast(server)
        }
      }, PROGRESS_POST_MS)
    }
  }

  // Ends the process but keeps its documents and tabs; the caller attaches them elsewhere.
  private halt(server: Server): void {
    server.state = 'stopped'
    server.outside.clear()
    if (server.progressTimer) {
      clearTimeout(server.progressTimer)
      server.progressTimer = null
    }
    server.progress.clear()
    if (server.restartTimer) {
      clearTimeout(server.restartTimer)
      server.restartTimer = null
    }
    if (this.servers.get(server.key) === server) {
      this.servers.delete(server.key)
    }
    const connection = server.connection
    server.connection = null
    if (!connection?.running) {
      this.terminate(server)
      return
    }
    // Cleared only when the process exits: a server can answer shutdown and then ignore exit.
    const fallback = setTimeout(() => this.terminate(server), HALT_GRACE_MS)
    fallback.unref?.()
    void server.exited.then(() => clearTimeout(fallback))
    connection
      .request('shutdown', null, { timeoutMs: HALT_GRACE_MS })
      .then(() => connection.notify('exit', null))
      .catch(() => this.terminate(server))
  }

  private terminate(server: Server): void {
    server.kill('SIGTERM')
    const force = setTimeout(() => server.kill('SIGKILL'), HALT_GRACE_MS)
    force.unref?.()
    void server.exited.then(() => clearTimeout(force))
  }

  private stop(server: Server): void {
    const docs = [...server.docs].flatMap((uri) => this.docs.get(uri) ?? [])
    this.halt(server)
    this.broadcast(server)
    server.docs.clear()
    for (const doc of docs) {
      this.dropDoc(doc)
    }
  }

  private broadcast(server: Server): void {
    for (const uri of server.docs) {
      const doc = this.docs.get(uri)
      if (!doc) {
        continue
      }
      // The main server's features include its assists' completion triggers.
      const main = server.def.role === 'assist' ? doc.servers[0] : null
      for (const fileId of doc.files) {
        const file = this.files.get(fileId)
        if (file) {
          this.options.post.status(file.panel, fileId, this.statusOf(server, doc))
          if (main && main !== server) {
            this.options.post.status(file.panel, fileId, this.statusOf(main, doc))
          }
        }
      }
    }
    this.options.post.changed?.()
  }

  private setOutside(server: Server, uri: string, items: DiagnosticItem[]): void {
    if (items.length === 0) {
      server.outside.delete(uri)
    } else if (server.outside.has(uri) || server.outside.size < MAX_OUTSIDE_FILES) {
      server.outside.set(uri, items.slice(0, MAX_DIAGNOSTICS))
    }
  }

  private onDiagnostics(server: Server, params: LspPublishDiagnostics, channel: 'pull' | 'push'): void {
    const uri = normalizeUri(params.uri)
    const doc = this.docs.get(uri)
    if (doc && !doc.servers.includes(server)) {
      return
    }
    const items = params.diagnostics.map((item) => ({
      range: item.range,
      severity: SEVERITIES[(item.severity ?? 1) - 1] ?? 'error',
      message: item.message,
      ...(item.source ? { source: item.source } : {}),
      ...(item.code !== undefined ? { code: String(item.code) } : {}),
      ...(item.tags?.length ? { tags: item.tags } : {})
    }))
    if (!doc) {
      if (server.state !== 'stopped' && channel === 'push') {
        this.setOutside(server, uri, items)
        this.options.post.changed?.()
      }
      return
    }
    doc.diagnostics.set(server, { ...doc.diagnostics.get(server), [channel]: items })
    this.schedulePost(doc)
  }

  // tsserver publishes twice per change and linters once more; one post carries them all.
  private schedulePost(doc: Doc): void {
    if (doc.postTimer) {
      return
    }
    doc.postTimer = setTimeout(() => {
      doc.postTimer = null
      if (this.docs.get(doc.uri) !== doc) {
        return
      }
      const items = this.mergedDiagnostics(doc)
      for (const fileId of doc.files) {
        const file = this.files.get(fileId)
        if (file) {
          this.options.post.diagnostics(file.panel, fileId, items)
        }
      }
      this.options.post.changed?.()
    }, DIAGNOSTICS_DELAY_MS)
  }

  private mergedDiagnostics(doc: Doc): DiagnosticItem[] {
    const all = uniqueDiagnostics([
      ...[...doc.diagnostics.values()].flatMap((entry) => [...(entry.pull ?? []), ...(entry.push ?? [])]),
      ...[...doc.lints.values()].flat()
    ])
    if (all.length <= MAX_DIAGNOSTICS) {
      return all
    }
    return all.sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity)).slice(0, MAX_DIAGNOSTICS)
  }
}

function resolves(capabilities: Capabilities | null): boolean {
  return capabilities?.completionProvider?.resolveProvider === true
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined, what: string): Promise<T> {
  if (!signal) {
    return promise
  }
  if (signal.aborted) {
    return Promise.reject(new Error(`${what}: cancelled`))
  }
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new Error(`${what}: cancelled`))
    signal.addEventListener('abort', abort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

// Resolves when the promise settles or after `ms`, whichever comes first.
async function settle(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([promise, new Promise((resolve) => (timer = setTimeout(resolve, ms)))])
  clearTimeout(timer)
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

// kotlin-lsp both pushes and answers pulls with the same items, so equal items count once.
function uniqueDiagnostics(items: DiagnosticItem[]): DiagnosticItem[] {
  const seen = new Set<string>()
  return items.filter((item) => {
    const { start, end } = item.range
    const key = `${start.line}:${start.character}:${end.line}:${end.character}:${item.severity}:${item.message}`
    return !seen.has(key) && !!seen.add(key)
  })
}

function pathOf(uri: string): string {
  try {
    return fileURLToPath(uri)
  } catch {
    return ''
  }
}

// TextDocumentSyncKind.Full is 1; oxlint asks for the whole text on every change.
function wantsFullText(capabilities: Capabilities | null): boolean {
  const sync = capabilities?.textDocumentSync
  return (typeof sync === 'number' ? sync : sync?.change) === 1
}

function featuresOf(capabilities: Capabilities | null, assists: (Capabilities | null)[] = []): ServerFeatures {
  const completions = [capabilities, ...assists].flatMap((entry) => (entry?.completionProvider ? [entry.completionProvider] : []))
  const signature = capabilities?.signatureHelpProvider
  return {
    completion:
      completions.length > 0
        ? {
            triggers: [...new Set(completions.flatMap((entry) => entry.triggerCharacters ?? []))],
            resolve: completions.some((entry) => entry.resolveProvider === true)
          }
        : null,
    signature: signature
      ? { triggers: signature.triggerCharacters ?? [], retriggers: signature.retriggerCharacters ?? [] }
      : null,
    formatting: !!capabilities?.documentFormattingProvider
  }
}

// One `workspace/configuration` item: the dotted `section` of the server's settings, or all of them without one.
export function configurationSection(settings: Record<string, unknown>, item: unknown): unknown {
  const section = typeof item === 'object' && item !== null && 'section' in item ? item.section : undefined
  if (typeof section !== 'string' || section === '') return settings
  let value: unknown = settings
  for (const key of section.split('.')) {
    if (typeof value !== 'object' || value === null || !(key in value)) return null
    value = (value as Record<string, unknown>)[key]
  }
  return value
}

// The latest piece of work still running, e.g. "indexing 40%".
function describeProgress(progress: Map<string, Progress>): string | null {
  let latest: Progress | null = null
  for (const entry of progress.values()) {
    if (!latest || entry.at >= latest.at) {
      latest = entry
    }
  }
  if (!latest) {
    return null
  }
  const title = latest.title.toLowerCase()
  return latest.percentage !== undefined ? `${title} ${latest.percentage}%` : title
}

type LspProgress = {
  token: string | number
  value?: { kind?: 'begin' | 'report' | 'end'; title?: string; percentage?: number }
}

type LspPublishDiagnostics = {
  uri: string
  diagnostics: {
    range: DiagnosticItem['range']
    severity?: number
    message: string
    source?: string
    code?: string | number
    tags?: number[]
  }[]
}

// Servers may spell the same file URI differently (encoded characters, drive case), so compare
// through the path.
function normalizeUri(uri: string): string {
  try {
    return pathToFileURL(fileURLToPath(uri)).href
  } catch {
    return uri
  }
}

const CLIENT_CAPABILITIES = {
  general: { positionEncodings: ['utf-16'] },
  textDocument: {
    synchronization: { didSave: true, dynamicRegistration: false },
    publishDiagnostics: { relatedInformation: false, versionSupport: false, tagSupport: { valueSet: [1, 2] } },
    hover: { contentFormat: ['markdown', 'plaintext'] },
    definition: { linkSupport: true },
    completion: {
      completionItem: {
        snippetSupport: true,
        documentationFormat: ['markdown', 'plaintext'],
        insertReplaceSupport: false,
        labelDetailsSupport: true,
        resolveSupport: { properties: ['documentation', 'detail', 'additionalTextEdits'] }
      },
      completionList: { itemDefaults: ['editRange', 'insertTextFormat', 'data'] },
      contextSupport: true
    },
    signatureHelp: {
      signatureInformation: {
        documentationFormat: ['markdown', 'plaintext'],
        parameterInformation: { labelOffsetSupport: true },
        activeParameterSupport: true
      },
      contextSupport: true
    },
    formatting: { dynamicRegistration: false },
    diagnostic: { dynamicRegistration: false, relatedDocumentSupport: false }
  },
  window: { workDoneProgress: true },
  workspace: {
    configuration: true,
    workspaceFolders: true,
    didChangeConfiguration: { dynamicRegistration: false },
    diagnostics: { refreshSupport: true }
  }
}
