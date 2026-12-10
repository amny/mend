// Side panel: unsaved changes per text node, with "この変更を戻す" (E-06).
import type { ReactElement } from 'react'
import type { ChangeEntry } from '@mend/editor'
import { attributeText } from '../lib/attributes'
import { blockActionLabel } from '../lib/blocks'
import { visibleText } from '../lib/format'
import { ShieldIcon } from './Icons'

export interface ChangeListProps {
  readonly changes: readonly ChangeEntry[]
  /** ChangeEntry.id of the change last revealed. */
  readonly activeId: string | null
  readonly readOnly: boolean
  readonly onReveal: (id: string) => void
  readonly onRevert: (change: ChangeEntry) => void
}

export function ChangeList({
  changes,
  activeId,
  readOnly,
  onReveal,
  onRevert,
}: ChangeListProps): ReactElement {
  return (
    <aside className="sidebar" aria-labelledby="changes-title">
      <div className="sidebar-head">
        <h2 id="changes-title">変更箇所</h2>
        <span className="sidebar-count">{changes.length}件</span>
      </div>
      {changes.length === 0 ? (
        <p className="sidebar-empty">保存されていない変更はありません。</p>
      ) : (
        <ul className="change-list">
          {changes.map((c) => (
            <li key={c.id}>
              <div
                className={`change${c.id === activeId ? ' change-active' : ''}`}
                role="button"
                tabIndex={0}
                onClick={() => onReveal(c.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    onReveal(c.id)
                  }
                }}
              >
                <div className="change-label">
                  {c.kind === 'block' && c.action && (
                    <span className="change-badge">{blockActionLabel(c.action)}</span>
                  )}
                  {c.kind === 'attr' && <span className="change-badge">属性</span>}
                  {c.label}
                </div>
                {c.kind === 'attr' && c.attribute ? (
                  <>
                    <del className="change-before">
                      {attributeText(c.attribute.name, c.attribute.before)}
                    </del>
                    <ins className="change-after">
                      {attributeText(c.attribute.name, c.attribute.after)}
                    </ins>
                  </>
                ) : (
                  <>
                    {/* A copy has no "before", a deletion no "after" (the other side says what it was). */}
                    {(c.kind !== 'block' || c.before !== '') && (
                      <del className="change-before">{visibleText(c.before)}</del>
                    )}
                    {(c.kind !== 'block' || c.after !== '') && (
                      <ins className="change-after">{visibleText(c.after)}</ins>
                    )}
                  </>
                )}
                {!readOnly && (
                  <button
                    type="button"
                    className="link-button"
                    onClick={(e) => {
                      e.stopPropagation()
                      onRevert(c)
                    }}
                  >
                    この変更を戻す
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      <p className="sidebar-note">
        <ShieldIcon />
        保存時に、変更した文字以外が元のファイルと1文字も違わないことを確認します。
      </p>
    </aside>
  )
}
