import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { TextEdit } from '../diff.ts'
import type { DiagnosticItem, ServerFeatures, ServerState, Severity, TextChange } from '../protocol.ts'
import { LspConnection } from './lsp/connection.ts'
import { type ServerContext, type ServerDef, lintersFor } from './lsp/servers.ts'
import { applyChanges } from './text.ts'

export type StatusPost = { server: string; state: ServerState; detail?: string; features?: ServerFeatures }

export type Post = {
  diagnostics(panel: string, fileId: string, items: DiagnosticItem[]): void
  status(panel: string, fileId: string, status: StatusPost): void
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
  kill: () => void
  docs: Set<string>
  lastUsed: number
  idleSince: number | null
  startedAt: number
  crashes: number
  restartTimer: ReturnType<typeof setTimeout> | null
}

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
  diagnostics: Map<Server, DiagnosticItem[]>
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
}

type Capabilities = {
  completionProvider?: { triggerCharacters?: string[]; resolveProvider?: boolean }
  signatureHelpProvider?: { triggerCharacters?: string[]; retriggerCharacters?: string[] }
  documentFormattingProvider?: unknown
  diagnosticProvider?: unknown
  textDocumentSync?: number | { change?: number }
}

const SEVERITIES: Severity[] = ['error', 'warning', 'info', 'hint']

const BACKOFF_MS = [1000, 5000, 30_000]

// A server that ran this long before crashing counts as healthy again.
const HEALTHY_MS = 60_000

const REQUEST_TIMEOUT_MS = 20_000

const DIAGNOSTICS_DELAY_MS = 100

// Servers that only answer pull requests (vscode-eslint) are asked this long after a change.
const PULL_DELAY_MS = 200

// Posts are capped at 256 KiB; errors come first when a file has more than this.
const MAX_DIAGNOSTICS = 500

export class Registry {
  private readonly servers = new Map<string, Server>()
  private readonly docs = new Map<string, Doc>()
  private readonly files = new Map<string, OpenFile>()
  private readonly pulls = new Map<string, ReturnType<typeof setTimeout>>()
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
    const fileId = `f${this.nextFile++}`
    this.files.set(fileId, { fileId, panel, uri, lastPing: Date.now() })

    let doc = this.docs.get(uri)
    if (!doc) {
      doc = {
        uri,
        path: spec.path,
        languageId: spec.languageId,
        version: 1,
        text: await readFile(spec.path, 'utf8'),
        workspaceRoot: spec.workspaceRoot,
        main: spec.def,
        trusted: spec.trusted,
        trustKey: spec.trustKey,
        servers: [],
        opened: new Set(),
        files: new Set(),
        diagnostics: new Map(),
        postTimer: null
      }
      this.docs.set(uri, doc)
      this.attach(doc)
    }
    doc.files.add(fileId)
    for (const server of doc.servers) {
      server.lastUsed = Date.now()
      this.options.post.status(panel, fileId, this.statusOf(server))
    }
    const items = this.mergedDiagnostics(doc)
    if (items.length > 0) {
      this.options.post.diagnostics(panel, fileId, items)
    }
    return { fileId, root, text: doc.text }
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

  ping(fileIds: string[]): string[] {
    const unknown: string[] = []
    const now = Date.now()
    for (const fileId of fileIds) {
      const file = this.files.get(fileId)
      if (file) {
        file.lastPing = now
      } else {
        unknown.push(fileId)
      }
    }
    return unknown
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

  stopAll(): void {
    for (const server of [...this.servers.values()]) {
      this.stop(server)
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

  // Answers for a file's main server, with the document's URI filled in.
  async request(fileId: string, method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const doc = this.docOf(fileId)
    if (!doc) {
      throw Object.assign(new Error('this file is not open'), { code: 'invalid_params' })
    }
    const server = doc.servers[0]
    await server.ready
    if (server.state !== 'ready' || !server.connection?.running || !doc.opened.has(server)) {
      throw Object.assign(new Error(`${server.def.name} is ${server.state}`), { code: 'unavailable' })
    }
    server.lastUsed = Date.now()
    const withDocument = method.startsWith('textDocument/') ? { ...params, textDocument: { uri: doc.uri } } : params
    return server.connection.request(method, withDocument, { signal, timeoutMs: REQUEST_TIMEOUT_MS })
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

  isOpen(path: string): boolean {
    return this.docs.has(pathToFileURL(path).href)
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
    return [...new Set([...this.docs.values()].map((doc) => doc.trustKey))]
  }

  // A Source tab's save: format through a running server without keeping the file open in it.
  async formatUnopened(
    def: ServerDef,
    root: string,
    path: string,
    languageId: string,
    text: string,
    options: { tabSize: number; insertSpaces: boolean },
    timeoutMs: number
  ): Promise<TextEdit[] | null> {
    const server = this.servers.get(`${def.id}\0${root}`)
    if (!server || server.state !== 'ready' || !server.connection?.running || !server.capabilities?.documentFormattingProvider) {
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
    const docs = [...this.docs.values()].filter((doc) => doc.trustKey === trustKey)
    for (const doc of docs) {
      doc.trusted = trusted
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
    for (const def of [doc.main, ...lintersFor(context)]) {
      const server = this.serverFor(def, context, doc.trustKey)
      server.docs.add(doc.uri)
      server.idleSince = null
      doc.servers.push(server)
      this.sendOpen(server, doc)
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

  private schedulePull(server: Server, doc: Doc): void {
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
              this.onDiagnostics(server, { uri: doc.uri, diagnostics: report.items })
            }
          })
          .catch((error: Error) => this.options.log(`[${server.def.id}] ${error.message}`))
      }, PULL_DELAY_MS)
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
    if (doc.postTimer) {
      clearTimeout(doc.postTimer)
    }
    for (const fileId of doc.files) {
      this.files.delete(fileId)
    }
    for (const server of doc.servers) {
      server.docs.delete(doc.uri)
      if (doc.opened.has(server)) {
        server.connection?.notify('textDocument/didClose', { textDocument: { uri: doc.uri } })
      }
      if (server.docs.size === 0) {
        if (server.def.role === 'linter') {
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
    if (existing && (existing.state === 'starting' || existing.state === 'ready')) {
      return existing
    }
    if (existing && existing.restartTimer) {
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

  // The cap counts main servers; a repo's linters stop with the files they lint. The one used
  // least recently goes first, and its tabs reopen through ping's unknown list.
  private evictFor(key: string): void {
    const live = [...this.servers.values()].filter((server) => server.key !== key && server.def.role === 'main')
    while (live.length >= this.options.maxServers) {
      live.sort((a, b) => a.lastUsed - b.lastUsed)
      const victim = live.shift() as Server
      this.options.log(`server cap reached; stopping ${victim.def.id} at ${victim.context.root}`)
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
      docs: new Set(),
      lastUsed: Date.now(),
      idleSince: null,
      startedAt: Date.now(),
      crashes,
      restartTimer: null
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
      env: { ...process.env, PATH: this.options.path },
      // Its own process group, so stopping it also stops the tsserver it starts.
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe']
    })
    child.stderr.on('data', (chunk: Buffer) => this.options.log(`[${def.id}] ${chunk.toString().trimEnd()}`))
    child.on('error', (error) => {
      this.options.log(`${command.command} failed to start: ${error.message}`)
    })
    child.on('exit', (code, signal) => {
      if (server.state === 'stopped') {
        return
      }
      this.options.log(`${def.id} at ${context.root} exited (${signal ?? code})`)
      this.crashed(server)
    })
    server.kill = () => {
      try {
        process.kill(-(child.pid as number), 'SIGTERM')
      } catch {
        child.kill('SIGTERM')
      }
    }
    const connection = new LspConnection(child, (message) => this.options.log(`[${def.id}] ${message}`))
    server.connection = connection
    connection.onNotification('textDocument/publishDiagnostics', (params) =>
      this.onDiagnostics(server, params as LspPublishDiagnostics)
    )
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
      })
      .then((result) => {
        server.capabilities = result?.capabilities ?? {}
        connection.notify('initialized', {})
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

  private statusOf(server: Server): StatusPost {
    return {
      server: server.def.name,
      state: server.state,
      ...(server.detail ? { detail: server.detail } : {}),
      ...(server.def.role === 'main' && server.state === 'ready' ? { features: featuresOf(server.capabilities) } : {})
    }
  }

  // Ends the process but keeps its documents and tabs; the caller attaches them elsewhere.
  private halt(server: Server): void {
    server.state = 'stopped'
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
      server.kill()
      return
    }
    const kill = setTimeout(server.kill, 2000)
    connection
      .request('shutdown', null, { timeoutMs: 2000 })
      .then(() => connection.notify('exit', null))
      .catch(() => server.kill())
      .finally(() => clearTimeout(kill))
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
      for (const fileId of this.docs.get(uri)?.files ?? []) {
        const file = this.files.get(fileId)
        if (file) {
          this.options.post.status(file.panel, fileId, this.statusOf(server))
        }
      }
    }
  }

  private onDiagnostics(server: Server, params: LspPublishDiagnostics): void {
    const doc = this.docs.get(normalizeUri(params.uri))
    if (!doc || !doc.servers.includes(server)) {
      return
    }
    doc.diagnostics.set(
      server,
      params.diagnostics.map((item) => ({
        range: item.range,
        severity: SEVERITIES[(item.severity ?? 1) - 1] ?? 'error',
        message: item.message,
        ...(item.source ? { source: item.source } : {}),
        ...(item.code !== undefined ? { code: String(item.code) } : {}),
        ...(item.tags?.length ? { tags: item.tags } : {})
      }))
    )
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
    }, DIAGNOSTICS_DELAY_MS)
  }

  private mergedDiagnostics(doc: Doc): DiagnosticItem[] {
    const all = [...doc.diagnostics.values()].flat()
    if (all.length <= MAX_DIAGNOSTICS) {
      return all
    }
    return all.sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity)).slice(0, MAX_DIAGNOSTICS)
  }
}

// TextDocumentSyncKind.Full is 1; oxlint asks for the whole text on every change.
function wantsFullText(capabilities: Capabilities | null): boolean {
  const sync = capabilities?.textDocumentSync
  return (typeof sync === 'number' ? sync : sync?.change) === 1
}

function featuresOf(capabilities: Capabilities | null): ServerFeatures {
  const completion = capabilities?.completionProvider
  const signature = capabilities?.signatureHelpProvider
  return {
    completion: completion
      ? { triggers: completion.triggerCharacters ?? [], resolve: completion.resolveProvider === true }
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
    synchronization: { didSave: false, dynamicRegistration: false },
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
  workspace: {
    configuration: true,
    workspaceFolders: true,
    didChangeConfiguration: { dynamicRegistration: false },
    diagnostics: { refreshSupport: true }
  }
}
