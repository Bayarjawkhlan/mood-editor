import type { JsonValue } from 'orca'
import type { TextEdit } from '../diff.ts'
import type {
  DiagnosticItem,
  FormatOptions,
  LspMethod,
  NavigateResult,
  OpenResult,
  Range,
  ServerFeatures,
  ServerState,
  TextChange,
  TrustState
} from '../protocol.ts'
import { contentHash } from '../hash.ts'

// Requests carry at most 64 KiB of JSON; 8k UTF-16 units stay under it even when every
// character escapes to \uXXXX.
const UPLOAD_PART = 8000
const PING_MS = 20_000
const CHANGE_DEBOUNCE_MS = 120
const REQUEST_TIMEOUT_MS = 20_000

// Minified bundles and lockfiles would stall the language server and the editor alike.
export const MAX_FILE_BYTES = 2 * 1024 * 1024
export const MAX_FILE_LINES = 50_000

export type BridgeEvents = {
  opened(result: OpenResult): void
  diagnostics(items: DiagnosticItem[]): void
  status(server: string, state: ServerState, detail?: string, features?: ServerFeatures, progress?: string): void
  reveal(range: Range): void
  trusted(trust: TrustState): void
}

export class Bridge {
  private fileId: string | null = null
  private trustKey: string | null = null
  // The file this tab shows once known: a reopen goes straight to it, even with unsaved edits.
  private path: string | null = null
  private pending: TextChange[] = []
  private timer: ReturnType<typeof setTimeout> | null = null
  private chain: Promise<unknown> = Promise.resolve()
  private opening: Promise<void> | null = null
  // The worker posts status and diagnostics for a new file before `open` answers with its id.
  private early: { fileId: string; run: () => void }[] = []

  constructor(
    private readonly text: () => string,
    private readonly events: BridgeEvents
  ) {
    orca.plugin.on('diagnostics', ({ fileId, items }) => {
      this.deliver(fileId, () => events.diagnostics(items))
    })
    orca.plugin.on('status', ({ fileId, server, state, detail, features, progress }) => {
      this.deliver(fileId, () => events.status(server, state, detail, features, progress))
    })
    orca.plugin.on('reveal', ({ fileId, range }) => {
      this.deliver(fileId, () => events.reveal(range))
    })
    orca.plugin.on('trusted', ({ trustKey, trust }) => {
      if (trustKey === this.trustKey) {
        events.trusted(trust)
      }
    })
    setInterval(() => void this.ping(), PING_MS)
  }

  connect(): Promise<void> {
    this.opening ??= this.doOpen().finally(() => {
      this.opening = null
      this.early = []
    })
    return this.opening
  }

  // Picked from Choose file…: the tab sticks to it from now on.
  choose(path: string): Promise<void> {
    this.path = path
    this.fileId = null
    return this.connect()
  }

  // Changes from one transaction must arrive sorted from the end of the document backwards,
  // so each range still points into the text the previous change left.
  queue(changes: TextChange[]): void {
    if (!this.fileId || changes.length === 0) {
      return
    }
    this.pending.push(...changes)
    if (this.timer) {
      clearTimeout(this.timer)
    }
    this.timer = setTimeout(() => this.flush(), CHANGE_DEBOUNCE_MS)
  }

  // A request about a position needs the worker to have every edit before it, so pending
  // changes go out first; requests themselves don't wait on each other.
  async request<T>(method: LspMethod, params: { [key: string]: JsonValue }, signal?: AbortSignal): Promise<T> {
    await this.settled()
    const fileId = this.fileId
    if (!fileId) {
      throw new Error('language features are off')
    }
    const result = await orca.plugin.request(
      'lsp',
      { fileId, method, params },
      { timeoutMs: REQUEST_TIMEOUT_MS, ...(signal ? { signal } : {}) }
    )
    return result as T
  }

  async navigate(uri: string, range: Range): Promise<NavigateResult | null> {
    const fileId = this.fileId
    return fileId ? orca.plugin.request('navigate', { fileId, uri, range }) : null
  }

  async format(options: FormatOptions, timeoutMs: number): Promise<TextEdit[]> {
    await this.settled()
    const fileId = this.fileId
    if (!fileId) {
      return []
    }
    const result = await orca.plugin.request('format', { fileId, options }, { timeoutMs })
    if ('skipped' in result) {
      console.info(`mood-editor: not formatted: ${result.skipped}`)
    }
    return result.edits
  }

  async answerTrust(allow: boolean): Promise<void> {
    const fileId = this.fileId
    if (fileId) {
      await orca.plugin.request('trust', { fileId, allow })
    }
  }

  search(query: string) {
    return orca.plugin.request('search', { query })
  }

  private deliver(fileId: string, run: () => void): void {
    if (fileId === this.fileId) {
      run()
    } else if (this.opening && this.early.length < 200) {
      this.early.push({ fileId, run })
    }
  }

  private settled(): Promise<unknown> {
    if (this.timer) {
      clearTimeout(this.timer)
      this.flush()
    }
    return this.chain
  }

  private flush(): void {
    this.timer = null
    const changes = this.pending
    this.pending = []
    const fileId = this.fileId
    if (!fileId || changes.length === 0) {
      return
    }
    const length = this.text().length
    this.serial(async () => {
      const result = await orca.plugin.request('change', { fileId, version: 0, changes, length })
      if ('resync' in result) {
        await this.upload(fileId)
      } else if ('reopen' in result) {
        this.fileId = null
        await this.connect()
      }
    })
  }

  private async doOpen(): Promise<void> {
    const text = this.text()
    const bytes = new TextEncoder().encode(text)
    if (bytes.length > MAX_FILE_BYTES || countLines(text) > MAX_FILE_LINES) {
      this.events.opened({ mode: 'single-file', reason: 'too-large', candidates: [] })
      return
    }
    const result = await orca.plugin.request(
      'open',
      { hash: contentHash(bytes), bytes: bytes.length, ...(this.path ? { path: this.path } : {}) },
      { timeoutMs: 20_000 }
    )
    this.pending = []
    this.fileId = result.mode === 'language' ? result.fileId : null
    if (result.mode === 'language') {
      this.path = result.path
      this.trustKey = result.trustKey
    }
    this.events.opened(result)
    const early = this.early
    this.early = []
    for (const event of early) {
      if (event.fileId === this.fileId) {
        event.run()
      }
    }
    if (this.fileId && (!('synced' in result) || !result.synced || this.text() !== text)) {
      await this.upload(this.fileId)
    }
  }

  private async upload(fileId: string): Promise<void> {
    const text = this.text()
    const parts = Math.max(1, Math.ceil(text.length / UPLOAD_PART))
    for (let part = 0; part < parts; part++) {
      const slice = text.slice(part * UPLOAD_PART, (part + 1) * UPLOAD_PART)
      const result = await orca.plugin.request('upload', { fileId, version: 0, part, parts, text: slice })
      if ('reopen' in result) {
        this.fileId = null
        await this.connect()
        return
      }
    }
  }

  private async ping(): Promise<void> {
    if (!this.fileId) {
      return
    }
    const result = await orca.plugin.request('ping', { fileIds: [this.fileId] }).catch(() => null)
    if (result && result.unknown.length > 0) {
      this.fileId = null
      await this.connect()
    }
  }

  private serial(task: () => Promise<void>): void {
    this.chain = this.chain.then(task).catch((error: unknown) => {
      console.warn('mood-editor: request failed', error)
    })
  }
}

function countLines(text: string): number {
  let lines = 1
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) {
    lines++
  }
  return lines
}
