import type { ChangeDesc, Text } from '@codemirror/state'
import type { JsonValue } from 'orca'
import type { DiagnosticItem, LspMethod, ServerFeatures } from '../../protocol.ts'
import { definitionTargets, mapDiagnostics, splitHover, toEditorDiagnostics, toPosition } from './protocol.ts'
import type {
  DefinitionTarget,
  EditorDiagnostic,
  HoverContent,
  LspCompletionContext,
  LspCompletionItem,
  LspCompletionList,
  LspHover,
  LspLocation,
  LspLocationLink,
  LspSignatureHelp
} from './types.ts'

// Stands in for mood-code's per-path LSP client: a Mood tab shows one file, and its worker
// holds the server, so every call goes through `request`.
export type LanguageClient = {
  path: string
  root: string
  doc: () => Text
  request: <T>(method: LspMethod, params: { [key: string]: JsonValue }, signal?: AbortSignal) => Promise<T>
  features: () => ServerFeatures | null
}

let client: LanguageClient | null = null

let diagnostics: Array<EditorDiagnostic> = []

const diagnosticListeners = new Set<(path: string) => void>()

export const setClient = (next: LanguageClient | null) => {
  client = next
  setDiagnostics([])
}

export const currentClient = () => client

export const isEnabled = () => client !== null

export const setDiagnostics = (items: ReadonlyArray<DiagnosticItem>) => {
  diagnostics = client ? toEditorDiagnostics(client.doc(), items) : []
  for (const listener of diagnosticListeners) listener(client?.path ?? '')
}

// Diagnostics arrive for the text the server had; edits since then move them along.
export const mapStoredDiagnostics = (changes: ChangeDesc) => {
  diagnostics = mapDiagnostics(diagnostics, changes)
}

export const diagnosticsFor = (path: string): ReadonlyArray<EditorDiagnostic> =>
  client && path === client.path ? diagnostics : []

export const onDiagnostics = (listener: (path: string) => void) => {
  diagnosticListeners.add(listener)
  return () => {
    diagnosticListeners.delete(listener)
  }
}

export const serverRootOf = (path: string) => (client && path === client.path ? client.root : null)

const clientFor = (path: string) => (client && client.path === path ? client : null)

const isCancelled = (error: unknown) =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === 'cancelled'

const cancellable = <Result>(active: LanguageClient, method: LspMethod, params: { [key: string]: JsonValue }) => {
  const controller = new AbortController()
  const promise = active.request<Result>(method, params, controller.signal).catch((error: unknown) => {
    if (controller.signal.aborted || isCancelled(error)) return null
    throw error
  })
  return { promise, cancel: () => controller.abort() }
}

// Null when no running server of the file completes, so the editor falls back to words and keywords.
export const completionTriggersFor = (path: string) => {
  const provider = clientFor(path)?.features()?.completion
  return provider ? provider.triggers : null
}

export const signatureTriggersFor = (path: string) => {
  const provider = clientFor(path)?.features()?.signature
  return provider ? { triggers: provider.triggers, retriggers: provider.retriggers } : null
}

export const requestCompletions = (path: string, pos: number, context: LspCompletionContext) => {
  const active = clientFor(path)
  if (!active?.features()?.completion) return null
  const params = { position: toPosition(active.doc(), pos), context }
  return cancellable<LspCompletionList | Array<LspCompletionItem> | null>(active, 'textDocument/completion', params)
}

export const canResolveCompletion = (path: string) => clientFor(path)?.features()?.completion?.resolve === true

export const resolveCompletion = (path: string, item: LspCompletionItem) => {
  const active = clientFor(path)
  return active ? cancellable<LspCompletionItem | null>(active, 'completionItem/resolve', item as never) : null
}

export const signatureHelpAt = (path: string, pos: number, context: object) => {
  const active = clientFor(path)
  if (!active?.features()?.signature) return null
  const params = { position: toPosition(active.doc(), pos), context: context as JsonValue }
  return cancellable<LspSignatureHelp | null>(active, 'textDocument/signatureHelp', params)
}

// `pos` is an offset in the document as the editor has it now.
export const hoverAt = async (path: string, pos: number): Promise<HoverContent | null> => {
  const active = clientFor(path)
  if (!active?.features()) return null
  const result = await active.request<LspHover | null>('textDocument/hover', { position: toPosition(active.doc(), pos) })
  return result ? splitHover(result) : null
}

export const definitionsAt = async (path: string, pos: number): Promise<Array<DefinitionTarget>> => {
  const active = clientFor(path)
  if (!active?.features()) return []
  const result = await active.request<LspLocation | Array<LspLocation | LspLocationLink> | null>(
    'textDocument/definition',
    { position: toPosition(active.doc(), pos) }
  )
  return definitionTargets(result)
}
