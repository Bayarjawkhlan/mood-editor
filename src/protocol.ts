export type Position = { line: number; character: number }
export type Range = { start: Position; end: Position }

export type TextChange = { range: Range; text: string }

export type Severity = 'error' | 'warning' | 'info' | 'hint'

export type DiagnosticItem = {
  range: Range
  severity: Severity
  message: string
  source?: string
  code?: string
}

export type OpenResult =
  | { mode: 'language'; fileId: string; path: string; root: string; server: string; languageId: string }
  | { mode: 'single-file'; reason: string; candidates: string[] }

export type ServerState = 'starting' | 'ready' | 'stopped' | 'missing' | 'failed'

// Frame requests carry at most 64 KiB of JSON, so whole texts travel as a hash and length,
// and a resync uploads the text in chunks.
declare module 'orca' {
  interface PluginRequests {
    open: { input: { hash: string; bytes: number; languageHint: string }; output: OpenResult }
    change: {
      input: { fileId: string; version: number; changes: TextChange[]; length: number }
      output: { ok: true } | { resync: true } | { reopen: true }
    }
    upload: {
      input: { fileId: string; version: number; part: number; parts: number; text: string }
      output: { ok: true } | { reopen: true }
    }
    close: { input: { fileId: string }; output: { ok: true } }
    ping: { input: { fileIds: string[] }; output: { ok: true; unknown: string[] } }
  }
  interface PluginPanelEvents {
    diagnostics: { fileId: string; items: DiagnosticItem[] }
    status: { fileId: string; server: string; state: ServerState; detail?: string }
  }
}
