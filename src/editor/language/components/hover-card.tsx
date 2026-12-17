import { CheckIcon, CircleXIcon, CopyIcon, InfoIcon, LightbulbIcon, TriangleAlertIcon } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { Fragment, useEffect, useState } from 'react'
import type { ComponentProps, KeyboardEvent } from 'react'
import Markdown from 'react-markdown'
import type { Components, ExtraProps } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { highlightLines } from '../highlight.tsx'
import { copyText } from '../protocol.ts'
import type { EditorDiagnostic, HoverContent, Severity } from '../types.ts'

const REMARK_PLUGINS = [remarkGfm]

const isWebUrl = (url: string | undefined): url is string =>
  url?.startsWith('https://') === true || url?.startsWith('http://') === true

// A plain link would navigate the frame away from the editor, so a web link opens in the browser
// and any other link does nothing.
const MarkdownLink = ({ href, node: _node, ...props }: ComponentProps<'a'> & ExtraProps) => (
  <a
    {...props}
    href={href}
    onClick={(event) => {
      event.preventDefault()
      if (isWebUrl(href)) void orca.shell?.openExternal(href)
    }}
    className='lsp-link'
  />
)

const MARKDOWN_COMPONENTS: Components = { a: MarkdownLink }

const SEVERITY_STYLES: Record<Severity, { icon: LucideIcon; className: string }> = {
  error: { icon: CircleXIcon, className: 'lsp-severity-error' },
  warning: { icon: TriangleAlertIcon, className: 'lsp-severity-warning' },
  info: { icon: InfoIcon, className: 'lsp-severity-info' },
  hint: { icon: LightbulbIcon, className: 'lsp-severity-hint' }
}

const COPIED_MS = 1500

const Highlighted = ({ code, language }: { code: string; language: string }) =>
  highlightLines(code, language).map((line, index) => (
    <Fragment key={index}>
      {index > 0 ? '\n' : null}
      {line}
    </Fragment>
  ))

type SignatureProps = { code: string; language: string; active?: { from: number; to: number } | null }

// The active part is highlighted on its own, so a parameter is bold without splitting the highlighter's tokens.
export const Signature = ({ code, language, active = null }: SignatureProps) => (
  <pre className='lsp-signature'>
    <code>
      {active ? (
        <>
          <Highlighted code={code.slice(0, active.from)} language={language} />
          <span className='lsp-active-parameter'>
            <Highlighted code={code.slice(active.from, active.to)} language={language} />
          </span>
          <Highlighted code={code.slice(active.to)} language={language} />
        </>
      ) : (
        <Highlighted code={code} language={language} />
      )}
    </code>
  </pre>
)

export const Docs = ({ markdown }: { markdown: string }) => (
  <div className='lsp-docs markdown'>
    <Markdown remarkPlugins={REMARK_PLUGINS} components={MARKDOWN_COMPONENTS}>
      {markdown}
    </Markdown>
  </div>
)

// The isolated frame may not be granted clipboard access; the old copy command still works there.
const copyToClipboard = async (text: string) => {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    const area = document.createElement('textarea')
    area.value = text
    document.body.appendChild(area)
    area.select()
    const copied = document.execCommand('copy')
    area.remove()
    if (!copied) throw new Error('the clipboard is not available')
  }
}

const CopyButton = ({ text }: { text: string }) => {
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), COPIED_MS)
    return () => clearTimeout(timer)
  }, [copied])

  const handleCopy = () => {
    copyToClipboard(text).then(
      () => setCopied(true),
      (error: unknown) => console.warn('mood-editor: could not copy', error)
    )
  }

  return (
    <button type='button' aria-label='Copy error' title='Copy' className='lsp-icon-button' onClick={handleCopy}>
      {copied ? <CheckIcon /> : <CopyIcon />}
    </button>
  )
}

const DiagnosticRow = ({ diagnostic }: { diagnostic: EditorDiagnostic }) => {
  const { icon: Icon, className } = SEVERITY_STYLES[diagnostic.severity]

  return (
    <div className='lsp-diagnostic'>
      <Icon className={`lsp-diagnostic-icon ${className}`} />
      <p className='lsp-diagnostic-message'>
        {diagnostic.message}
        {diagnostic.code ? <span className='lsp-muted'> ({diagnostic.code})</span> : null}
      </p>
      <CopyButton text={copyText(diagnostic)} />
    </div>
  )
}

type HoverCardProps = {
  content: HoverContent | null
  diagnostics: ReadonlyArray<EditorDiagnostic>
  onClose: () => void
}

export const HoverCard = ({ content, diagnostics, onClose }: HoverCardProps) => {
  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return
    event.preventDefault()
    onClose()
  }

  return (
    <div onKeyDown={handleKeyDown} className='lsp-hover-card'>
      {content?.signature ? <Signature code={content.signature.code} language={content.signature.language} /> : null}
      {content?.docs ? <Docs markdown={content.docs} /> : null}
      {diagnostics.length > 0 ? (
        <div>
          {diagnostics.map((diagnostic, index) => (
            <DiagnosticRow key={index} diagnostic={diagnostic} />
          ))}
        </div>
      ) : null}
    </div>
  )
}
