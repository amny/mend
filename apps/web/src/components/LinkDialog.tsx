// Asks for the URL of a new link (Phase 2, Ctrl+K). Changing the URL of an existing link is Phase 4.
import { useState, type ReactElement } from 'react'
import { Dialog } from './Dialog'
import { LinkIcon } from './Icons'
import { checkHref } from '../lib/formatting'

export interface LinkDialogProps {
  readonly onSubmit: (href: string) => void
  readonly onClose: () => void
}

export function LinkDialog({ onSubmit, onClose }: LinkDialogProps): ReactElement {
  const [value, setValue] = useState('')
  const [error, setError] = useState<string | null>(null)
  const submit = (): void => {
    const result = checkHref(value)
    if (result.ok) onSubmit(result.href)
    else setError(result.error)
  }
  return (
    <Dialog
      icon={<LinkIcon />}
      title="リンクを付ける"
      onClose={onClose}
      actions={[
        { label: 'キャンセル', onClick: onClose },
        { label: 'リンクを付ける', kind: 'primary', onClick: submit },
      ]}
    >
      <form
        className="field"
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
      >
        <label htmlFor="link-href">URL</label>
        <input
          id="link-href"
          type="text"
          inputMode="url"
          autoComplete="off"
          spellCheck={false}
          placeholder="https://example.com/"
          value={value}
          aria-invalid={error !== null}
          aria-describedby={error ? 'link-error' : undefined}
          autoFocus
          onChange={(e) => {
            setValue(e.target.value)
            setError(null)
          }}
        />
        {error && (
          <p id="link-error" className="field-error" role="alert">
            {error}
          </p>
        )}
      </form>
    </Dialog>
  )
}
