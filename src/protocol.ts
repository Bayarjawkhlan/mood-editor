import type { TextEdit } from './diff.ts'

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
  // LSP diagnostic tags: 1 unnecessary, 2 deprecated.
  tags?: number[]
}

export type TrustState = 'allow' | 'deny' | 'ask'

export type OpenResult =
  | {
      mode: 'language'
      fileId: string
      path: string
      root: string
      server: string
      languageId: string
      readOnly: boolean
      trust: TrustState
      trustKey: string
      // False when the worker read different text than the tab holds, so the tab uploads its own.
      synced: boolean
      reveal?: Range
      // Something the person must do for full features, such as giving an Xcode project a buildServer.json.
      notice?: string
    }
  | { mode: 'single-file'; reason: SingleFileReason; candidates: string[]; languageId?: string }

export type SingleFileReason = 'tie' | 'not-found' | 'search-limit' | 'no-server' | 'too-large' | 'not-local'

// `untrusted`: the server runs the repo's own code (Gradle scripts, SwiftPM manifests), so it waits for trust.
export type ServerState = 'starting' | 'ready' | 'stopped' | 'missing' | 'failed' | 'untrusted'

export type ServerFeatures = {
  completion: { triggers: string[]; resolve: boolean } | null
  signature: { triggers: string[]; retriggers: string[] } | null
  formatting: boolean
}

export type NavigateResult =
  | { opened: 'tab' }
  // Outside every workspace Orca can't open a tab, so the tab shows a read-only slice instead.
  | { opened: 'peek'; path: string; text: string; firstLine: number; range: Range; truncated: boolean }

export type FormatOptions = { tabSize: number; insertSpaces: boolean }

export type LspMethod =
  | 'textDocument/hover'
  | 'textDocument/definition'
  | 'textDocument/completion'
  | 'textDocument/signatureHelp'
  | 'completionItem/resolve'
  | 'textDocument/references'

// textDocument/references as the worker answers it: each place with its line read from disk.
// `preview` is part of that line, starting at character `previewStart`.
export type ReferenceItem = { uri: string; path: string; range: Range; preview: string; previewStart: number }
export type ReferencesResult = { items: ReferenceItem[]; total: number; truncated: boolean }

export type ProblemCounts = { error: number; warning: number; info: number }

export type ProblemFile = {
  path: string
  // Relative to its workspace, or the whole path outside every workspace.
  label: string
  // False for files a server reported without a Mood tab, such as rust-analyzer's cargo check.
  open: boolean
  counts: ProblemCounts
  items: DiagnosticItem[]
}

export type ServerSummary = { id: string; name: string; root: string; state: ServerState; detail?: string; progress?: string }

export type ProblemsScope = 'workspace' | 'all'

export type ProblemsResult = {
  scope: ProblemsScope
  workspace: { name: string; path: string } | null
  files: ProblemFile[]
  counts: ProblemCounts
  truncated: boolean
  servers: ServerSummary[]
}

// Frame requests carry at most 64 KiB of JSON, so whole texts travel as a hash and length,
// and a resync uploads the text in chunks.
declare module 'orca' {
  interface PluginRequests {
    open: {
      input: { hash: string; bytes: number; path?: string }
      output: OpenResult
    }
    change: {
      input: { fileId: string; version: number; changes: TextChange[]; length: number }
      output: { ok: true } | { resync: true } | { reopen: true }
    }
    upload: {
      input: { fileId: string; version: number; part: number; parts: number; text: string }
      output: { ok: true } | { reopen: true }
    }
    // Whether the worker holds the same text as the tab, which then uploads it only if not.
    sync: {
      input: { fileId: string; hash: string; length: number }
      output: { ok: true } | { resync: true } | { reopen: true }
    }
    close: { input: { fileId: string }; output: { ok: true } }
    // `stopped`: the server cap stopped these tabs' server; they restart when the person types or clicks.
    ping: { input: { fileIds: string[] }; output: { ok: true; unknown: string[]; stopped?: string[] } }
    lsp: {
      input: { fileId: string; method: LspMethod; params: { [key: string]: JsonValue } }
      output: JsonValue
    }
    navigate: { input: { fileId: string; uri: string; range: Range }; output: NavigateResult }
    search: { input: { query: string }; output: { root: string | null; paths: string[]; truncated: boolean } }
    trust: { input: { fileId: string; allow: boolean }; output: { ok: true } }
    format: {
      input: { fileId: string; options: FormatOptions }
      output: { edits: TextEdit[]; by: string } | { edits: []; skipped: string }
    }
    problems: { input: { scope: ProblemsScope }; output: ProblemsResult }
    'problems.open': { input: { path: string; range: Range }; output: { opened: 'tab' } }
    restart: { input: Record<string, never>; output: { ok: true } }
  }
  interface PluginPanelEvents {
    diagnostics: { fileId: string; items: DiagnosticItem[] }
    status: {
      fileId: string
      server: string
      state: ServerState
      detail?: string
      features?: ServerFeatures
      // Work a ready server still does, such as rust-analyzer's "indexing 40%".
      progress?: string
    }
    reveal: { fileId: string; range: Range }
    trusted: { trustKey: string; trust: TrustState }
    // Diagnostics or server states changed; the Problems panel asks again.
    'problems.changed': { revision: number }
  }
}
