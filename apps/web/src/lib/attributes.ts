// Attribute panel (Phase 4): the checks and messages of the panel, by the same rules as core.
import { isEditableAttributeName, urlScheme } from '@mend/core'

const NAME = /^[a-z_:][a-z0-9_:.-]*$/

/** The name as the editor stores it (HTML attribute names are lower case). */
export const normalizeAttributeName = (name: string): string => name.trim().toLowerCase()

/** Why a new attribute cannot be added, or null. */
export function addAttributeProblem(name: string, existing: readonly string[]): string | null {
  const n = normalizeAttributeName(name)
  if (n === '') return '属性名を入力してください。'
  if (!NAME.test(n)) return '属性名に使えない文字が含まれています。'
  if (!isEditableAttributeName(n)) return 'イベント属性（on…）と srcdoc は追加できません。'
  if (existing.includes(n)) return 'この属性はすでにあります。値は一覧で変えてください。'
  return null
}

/** The message for a value the editor refused. */
export function refusedValueMessage(value: string | null): string {
  const scheme = value === null ? '' : urlScheme(value)
  return scheme === 'javascript' || scheme === 'vbscript'
    ? 'このURLは使えません（javascript: など、スクリプトを動かすURL）。'
    : 'この値は書き込めません。'
}

/** "href: https://…" or "href:（なし）", as the change list shows a side of an attribute change. */
export const attributeText = (name: string, value: string | null): string =>
  value === null ? `${name}:（なし）` : `${name}: ${value}`
