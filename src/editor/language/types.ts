// The few Language Server Protocol shapes the editor reads. `character` counts UTF-16 code units, as CodeMirror does.
export type LspPosition = { line: number; character: number }

export type LspRange = { start: LspPosition; end: LspPosition }

export type LspLocation = { uri: string; range: LspRange }

export type LspLocationLink = {
  targetUri: string
  targetRange: LspRange
  targetSelectionRange: LspRange
}

export type LspMarkedString = string | { language: string; value: string }

export type LspHover = {
  contents: { kind: string; value: string } | LspMarkedString | Array<LspMarkedString>
  range?: LspRange
}

export type Severity = 'error' | 'warning' | 'info' | 'hint'

// Offsets into the document as it is now; `code` is shown as "(ts 2551)".
export type EditorDiagnostic = {
  from: number
  to: number
  severity: Severity
  message: string
  code: string | null
  unnecessary: boolean
  deprecated: boolean
}

export type HoverContent = { signature: { code: string; language: string } | null; docs: string }

export type DefinitionTarget = { path: string; uri: string; range: LspRange }

export type LspMarkup = string | { kind: string; value: string }

export type LspTextEdit = { range: LspRange; newText: string }

type LspEditRange = LspRange | { insert: LspRange; replace: LspRange }

export type LspCompletionItem = {
  label: string
  labelDetails?: { detail?: string; description?: string }
  kind?: number
  detail?: string
  documentation?: LspMarkup
  sortText?: string
  filterText?: string
  insertText?: string
  insertTextFormat?: number
  textEdit?: { range: LspRange; newText: string } | { insert: LspRange; replace: LspRange; newText: string }
  textEditText?: string
  additionalTextEdits?: Array<LspTextEdit>
  data?: unknown
}

export type LspCompletionList = {
  isIncomplete: boolean
  items: Array<LspCompletionItem>
  itemDefaults?: { editRange?: LspEditRange; insertTextFormat?: number; data?: unknown }
  // Set by the worker when it cut the list to fit one answer: how many items the server had.
  truncated?: number
}

export type LspCompletionContext = { triggerKind: 1 | 2 | 3; triggerCharacter?: string }

export type LspSignatureHelp = {
  signatures: Array<{
    label: string
    documentation?: LspMarkup
    parameters?: Array<{ label: string | [number, number]; documentation?: LspMarkup }>
    activeParameter?: number | null
  }>
  activeSignature?: number
  activeParameter?: number | null
}

export type SignatureHint = {
  label: string
  active: { from: number; to: number } | null
  docs: string
  index: number
  count: number
}

// A tab stop in a snippet's text; `seq` 0 is where the cursor ends.
export type SnippetStop = { seq: number; from: number; to: number }
