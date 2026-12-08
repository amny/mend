// Walks the iframe DOM and the core document tree in parallel and pairs text nodes with records (requirements 5.2).
import type { DocElement, DocNode, MendDocument } from '@mend/core'

export interface NodeMap {
  /**
   * Text node -> record id (every text node of a text split by new <br>s or new inline elements maps to the same
   * record).
   */
  readonly recordOf: ReadonlyMap<Text, number>
  /** Record id -> text node (the first one). */
  readonly nodeOf: readonly (Text | undefined)[]
  /**
   * Record id -> all its text nodes in document order (first included), for texts split by new <br>s or new inline
   * elements only. Called "lines" for the <br> case.
   */
  readonly linesOf: ReadonlyMap<number, readonly Text[]>
  /** Element of the DOM -> element of the source (elements whose tags were removed are not in the DOM). */
  readonly elementOf: ReadonlyMap<Element, DocElement>
  readonly domOf: ReadonlyMap<DocElement, Element>
}

export const emptyNodeMap = (): NodeMap => ({
  recordOf: new Map(),
  nodeOf: [],
  linesOf: new Map(),
  elementOf: new Map(),
  domOf: new Map(),
})

/** The children of the source in the DOM: those of elements whose tags were removed are in their place. */
export const flattenRemoved = (
  children: readonly DocNode[],
  removed: (d: DocElement) => boolean,
): DocNode[] =>
  children.flatMap((d) =>
    d.kind === 'element' && removed(d) ? flattenRemoved(d.children, removed) : [d],
  )

/** What the editor inserted: a new <br> or a new inline element (Phase 2); undefined for anything else. */
export type NewNodeKind = 'br' | 'inline' | undefined

export interface MappingMismatch {
  /** CSS-like path of the first mismatch, e.g. "html > body > div:nth-child(2)". */
  readonly path: string
  readonly reason: string
}

export type MappingResult =
  | { readonly ok: true; readonly map: NodeMap }
  | { readonly ok: false; readonly mismatch: MappingMismatch }

const describeDom = (n: Node): string =>
  n.nodeType === Node.ELEMENT_NODE ? `<${(n as Element).localName}>` : n.nodeName

const describeDoc = (n: DocNode): string =>
  n.kind === 'element' ? `<${n.tagName}>` : n.kind === 'text' ? '#text' : `#${n.kind}`

class Mismatch extends Error {
  constructor(
    readonly path: string,
    readonly reason: string,
  ) {
    super(`${reason} at ${path}`)
  }
}

/**
 * Builds the node map. `checkText` compares text values too (on first load; after a save the user may have
 * typed while the file was being written, so only the structure is compared). 'fixed' compares the texts the user
 * cannot edit (whitespace between blocks, etc.) and comments: used after block operations, which move such texts.
 */
export function mapNodes(
  doc: Document,
  mend: MendDocument,
  checkText: boolean | 'fixed',
  /**
   * Elements inserted by the editor (not in the source). Each is followed by a text node of the same record; a new
   * inline element holds a text node, then any number of (new element, text node) pairs.
   */
  newKind: (node: Node) => NewNodeKind = () => undefined,
  /** Elements of the source whose tags the editor removed (P2-3): their children are in their place. */
  removed: (d: DocElement) => boolean = () => false,
): MappingResult {
  const recordOf = new Map<Text, number>()
  const nodeOf: (Text | undefined)[] = new Array<Text | undefined>(mend.records.length)
  const linesOf = new Map<number, readonly Text[]>()
  const elementOf = new Map<Element, DocElement>()
  const domOf = new Map<DocElement, Element>()

  /** Collects the text nodes inside a new inline element (they belong to the record of the text it was made from). */
  const collectInline = (el: Element, id: number, lines: Text[], path: string): void => {
    const children = el.childNodes
    const first = children[0]
    if (first?.nodeType !== Node.TEXT_NODE) {
      throw new Mismatch(path, `a new <${el.localName}> does not start with a text`)
    }
    lines.push(first as Text)
    recordOf.set(first as Text, id)
    for (let i = 1; i < children.length; i += 2) {
      const m = children[i]
      const t = children[i + 1]
      const kind = m ? newKind(m) : undefined
      if (!m || !kind || t?.nodeType !== Node.TEXT_NODE) {
        throw new Mismatch(path, `a new <${el.localName}> holds unexpected nodes`)
      }
      if (kind === 'inline') collectInline(m as Element, id, lines, path)
      lines.push(t as Text)
      recordOf.set(t as Text, id)
    }
  }

  const walk = (domParent: Node, sourceChildren: readonly DocNode[], path: string): void => {
    const docChildren = flattenRemoved(sourceChildren, removed)
    const domChildren = domParent.childNodes
    if (domChildren.length < docChildren.length) {
      throw new Mismatch(
        path,
        `child count differs (DOM ${domChildren.length}, source ${docChildren.length})`,
      )
    }
    // DOM position: a text split by new <br>s takes more DOM children than its one source node.
    let k = 0
    docChildren.forEach((d, i) => {
      const n = domChildren[k]
      k += 1
      if (!n) throw new Mismatch(path, `missing DOM child ${i}`)
      const here = `${path}${path ? ' > ' : ''}${describeDoc(d)}:nth-child(${i + 1})`
      switch (d.kind) {
        case 'text': {
          // nodeType, not instanceof: the nodes belong to the iframe's realm.
          if (n.nodeType !== Node.TEXT_NODE) {
            throw new Mismatch(here, `expected text, found ${describeDom(n)}`)
          }
          const text = n as Text
          const fixed = d.recordId < 0 || mend.records[d.recordId]?.status !== 'editable'
          if ((checkText === true || (checkText === 'fixed' && fixed)) && text.data !== d.value) {
            throw new Mismatch(here, 'text differs')
          }
          if (d.recordId >= 0) {
            recordOf.set(text, d.recordId)
            nodeOf[d.recordId] = text
          }
          const lines = [text]
          for (let m = domChildren[k]; m && newKind(m); m = domChildren[k]) {
            const next = domChildren[k + 1]
            if (d.recordId < 0 || next?.nodeType !== Node.TEXT_NODE) {
              throw new Mismatch(here, 'a new element is not between two texts of an editable text')
            }
            if (newKind(m) === 'inline') collectInline(m as Element, d.recordId, lines, here)
            lines.push(next as Text)
            recordOf.set(next as Text, d.recordId)
            k += 2
          }
          if (lines.length > 1) linesOf.set(d.recordId, lines)
          return
        }
        case 'element': {
          if (n.nodeType !== Node.ELEMENT_NODE) {
            throw new Mismatch(here, `expected <${d.tagName}>, found ${describeDom(n)}`)
          }
          const el = n as Element
          if (el.localName !== d.tagName || el.namespaceURI !== d.namespace) {
            throw new Mismatch(here, `expected <${d.tagName}>, found ${describeDom(n)}`)
          }
          elementOf.set(el, d)
          domOf.set(d, el)
          walk(el, d.children, here)
          return
        }
        case 'comment':
          if (
            n.nodeType !== Node.COMMENT_NODE ||
            (checkText !== false && (n as Comment).data !== d.data)
          ) {
            throw new Mismatch(here, `expected a comment, found ${describeDom(n)}`)
          }
          return
        case 'doctype':
          if (n.nodeType !== Node.DOCUMENT_TYPE_NODE || (n as DocumentType).name !== d.name) {
            throw new Mismatch(here, `expected a doctype, found ${describeDom(n)}`)
          }
          return
      }
    })
    if (k !== domChildren.length) {
      throw new Mismatch(
        path,
        `child count differs (DOM ${domChildren.length}, source ${docChildren.length})`,
      )
    }
  }

  try {
    walk(doc, mend.tree.children, '')
  } catch (error: unknown) {
    if (error instanceof Mismatch) {
      return { ok: false, mismatch: { path: error.path || '(document)', reason: error.reason } }
    }
    throw error
  }
  return { ok: true, map: { recordOf, nodeOf, linesOf, elementOf, domOf } }
}

/**
 * Puts back the text nodes of the editor's tree into a freshly loaded document (requirements 5.1, reload): empty
 * text nodes of virtual records (emptied and saved: the source has no text there), and the boundaries of texts that
 * were separate nodes before a save joined them (e.g. around removed tags). The editor's tree and history still refer
 * to those nodes. Inserts and splits text nodes only, never elements or attributes. Stops at the first structural
 * difference and leaves the report to mapNodes.
 */
export function restoreVirtualTexts(doc: Document, mend: MendDocument): void {
  const walk = (domParent: Node, docChildren: readonly DocNode[]): void => {
    docChildren.forEach((d, i) => {
      if (d.kind === 'text') {
        if (d.recordId >= 0 && mend.records[d.recordId]?.virtual) {
          domParent.insertBefore(doc.createTextNode(''), domParent.childNodes[i] ?? null)
          return
        }
        const n = domParent.childNodes[i]
        const t = n?.nodeType === Node.TEXT_NODE ? (n as Text) : undefined
        if (t && d.value !== '' && t.data !== d.value && t.data.startsWith(d.value)) {
          t.splitText(d.value.length)
        }
        return
      }
      if (d.kind !== 'element') return
      const n = domParent.childNodes[i]
      if (n?.nodeType !== Node.ELEMENT_NODE || (n as Element).localName !== d.tagName) return
      walk(n, d.children)
    })
  }
  walk(doc, mend.tree.children)
}
