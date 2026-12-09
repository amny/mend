// Block operation buttons (Phase 3): duplicate, delete and move the chosen block in the editing view.
import type { ReactElement } from 'react'
import type { BlockAction, BlockState } from '@mend/editor'
import { BLOCK_ACTIONS, canRunBlockAction } from '../lib/blocks'
import { DuplicateIcon, MoveDownIcon, MoveUpIcon, TrashIcon } from './Icons'

export interface BlockToolbarProps {
  readonly block: BlockState
  readonly disabled: boolean
  readonly onAction: (action: BlockAction) => void
}

const ICONS: Record<BlockAction, () => ReactElement> = {
  duplicate: DuplicateIcon,
  delete: TrashIcon,
  moveUp: MoveUpIcon,
  moveDown: MoveDownIcon,
}

export function BlockToolbar({ block, disabled, onAction }: BlockToolbarProps): ReactElement {
  return (
    <div className="format-toolbar" role="toolbar" aria-label="ブロック">
      {BLOCK_ACTIONS.map(({ action, label, key }) => {
        const Icon = ICONS[action]
        return (
          <button
            key={action}
            type="button"
            className="icon-button"
            aria-label={label}
            title={`${label} (${key})`}
            disabled={disabled || !canRunBlockAction(block, action)}
            // Keep the selection in the editing view: the button never takes the focus.
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onAction(action)}
          >
            <Icon />
          </button>
        )
      })}
    </div>
  )
}

export interface BlockPathProps {
  readonly block: BlockState
  readonly onLevel: (level: number) => void
}

/** The blocks around the caret, outermost first; the chosen one is marked and a click chooses another one. */
export function BlockPath({ block, onLevel }: BlockPathProps): ReactElement | null {
  if (block.path.length === 0) return null
  const items = block.path.map((label, level) => ({ label, level })).reverse()
  return (
    <nav className="block-path" aria-label="操作するブロック">
      {items.map(({ label, level }, i) => (
        <span key={level} className="block-path-item">
          {i > 0 && <span className="block-path-separator">›</span>}
          <button
            type="button"
            className="block-path-button"
            aria-current={level === block.level ? 'true' : undefined}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onLevel(level)}
          >
            {label}
          </button>
        </span>
      ))}
    </nav>
  )
}
