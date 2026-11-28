// Inline formatting buttons (Phase 2): strong / em / code / a around the selection in the editing view.
import type { ReactElement } from 'react'
import type { InlineTag } from '@mend/core'
import type { FormattingState } from '@mend/editor'
import { formatAction } from '../lib/formatting'
import { BoldIcon, CodeIcon, ItalicIcon, LinkIcon } from './Icons'

export interface FormatToolbarProps {
  readonly formatting: FormattingState
  readonly disabled: boolean
  /** Adds the element around the selection, or removes the one around the caret. 'a' on a selection asks for a URL. */
  readonly onToggle: (tag: InlineTag) => void
}

const BUTTONS: readonly { tag: InlineTag; label: string; key: string; icon: () => ReactElement }[] =
  [
    { tag: 'strong', label: '太字', key: 'Ctrl+B', icon: BoldIcon },
    { tag: 'em', label: '斜体', key: 'Ctrl+I', icon: ItalicIcon },
    { tag: 'code', label: 'コード', key: 'Ctrl+E', icon: CodeIcon },
    { tag: 'a', label: 'リンク', key: 'Ctrl+K', icon: LinkIcon },
  ]

export function FormatToolbar({
  formatting,
  disabled,
  onToggle,
}: FormatToolbarProps): ReactElement {
  return (
    <div className="format-toolbar" role="toolbar" aria-label="装飾">
      {BUTTONS.map(({ tag, label, key, icon: Icon }) => {
        const action = formatAction(formatting, tag)
        const active = formatting.active[tag]
        return (
          <button
            key={tag}
            type="button"
            className="icon-button"
            aria-label={label}
            aria-pressed={active !== undefined}
            title={`${label} (${key})`}
            disabled={disabled || action === null}
            // Keep the selection in the editing view: the button never takes the focus.
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onToggle(tag)}
          >
            <Icon />
          </button>
        )
      })}
    </div>
  )
}
