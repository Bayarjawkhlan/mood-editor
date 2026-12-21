import { css } from '@codemirror/lang-css'
import { html } from '@codemirror/lang-html'
import { javascript } from '@codemirror/lang-javascript'
import { json } from '@codemirror/lang-json'
import { less } from '@codemirror/lang-less'
import { python } from '@codemirror/lang-python'
import { rust } from '@codemirror/lang-rust'
import { sass } from '@codemirror/lang-sass'
import { yaml } from '@codemirror/lang-yaml'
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
  switch (languageId) {
    case null:
      return []
    case 'python':
      return python()
    case 'rust':
      return rust()
    case 'toml':
      return tomlLanguage
    case 'kotlin':
      return kotlinLanguage
    case 'swift':
      return swiftLanguage
    case 'json':
    case 'jsonc':
      return json()
    case 'css':
      return css()
    case 'scss':
      return sass()
    case 'less':
      return less()
    case 'html':
      return html()
    case 'yaml':
      return yaml()
    default:
      return javascript({ typescript: languageId.startsWith('typescript'), jsx: languageId.endsWith('react') })
  }
}

// Each editor entry names its language in a meta tag, so the first paint is already highlighted.
export function entryLanguage(): string | null {
  return document.querySelector<HTMLMetaElement>('meta[name="mood-language"]')?.content || null
}
