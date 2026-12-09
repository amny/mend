// Block operations in the app (Phase 3): names and shortcuts of the operations.
import type { BlockAction, BlockState } from '@mend/editor'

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

/** The name of an operation, as the change list shows it. */
export const blockActionLabel = (action: BlockAction): string =>
  BLOCK_ACTIONS.find((a) => a.action === action)?.label ?? action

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
