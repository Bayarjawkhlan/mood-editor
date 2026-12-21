import { FileCodeIcon } from 'lucide-react'
import { useEffect, useRef } from 'react'
import type { KeyboardEvent } from 'react'

type DefinitionPickerProps = {
  items: ReadonlyArray<{ label: string; line: number }>
  onPick: (index: number) => void
  onClose: () => void
}

export const DefinitionPicker = ({ items, onPick, onClose }: DefinitionPickerProps) => {
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    // The tooltip is mounted into the editor only after this first render.
    const frame = requestAnimationFrame(() => listRef.current?.querySelector('button')?.focus())
    return () => cancelAnimationFrame(frame)
  }, [])

  const handleKeyDown = (event: KeyboardEvent) => {
    const buttons = [...(listRef.current?.querySelectorAll('button') ?? [])]
    const index = buttons.findIndex((button) => button === document.activeElement)
    if (event.key === 'Escape') {
      event.preventDefault()
      onClose()
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const count = buttons.length
      const next =
        index === -1 ? (event.key === 'ArrowDown' ? 0 : count - 1) : index + (event.key === 'ArrowDown' ? 1 : -1)
      buttons[(next + count) % count]?.focus()
    }
  }

  return (
    <div ref={listRef} onKeyDown={handleKeyDown} className='lsp-picker'>
      <p className='lsp-picker-title'>Definitions</p>
      {items.map((item, index) => (
        <button key={`${item.label}:${item.line}`} type='button' onClick={() => onPick(index)} className='lsp-picker-item'>
          <FileCodeIcon className='lsp-picker-icon' />
          <span className='lsp-picker-label'>{item.label}</span>
          <span className='lsp-picker-line'>{item.line}</span>
        </button>
      ))}
    </div>
  )
}
