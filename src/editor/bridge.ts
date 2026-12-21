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
import { fitsOneRequest, uploadSlices } from './text-sync.ts'

const PING_MS = 20_000
const CHANGE_DEBOUNCE_MS = 120
// Another tab of the same file usually sends these edits itself; the check waits for it.
const OUTSIDE_DEBOUNCE_MS = 400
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
  // The server cap stopped this tab's server; typing or `restart()` starts it again.
  parked(): void
}

export class Bridge {
  private fileId: string | null = null
  private trustKey: string | null = null
  // The file this tab shows once known: a reopen goes straight to it, even with unsaved edits.
  private path: string | null = null
  private pending: TextChange[] = []
  // The text's length right after the last pending change, before any later edit from outside.
  private pendingLength = 0
  // The worker may not hold this tab's text (an edit from outside the tab, a batch too large to
  // send): the next send checks its hash and uploads the text only when it differs.
  private dirty = false
  private parked = false
  private timer: ReturnType<typeof setTimeout> | null = null
  private chain: Promise<unknown> = Promise.resolve()
  private opening: Promise<void> | null = null
  // The worker posts status and diagnostics for a new file before `open` answers with its id.
  private early: { fileId: string; run: () => void }[] = []
  private readonly pinger: ReturnType<typeof setInterval>

  constructor(
    private readonly text: () => string,
    private readonly events: BridgeEvents,
    pingMs = PING_MS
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
    this.pinger = setInterval(() => void this.ping(), pingMs)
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

  // A click on a stopped server: open the file again, which starts it.
  restart(): Promise<void> {
    this.parked = false
    this.fileId = null
    return this.connect()
  }

  // Changes from one transaction must arrive sorted from the end of the document backwards,
  // so each range still points into the text the previous change left; `length` is the text's
  // length after them. `outside` marks an edit that reached this tab from elsewhere (another tab
  // of the file, the file on disk).
  queue(changes: TextChange[], length: number, outside = false): void {
    if (this.parked && !outside) {
      void this.restart().catch((error: unknown) => console.warn('mood-editor: reopen failed', error))
      return
    }
    if (!this.fileId || changes.length === 0) {
      return
    }
    if (outside) {
      // Deltas from here would apply twice when the other tab sends them too.
      if (!this.dirty && this.pending.length > 0) {
        this.flush()
      }
      this.dirty = true
      this.schedule(OUTSIDE_DEBOUNCE_MS)
      return
    }
    if (!this.dirty) {
      this.pending.push(...changes)
      this.pendingLength = length
    }
    this.schedule(CHANGE_DEBOUNCE_MS)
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

  // The page is going away: the worker can stop holding the file for this tab. Best effort,
  // since Orca may close a page without notice; the worker also drops tabs that stop pinging.
  dispose(): void {
    clearInterval(this.pinger)
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    const fileId = this.fileId
    this.fileId = null
    if (fileId) {
      void orca.plugin.request('close', { fileId }).catch(() => {})
    }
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

  private schedule(ms: number): void {
    if (this.timer) {
      clearTimeout(this.timer)
    }
    this.timer = setTimeout(() => this.flush(), ms)
  }

  private flush(): void {
    this.timer = null
    const fileId = this.fileId
    if (!fileId) {
      return
    }
    if (this.dirty) {
      this.serial(() => this.sync(fileId))
      return
    }
    const changes = this.pending
    this.pending = []
    if (changes.length === 0) {
      return
    }
    if (!fitsOneRequest(changes)) {
      this.dirty = true
      this.serial(() => this.sync(fileId))
      return
    }
    const length = this.pendingLength
    this.serial(async () => {
      const result = await orca.plugin.request('change', { fileId, version: 0, changes, length })
      if ('resync' in result) {
        await this.upload(fileId)
      } else if ('reopen' in result) {
        await this.reopen()
      }
    })
  }

  private async sync(fileId: string): Promise<void> {
    if (!this.dirty || this.fileId !== fileId) {
      return
    }
    const text = this.snapshot()
    const result = await orca.plugin.request('sync', {
      fileId,
      hash: contentHash(new TextEncoder().encode(text)),
      length: text.length
    })
    if ('resync' in result) {
      await this.send(fileId, text)
    } else if ('reopen' in result) {
      await this.reopen()
    }
  }

  private async upload(fileId: string): Promise<void> {
    await this.send(fileId, this.snapshot())
  }

  // The text as it is now holds every edit made so far, so queued ones must not go out again.
  private snapshot(): string {
    this.pending = []
    this.dirty = false
    return this.text()
  }

  private async send(fileId: string, text: string): Promise<void> {
    const slices = uploadSlices(text)
    for (let part = 0; part < slices.length; part++) {
      const result = await orca.plugin.request('upload', { fileId, version: 0, part, parts: slices.length, text: slices[part] })
      if ('reopen' in result) {
        await this.reopen()
        return
      }
    }
  }

  private async reopen(): Promise<void> {
    this.fileId = null
    await this.connect()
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
    this.dirty = false
    this.parked = false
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
    // Queued, not awaited: a reopen from inside a queued send must not wait on itself.
    if (this.fileId && (!('synced' in result) || !result.synced || this.text() !== text)) {
      this.dirty = true
      if (this.timer) {
        clearTimeout(this.timer)
      }
      this.flush()
    }
  }

  private async ping(): Promise<void> {
    const fileId = this.fileId
    if (!fileId) {
      return
    }
    const result = await orca.plugin.request('ping', { fileIds: [fileId] }).catch(() => null)
    if (!result || this.fileId !== fileId) {
      return
    }
    if (result.stopped?.includes(fileId)) {
      this.fileId = null
      this.parked = true
      this.pending = []
      this.dirty = false
      this.events.parked()
    } else if (result.unknown.length > 0) {
      await this.reopen()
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
