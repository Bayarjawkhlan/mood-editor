import { javascript } from '@codemirror/lang-javascript'
import { python } from '@codemirror/lang-python'
import { rust } from '@codemirror/lang-rust'
import { StreamLanguage } from '@codemirror/language'
import { toml } from '@codemirror/legacy-modes/mode/toml'
import type { Extension } from '@codemirror/state'

// CodeMirror has no Lezer grammar for TOML; the legacy stream mode highlights it.
const tomlLanguage = StreamLanguage.define(toml)

export function syntaxFor(languageId: string | null): Extension {
  if (languageId === 'python') {
    return python()
  }
  if (languageId === 'rust') {
    return rust()
  }
  if (languageId === 'toml') {
    return tomlLanguage
  }
  if (languageId === null) {
    return []
  }
  return javascript({ typescript: languageId.startsWith('typescript'), jsx: languageId.endsWith('react') })
}
