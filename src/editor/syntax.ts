import { javascript } from '@codemirror/lang-javascript'
import { python } from '@codemirror/lang-python'
import type { Extension } from '@codemirror/state'

export function syntaxFor(languageId: string | null): Extension {
  if (languageId === 'python') {
    return python()
  }
  if (languageId === null) {
    return []
  }
  return javascript({ typescript: languageId.startsWith('typescript'), jsx: languageId.endsWith('react') })
}
