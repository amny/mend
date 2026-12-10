// Undo/redo history (requirements 5.8, E-04). Pure data: entries hold a node key and the values before/after,
// never source offsets, so the history survives saves (S-05).
import type { BlockOp, ElementRef } from '@mend/core'

/** How a text entry was made. Only consecutive 'typing' entries on the same node are merged. */
export type EntryKind = 'typing' | 'ime' | 'paste' | 'revert'

/** One text node went from `before` to `after`. */
export interface TextEntry<N> {
  readonly node: N
  readonly before: string
  readonly after: string
  readonly kind: EntryKind
  /** ms timestamp of the last change merged into this entry. */
  readonly time: number
}

/**
 * A new <br> was inserted (`inserted`) or removed between two lines of one text (Shift+Enter, Backspace at the start
 * of a line). Inserted: `left` held leftText + rightText, then `left` holds leftText, `br` and `right` (rightText)
 * follow it. Removed is the reverse.
 */
export interface BreakEntry<N, B> {
  readonly kind: 'break'
  readonly inserted: boolean
  readonly left: N
  readonly br: B
  readonly right: N
  readonly leftText: string
  readonly rightText: string
  readonly time: number
}

/**
 * A new inline element was inserted around part of a text (`inserted`) or removed again (Phase 2). Inserted: `left`
 * held leftText + innerText + rightText, then `left` holds leftText, `element` (holding only `inner` = innerText) and
 * `right` (rightText) follow it. Removed is the reverse.
 */
export interface WrapEntry<N, B> {
  readonly kind: 'wrap'
  readonly inserted: boolean
  readonly left: N
  readonly element: B
  readonly inner: N
  readonly right: N
  readonly leftText: string
  readonly innerText: string
  readonly rightText: string
  readonly time: number
}

/**
 * An element of the source lost its tags (`removed`) or got them back (Phase 2, P2-3). Removed: its children took
 * its place in its parent. `target` refers to the element in the source of truth (or a copy of it, Phase 3); the
 * node map finds its children.
 */
export interface UnwrapEntry<B> {
  readonly kind: 'unwrap'
  readonly removed: boolean
  readonly element: B
  readonly target: ElementRef
  readonly time: number
}

/**
 * A block operation (Phase 3). Forwards: `duplicate` puts `line` (the line break and indentation, if any) and `copy`
 * right after `element`; `delete` removes `element` (child `index` of `parent`) and sets the text before it, `prev`,
 * from `prevBefore` to `prevAfter` (removing it when that is empty); `move` swaps `element` with its neighbouring
 * element in the direction of the operation (backwards: in the other direction).
 */
export type BlockEntry<N, B> =
  | {
      readonly kind: 'block'
      readonly action: 'duplicate'
      readonly op: BlockOp
      readonly element: B
      readonly copy: B
      readonly line: N | undefined
      readonly time: number
    }
  | {
      readonly kind: 'block'
      readonly action: 'delete'
      readonly op: BlockOp
      readonly element: B
      readonly parent: B
      readonly index: number
      readonly prev: N | undefined
      readonly prevBefore: string
      readonly prevAfter: string
      readonly time: number
    }
  | {
      readonly kind: 'block'
      readonly action: 'move'
      readonly op: BlockOp
      readonly element: B
      readonly time: number
    }
  /** Phase 4: an empty row (`copy`) put after the row `element`, with `line` before it (like a duplicate). */
  | {
      readonly kind: 'block'
      readonly action: 'insertRow'
      readonly op: BlockOp
      readonly element: B
      readonly copy: B
      readonly line: N | undefined
      readonly time: number
    }
  /** Phase 4: an empty cell after the cell of the column of `element` in every row. */
  | {
      readonly kind: 'block'
      readonly action: 'insertColumn'
      readonly op: BlockOp
      readonly element: B
      readonly cells: readonly CellInsertion<N, B>[]
      readonly time: number
    }
  /** Phase 4: the cell of the column of `element` deleted in every row (each like a block deletion). */
  | {
      readonly kind: 'block'
      readonly action: 'deleteColumn'
      readonly op: BlockOp
      readonly element: B
      readonly cells: readonly CellRemoval<N, B>[]
      readonly time: number
    }
  /** Phase 4: the cell of the column of `element` swapped with its neighbour in every row (`cells`). */
  | {
      readonly kind: 'block'
      readonly action: 'moveColumn'
      readonly op: BlockOp
      readonly element: B
      readonly cells: readonly B[]
      readonly time: number
    }

/** A new cell: `gap` (whitespace, if any) and `cell` follow `after`. */
export interface CellInsertion<N, B> {
  readonly after: B
  readonly gap: N | undefined
  readonly cell: B
}

/** A deleted cell: child `index` of `parent`; the text before it, `prev`, went from `prevBefore` to `prevAfter`. */
export interface CellRemoval<N, B> {
  readonly element: B
  readonly parent: B
  readonly index: number
  readonly prev: N | undefined
  readonly prevBefore: string
  readonly prevAfter: string
}

/**
 * A block operation taken back on its own from the change list (P3-3): `entry` was operation `index` of the unsaved
 * operations. Forwards: the later operations are undone (`before`, as they were made), `entry` is undone, and the
 * later operations are done again (`after`, made again against the document without `entry`). Backwards is the
 * reverse. `removals` are the removed elements inside a copy made by `entry` (refKey, reference and element), which
 * go away with the copy.
 */
export interface UnblockEntry<N, B> {
  readonly kind: 'unblock'
  readonly entry: BlockEntry<N, B>
  readonly index: number
  readonly before: readonly BlockEntry<N, B>[]
  readonly after: readonly BlockEntry<N, B>[]
  readonly removals: readonly (readonly [string, ElementRef, B])[]
  readonly time: number
}

/** An attribute of an element was set (`after` a string) or removed (`after` null) (Phase 4). */
export interface AttrEntry<B> {
  readonly kind: 'attr'
  readonly element: B
  readonly name: string
  readonly before: string | null
  readonly after: string | null
  readonly time: number
}

/** Several changes undone and redone as one step (e.g. reverting a text that has line breaks). Applied in order. */
export interface GroupEntry<N, B> {
  readonly kind: 'group'
  readonly entries: readonly Part<N, B>[]
  readonly time: number
}

export type HistoryEntry<N, B = never> = Part<N, B> | GroupEntry<N, B>

export const isTextEntry = <N, B>(e: HistoryEntry<N, B>): e is TextEntry<N> =>
  e.kind !== 'break' &&
  e.kind !== 'wrap' &&
  e.kind !== 'unwrap' &&
  e.kind !== 'block' &&
  e.kind !== 'unblock' &&
  e.kind !== 'attr' &&
  e.kind !== 'group'

export interface History<N, B = never> {
  readonly undo: readonly HistoryEntry<N, B>[]
  readonly redo: readonly HistoryEntry<N, B>[]
  /** true right after undo/redo: the next entry never merges into the previous one. */
  readonly sealed: boolean
}

/** Consecutive typing within this window becomes one undo step. */
export const COALESCE_MS = 500

export const emptyHistory = <N, B = never>(): History<N, B> => ({
  undo: [],
  redo: [],
  sealed: false,
})

/** Adds an entry, merging it into the previous one when it continues the same typing run. Clears redo. */
export function record<N, B>(history: History<N, B>, entry: HistoryEntry<N, B>): History<N, B> {
  if (!isTextEntry(entry)) {
    return { undo: [...history.undo, entry], redo: [], sealed: false }
  }
  if (entry.before === entry.after) return history
  const last = history.undo[history.undo.length - 1]
  const continues =
    !history.sealed &&
    last !== undefined &&
    isTextEntry(last) &&
    last.kind === 'typing' &&
    entry.kind === 'typing' &&
    last.node === entry.node &&
    last.after === entry.before &&
    entry.time - last.time <= COALESCE_MS
  if (!continues) return { undo: [...history.undo, entry], redo: [], sealed: false }
  const merged: TextEntry<N> = { ...last, after: entry.after, time: entry.time }
  const rest = history.undo.slice(0, -1)
  return {
    undo: merged.before === merged.after ? rest : [...rest, merged],
    redo: [],
    sealed: false,
  }
}

export interface Step<N, B = never> {
  readonly history: History<N, B>
  readonly entry: HistoryEntry<N, B>
}

/** Pops the last entry; the caller applies it backwards. */
export function undo<N, B>(history: History<N, B>): Step<N, B> | undefined {
  const entry = history.undo[history.undo.length - 1]
  if (!entry) return undefined
  return {
    history: { undo: history.undo.slice(0, -1), redo: [...history.redo, entry], sealed: true },
    entry,
  }
}

/** Pops the last undone entry; the caller applies it forwards. */
export function redo<N, B>(history: History<N, B>): Step<N, B> | undefined {
  const entry = history.redo[history.redo.length - 1]
  if (!entry) return undefined
  return {
    history: { undo: [...history.undo, entry], redo: history.redo.slice(0, -1), sealed: true },
    entry,
  }
}

export type Part<N, B> =
  | TextEntry<N>
  | BreakEntry<N, B>
  | WrapEntry<N, B>
  | UnwrapEntry<B>
  | BlockEntry<N, B>
  | UnblockEntry<N, B>
  | AttrEntry<B>

/** Rewrites every entry part; undefined from `fn` drops the entry (a group is dropped as a whole). */
function mapEntries<N, B, M, C>(
  history: History<N, B>,
  fn: (part: Part<N, B>) => Part<M, C> | undefined,
): History<M, C> {
  const mapEntry = (e: HistoryEntry<N, B>): HistoryEntry<M, C> | undefined => {
    if (e.kind !== 'group') return fn(e)
    const entries: Part<M, C>[] = []
    for (const part of e.entries) {
      const mapped = fn(part)
      if (!mapped) return undefined
      entries.push(mapped)
    }
    return { kind: 'group', entries, time: e.time }
  }
  const mapList = (list: readonly HistoryEntry<N, B>[]): HistoryEntry<M, C>[] =>
    list.flatMap((e) => {
      const mapped = mapEntry(e)
      return mapped ? [mapped] : []
    })
  return { undo: mapList(history.undo), redo: mapList(history.redo), sealed: history.sealed }
}

/** Rewrites every stored text value (used after saving to apply the same U+00A0 rule as the DOM, decision Q6). */
export function mapValues<N, B>(
  history: History<N, B>,
  fn: (node: N, value: string) => string,
): History<N, B> {
  return mapEntries(history, (part) =>
    isTextEntry(part)
      ? { ...part, before: fn(part.node, part.before), after: fn(part.node, part.after) }
      : part,
  )
}

/** Drops the entries for which `keep` is false (a group is dropped as a whole). */
export function filterEntries<N, B>(
  history: History<N, B>,
  keep: (part: Part<N, B>) => boolean,
): History<N, B> {
  return mapEntries(history, (part) => (keep(part) ? part : undefined))
}

/**
 * Rewrites the source element of every unwrap entry (used after saving: the source of truth has new elements).
 * undefined from `fn` drops the entry (a group is dropped as a whole).
 */
export function mapTargets<N, B>(
  history: History<N, B>,
  fn: (target: ElementRef) => ElementRef | undefined,
): History<N, B> {
  return mapEntries(history, (part) => {
    if (part.kind !== 'unwrap') return part
    const target = fn(part.target)
    return target ? { ...part, target } : undefined
  })
}

/**
 * Moves every entry to other node keys (used when the editing document was loaded again, requirements 5.1).
 * `br` maps every element (new <br>s and inline elements, and elements of the source whose tags were removed).
 * Returns undefined when some node has no counterpart, so the caller can decide what to drop.
 */
export function mapNodes<N, B, M, C>(
  history: History<N, B>,
  text: (node: N) => M | undefined,
  br: (node: B) => C | undefined,
): History<M, C> | undefined {
  let missing = false
  const optional = (n: N | undefined): { ok: boolean; node: M | undefined } => {
    if (n === undefined) return { ok: true, node: undefined }
    const m = text(n)
    return { ok: m !== undefined, node: m }
  }
  const mapBlock = (part: BlockEntry<N, B>): BlockEntry<M, C> | undefined => {
    const element = br(part.element)
    if (element === undefined) return undefined
    const all = <T>(list: readonly (T | undefined)[]): list is readonly T[] =>
      list.every((x) => x !== undefined)
    if (part.action === 'insertColumn') {
      const cells = part.cells.map((c) => {
        const after = br(c.after)
        const cell = br(c.cell)
        const gap = optional(c.gap)
        return after === undefined || cell === undefined || !gap.ok
          ? undefined
          : { after, cell, gap: gap.node }
      })
      return all(cells) ? { ...part, element, cells } : undefined
    }
    if (part.action === 'deleteColumn') {
      const cells = part.cells.map((c) => {
        const el = br(c.element)
        const parent = br(c.parent)
        const prev = optional(c.prev)
        return el === undefined || parent === undefined || !prev.ok
          ? undefined
          : { ...c, element: el, parent, prev: prev.node }
      })
      return all(cells) ? { ...part, element, cells } : undefined
    }
    if (part.action === 'moveColumn') {
      const cells = part.cells.map(br)
      return all(cells) ? { ...part, element, cells } : undefined
    }
    if (part.action === 'duplicate' || part.action === 'insertRow') {
      const copy = br(part.copy)
      const line = optional(part.line)
      return copy === undefined || !line.ok
        ? undefined
        : { ...part, element, copy, line: line.node }
    }
    if (part.action === 'delete') {
      const parent = br(part.parent)
      const prev = optional(part.prev)
      return parent === undefined || !prev.ok
        ? undefined
        : { ...part, element, parent, prev: prev.node }
    }
    return { ...part, element }
  }
  const moved = mapEntries<N, B, M, C>(history, (part) => {
    if (isTextEntry(part)) {
      const node = text(part.node)
      if (node === undefined) missing = true
      return node === undefined ? undefined : { ...part, node }
    }
    if (part.kind === 'unwrap' || part.kind === 'attr') {
      const element = br(part.element)
      if (element === undefined) missing = true
      return element === undefined ? undefined : { ...part, element }
    }
    if (part.kind === 'block') {
      const block = mapBlock(part)
      if (block === undefined) missing = true
      return block
    }
    if (part.kind === 'unblock') {
      const entry = mapBlock(part.entry)
      const before = part.before.map(mapBlock)
      const after = part.after.map(mapBlock)
      const removals = part.removals.map(([key, ref, el]) => {
        const m = br(el)
        return m === undefined ? undefined : ([key, ref, m] as const)
      })
      const all = <T>(list: readonly (T | undefined)[]): list is readonly T[] =>
        list.every((x) => x !== undefined)
      if (!entry || !all(before) || !all(after) || !all(removals)) {
        missing = true
        return undefined
      }
      return { ...part, entry, before, after, removals }
    }
    if (part.kind === 'wrap') {
      const left = text(part.left)
      const inner = text(part.inner)
      const right = text(part.right)
      const element = br(part.element)
      if (
        left === undefined ||
        inner === undefined ||
        right === undefined ||
        element === undefined
      ) {
        missing = true
        return undefined
      }
      return { ...part, left, inner, right, element }
    }
    const left = text(part.left)
    const right = text(part.right)
    const b = br(part.br)
    if (left === undefined || right === undefined || b === undefined) {
      missing = true
      return undefined
    }
    return { ...part, left, right, br: b }
  })
  return missing ? undefined : moved
}
