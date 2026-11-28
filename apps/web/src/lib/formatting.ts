// Inline formatting in the app (Phase 2): what the toolbar buttons do, and the URL of a new link.
import type { InlineTag } from '@mend/core'
import type { FormattingState } from '@mend/editor'

/** What a button does now: remove the element around the caret, add one around the selection, or nothing. */
export function formatAction(formatting: FormattingState, tag: InlineTag): 'remove' | 'add' | null {
  const active = formatting.active[tag]
  if (active === 'new' || active === 'source') return 'remove'
  // Inside an element of the same tag that cannot be removed, nothing is added either (the editor never nests them).
  return active === undefined && formatting.canWrap ? 'add' : null
}

/** The scheme a browser reads from a URL (it drops leading controls and spaces, tabs and newlines), lower case. */
function scheme(href: string): string {
  const chars = [...href].filter((c) => c !== '\t' && c !== '\n' && c !== '\r')
  const start = chars.findIndex((c) => (c.codePointAt(0) ?? 0) > 0x20)
  const rest = start < 0 ? '' : chars.slice(start).join('')
  const colon = rest.indexOf(':')
  return colon < 0 ? '' : rest.slice(0, colon).toLowerCase()
}

/** The href to write, or an error message (Japanese, for the dialog). */
export function checkHref(
  input: string,
): { ok: true; href: string } | { ok: false; error: string } {
  const href = input.trim()
  if (href === '') return { ok: false, error: 'URLを入力してください。' }
  // Scripts never run in the editing view, but the saved file would carry one into every browser.
  if (scheme(href) === 'javascript') {
    return { ok: false, error: 'javascript: で始まるURLは使えません。' }
  }
  return { ok: true, href }
}
