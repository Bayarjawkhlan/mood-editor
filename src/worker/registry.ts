import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { pathToFileURL, fileURLToPath } from 'node:url'
import type { DiagnosticItem, Severity, ServerState, TextChange } from '../protocol.ts'
import { findExecutable } from './env.ts'
import { LspConnection } from './lsp/connection.ts'
import type { ServerDef } from './lsp/servers.ts'
import { applyChanges } from './text.ts'

export type Post = {
  diagnostics(panel: string, fileId: string, items: DiagnosticItem[]): void
  status(panel: string, fileId: string, server: string, state: ServerState, detail?: string): void
}

type Server = {
  key: string
  def: ServerDef
  root: string
  connection: LspConnection | null
  ready: Promise<void>
  state: ServerState
  kill: () => void
  docs: Set<string>
  lastUsed: number
  idleSince: number | null
}

type Doc = {
  uri: string
  path: string
  languageId: string
  version: number
  text: string
  server: Server
  files: Set<string>
  diagnostics: DiagnosticItem[]
}

type OpenFile = { fileId: string; panel: string; uri: string; lastPing: number }

export type RegistryOptions = {
  path: string
  post: Post
  log: (message: string) => void
  maxServers: number
  fileTimeoutMs: number
  serverIdleMs: number
}

const SEVERITIES: Severity[] = ['error', 'warning', 'info', 'hint']

export class Registry {
  private readonly servers = new Map<string, Server>()
  private readonly docs = new Map<string, Doc>()
  private readonly files = new Map<string, OpenFile>()
  private nextFile = 1

  constructor(private readonly options: RegistryOptions) {}

  async open(
    panel: string,
    def: ServerDef,
    workspaceRoot: string,
    path: string,
    languageId: string
  ): Promise<{ fileId: string; root: string }> {
    const root = def.root(workspaceRoot, path)
    const server = this.serverFor(def, root, workspaceRoot, path)
    const uri = pathToFileURL(path).href
    const fileId = `f${this.nextFile++}`
    this.files.set(fileId, { fileId, panel, uri, lastPing: Date.now() })

    let doc = this.docs.get(uri)
    if (!doc) {
      doc = {
        uri,
        path,
        languageId,
        version: 1,
        text: await readFile(path, 'utf8'),
        server,
        files: new Set(),
        diagnostics: []
      }
      this.docs.set(uri, doc)
      server.docs.add(uri)
      server.idleSince = null
      const opened = doc
      void server.ready.then(() =>
        server.connection?.notify('textDocument/didOpen', {
          textDocument: { uri, languageId, version: opened.version, text: opened.text }
        })
      )
    }
    doc.files.add(fileId)
    server.lastUsed = Date.now()
    this.options.post.status(panel, fileId, def.name, server.state, this.detail(server))
    if (doc.diagnostics.length > 0) {
      this.options.post.diagnostics(panel, fileId, doc.diagnostics)
    }
    return { fileId, root }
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
    if (doc.files.size > 0) {
      return
    }
    this.docs.delete(doc.uri)
    doc.server.docs.delete(doc.uri)
    doc.server.connection?.notify('textDocument/didClose', { textDocument: { uri: doc.uri } })
    if (doc.server.docs.size === 0) {
      doc.server.idleSince = Date.now()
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

  private docOf(fileId: string): Doc | undefined {
    const file = this.files.get(fileId)
    if (file) {
      file.lastPing = Date.now()
    }
    return file ? this.docs.get(file.uri) : undefined
  }

  private commit(doc: Doc, text: string, changes: (TextChange | { text: string })[]): void {
    doc.text = text
    doc.version++
    doc.server.lastUsed = Date.now()
    const version = doc.version
    void doc.server.ready.then(() =>
      doc.server.connection?.notify('textDocument/didChange', {
        textDocument: { uri: doc.uri, version },
        contentChanges: changes
      })
    )
  }

  private serverFor(def: ServerDef, root: string, workspaceRoot: string, file: string): Server {
    const key = `${def.id}\0${root}`
    const existing = this.servers.get(key)
    if (existing && existing.state !== 'failed' && existing.state !== 'stopped') {
      return existing
    }
    this.evictFor(key)
    const server = this.start(def, root, workspaceRoot, file, key)
    this.servers.set(key, server)
    return server
  }

  // The cap counts live servers; the one used least recently goes first, and its tabs reopen
  // through ping's unknown list when they are next looked at.
  private evictFor(key: string): void {
    const live = [...this.servers.values()].filter((server) => server.key !== key)
    while (live.length >= this.options.maxServers) {
      live.sort((a, b) => a.lastUsed - b.lastUsed)
      const victim = live.shift() as Server
      this.options.log(`server cap reached; stopping ${victim.def.id} at ${victim.root}`)
      this.stop(victim)
    }
  }

  private start(def: ServerDef, root: string, workspaceRoot: string, file: string, key: string): Server {
    const command = findExecutable(def.command, this.options.path)
    const server: Server = {
      key,
      def,
      root,
      connection: null,
      ready: Promise.resolve(),
      state: 'starting',
      kill: () => {},
      docs: new Set(),
      lastUsed: Date.now(),
      idleSince: null
    }
    if (!command) {
      server.state = 'missing'
      this.options.log(`${def.command} not found on PATH; install with: ${def.install}`)
      return server
    }
    const child = spawn(command, def.args, {
      cwd: root,
      env: { ...process.env, PATH: this.options.path },
      // Its own process group, so stopping it also stops the tsserver it starts.
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe']
    })
    child.stderr.on('data', (chunk: Buffer) => this.options.log(`[${def.id}] ${chunk.toString().trimEnd()}`))
    child.on('error', (error) => {
      server.state = 'failed'
      this.options.log(`${def.command} failed to start: ${error.message}`)
    })
    child.on('exit', (code, signal) => {
      if (server.state !== 'stopped') {
        server.state = 'failed'
        this.options.log(`${def.id} at ${root} exited (${signal ?? code})`)
        this.broadcast(server)
      }
      this.servers.delete(key)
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
      this.onDiagnostics(params as LspPublishDiagnostics)
    )
    connection.onNotification('window/logMessage', (params) => {
      const { type, message } = params as { type: number; message: string }
      if (type <= 2) {
        this.options.log(`[${def.id}] ${message}`)
      }
    })
    connection.onRequest('workspace/configuration', (params) =>
      ((params as { items?: unknown[] }).items ?? []).map(() => null)
    )
    server.ready = connection
      .request('initialize', {
        processId: process.pid,
        clientInfo: { name: 'mood-editor' },
        rootUri: pathToFileURL(root).href,
        workspaceFolders: [{ uri: pathToFileURL(root).href, name: root }],
        capabilities: CLIENT_CAPABILITIES,
        initializationOptions: def.initializationOptions(workspaceRoot, file, this.options.path)
      })
      .then(() => {
        connection.notify('initialized', {})
        server.state = 'ready'
        this.broadcast(server)
      })
      .catch((error: Error) => {
        server.state = 'failed'
        this.options.log(`${def.id} initialize failed: ${error.message}`)
        this.broadcast(server)
      })
    return server
  }

  private detail(server: Server): string | undefined {
    return server.state === 'missing' ? `Install it with: ${server.def.install}` : undefined
  }

  private stop(server: Server): void {
    server.state = 'stopped'
    this.broadcast(server)
    this.servers.delete(server.key)
    for (const uri of server.docs) {
      const doc = this.docs.get(uri)
      for (const fileId of doc?.files ?? []) {
        this.files.delete(fileId)
      }
      this.docs.delete(uri)
    }
    server.docs.clear()
    const connection = server.connection
    if (!connection) {
      return
    }
    const kill = setTimeout(server.kill, 2000)
    connection
      .request('shutdown', null)
      .then(() => connection.notify('exit', null))
      .catch(() => server.kill())
      .finally(() => clearTimeout(kill))
  }

  private broadcast(server: Server): void {
    for (const uri of server.docs) {
      for (const fileId of this.docs.get(uri)?.files ?? []) {
        const file = this.files.get(fileId)
        if (file) {
          this.options.post.status(file.panel, fileId, server.def.name, server.state, this.detail(server))
        }
      }
    }
  }

  private onDiagnostics(params: LspPublishDiagnostics): void {
    const doc = this.docs.get(normalizeUri(params.uri))
    if (!doc) {
      return
    }
    doc.diagnostics = params.diagnostics.map((item) => ({
      range: item.range,
      severity: SEVERITIES[(item.severity ?? 1) - 1] ?? 'error',
      message: item.message,
      ...(item.source ? { source: item.source } : {}),
      ...(item.code !== undefined ? { code: String(item.code) } : {})
    }))
    for (const fileId of doc.files) {
      const file = this.files.get(fileId)
      if (file) {
        this.options.post.diagnostics(file.panel, fileId, doc.diagnostics)
      }
    }
  }
}

type LspPublishDiagnostics = {
  uri: string
  diagnostics: {
    range: DiagnosticItem['range']
    severity?: number
    message: string
    source?: string
    code?: string | number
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
    publishDiagnostics: { relatedInformation: false, versionSupport: false },
    hover: { contentFormat: ['markdown', 'plaintext'] }
  },
  workspace: { configuration: true, workspaceFolders: true }
}
