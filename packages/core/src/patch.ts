// Applying source patches (requirements 5.6) and mapping offsets across them.
import type { Patch } from './types'

function sortedAscending(patches: readonly Patch[]): readonly Patch[] {
  return [...patches].sort((x, y) => x.start - y.start || x.end - y.end)
}

/** Throws if a patch is out of range or two patches overlap (including two insertions at one offset). */
export function validatePatches(sourceLength: number, patches: readonly Patch[]): void {
  for (const p of patches) {
    if (!(0 <= p.start && p.start <= p.end && p.end <= sourceLength)) {
      throw new Error(
        `Mend: patch out of range: [${p.start}, ${p.end}) for source length ${sourceLength}`,
      )
    }
  }
  const sorted = sortedAscending(patches)
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1]
    const cur = sorted[i]
    if (prev && cur && (cur.start < prev.end || cur.start === prev.start)) {
      throw new Error(
        `Mend: patches overlap: [${prev.start}, ${prev.end}) and [${cur.start}, ${cur.end})`,
      )
    }
  }
}

/** Applies patches from the end of the source backwards so that earlier offsets stay valid. */
export function applyPatches(source: string, patches: readonly Patch[]): string {
  validatePatches(source.length, patches)
  return [...sortedAscending(patches)]
    .reverse()
    .reduce((acc, p) => acc.slice(0, p.start) + p.text + acc.slice(p.end), source)
}

/** Maps an offset of the old source to the new source. Offsets inside a replaced range map to its start. */
export function mapOffset(patches: readonly Patch[], offset: number): number {
  let delta = 0
  for (const p of sortedAscending(patches)) {
    if (p.end <= offset && !(p.start === p.end && p.start === offset)) {
      delta += p.text.length - (p.end - p.start)
    } else if (p.start < offset) {
      return p.start + delta
    }
  }
  return offset + delta
}

/**
 * Composes `first` (a -> b) and `second` (b -> c) into patches of a that give c. Patches of `second` that touch or
 * overlap text written by `first` are merged with it; the others are moved back into a's offsets.
 */
export function composePatches(
  a: string,
  first: readonly Patch[],
  second: readonly Patch[],
  c: string,
): Patch[] {
  const p1 = sortedAscending(first)
  // b ranges of the texts written by `first`, with the a ranges they replaced.
  let delta = 0
  const written = p1.map((p) => {
    const bStart = p.start + delta
    delta += p.text.length - (p.end - p.start)
    return { aStart: p.start, aEnd: p.end, bStart, bEnd: bStart + p.text.length }
  })
  /** a offset of a b offset outside the written texts (or at their edges). */
  const toA = (b: number, side: 'start' | 'end'): number => {
    const inside = written.find((w) => w.bStart <= b && b <= w.bEnd)
    if (inside) return side === 'start' ? inside.aStart : inside.aEnd
    const before = written.filter((w) => w.bEnd <= b)
    const shift = before.reduce((d, w) => d + (w.bEnd - w.bStart) - (w.aEnd - w.aStart), 0)
    return b - shift
  }
  const items = [
    ...written,
    ...sortedAscending(second).map((p) => ({
      aStart: toA(p.start, 'start'),
      aEnd: toA(p.end, 'end'),
      bStart: p.start,
      bEnd: p.end,
    })),
  ].sort((x, y) => x.bStart - y.bStart || x.bEnd - y.bEnd)
  const groups = items.reduce<(typeof items)[number][]>((out, item) => {
    const last = out[out.length - 1]
    if (last && item.bStart <= last.bEnd) {
      out[out.length - 1] = {
        aStart: Math.min(last.aStart, item.aStart),
        aEnd: Math.max(last.aEnd, item.aEnd),
        bStart: last.bStart,
        bEnd: Math.max(last.bEnd, item.bEnd),
      }
    } else {
      out.push(item)
    }
    return out
  }, [])
  const p2 = sortedAscending(second)
  /** c offset of a b offset at a group edge (insertions at the end belong to the group). */
  const toC = (b: number, side: 'start' | 'end'): number =>
    p2.reduce((offset, p) => {
      const before =
        side === 'start' ? p.end <= b && !(p.start === p.end && p.start === b) : p.end <= b
      return before ? offset + p.text.length - (p.end - p.start) : offset
    }, b)
  const composed = groups.map((g) => ({
    start: g.aStart,
    end: g.aEnd,
    text: c.slice(toC(g.bStart, 'start'), toC(g.bEnd, 'end')),
  }))
  if (applyPatches(a, composed) !== c) {
    throw new Error('Mend: composed patches do not give the expected source')
  }
  return composed
}
