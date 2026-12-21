import { LucideProvider } from 'lucide-react'
import type { ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'

export const renderInto = (dom: HTMLElement, node: ReactNode) => {
  const root = createRoot(dom)
  // Rendered before CodeMirror measures the tooltip, so its first position already fits the content.
  flushSync(() => root.render(<LucideProvider strokeWidth={1.5}>{node}</LucideProvider>))
  // React may not unmount a root during CodeMirror's update, which is where tooltips are destroyed.
  return () => queueMicrotask(() => root.unmount())
}
