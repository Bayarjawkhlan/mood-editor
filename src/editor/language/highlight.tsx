import { javascriptLanguage, jsxLanguage, tsxLanguage, typescriptLanguage } from '@codemirror/lang-javascript'
import { pythonLanguage } from '@codemirror/lang-python'
import { rustLanguage } from '@codemirror/lang-rust'
import { highlightCode } from '@lezer/highlight'
import { codeHighlighters } from '../code-colors.ts'
import { kotlinLanguage, swiftLanguage } from '../syntax.ts'
import type { ReactNode } from 'react'

const PARSERS = {
  typescript: typescriptLanguage.parser,
  ts: typescriptLanguage.parser,
  tsx: tsxLanguage.parser,
  typescriptreact: tsxLanguage.parser,
  javascript: javascriptLanguage.parser,
  js: javascriptLanguage.parser,
  jsx: jsxLanguage.parser,
  javascriptreact: jsxLanguage.parser,
  python: pythonLanguage.parser,
  py: pythonLanguage.parser,
  rust: rustLanguage.parser,
  rs: rustLanguage.parser,
  kotlin: kotlinLanguage.parser,
  kt: kotlinLanguage.parser,
  swift: swiftLanguage.parser
}

// mood-code highlights with Shiki; the editor's own Lezer grammar and token classes are enough
// for hover signatures here and keep the frame small.
export const highlightLines = (value: string, language: string): Array<ReactNode> => {
  // A trailing newline would render as an extra empty line.
  const code = value.endsWith('\n') ? value.slice(0, -1) : value
  const parser = PARSERS[language as keyof typeof PARSERS]
  if (!parser) return code.split('\n')
  const lines: Array<Array<ReactNode>> = [[]]
  highlightCode(
    code,
    parser.parse(code),
    codeHighlighters,
    (text, classes) => {
      const line = lines[lines.length - 1]
      line.push(
        classes ? (
          <span key={line.length} className={classes}>
            {text}
          </span>
        ) : (
          text
        )
      )
    },
    () => lines.push([])
  )
  return lines.map((parts, index) => <span key={index}>{parts}</span>)
}
