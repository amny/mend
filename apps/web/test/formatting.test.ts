import { describe, expect, it } from 'vitest'
import { checkHref, formatAction } from '../src/lib/formatting'

describe('formatAction', () => {
  it('removes elements that can be removed and adds around a selection', () => {
    expect(formatAction({ canWrap: false, active: { strong: 'new' } }, 'strong')).toBe('remove')
    expect(formatAction({ canWrap: true, active: { a: 'source' } }, 'a')).toBe('remove')
    expect(formatAction({ canWrap: true, active: {} }, 'em')).toBe('add')
    expect(formatAction({ canWrap: false, active: {} }, 'em')).toBeNull()
  })

  it('does nothing inside an element of the same tag that cannot be removed', () => {
    expect(formatAction({ canWrap: true, active: { strong: 'fixed' } }, 'strong')).toBeNull()
    expect(formatAction({ canWrap: true, active: { strong: 'fixed' } }, 'em')).toBe('add')
  })
})

describe('checkHref', () => {
  it('trims the URL and keeps it as typed otherwise', () => {
    expect(checkHref('  https://example.com/?a=1&b="2"  ')).toEqual({
      ok: true,
      href: 'https://example.com/?a=1&b="2"',
    })
    expect(checkHref('#section-2')).toEqual({ ok: true, href: '#section-2' })
    expect(checkHref('mailto:a@example.com')).toMatchObject({ ok: true })
  })

  it('refuses empty URLs and javascript: URLs, also written the way browsers still read them', () => {
    expect(checkHref('   ')).toMatchObject({ ok: false })
    for (const href of [
      'javascript:alert(1)',
      'JavaScript:x',
      'java\tscript:x',
      'java\nscript:x',
    ]) {
      expect(checkHref(href)).toMatchObject({ ok: false })
    }
    const control = String.fromCodePoint(0x01)
    expect(checkHref(`${control}javascript:x`)).toMatchObject({ ok: false })
  })
})
