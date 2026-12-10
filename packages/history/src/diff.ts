// Source diff for the history screen: lines with Myers' O(ND) algorithm, then the characters
// (code points) of each changed line pair. Pure functions, no dependencies.

export type RunKind = 'same' | 'del' | 'ins'

/** `length` items starting at `a` in the old sequence and/or `b` in the new one. */
export interface Run {
  readonly kind: RunKind
  readonly a: number
  readonly b: number
  readonly length: number
}

export interface Segment {
  readonly kind: RunKind
  readonly text: string
}

export type DiffLine =
  | { readonly kind: 'same'; readonly oldNo: number; readonly newNo: number; readonly text: string }
  | { readonly kind: 'del'; readonly oldNo: number; readonly segments: readonly Segment[] }
  | { readonly kind: 'ins'; readonly newNo: number; readonly segments: readonly Segment[] }

export interface Hunk {
  /** 1-based first line in each version (the line before, for an empty side). */
  readonly oldStart: number
  readonly newStart: number
  readonly lines: readonly DiffLine[]
}

export interface DiffOptions {
  /** Unchanged lines shown around each change. Default 3. */
  readonly context?: number
  /** Edit cost limit of the line diff; beyond it the differing middle is one block. Default 2000. */
  readonly maxLineCost?: number
  /** Edit cost limit of the character diff of one line pair. Default 1000. */
  readonly maxCharCost?: number
}

function push(runs: Run[], kind: RunKind, a: number, b: number, length: number): void {
  if (length <= 0) return
  const last = runs.at(-1)
  if (
    last?.kind === kind &&
    last.a + (kind === 'ins' ? 0 : last.length) === a &&
    last.b + (kind === 'del' ? 0 : last.length) === b
  ) {
    runs[runs.length - 1] = { ...last, length: last.length + length }
    return
  }
  runs.push({ kind, a, b, length })
}

/** Myers on a[lo..] / b[lo..]; null when the edit cost is above `maxCost`. Items compare with ===. */
function myers<T>(
  a: readonly T[],
  b: readonly T[],
  aLo: number,
  aHi: number,
  bLo: number,
  bHi: number,
  maxCost: number,
): Run[] | null {
  const n = aHi - aLo
  const m = bHi - bLo
  const max = Math.min(n + m, maxCost)
  const offset = max + 1
  const v = new Int32Array(2 * max + 3)
  const trace: Int32Array[] = []
  let found = -1
  search: for (let d = 0; d <= max; d++) {
    trace.push(v.slice())
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && (v[offset + k - 1] ?? 0) < (v[offset + k + 1] ?? 0))
          ? (v[offset + k + 1] ?? 0)
          : (v[offset + k - 1] ?? 0) + 1
      let y = x - k
      while (x < n && y < m && a[aLo + x] === b[bLo + y]) {
        x++
        y++
      }
      v[offset + k] = x
      if (x >= n && y >= m) {
        found = d
        break search
      }
    }
  }
  if (found < 0) return null

  // Backtrack from the end: each step d is one edit followed by a diagonal of equal items.
  const reversed: Run[] = []
  let x = n
  let y = m
  for (let d = found; d > 0; d--) {
    const snapshot = trace[d]
    if (!snapshot) throw new Error(`Mend: diff trace is missing step ${String(d)}`)
    const k = x - y
    const down =
      k === -d || (k !== d && (snapshot[offset + k - 1] ?? 0) < (snapshot[offset + k + 1] ?? 0))
    const prevK = down ? k + 1 : k - 1
    const prevX = snapshot[offset + prevK] ?? 0
    const prevY = prevX - prevK
    const midX = down ? prevX : prevX + 1
    reversed.push({ kind: 'same', a: aLo + midX, b: bLo + midX - k, length: x - midX })
    reversed.push(
      down
        ? { kind: 'ins', a: aLo + prevX, b: bLo + prevY, length: 1 }
        : { kind: 'del', a: aLo + prevX, b: bLo + prevY, length: 1 },
    )
    x = prevX
    y = prevY
  }
  reversed.push({ kind: 'same', a: aLo, b: bLo, length: x })
  const runs: Run[] = []
  for (const run of reversed.reverse()) push(runs, run.kind, run.a, run.b, run.length)
  return runs
}

/**
 * Runs that turn `a` into `b`. The common prefix and suffix are cut first (saves touch little);
 * beyond `maxCost` the differing middle becomes one deletion and one insertion.
 */
export function diffSequences<T>(a: readonly T[], b: readonly T[], maxCost: number): Run[] {
  let prefix = 0
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++
  let suffix = 0
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++
  }
  const aHi = a.length - suffix
  const bHi = b.length - suffix
  const runs: Run[] = []
  push(runs, 'same', 0, 0, prefix)
  const middle = myers(a, b, prefix, aHi, prefix, bHi, maxCost)
  if (middle) {
    for (const run of middle) push(runs, run.kind, run.a, run.b, run.length)
  } else {
    push(runs, 'del', prefix, prefix, aHi - prefix)
    push(runs, 'ins', aHi, prefix, bHi - prefix)
  }
  push(runs, 'same', aHi, bHi, suffix)
  return runs
}

/** Lines without their terminators; the terminators are kept apart so CRLF changes still count. */
function splitLines(text: string): { lines: string[]; keys: string[] } {
  const lines: string[] = []
  const keys: string[] = []
  const pattern = /\r\n|\n|\r/g
  let start = 0
  for (let m = pattern.exec(text); m !== null; m = pattern.exec(text)) {
    lines.push(text.slice(start, m.index))
    keys.push(text.slice(start, m.index + m[0].length))
    start = m.index + m[0].length
  }
  if (start < text.length) {
    lines.push(text.slice(start))
    keys.push(text.slice(start))
  }
  return { lines, keys }
}

/** Interns strings as numbers so the line diff compares integers. */
function intern(keys: readonly string[], table: Map<string, number>): number[] {
  return keys.map((key) => {
    const known = table.get(key)
    if (known !== undefined) return known
    table.set(key, table.size)
    return table.size - 1
  })
}

function segmentsOf(before: string, after: string, maxCost: number): [Segment[], Segment[]] {
  const a = Array.from(before)
  const b = Array.from(after)
  const old: Segment[] = []
  const neu: Segment[] = []
  const add = (list: Segment[], kind: RunKind, text: string): void => {
    if (text === '') return
    const last = list.at(-1)
    if (last?.kind === kind) list[list.length - 1] = { kind, text: last.text + text }
    else list.push({ kind, text })
  }
  for (const run of diffSequences(a, b, maxCost)) {
    if (run.kind !== 'ins') add(old, run.kind, a.slice(run.a, run.a + run.length).join(''))
    if (run.kind !== 'del') add(neu, run.kind, b.slice(run.b, run.b + run.length).join(''))
  }
  return [old, neu]
}

/** Unified-diff-like hunks between two sources, with character segments on changed lines. */
export function diffText(before: string, after: string, options: DiffOptions = {}): Hunk[] {
  const context = options.context ?? 3
  const maxLineCost = options.maxLineCost ?? 2000
  const maxCharCost = options.maxCharCost ?? 1000
  const old = splitLines(before)
  const neu = splitLines(after)
  const table = new Map<string, number>()
  const runs = diffSequences(intern(old.keys, table), intern(neu.keys, table), maxLineCost)

  // Lines in order; each change block lists its deletions, then its insertions.
  const lines: DiffLine[] = []
  let i = 0
  while (i < runs.length) {
    const run = runs[i]
    if (!run) break
    if (run.kind === 'same') {
      for (let j = 0; j < run.length; j++) {
        lines.push({
          kind: 'same',
          oldNo: run.a + j + 1,
          newNo: run.b + j + 1,
          text: old.lines[run.a + j] ?? '',
        })
      }
      i++
      continue
    }
    const dels: number[] = []
    const inss: number[] = []
    for (; i < runs.length && runs[i]?.kind !== 'same'; i++) {
      const change = runs[i]
      if (!change) break
      for (let j = 0; j < change.length; j++) {
        if (change.kind === 'del') dels.push(change.a + j)
        else inss.push(change.b + j)
      }
    }
    const pairs = Math.min(dels.length, inss.length)
    const delSegments: Segment[][] = []
    const insSegments: Segment[][] = []
    dels.forEach((index, k) => {
      const text = old.lines[index] ?? ''
      if (k < pairs) {
        const [d, n] = segmentsOf(text, neu.lines[inss[k] ?? 0] ?? '', maxCharCost)
        delSegments.push(d)
        insSegments.push(n)
      } else {
        delSegments.push(text === '' ? [] : [{ kind: 'del', text }])
      }
    })
    inss.forEach((index, k) => {
      if (k < pairs) return
      const text = neu.lines[index] ?? ''
      insSegments.push(text === '' ? [] : [{ kind: 'ins', text }])
    })
    dels.forEach((index, k) =>
      lines.push({ kind: 'del', oldNo: index + 1, segments: delSegments[k] ?? [] }),
    )
    inss.forEach((index, k) =>
      lines.push({ kind: 'ins', newNo: index + 1, segments: insSegments[k] ?? [] }),
    )
  }

  // Group changes with `context` lines around them; nearby groups merge.
  const changed = lines.flatMap((line, index) => (line.kind === 'same' ? [] : [index]))
  const hunks: Hunk[] = []
  let k = 0
  while (k < changed.length) {
    const first = changed[k] ?? 0
    let last = first
    while (k + 1 < changed.length && (changed[k + 1] ?? 0) - last <= 2 * context + 1) {
      k++
      last = changed[k] ?? last
    }
    k++
    const from = Math.max(0, first - context)
    const to = Math.min(lines.length, last + context + 1)
    const slice = lines.slice(from, to)
    hunks.push({
      oldStart: startOf(lines, from, 'old'),
      newStart: startOf(lines, from, 'new'),
      lines: slice,
    })
  }
  return hunks
}

/** Line number in one version at `index` of the merged list (the line before, when none is there). */
function startOf(lines: readonly DiffLine[], index: number, side: 'old' | 'new'): number {
  let count = 0
  for (let i = 0; i < index; i++) {
    const line = lines[i]
    if (!line) continue
    if (line.kind === 'same' || (side === 'old' ? line.kind === 'del' : line.kind === 'ins'))
      count++
  }
  return count + 1
}
