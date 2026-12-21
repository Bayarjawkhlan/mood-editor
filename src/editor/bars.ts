import type { SingleFileReason } from '../protocol.ts'

type Action = { label: string; run: () => void; primary?: boolean }

const host = () => document.getElementById('bars') as HTMLElement

export function showBar(id: string, text: string, actions: Action[] = []): HTMLElement {
  let bar = document.getElementById(`bar-${id}`)
  if (!bar) {
    bar = document.createElement('div')
    bar.id = `bar-${id}`
    bar.className = 'bar'
    host().appendChild(bar)
  }
  const message = document.createElement('span')
  message.className = 'bar-text'
  message.textContent = text
  bar.replaceChildren(
    message,
    ...actions.map((action) => {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = action.primary ? 'bar-button bar-primary' : 'bar-button'
      button.textContent = action.label
      button.addEventListener('click', action.run)
      return button
    })
  )
  return bar
}

export function hideBar(id: string): void {
  document.getElementById(`bar-${id}`)?.remove()
}

const REASONS: Record<SingleFileReason, string> = {
  tie: "can't tell which file this is",
  'not-found': "can't find this file in a local workspace",
  'search-limit': 'the workspace is too big to search in time',
  'no-server': 'no language server handles this file type',
  'too-large': 'this file is larger than 2 MB or 50,000 lines',
  'not-local': 'this file is not in a local workspace'
}

type Chooser = {
  search: (query: string) => Promise<{ root: string | null; paths: string[]; truncated: boolean }>
  choose: (path: string) => void
}

export function showSingleFile(reason: SingleFileReason, candidates: string[], chooser: Chooser): void {
  const text = `Language features off: ${REASONS[reason]}.`
  if (reason === 'too-large' || reason === 'no-server') {
    showBar('single-file', text)
    return
  }
  const bar = showBar('single-file', text, [
    { label: 'Choose file…', run: () => openChooser(bar, candidates, chooser), primary: true }
  ])
}

// Tied candidates when locate found several; otherwise a path search in the focused workspace.
function openChooser(bar: HTMLElement, candidates: string[], chooser: Chooser): void {
  bar.querySelector('.chooser')?.remove()
  const panel = document.createElement('div')
  panel.className = 'chooser'
  const list = document.createElement('div')
  list.className = 'chooser-list'
  const render = (paths: string[], root: string | null, note?: string) => {
    list.replaceChildren(
      ...paths.map((path) => {
        const item = document.createElement('button')
        item.type = 'button'
        item.className = 'chooser-item'
        item.textContent = root && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path
        item.title = path
        item.addEventListener('click', () => {
          panel.remove()
          chooser.choose(path)
        })
        return item
      }),
      ...(note ? [Object.assign(document.createElement('div'), { className: 'chooser-note', textContent: note })] : [])
    )
  }
  if (candidates.length > 0) {
    panel.append(list)
    render(candidates, commonFolder(candidates))
  } else {
    const input = document.createElement('input')
    input.className = 'chooser-input'
    input.placeholder = 'Search paths in the focused workspace'
    let serial = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const search = () => {
      const current = ++serial
      chooser
        .search(input.value)
        .then((found) => {
          if (current !== serial) return
          const note = found.paths.length === 0 ? 'No matching file' : found.truncated ? 'Showing the best matches' : undefined
          render(found.paths, found.root, note)
        })
        .catch((error: unknown) => render([], null, `Search failed: ${String(error)}`))
    }
    input.addEventListener('input', () => {
      clearTimeout(timer)
      timer = setTimeout(search, 150)
    })
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        panel.remove()
      } else if (event.key === 'Enter') {
        list.querySelector<HTMLButtonElement>('.chooser-item')?.click()
      }
    })
    panel.append(input, list)
    queueMicrotask(() => input.focus())
    search()
  }
  bar.append(panel)
}

function commonFolder(paths: string[]): string | null {
  if (paths.length < 2) {
    return paths[0] ? paths[0].slice(0, paths[0].lastIndexOf('/')) : null
  }
  const split = paths.map((path) => path.split('/'))
  const shared: string[] = []
  for (let i = 0; split.every((parts) => i < parts.length - 1 && parts[i] === split[0][i]); i++) {
    shared.push(split[0][i])
  }
  return shared.length > 1 ? shared.join('/') : null
}
