import type { DiagnosticItem, OpenResult, ServerState, TextChange } from '../protocol.ts'
import { contentHash } from '../hash.ts'

// Requests carry at most 64 KiB of JSON; 8k UTF-16 units stay under it even when every
// character escapes to \uXXXX.
const UPLOAD_PART = 8000
const PING_MS = 20_000
const CHANGE_DEBOUNCE_MS = 120

export type BridgeEvents = {
  opened(result: OpenResult): void
  diagnostics(items: DiagnosticItem[]): void
  status(server: string, state: ServerState, detail?: string): void
}

export class Bridge {
  private fileId: string | null = null
  private pending: TextChange[] = []
  private timer: ReturnType<typeof setTimeout> | null = null
  private chain: Promise<unknown> = Promise.resolve()
  private opening: Promise<void> | null = null

  constructor(
    private readonly text: () => string,
    private readonly events: BridgeEvents
  ) {
    orca.plugin.on('diagnostics', ({ fileId, items }) => {
      if (fileId === this.fileId) {
        events.diagnostics(items)
      }
    })
    orca.plugin.on('status', ({ fileId, server, state, detail }) => {
      if (fileId === this.fileId) {
        events.status(server, state, detail)
      }
    })
    setInterval(() => void this.ping(), PING_MS)
  }

  open(): Promise<void> {
    this.opening ??= this.doOpen().finally(() => {
      this.opening = null
    })
    return this.opening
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
        await this.open()
      }
    })
  }

  private async doOpen(): Promise<void> {
    const text = this.text()
    const bytes = new TextEncoder().encode(text)
    const result = await orca.plugin.request(
      'open',
      { hash: contentHash(bytes), bytes: bytes.length, languageHint: 'typescript' },
      { timeoutMs: 20_000 }
    )
    this.pending = []
    this.fileId = result.mode === 'language' ? result.fileId : null
    this.events.opened(result)
    if (this.fileId && this.text() !== text) {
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
        await this.open()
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
      await this.open()
    }
  }

  private serial(task: () => Promise<void>): void {
    this.chain = this.chain.then(task).catch((error: unknown) => {
      console.warn('mood-editor: request failed', error)
    })
  }
}
