// Table bar (Phase 4, E-11): row and column operations on the cell around the caret, shown under the editing view
// only while the caret is in a table whose rows and columns can be edited.
import type { ReactElement } from 'react'
import type { TableAction, TableState } from '@mend/editor'
import { TABLE_ACTION_LABELS } from '../lib/blocks'
import { MoveDownIcon, MoveLeftIcon, MoveRightIcon, MoveUpIcon } from './Icons'

export interface TableBarProps {
  readonly table: TableState
  readonly disabled: boolean
  readonly onAction: (action: TableAction) => void
}

const GROUPS: readonly (readonly {
  readonly action: TableAction
  readonly icon?: () => ReactElement
}[])[] = [
  [
    { action: 'insertRow' },
    { action: 'deleteRow' },
    { action: 'moveRowUp', icon: MoveUpIcon },
    { action: 'moveRowDown', icon: MoveDownIcon },
  ],
  [
    { action: 'insertColumn' },
    { action: 'deleteColumn' },
    { action: 'moveColumnLeft', icon: MoveLeftIcon },
    { action: 'moveColumnRight', icon: MoveRightIcon },
  ],
]

export function TableBar({ table, disabled, onAction }: TableBarProps): ReactElement {
  return (
    <div className="tablebar" role="toolbar" aria-label="表">
      <span className="tablebar-place">
        表（{table.row + 1}行目・{table.column + 1}列目）
      </span>
      {GROUPS.map((group, i) => (
        <span key={i} className="tablebar-group">
          {group.map(({ action, icon: Icon }) => {
            const label = TABLE_ACTION_LABELS[action]
            return (
              <button
                key={action}
                type="button"
                className={Icon ? 'icon-button' : 'tablebar-button'}
                aria-label={label}
                title={label}
                disabled={disabled || !table.can[action]}
                // Keep the selection in the editing view: the button never takes the focus.
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onAction(action)}
              >
                {Icon ? <Icon /> : label}
              </button>
            )
          })}
        </span>
      ))}
    </div>
  )
}
