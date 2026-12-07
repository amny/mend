// Block operations (Phase 3): duplicating, deleting and moving elements as whole ranges of the source.
// They are applied to the source before the text edits; texts in copies are edited through `copies` keys.
import { buildDocument, parseSource, type RebasePart } from './document'
import { composePatches, applyPatches } from './patch'
import type {
  BlockOp,
  DocAttribute,
  DocElement,
  DocNode,
  ElementRef,
  MendDocument,
  Patch,
  SourceRange,
  TextRecord,
} from './types'
import { verifyTree, type VerificationIssue } from './verify'

const HTML_NS = 'http://www.w3.org/1999/xhtml'

/** Elements the block operations work on. */
export const BLOCK_TAGS: ReadonlySet<string> = new Set([
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'li',
  'dt',
  'dd',
  'blockquote',
  'pre',
  'figure',
  'section',
  'article',
  'aside',
  'div',
])

/** No block operation inside these (non-editable contexts, tables: Phase 4, preformatted text). */
const BLOCKED_ANCESTORS: ReadonlySet<string> = new Set([
  'head',
  'script',
  'style',
  'template',
  'textarea',
  'title',
  'xmp',
  'iframe',
  'noembed',
  'noframes',
  'plaintext',
  'select',
  'option',
  'optgroup',
  'button',
  'table',
  'caption',
  'colgroup',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'td',
  'th',
  'pre',
  'listing',
])

/** A copy would run these again in the preview. */
const NOT_COPIED: ReadonlySet<string> = new Set(['script'])

const hasBothTags = (el: {
  readonly startTag?: SourceRange | undefined
  readonly endTag?: SourceRange | undefined
}): boolean =>
  el.startTag !== undefined &&
  el.endTag !== undefined &&
  el.startTag.end > el.startTag.start &&
  el.endTag.end > el.endTag.start

/**
 * true when block operations may target the element: a block element with both tags written in the source, outside
 * tables, preformatted text and non-editable contexts. `ancestors` are its ancestors, outermost first.
 */
export function isBlockCandidate(el: DocElement, ancestors: readonly DocElement[]): boolean {
  return (
    el.namespace === HTML_NS &&
    BLOCK_TAGS.has(el.tagName) &&
    hasBothTags(el) &&
    ancestors.every((a) => a.namespace === HTML_NS && !BLOCKED_ANCESTORS.has(a.tagName))
  )
}

/** Key of a text record or an element instance: the copy chain and the id/offset in the source. */
export const instanceKey = (copies: readonly number[] | undefined, id: number): string =>
  `${(copies ?? []).join('.')}|${id}`

// --- Working tree: the tree of the source with the current source ranges of every node. ---

type Chain = readonly number[]

interface WText {
  readonly kind: 'text'
  readonly chain: Chain
  /** The record of the source this text is (a copy of); undefined for a line break written by a duplicate. */
  readonly record: TextRecord | undefined
  readonly value: string
  readonly start: number
  readonly end: number
  readonly virtual: boolean
}

interface WElement {
  readonly kind: 'element'
  readonly chain: Chain
  /** The element of the source this element is (a copy of). */
  readonly el: DocElement
  readonly attrs: readonly DocAttribute[]
  readonly startTag?: SourceRange
  readonly endTag?: SourceRange
  readonly attrRanges?: readonly (SourceRange | undefined)[]
  readonly children: readonly WNode[]
}

interface WOther {
  readonly kind: 'other'
  readonly node: DocNode
}

type WNode = WText | WElement | WOther

type Side = 'start' | 'end'
type MapPos = (pos: number, side: Side) => number

const mapRange = (r: SourceRange, f: MapPos): SourceRange => ({
  start: f(r.start, 'start'),
  end: f(r.end, 'end'),
})

function mapNode(n: WNode, f: MapPos): WNode {
  if (n.kind === 'other') return n
  if (n.kind === 'text') {
    // A virtual text is a position: it moves with what follows it.
    const start = f(n.start, 'start')
    return { ...n, start, end: n.virtual ? start : f(n.end, 'end') }
  }
  return {
    ...n,
    ...(n.startTag ? { startTag: mapRange(n.startTag, f) } : {}),
    ...(n.endTag ? { endTag: mapRange(n.endTag, f) } : {}),
    ...(n.attrRanges ? { attrRanges: n.attrRanges.map((r) => r && mapRange(r, f)) } : {}),
    children: n.children.map((c) => mapNode(c, f)),
  }
}

const shiftNode = (n: WNode, delta: number): WNode => mapNode(n, (pos) => pos + delta)

function fromDoc(nodes: readonly DocNode[], doc: MendDocument): WNode[] {
  return nodes.map((n): WNode => {
    if (n.kind === 'text') {
      const record = doc.records[n.recordId]
      if (!record) throw new Error(`Mend: text without a record (${n.recordId})`)
      return {
        kind: 'text',
        chain: [],
        record,
        value: record.value,
        start: record.start,
        end: record.end,
        virtual: record.virtual,
      }
    }
    if (n.kind === 'element') {
      return {
        kind: 'element',
        chain: [],
        el: n,
        attrs: n.attrs,
        ...(n.startTag ? { startTag: n.startTag } : {}),
        ...(n.endTag ? { endTag: n.endTag } : {}),
        ...(n.attrRanges ? { attrRanges: n.attrRanges } : {}),
        children: fromDoc(n.children, doc),
      }
    }
    return { kind: 'other', node: n }
  })
}

const sameChain = (a: Chain, b: Chain): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i])

interface Found {
  readonly node: WElement
  /** Index path from the document's children. */
  readonly path: readonly number[]
  readonly ancestors: readonly WElement[]
}

function find(nodes: readonly WNode[], ref: ElementRef): Found | undefined {
  const chain = ref.copies ?? []
  const walk = (
    list: readonly WNode[],
    path: readonly number[],
    ancestors: readonly WElement[],
  ): Found | undefined => {
    for (const [i, n] of list.entries()) {
      if (n.kind !== 'element') continue
      if (n.el.startTag?.start === ref.offset && sameChain(n.chain, chain)) {
        return { node: n, path: [...path, i], ancestors }
      }
      const found = walk(n.children, [...path, i], [...ancestors, n])
      if (found) return found
    }
    return undefined
  }
  return walk(nodes, [], [])
}

/** Replaces the children of the element at `parentPath` (the document's children for []). */
function updateChildren(
  nodes: readonly WNode[],
  parentPath: readonly number[],
  update: (children: readonly WNode[]) => readonly WNode[],
): readonly WNode[] {
  const [head, ...rest] = parentPath
  if (head === undefined) return update(nodes)
  return nodes.map((n, i) => {
    if (i !== head) return n
    if (n.kind !== 'element') throw new Error('Mend: block path does not lead to an element')
    return { ...n, children: updateChildren(n.children, rest, update) }
  })
}

const ASCII_WHITESPACE = /^[ \t\n\f\r]+$/
const normalizeNewlines = (s: string): string => s.replace(/\r\n?/g, '\n')

interface Separator {
  /** Source offset where the line break before the block starts. */
  readonly srcStart: number
  /** The line break and indentation as written in the source. */
  readonly text: string
  /** What the text before the block keeps. */
  readonly rest: string
}

/**
 * The line break and indentation in front of a block: the end of the whitespace text before it, from its last line
 * break. Undefined when the block does not start a line of its own.
 */
function separatorBefore(prev: WNode | undefined, source: string): Separator | undefined {
  if (prev?.kind !== 'text' || prev.virtual) return undefined
  return separatorIn(source, prev.start, prev.end)
}

function separatorIn(source: string, start: number, end: number): Separator | undefined {
  const slice = source.slice(start, end)
  if (!ASCII_WHITESPACE.test(slice)) return undefined
  const lf = slice.lastIndexOf('\n')
  const cr = slice.lastIndexOf('\r')
  let at = Math.max(lf, cr)
  if (at < 0) return undefined
  if (at === lf && slice[at - 1] === '\r') at -= 1
  return {
    srcStart: start + at,
    text: slice.slice(at),
    rest: normalizeNewlines(slice.slice(0, at)),
  }
}

/**
 * The line break in front of a block whose previous sibling is the text of `record` (for the editor's DOM, which must
 * follow the same rule as the source): `value` is what a duplicate writes before its copy, `rest` what the text keeps
 * when the block is deleted. Undefined when the block does not start a line of its own.
 */
export function lineBreakBefore(
  source: string,
  record: TextRecord,
): { readonly value: string; readonly rest: string } | undefined {
  if (record.virtual) return undefined
  const sep = separatorIn(source, record.start, record.end)
  return sep ? { value: normalizeNewlines(sep.text), rest: sep.rest } : undefined
}

const rangeOf = (n: WElement): SourceRange => {
  if (!n.startTag || !n.endTag) throw new Error('Mend: block without both tags')
  return { start: n.startTag.start, end: n.endTag.end }
}

const descendants = (n: WElement): WElement[] =>
  n.children.flatMap((c) => (c.kind === 'element' ? [c, ...descendants(c)] : []))

/** The id attributes in the start tags of `n` and its descendants, each with the whitespace in front of it. */
function idStrips(n: WElement, source: string): SourceRange[] {
  return [n, ...descendants(n)].flatMap((e): SourceRange[] => {
    const i = e.attrs.findIndex((a) => a.name === 'id' && a.namespace === undefined)
    const r = i >= 0 ? e.attrRanges?.[i] : undefined
    if (i < 0) return []
    if (!r || !e.startTag) throw new Error('Mend: no source range for an id attribute')
    let start = r.start
    while (start > e.startTag.start && /[ \t\n\f\r]/.test(source[start - 1] ?? '')) start -= 1
    return [{ start, end: r.end }]
  })
}

/** Copies a subtree: ranges through `f`, id attributes removed, `opId` put in front of the chains. */
function copyNode(n: WNode, f: (pos: number) => number, opId: number): WNode {
  if (n.kind === 'other') return n
  const chain = [opId, ...n.chain]
  if (n.kind === 'text') {
    const start = f(n.start)
    return { ...n, chain, start, end: n.virtual ? start : f(n.end) }
  }
  const keep = n.attrs.map((a) => !(a.name === 'id' && a.namespace === undefined))
  return {
    ...n,
    chain,
    attrs: n.attrs.filter((_, i) => keep[i]),
    ...(n.startTag ? { startTag: { start: f(n.startTag.start), end: f(n.startTag.end) } } : {}),
    ...(n.endTag ? { endTag: { start: f(n.endTag.start), end: f(n.endTag.end) } } : {}),
    ...(n.attrRanges
      ? {
          attrRanges: n.attrRanges
            .filter((_, i) => keep[i])
            .map((r) => r && { start: f(r.start), end: f(r.end) }),
        }
      : {}),
    children: n.children.map((c) => copyNode(c, f, opId)),
  }
}

/** An element with both tags whose siblings in between are whitespace texts and comments only. */
function neighbor(
  siblings: readonly WNode[],
  index: number,
  step: -1 | 1,
  source: string,
): number | undefined {
  for (let i = index + step; i >= 0 && i < siblings.length; i += step) {
    const n = siblings[i]
    if (!n) return undefined
    if (n.kind === 'element') return hasBothTags(n) ? i : undefined
    if (n.kind === 'other' && n.node.kind === 'comment') continue
    if (n.kind === 'text' && !n.virtual && ASCII_WHITESPACE.test(source.slice(n.start, n.end))) {
      continue
    }
    return undefined
  }
  return undefined
}

interface State {
  readonly source: string
  readonly tree: readonly WNode[]
}

interface Step {
  readonly state: State
  /** Patches of this step (against the source before it). */
  readonly patches: readonly Patch[]
}

class BlockError extends Error {}

function applyOp(state: State, op: BlockOp): Step {
  const { source, tree } = state
  const found = find(tree, op.target)
  const where = `${op.kind} of <${found?.node.el.tagName ?? '?'}> at ${op.target.offset}${
    op.target.copies?.length ? ` (copy ${op.target.copies.join('.')})` : ''
  }`
  if (!found) throw new BlockError(`Mend: no element for the ${where}`)
  const { node, path, ancestors } = found
  if (
    !isBlockCandidate(
      node.el,
      ancestors.map((a) => a.el),
    )
  ) {
    throw new BlockError(`Mend: the element of the ${where} is not a block`)
  }
  const parentPath = path.slice(0, -1)
  const index = path[path.length - 1] ?? 0
  const parent = parentPath.length > 0 ? ancestors[ancestors.length - 1] : undefined
  const siblings = parent ? parent.children : tree
  const range = rangeOf(node)
  const sep = separatorBefore(siblings[index - 1], source)

  if (op.kind === 'duplicate') {
    if (descendants(node).some((d) => NOT_COPIED.has(d.el.tagName))) {
      throw new BlockError(`Mend: the ${where} would copy a script`)
    }
    const strips = idStrips(node, source)
    const at = range.end
    const sepText = sep?.text ?? ''
    const kept = (from: number, to: number): string =>
      strips.reduceRight(
        (s, r) => s.slice(0, r.start - from) + s.slice(r.end - from),
        source.slice(from, to),
      )
    const text = sepText + kept(range.start, range.end)
    const removedBefore = (pos: number): number =>
      strips.filter((r) => r.end <= pos).reduce((d, r) => d + r.end - r.start, 0)
    const toCopy = (pos: number): number =>
      at + sepText.length + (pos - range.start) - removedBefore(pos)
    const shift: MapPos = (pos, side) =>
      pos > at || (pos === at && side === 'start') ? pos + text.length : pos
    const copy = copyNode(node, toCopy, op.id)
    const line: readonly WNode[] = sep
      ? [
          {
            kind: 'text',
            chain: [op.id],
            record: undefined,
            value: normalizeNewlines(sep.text),
            start: at,
            end: at + sepText.length,
            virtual: false,
          },
        ]
      : []
    const mapped = tree.map((n) => mapNode(n, shift))
    return {
      state: {
        source: source.slice(0, at) + text + source.slice(at),
        tree: updateChildren(mapped, parentPath, (children) => [
          ...children.slice(0, index + 1),
          ...line,
          copy,
          ...children.slice(index + 1),
        ]),
      },
      patches: [{ start: at, end: at, text }],
    }
  }

  if (op.kind === 'delete') {
    const from = sep ? sep.srcStart : range.start
    const length = range.end - from
    const shift: MapPos = (pos) => (pos <= from ? pos : pos >= range.end ? pos - length : from)
    const mapped = tree.map((n) => mapNode(n, shift))
    return {
      state: {
        source: source.slice(0, from) + source.slice(range.end),
        tree: updateChildren(mapped, parentPath, (children) =>
          children.flatMap((c, i): WNode[] => {
            if (i === index) return []
            if (i === index - 1 && sep && c.kind === 'text') {
              return sep.rest === '' ? [] : [{ ...c, value: sep.rest }]
            }
            return [c]
          }),
        ),
      },
      patches: [{ start: from, end: range.end, text: '' }],
    }
  }

  const other = neighbor(siblings, index, op.direction === 'up' ? -1 : 1, source)
  const otherNode = other === undefined ? undefined : siblings[other]
  if (other === undefined || otherNode?.kind !== 'element') {
    throw new BlockError(`Mend: nothing to swap with for the ${where} ${op.direction}`)
  }
  const [i1, i2] = op.direction === 'up' ? [other, index] : [index, other]
  const n1 = siblings[i1]
  const n2 = siblings[i2]
  if (n1?.kind !== 'element' || n2?.kind !== 'element') throw new BlockError('unreachable')
  const a = rangeOf(n1)
  const b = rangeOf(n2)
  const bytesA = source.slice(a.start, a.end)
  const bytesB = source.slice(b.start, b.end)
  const gapShift = bytesB.length - bytesA.length
  const moved = updateChildren(tree, parentPath, (children) =>
    children.map((c, i) =>
      i === i1
        ? shiftNode(n2, a.start - b.start)
        : i === i2
          ? shiftNode(n1, bytesB.length + (b.start - a.end))
          : i > i1 && i < i2
            ? shiftNode(c, gapShift)
            : c,
    ),
  )
  return {
    state: {
      source:
        source.slice(0, a.start) +
        bytesB +
        source.slice(a.end, b.start) +
        bytesA +
        source.slice(b.end),
      tree: moved,
    },
    patches: [
      { start: a.start, end: a.end, text: bytesB },
      { start: b.start, end: b.end, text: bytesA },
    ],
  }
}

export interface BlockOptions {
  readonly duplicate: boolean
  readonly delete: boolean
  readonly moveUp: boolean
  readonly moveDown: boolean
}

const workTrees = new WeakMap<MendDocument, readonly WNode[]>()

/**
 * What block operations are possible on the element of `doc` whose start tag begins at `offset` (by the same rules as
 * applyBlocks), or undefined when it is not a block. The result may still fail verification when saving.
 */
export function blockOptions(doc: MendDocument, offset: number): BlockOptions | undefined {
  let tree = workTrees.get(doc)
  if (!tree) {
    tree = fromDoc(doc.tree.children, doc)
    workTrees.set(doc, tree)
  }
  const found = find(tree, { offset })
  if (
    !found ||
    !isBlockCandidate(
      found.node.el,
      found.ancestors.map((a) => a.el),
    )
  )
    return undefined
  const parent = found.ancestors[found.ancestors.length - 1]
  const siblings = parent ? parent.children : tree
  const index = found.path[found.path.length - 1] ?? 0
  return {
    duplicate: !descendants(found.node).some((d) => NOT_COPIED.has(d.el.tagName)),
    delete: true,
    moveUp: neighbor(siblings, index, -1, doc.source) !== undefined,
    moveDown: neighbor(siblings, index, 1, doc.source) !== undefined,
  }
}

// --- Expected tree and the new document. ---

interface Synthetic {
  readonly text: WText
}

function toExpected(nodes: readonly WNode[], synthetic: Synthetic[]): DocNode[] {
  return nodes.map((n): DocNode => {
    if (n.kind === 'other') return n.node
    if (n.kind === 'text') {
      synthetic.push({ text: n })
      return { kind: 'text', value: n.value, recordId: synthetic.length - 1 }
    }
    return {
      kind: 'element',
      tagName: n.el.tagName,
      namespace: n.el.namespace,
      attrs: n.attrs,
      children: toExpected(n.children, synthetic),
      ...(n.el.templateContent ? { templateContent: n.el.templateContent } : {}),
    }
  })
}

const elementsOf = (nodes: readonly WNode[]): WElement[] =>
  nodes.flatMap((n) => (n.kind === 'element' ? [n, ...elementsOf(n.children)] : []))

export interface BlockSuccess {
  readonly ok: true
  /** The source after the block operations (no text edits yet). */
  readonly source: string
  /** Patches of the input source that give `source`. */
  readonly patches: readonly Patch[]
  /** The source of truth of `source`; texts and elements are found by their keys below. */
  readonly document: MendDocument
  /** instanceKey(copies, record id of the input) -> record id of `document`. */
  readonly records: ReadonlyMap<string, number>
  /** Record id of `document` -> its key (absent for line breaks written by duplicates). */
  readonly keys: ReadonlyMap<number, { readonly recordId: number; readonly copies: Chain }>
  /** instanceKey(copies, start tag offset of the input) -> start tag offset in `source`. */
  readonly elements: ReadonlyMap<string, number>
}

export type BlockResult =
  | BlockSuccess
  | {
      readonly ok: false
      readonly code: 'non-block' | 'verification-failed' | 'rebase-failed'
      readonly message: string
      readonly issues: readonly VerificationIssue[]
    }

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/** Applies block operations in order, verifies the result against the expected tree and rebuilds the document. */
export function applyBlocks(doc: MendDocument, ops: readonly BlockOp[]): BlockResult {
  const ids = ops.flatMap((o) => (o.kind === 'duplicate' ? [o.id] : []))
  if (new Set(ids).size !== ids.length) {
    return {
      ok: false,
      code: 'non-block',
      message: 'Mend: duplicate operation ids repeat',
      issues: [],
    }
  }
  let state: State = { source: doc.source, tree: fromDoc(doc.tree.children, doc) }
  let patches: readonly Patch[] = []
  try {
    for (const op of ops) {
      const step = applyOp(state, op)
      patches = composePatches(doc.source, patches, step.patches, step.state.source)
      state = step.state
    }
  } catch (error: unknown) {
    return { ok: false, code: 'non-block', message: describeError(error), issues: [] }
  }

  const { source, tree } = state
  if (applyPatches(doc.source, patches) !== source) {
    return { ok: false, code: 'non-block', message: 'Mend: block patches do not match', issues: [] }
  }
  const synthetic: Synthetic[] = []
  const expected = toExpected(tree, synthetic)
  const parsed = parseSource(source)
  const verification = verifyTree(
    doc.source,
    { mode: doc.tree.mode, children: expected },
    source,
    patches,
    parsed,
  )
  if (!verification.ok) {
    return {
      ok: false,
      code: 'verification-failed',
      message: `Block verification failed: ${verification.issues.map((i) => `${i.kind} at ${i.path}`).join('; ')}`,
      issues: verification.issues,
    }
  }

  let document: MendDocument
  try {
    document = buildDocument(
      source,
      {
        oldChildren: expected,
        expand: (id): readonly RebasePart[] | undefined => {
          const t = synthetic[id]?.text
          return t?.virtual ? [{ kind: 'virtual', anchor: t.start }] : undefined
        },
      },
      parsed,
    )
    if (
      document.records.length !== synthetic.length ||
      document.records.some(
        (r, i) => r.value !== synthetic[i]?.text.value || r.virtual !== synthetic[i]?.text.virtual,
      )
    ) {
      throw new Error('Mend: rebase failed: the texts after block operations do not line up')
    }
  } catch (error: unknown) {
    return { ok: false, code: 'rebase-failed', message: describeError(error), issues: [] }
  }

  const records = new Map<string, number>()
  const keys = new Map<number, { readonly recordId: number; readonly copies: Chain }>()
  synthetic.forEach(({ text }, i) => {
    if (!text.record) return
    records.set(instanceKey(text.chain, text.record.id), i)
    keys.set(i, { recordId: text.record.id, copies: text.chain })
  })
  const elements = new Map(
    elementsOf(tree).flatMap((e): [string, number][] =>
      e.el.startTag && e.startTag
        ? [[instanceKey(e.chain, e.el.startTag.start), e.startTag.start]]
        : [],
    ),
  )
  return { ok: true, source, patches, document, records, keys, elements }
}
