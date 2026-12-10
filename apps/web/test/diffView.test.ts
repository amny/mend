import { describe, expect, it } from 'vitest'
import {
  excerptSegments,
  excerptText,
  formatVersionDate,
  formatVersionTime,
} from '../src/lib/diffView'

const show = (pieces: readonly { kind: string; text: string }[]): string =>
  pieces
    .map((p) => (p.kind === 'same' ? p.text : p.kind === 'gap' ? '…' : `[${p.kind}:${p.text}]`))
    .join('')

describe('excerptSegments', () => {
  it('keeps short lines whole', () => {
    const segments = [
      { kind: 'same', text: 'abc' },
      { kind: 'del', text: 'x' },
      { kind: 'same', text: 'def' },
    ] as const
    expect(show(excerptSegments(segments))).toBe('abc[del:x]def')
  })

  it('cuts unchanged text of long lines to the characters next to each change', () => {
    const segments = [
      { kind: 'same', text: 'a'.repeat(30) + 'BEFORE' },
      { kind: 'ins', text: 'NEW' },
      { kind: 'same', text: 'AFTER' + 'b'.repeat(40) + 'NEAR' },
      { kind: 'ins', text: 'TWO' },
      { kind: 'same', text: 'END' + 'c'.repeat(30) },
    ] as const
    expect(show(excerptSegments(segments, { limit: 20, around: 6 }))).toBe(
      '…BEFORE[ins:NEW]AFTER' + 'b…' + 'b'.repeat(2) + 'NEAR[ins:TWO]ENDccc…',
    )
  })

  it('does not split surrogate pairs', () => {
    const emoji = String.fromCodePoint(0x1f44d)
    const pieces = excerptSegments(
      [
        { kind: 'same', text: emoji.repeat(10) },
        { kind: 'del', text: 'x' },
      ],
      { limit: 5, around: 3 },
    )
    expect(show(pieces)).toBe(`…${emoji.repeat(3)}[del:x]`)
  })
})

describe('excerptText', () => {
  it('shows the beginning of a long unchanged line', () => {
    expect(show(excerptText('x'.repeat(30), { limit: 10, around: 4 }))).toBe('xxxxxxxx…')
    expect(show(excerptText('short', { limit: 10 }))).toBe('short')
  })
})

describe('version times', () => {
  const now = new Date(2026, 11, 11, 18, 0).getTime()
  it('uses relative days in the list and dates in sentences', () => {
    expect(formatVersionTime(new Date(2026, 11, 11, 9, 5).getTime(), now)).toBe('今日 09:05')
    expect(formatVersionTime(new Date(2026, 11, 10, 23, 59).getTime(), now)).toBe('昨日 23:59')
    expect(formatVersionDate(new Date(2026, 11, 11, 14, 5).getTime(), now)).toBe('12月11日 14:05')
    expect(formatVersionDate(new Date(2025, 0, 2, 8, 0).getTime(), now)).toBe('2025年1月2日 08:00')
  })
})
