// Attribute panel (Phase 4): the attributes of the element chosen in the editing view (E-10). A value is written on
// Enter or when the field loses focus (one undo step); Escape puts the field back.
import { useState, type FormEvent, type ReactElement } from 'react'
import type { AttributeState } from '@mend/editor'
import { addAttributeProblem, normalizeAttributeName, refusedValueMessage } from '../lib/attributes'
import { CloseIcon, LockIcon } from './Icons'

export interface AttributePanelProps {
  readonly attributes: AttributeState
  readonly disabled: boolean
  /** Sets (null: removes) an attribute of the chosen element; false when the editor refused it. */
  readonly onSet: (name: string, value: string | null) => boolean
  readonly onClose: () => void
}

const REASONS: Record<NonNullable<AttributeState['reason']>, string> = {
  'new-element': 'この編集で追加した要素です。保存すると属性を編集できます。',
  'not-editable':
    'この要素の属性は編集できません（SVG・テンプレートの中、開始タグのない要素など）。',
}

export function AttributePanel({
  attributes,
  disabled,
  onSet,
  onClose,
}: AttributePanelProps): ReactElement {
  const [error, setError] = useState<{ readonly name: string; readonly text: string } | null>(null)
  const [newName, setNewName] = useState('')
  const [newValue, setNewValue] = useState('')
  const editable = attributes.canEdit && !disabled

  const set = (name: string, value: string | null): boolean => {
    if (onSet(name, value)) {
      setError(null)
      return true
    }
    setError({ name, text: refusedValueMessage(value) })
    return false
  }

  const add = (e: FormEvent): void => {
    e.preventDefault()
    const problem = addAttributeProblem(
      newName,
      attributes.items.map((a) => a.name),
    )
    if (problem) {
      setError({ name: '', text: problem })
      return
    }
    if (!onSet(normalizeAttributeName(newName), newValue)) {
      setError({ name: '', text: refusedValueMessage(newValue) })
      return
    }
    setError(null)
    setNewName('')
    setNewValue('')
  }

  return (
    <aside className="attr-panel" aria-labelledby="attr-title">
      <div className="sidebar-head">
        <h2 id="attr-title">
          属性
          {attributes.element && <code className="attr-element">{attributes.element}</code>}
        </h2>
        <button
          type="button"
          className="icon-button"
          aria-label="属性パネルを閉じる"
          onClick={onClose}
        >
          <CloseIcon />
        </button>
      </div>
      {attributes.element === null ? (
        <p className="sidebar-empty">編集ビューで要素を選ぶと、属性を表示します。</p>
      ) : (
        <>
          {attributes.reason && <p className="attr-reason">{REASONS[attributes.reason]}</p>}
          {attributes.items.length === 0 && <p className="sidebar-empty">属性はありません。</p>}
          <ul className="attr-list">
            {attributes.items.map((a) => {
              const fixed = !editable || !a.editable
              return (
                <li key={a.name} className="attr-item">
                  <label className="attr-name" htmlFor={`attr-value-${a.name}`}>
                    {a.name}
                    {attributes.canEdit && !a.editable && (
                      <span className="attr-lock" title="イベント属性は編集できません">
                        <LockIcon />
                      </span>
                    )}
                  </label>
                  <div className="attr-row">
                    <input
                      // A new value from the editor (undo, another element) resets the field.
                      key={a.value}
                      id={`attr-value-${a.name}`}
                      className="attr-input"
                      defaultValue={a.value}
                      readOnly={fixed}
                      disabled={disabled}
                      spellCheck={false}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          e.currentTarget.blur()
                        } else if (e.key === 'Escape') {
                          e.preventDefault()
                          e.currentTarget.value = a.value
                          e.currentTarget.blur()
                        }
                      }}
                      onBlur={(e) => {
                        const value = e.currentTarget.value
                        if (fixed || value === a.value) return
                        if (!set(a.name, value)) e.currentTarget.value = a.value
                      }}
                    />
                    {!fixed && (
                      <button
                        type="button"
                        className="icon-button"
                        aria-label={`${a.name} を削除`}
                        title="この属性を削除"
                        onClick={() => set(a.name, null)}
                      >
                        <CloseIcon />
                      </button>
                    )}
                  </div>
                  {error && error.name === a.name && (
                    <p className="attr-error" role="alert">
                      {error.text}
                    </p>
                  )}
                </li>
              )
            })}
          </ul>
          {editable && (
            <form className="attr-add" onSubmit={add}>
              <h3>属性を追加</h3>
              <input
                className="attr-input"
                aria-label="追加する属性の名前"
                placeholder="名前（例：title）"
                value={newName}
                spellCheck={false}
                onChange={(e) => setNewName(e.target.value)}
              />
              <input
                className="attr-input"
                aria-label="追加する属性の値"
                placeholder="値"
                value={newValue}
                spellCheck={false}
                onChange={(e) => setNewValue(e.target.value)}
              />
              <button type="submit" className="button button-secondary">
                追加
              </button>
              {error && error.name === '' && (
                <p className="attr-error" role="alert">
                  {error.text}
                </p>
              )}
            </form>
          )}
        </>
      )}
    </aside>
  )
}
