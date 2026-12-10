// Block operations in the app (Phase 3): names and shortcuts of the operations.
import type { BlockAction, BlockState, TableAction } from '@mend/editor'

export const BLOCK_ACTIONS: readonly {
  readonly action: BlockAction
  readonly label: string
  readonly key: string
}[] = [
  { action: 'duplicate', label: '複製', key: 'Alt+Shift+↓' },
  { action: 'delete', label: '削除', key: 'Ctrl+Shift+K' },
  { action: 'moveUp', label: '上へ移動', key: 'Alt+↑' },
  { action: 'moveDown', label: '下へ移動', key: 'Alt+↓' },
]

/** Names of the table operations (Phase 4), as the change list shows them. */
export const TABLE_ACTION_LABELS: Readonly<Record<TableAction, string>> = {
  insertRow: '行を追加',
  deleteRow: '行を削除',
  moveRowUp: '行を上へ',
  moveRowDown: '行を下へ',
  insertColumn: '列を追加',
  deleteColumn: '列を削除',
  moveColumnLeft: '列を左へ',
  moveColumnRight: '列を右へ',
}

const isTableAction = (action: BlockAction | TableAction): action is TableAction =>
  action in TABLE_ACTION_LABELS

/** The name of an operation, as the change list shows it. */
export const blockActionLabel = (action: BlockAction | TableAction): string =>
  isTableAction(action)
    ? TABLE_ACTION_LABELS[action]
    : (BLOCK_ACTIONS.find((a) => a.action === action)?.label ?? action)

/** Whether the editor offers an operation on the chosen block now. */
export function canRunBlockAction(block: BlockState, action: BlockAction): boolean {
  switch (action) {
    case 'duplicate':
      return block.canDuplicate
    case 'delete':
      return block.canDelete
    case 'moveUp':
      return block.canMoveUp
    case 'moveDown':
      return block.canMoveDown
  }
}
