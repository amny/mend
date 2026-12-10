// P5-3: what the history screen shows: version labels, times, and long lines cut around the changes.
import type { Segment, VersionKind } from '@mend/history'
import { formatOpenedAt } from './format'

export const VERSION_LABELS: Record<VersionKind, string> = {
  save: '保存',
  opened: '開いたとき',
  external: '外部の変更',
  restore: '復元',
}

const pad = (n: number): string => String(n).padStart(2, '0')
const clock = (d: Date): string => `${pad(d.getHours())}:${pad(d.getMinutes())}`

/** "今日 14:05", "昨日 09:30", "12月1日 18:00" (as the recent files show days). */
export const formatVersionTime = (time: number, now: number): string =>
  `${formatOpenedAt(time, now)} ${clock(new Date(time))}`

/** "12月11日 14:05" (the year only when it is not this year), for sentences. */
export function formatVersionDate(time: number, now: number): string {
  const d = new Date(time)
  const md = `${d.getMonth() + 1}月${d.getDate()}日`
  const date = d.getFullYear() === new Date(now).getFullYear() ? md : `${d.getFullYear()}年${md}`
  return `${date} ${clock(d)}`
}

/** A piece of a shown line; 'gap' stands for characters left out of a long line. */
export interface Piece {
  readonly kind: 'same' | 'del' | 'ins' | 'gap'
  readonly text: string
}

export interface ExcerptOptions {
  /** Lines up to this many characters are shown whole. Default 500. */
  readonly limit?: number
  /** Unchanged characters kept next to each change. Default 40. */
  readonly around?: number
}

const GAP: Piece = { kind: 'gap', text: '…' }

/**
 * Cuts the unchanged parts of a long changed line down to `around` characters next to each change.
 * Counts code points, so surrogate pairs stay whole.
 */
export function excerptSegments(
  segments: readonly Segment[],
  { limit = 500, around = 40 }: ExcerptOptions = {},
): Piece[] {
  const length = segments.reduce((n, s) => n + Array.from(s.text).length, 0)
  if (length <= limit) return segments.map((s) => ({ kind: s.kind, text: s.text }))
  return segments.flatMap((s, i): Piece[] => {
    if (s.kind !== 'same') return [{ kind: s.kind, text: s.text }]
    const chars = Array.from(s.text)
    const first = i === 0
    const last = i === segments.length - 1
    if (first && last) return excerptText(s.text, { limit, around })
    if (first) {
      return chars.length > around
        ? [GAP, { kind: 'same', text: chars.slice(-around).join('') }]
        : [s]
    }
    if (last) {
      return chars.length > around
        ? [{ kind: 'same', text: chars.slice(0, around).join('') }, GAP]
        : [s]
    }
    return chars.length > 2 * around + 1
      ? [
          { kind: 'same', text: chars.slice(0, around).join('') },
          GAP,
          { kind: 'same', text: chars.slice(-around).join('') },
        ]
      : [s]
  })
}

/** An unchanged long line: its beginning only. */
export function excerptText(
  text: string,
  { limit = 500, around = 40 }: ExcerptOptions = {},
): Piece[] {
  const chars = Array.from(text)
  if (chars.length <= limit) return [{ kind: 'same', text }]
  return [{ kind: 'same', text: chars.slice(0, 2 * around).join('') }, GAP]
}
