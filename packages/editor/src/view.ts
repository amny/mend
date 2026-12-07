// The document the editing view shows (Phase 3): the source of truth with the unsaved block operations applied.
// Records and elements of the view are found again in the source of truth (and across views) by their keys.
import {
  applyBlocks,
  instanceKey,
  type BlockOp,
  type DocElement,
  type DocNode,
  type ElementRef,
  type MendDocument,
} from '@mend/core'

/** A record of the source of truth, or its copy made by duplicate operations (ids, newest first). */
export interface RecordKey {
  readonly recordId: number
  readonly copies: readonly number[]
}

export interface View {
  /** What the DOM shows. Without block operations, the source of truth itself. */
  readonly doc: MendDocument
  /** Record id of the view -> its key (undefined for line breaks written by duplicates). */
  readonly keyOf: (id: number) => RecordKey | undefined
  /** instanceKey(copies, record id) -> record id of the view. */
  readonly idOf: (key: string) => number | undefined
  /** Element of the view -> its reference in the source of truth. */
  readonly refOf: (el: DocElement) => ElementRef | undefined
  /** Reference -> element of the view (undefined when it was deleted). */
  readonly elementOf: (ref: ElementRef) => DocElement | undefined
}

/** Key of an element reference (copies and start tag offset). */
export const refKey = (ref: ElementRef): string => instanceKey(ref.copies, ref.offset)

/** The elements of a tree whose start tag begins at `offset`. */
export const elementsAt = (nodes: readonly DocNode[], offset: number): DocElement[] =>
  nodes.flatMap((n): DocElement[] =>
    n.kind === 'element'
      ? [...(n.startTag?.start === offset ? [n] : []), ...elementsAt(n.children, offset)]
      : [],
  )

const single = (found: readonly DocElement[]): DocElement | undefined =>
  found.length === 1 ? found[0] : undefined

const parseKey = (key: string): ElementRef => {
  const [chain = '', offset = ''] = key.split('|')
  return {
    offset: Number(offset),
    copies: chain === '' ? [] : chain.split('.').map(Number),
  }
}

/** The view of a source of truth without block operations. */
export function baseView(doc: MendDocument): View {
  return {
    doc,
    keyOf: (id) => (doc.records[id] ? { recordId: id, copies: [] } : undefined),
    idOf: (key) => {
      const ref = parseKey(key)
      return ref.copies?.length === 0 && doc.records[ref.offset] ? ref.offset : undefined
    },
    refOf: (el) => (el.startTag ? { offset: el.startTag.start } : undefined),
    elementOf: (ref) =>
      (ref.copies?.length ?? 0) > 0 ? undefined : single(elementsAt(doc.tree.children, ref.offset)),
  }
}

export type ViewResult =
  { readonly ok: true; readonly view: View } | { readonly ok: false; readonly message: string }

/** The view of `base` with the block operations applied (verified by core). */
export function blockView(base: MendDocument, ops: readonly BlockOp[]): ViewResult {
  if (ops.length === 0) return { ok: true, view: baseView(base) }
  const result = applyBlocks(base, ops)
  if (!result.ok) return { ok: false, message: result.message }
  const doc = result.document
  const refs = new Map<number, ElementRef>(
    [...result.elements].map(([key, offset]) => [offset, parseKey(key)]),
  )
  return {
    ok: true,
    view: {
      doc,
      keyOf: (id) => result.keys.get(id),
      idOf: (key) => result.records.get(key),
      refOf: (el) => (el.startTag ? refs.get(el.startTag.start) : undefined),
      elementOf: (ref) => {
        const offset = result.elements.get(refKey(ref))
        return offset === undefined ? undefined : single(elementsAt(doc.tree.children, offset))
      },
    },
  }
}
