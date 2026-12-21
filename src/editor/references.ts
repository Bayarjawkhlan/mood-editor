import type { ReferenceItem, ReferencesResult } from '../protocol.ts'

type Options = {
  name: string
  root: string
  open: (item: ReferenceItem) => void
  onClose: () => void
}

let open: HTMLElement | null = null

export function closeReferences(): void {
  open?.remove()
  open = null
}

const relativeTo = (root: string, path: string) => (path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path)

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  node.className = className
  if (text !== undefined) {
    node.textContent = text
  }
  return node
}

function previewOf(item: ReferenceItem): HTMLElement {
  const line = element('span', 'references-preview')
  const start = Math.max(0, Math.min(item.range.start.character - item.previewStart, item.preview.length))
  const end =
    item.range.end.line === item.range.start.line
      ? Math.max(start, Math.min(item.range.end.character - item.previewStart, item.preview.length))
      : item.preview.length
  line.append(
    item.preview.slice(0, start),
    element('mark', 'references-match', item.preview.slice(start, end)),
    item.preview.slice(end)
  )
  return line
}

export function showReferences(result: ReferencesResult, options: Options): void {
  closeReferences()
  const dom = element('div', '')
  dom.id = 'references'
  const done = () => {
    closeReferences()
    options.onClose()
  }

  const header = element('div', 'references-header')
  const count = result.total === 1 ? '1 reference' : `${result.total} references`
  const shown = result.truncated ? ` (first ${result.items.length} shown)` : ''
  header.append(element('span', 'references-title', `${count} to ${options.name}${shown}`))
  const close = element('button', 'bar-button', 'Close')
  close.type = 'button'
  close.addEventListener('click', done)
  header.append(close)

  const list = element('div', 'references-list')
  list.setAttribute('role', 'list')
  const buttons: HTMLButtonElement[] = []
  let path: string | null = null
  for (const item of result.items) {
    if (item.path !== path) {
      path = item.path
      const inFile = result.items.filter((other) => other.path === item.path).length
      const file = element('div', 'references-file')
      file.title = item.path
      file.append(element('span', 'references-file-name', relativeTo(options.root, item.path)), element('span', 'references-count', String(inFile)))
      list.append(file)
    }
    const row = element('button', 'references-item')
    row.type = 'button'
    row.setAttribute('role', 'listitem')
    row.append(element('span', 'references-line', String(item.range.start.line + 1)), previewOf(item))
    row.addEventListener('click', () => {
      for (const other of buttons) {
        other.removeAttribute('aria-current')
      }
      row.setAttribute('aria-current', 'true')
      options.open(item)
    })
    buttons.push(row)
    list.append(row)
  }
  if (result.items.length === 0) {
    list.append(element('div', 'references-empty', `No references to ${options.name}`))
  }
  dom.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      done()
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') {
      return
    }
    event.preventDefault()
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement)
    const next = buttons[Math.min(Math.max(at + (event.key === 'ArrowDown' ? 1 : -1), 0), buttons.length - 1)]
    next?.focus()
  })
  dom.append(header, list)
  document.getElementById('editor')?.append(dom)
  open = dom
  ;(buttons[0] ?? close).focus()
}
