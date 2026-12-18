import type { ServerState, ServerSummary } from '../protocol.ts'

export type StatusBarItem = {
  text: string
  tone: 'neutral' | 'warning' | 'danger'
  tooltip: string
  visible: boolean
}

// Orca caps an item's text at 64 characters and its tooltip at 256.
const MAX_TEXT = 64
const MAX_TOOLTIP = 256

const SHORT: Record<string, string> = {
  typescript: 'TS',
  eslint: 'ESLint',
  oxlint: 'oxlint',
  pyright: 'Py',
  ruff: 'Ruff',
  'rust-analyzer': 'Rust',
  taplo: 'TOML',
  'kotlin-lsp': 'Kotlin',
  'sourcekit-lsp': 'Swift',
  json: 'JSON',
  css: 'CSS',
  html: 'HTML',
  yaml: 'YAML',
  tailwind: 'Tailwind'
}

// Of two servers of one kind (two roots), the one in the worse state speaks for both.
const WORST: ServerState[] = ['failed', 'missing', 'starting', 'untrusted', 'ready', 'stopped']

function mark(server: ServerSummary): string {
  switch (server.state) {
    case 'ready':
      return server.progress ?? '✓'
    case 'starting':
      return '…'
    case 'untrusted':
      return 'off'
    default:
      return '✗'
  }
}

export function statusBarItem(servers: ServerSummary[], workspace: string | null): StatusBarItem {
  const byKind = new Map<string, ServerSummary>()
  for (const server of servers) {
    const seen = byKind.get(server.id)
    if (!seen || WORST.indexOf(server.state) < WORST.indexOf(seen.state) || (server.progress && !seen.progress)) {
      byKind.set(server.id, server)
    }
  }
  const shown = [...byKind.values()]
  if (shown.length === 0) {
    return { text: '', tone: 'neutral', tooltip: '', visible: false }
  }
  const parts: string[] = []
  for (const [index, server] of shown.entries()) {
    const part = `${SHORT[server.id] ?? server.name} ${mark(server)}`
    const rest = shown.length - index - 1
    const next = [...parts, part].join(' · ')
    if (next.length + (rest > 0 ? 5 : 0) > MAX_TEXT) {
      parts.push(`+${shown.length - index}`)
      break
    }
    parts.push(part)
  }
  const tone = shown.some((server) => server.state === 'failed' || server.state === 'missing') ? 'danger' : 'neutral'
  const lines = [
    `Language servers${workspace ? ` in ${workspace}` : ''}:`,
    ...servers.map((server) => `${server.name}: ${server.progress ?? server.state}${server.detail ? ` (${server.detail})` : ''}`),
    'Click to restart them.'
  ]
  let tooltip = lines.join('\n')
  if (tooltip.length > MAX_TOOLTIP) {
    tooltip = `${tooltip.slice(0, MAX_TOOLTIP - 25)}…\nClick to restart them.`
  }
  return { text: parts.join(' · '), tone, tooltip, visible: true }
}
