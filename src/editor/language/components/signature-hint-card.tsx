import type { SignatureHint } from '../types.ts'
import { Docs, Signature } from './hover-card.tsx'

type SignatureHintCardProps = { hint: SignatureHint; language: string }

export const SignatureHintCard = ({ hint, language }: SignatureHintCardProps) => {
  const position = hint.index + 1
  const { count } = hint

  return (
    <div className='lsp-signature-card'>
      <div className='lsp-signature-row'>
        <div className='lsp-signature-main'>
          <Signature code={hint.label} language={language} active={hint.active} />
        </div>
        {count > 1 ? (
          <span className='lsp-signature-count'>
            {position} of {count}
          </span>
        ) : null}
      </div>
      {hint.docs ? <Docs markdown={hint.docs} /> : null}
    </div>
  )
}
