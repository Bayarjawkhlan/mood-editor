import { javascript } from '@codemirror/lang-javascript'
import { python } from '@codemirror/lang-python'
import { rust } from '@codemirror/lang-rust'
import { StreamLanguage } from '@codemirror/language'
import { kotlin } from '@codemirror/legacy-modes/mode/clike'
import { swift } from '@codemirror/legacy-modes/mode/swift'
import { toml } from '@codemirror/legacy-modes/mode/toml'
import type { Extension } from '@codemirror/state'

// CodeMirror has no Lezer grammar for TOML, Kotlin or Swift; the legacy stream modes highlight them.
const tomlLanguage = StreamLanguage.define(toml)
export const kotlinLanguage = StreamLanguage.define(kotlin)
export const swiftLanguage = StreamLanguage.define(swift)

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
  if (languageId === 'kotlin') {
    return kotlinLanguage
  }
  if (languageId === 'swift') {
    return swiftLanguage
  }
  if (languageId === null) {
    return []
  }
  return javascript({ typescript: languageId.startsWith('typescript'), jsx: languageId.endsWith('react') })
}
