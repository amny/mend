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
  /** The empty text of a new table cell (Phase 4): its record id in keys, negative. */
  readonly newId?: number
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

const describeRef = (op: BlockOp, node: WElement | undefined): string =>
  `${op.kind} of <${node?.el.tagName ?? '?'}> at ${op.target.offset}${
    op.target.copies?.length ? ` (copy ${op.target.copies.join('.')})` : ''
  }`

/** The element of a reference in the working tree, with what the primitives need around it. */
interface Place extends Found {
  readonly parentPath: readonly number[]
  readonly index: number
  readonly siblings: readonly WNode[]
}

function place(tree: readonly WNode[], ref: ElementRef, what: string): Place {
  const found = find(tree, ref)
  if (!found) throw new BlockError(`Mend: no element for the ${what}`)
  const parentPath = found.path.slice(0, -1)
  const parent = parentPath.length > 0 ? found.ancestors[found.ancestors.length - 1] : undefined
  return {
    ...found,
    parentPath,
    index: found.path[found.path.length - 1] ?? 0,
    siblings: parent ? parent.children : tree,
  }
}

/** Inserts `text` at `at` and the new nodes into the children of the place's parent, after child `after`. */
function insertAfter(
  state: State,
  p: Place,
  after: number,
  at: number,
  text: string,
  nodes: readonly WNode[],
): Step {
  const shift: MapPos = (pos, side) =>
    pos > at || (pos === at && side === 'start') ? pos + text.length : pos
  const mapped = state.tree.map((n) => mapNode(n, shift))
  return {
    state: {
      source: state.source.slice(0, at) + text + state.source.slice(at),
      tree: updateChildren(mapped, p.parentPath, (children) => [
        ...children.slice(0, after + 1),
        ...nodes,
        ...children.slice(after + 1),
      ]),
    },
    patches: [{ start: at, end: at, text }],
  }
}

function duplicateAt(state: State, p: Place, id: number, what: string): Step {
  const { source } = state
  const { node, index } = p
  if (descendants(node).some((d) => NOT_COPIED.has(d.el.tagName))) {
    throw new BlockError(`Mend: the ${what} would copy a script`)
  }
  const range = rangeOf(node)
  const sep = separatorBefore(p.siblings[index - 1], source)
  const strips = idStrips(node, source)
  const at = range.end
  const sepText = sep?.text ?? ''
  const kept = strips.reduceRight(
    (s, r) => s.slice(0, r.start - range.start) + s.slice(r.end - range.start),
    source.slice(range.start, range.end),
  )
  const removedBefore = (pos: number): number =>
    strips.filter((r) => r.end <= pos).reduce((d, r) => d + r.end - r.start, 0)
  const toCopy = (pos: number): number =>
    at + sepText.length + (pos - range.start) - removedBefore(pos)
  const line: WNode[] = sep ? [lineText(sep.text, at, [id])] : []
  return insertAfter(state, p, index, at, sepText + kept, [...line, copyNode(node, toCopy, id)])
}

/** A whitespace text written by an operation (not a record of the source). */
const lineText = (raw: string, start: number, chain: Chain): WText => ({
  kind: 'text',
  chain,
  record: undefined,
  value: normalizeNewlines(raw),
  start,
  end: start + raw.length,
  virtual: false,
})

function deleteAt(state: State, p: Place): Step {
  const { source, tree } = state
  const range = rangeOf(p.node)
  const sep = separatorBefore(p.siblings[p.index - 1], source)
  const from = sep ? sep.srcStart : range.start
  const length = range.end - from
  const shift: MapPos = (pos) => (pos <= from ? pos : pos >= range.end ? pos - length : from)
  const mapped = tree.map((n) => mapNode(n, shift))
  return {
    state: {
      source: source.slice(0, from) + source.slice(range.end),
      tree: updateChildren(mapped, p.parentPath, (children) =>
        children.flatMap((c, i): WNode[] => {
          if (i === p.index) return []
          if (i === p.index - 1 && sep && c.kind === 'text') {
            return sep.rest === '' ? [] : [{ ...c, value: sep.rest }]
          }
          return [c]
        }),
      ),
    },
    patches: [{ start: from, end: range.end, text: '' }],
  }
}

function moveAt(state: State, p: Place, step: -1 | 1, what: string): Step {
  const { source, tree } = state
  const { siblings, index } = p
  const other = neighbor(siblings, index, step, source)
  const otherNode = other === undefined ? undefined : siblings[other]
  if (other === undefined || otherNode?.kind !== 'element') {
    throw new BlockError(`Mend: nothing to swap with for the ${what}`)
  }
  const [i1, i2] = step < 0 ? [other, index] : [index, other]
  const n1 = siblings[i1]
  const n2 = siblings[i2]
  if (n1?.kind !== 'element' || n2?.kind !== 'element') throw new BlockError('unreachable')
  const a = rangeOf(n1)
  const b = rangeOf(n2)
  const bytesA = source.slice(a.start, a.end)
  const bytesB = source.slice(b.start, b.end)
  const gapShift = bytesB.length - bytesA.length
  const moved = updateChildren(tree, p.parentPath, (children) =>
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

// --- Tables (Phase 4) ---

const SECTIONS: ReadonlySet<string> = new Set(['thead', 'tbody', 'tfoot'])
const CELLS: ReadonlySet<string> = new Set(['td', 'th'])

const elementChildren = (n: WElement): WElement[] =>
  n.children.flatMap((c) => (c.kind === 'element' ? [c] : []))

/** The rows of a table in document order (directly in it, or in its sections). */
const rowsOf = (table: WElement): WElement[] =>
  elementChildren(table).flatMap((c) =>
    c.el.tagName === 'tr'
      ? [c]
      : SECTIONS.has(c.el.tagName)
        ? elementChildren(c).filter((r) => r.el.tagName === 'tr')
        : [],
  )

const cellsOf = (row: WElement): WElement[] =>
  elementChildren(row).filter((c) => CELLS.has(c.el.tagName))

/**
 * Whether the rows and columns of a table can be edited: an HTML table outside the contexts where blocks are
 * refused, without nested tables, colgroups, colspan or rowspan, whose rows and cells have both tags written and
 * hold only cells (and whitespace and comments), every row with the same number of cells.
 */
function isEditableTable(table: WElement, ancestors: readonly WElement[], source: string): boolean {
  if (table.el.namespace !== HTML_NS || table.el.tagName !== 'table') return false
  if (!ancestors.every((a) => a.el.namespace === HTML_NS && !BLOCKED_ANCESTORS.has(a.el.tagName))) {
    return false
  }
  const inside = descendants(table)
  if (
    inside.some(
      (d) => d.el.tagName === 'table' || d.el.tagName === 'colgroup' || d.el.tagName === 'col',
    )
  ) {
    return false
  }
  const rows = rowsOf(table)
  const width = rows[0] ? cellsOf(rows[0]).length : 0
  return (
    rows.length > 0 &&
    width > 0 &&
    rows.every(
      (row) =>
        hasBothTags(row) &&
        cellsOf(row).length === width &&
        row.children.every(
          (c) =>
            (c.kind === 'element' &&
              CELLS.has(c.el.tagName) &&
              hasBothTags(c) &&
              !c.attrs.some((a) => a.name === 'colspan' || a.name === 'rowspan')) ||
            (c.kind === 'other' && c.node.kind === 'comment') ||
            (c.kind === 'text' &&
              !c.virtual &&
              ASCII_WHITESPACE.test(source.slice(c.start, c.end))),
        ),
    )
  )
}

/** The table around a row or cell of the working tree, when its rows and columns can be edited. */
function editableTableOf(p: Found, source: string): WElement | undefined {
  const i = p.ancestors.map((a) => a.el.tagName).lastIndexOf('table')
  const table = i >= 0 ? p.ancestors[i] : undefined
  return table && isEditableTable(table, p.ancestors.slice(0, i), source) ? table : undefined
}

/** The source of an empty copy of an element: its start tag without the id attribute, and its end tag. */
function emptyCopy(
  node: WElement,
  source: string,
  at: number,
  chain: Chain,
  newId: number,
): { readonly text: string; readonly node: WElement } {
  if (!node.startTag || !node.endTag) throw new BlockError('Mend: a cell or row without both tags')
  const tag = node.startTag
  const i = node.attrs.findIndex((a) => a.name === 'id' && a.namespace === undefined)
  const r = i >= 0 ? node.attrRanges?.[i] : undefined
  if (i >= 0 && !r) throw new BlockError('Mend: no source range for an id attribute')
  let stripStart = r?.start ?? tag.end
  while (r && stripStart > tag.start && /[ \t\n\f\r]/.test(source[stripStart - 1] ?? ''))
    stripStart -= 1
  const strip = r ? { start: stripStart, end: r.end } : undefined
  const startText = strip
    ? source.slice(tag.start, strip.start) + source.slice(strip.end, tag.end)
    : source.slice(tag.start, tag.end)
  const endText = source.slice(node.endTag.start, node.endTag.end)
  const toNew = (pos: number): number =>
    at + (pos - tag.start) - (strip && pos >= strip.end ? strip.end - strip.start : 0)
  const keep = node.attrs.map((_, k) => k !== i)
  const startEnd = at + startText.length
  return {
    text: startText + endText,
    node: {
      kind: 'element',
      chain,
      el: node.el,
      attrs: node.attrs.filter((_, k) => keep[k]),
      startTag: { start: at, end: startEnd },
      endTag: { start: startEnd, end: startEnd + endText.length },
      ...(node.attrRanges
        ? {
            attrRanges: node.attrRanges
              .filter((_, k) => keep[k])
              .map((x) => x && { start: toNew(x.start), end: toNew(x.end) }),
          }
        : {}),
      children: [
        {
          kind: 'text',
          chain,
          record: undefined,
          newId,
          value: '',
          start: startEnd,
          end: startEnd,
          virtual: true,
        },
      ],
    },
  }
}

function insertRowAt(state: State, p: Place, id: number): Step {
  const { source } = state
  const row = p.node
  if (!row.endTag) throw new BlockError('Mend: a row without both tags')
  const range = rangeOf(row)
  // The line break before the row, or (for the first row of an implicit tbody) the one after it.
  const next = p.siblings[p.index + 1]
  const sep =
    separatorBefore(p.siblings[p.index - 1], source) ??
    (next?.kind === 'text' && !next.virtual ? separatorIn(source, next.start, next.end) : undefined)
  const sepText = sep?.text ?? ''
  const at = range.end
  const chain: Chain = [id, ...row.chain]
  const shell = emptyCopy(row, source, at + sepText.length, chain, 0)
  const endText = source.slice(row.endTag.start, row.endTag.end)
  const startText = shell.text.slice(0, shell.text.length - endText.length)
  // The whitespace and empty cells of the row (comments are not copied; the whitespace around them joins).
  let pos = at + sepText.length + startText.length
  let inner = ''
  const children: WNode[] = []
  let cell = 0
  for (const c of row.children) {
    if (c.kind === 'text') {
      const raw = source.slice(c.start, c.end)
      const last = children[children.length - 1]
      if (last?.kind === 'text') {
        const joined = inner.slice(last.start - (pos - inner.length)) + raw
        children[children.length - 1] = lineText(joined, last.start, last.chain)
      } else {
        children.push(lineText(raw, pos, chain))
      }
      inner += raw
      pos += raw.length
    } else if (c.kind === 'element') {
      const made = emptyCopy(c, source, pos, [id, ...c.chain], -(cell + 1))
      cell += 1
      children.push(made.node)
      inner += made.text
      pos += made.text.length
    }
  }
  const newRow: WElement = {
    ...shell.node,
    endTag: { start: pos, end: pos + endText.length },
    children,
  }
  const line: WNode[] = sep ? [lineText(sep.text, at, chain)] : []
  return insertAfter(state, p, p.index, at, sepText + startText + inner + endText, [
    ...line,
    newRow,
  ])
}

/** Runs `stepFor` on the cell of the target's column in every row of its table, in order, as one step. */
function eachCell(
  state: State,
  op: BlockOp,
  what: string,
  stepFor: (state: State, cell: Place, rowIndex: number) => Step,
): Step {
  const target = place(state.tree, op.target, what)
  const table = CELLS.has(target.node.el.tagName)
    ? editableTableOf(target, state.source)
    : undefined
  const row = target.ancestors[target.ancestors.length - 1]
  if (!table || !row)
    throw new BlockError(`Mend: the ${what} is not in a table whose columns can be edited`)
  const column = cellsOf(row).indexOf(target.node)
  const refs = rowsOf(table).map((r): ElementRef => {
    const c = cellsOf(r)[column]
    if (!c?.el.startTag) throw new BlockError(`Mend: a row has no cell for the ${what}`)
    return { offset: c.el.startTag.start, copies: c.chain }
  })
  const start = state.source
  let current = state
  let patches: readonly Patch[] = []
  refs.forEach((ref, i) => {
    const step = stepFor(current, place(current.tree, ref, what), i)
    patches = composePatches(start, patches, step.patches, step.state.source)
    current = step.state
  })
  return { state: current, patches }
}

function applyOp(state: State, op: BlockOp): Step {
  const what = describeRef(op, find(state.tree, op.target)?.node)
  const p = place(state.tree, op.target, what)
  const ancestors = p.ancestors.map((a) => a.el)
  const isRow =
    p.node.el.tagName === 'tr' &&
    hasBothTags(p.node) &&
    editableTableOf(p, state.source) !== undefined
  switch (op.kind) {
    case 'duplicate':
      if (!isBlockCandidate(p.node.el, ancestors)) {
        throw new BlockError(`Mend: the element of the ${what} is not a block`)
      }
      return duplicateAt(state, p, op.id, what)
    case 'delete': {
      if (!isBlockCandidate(p.node.el, ancestors) && !isRow) {
        throw new BlockError(`Mend: the element of the ${what} is not a block`)
      }
      const table = isRow ? editableTableOf(p, state.source) : undefined
      if (table && rowsOf(table).length <= 1)
        throw new BlockError(`Mend: the ${what} would leave no row`)
      return deleteAt(state, p)
    }
    case 'move':
      if (!isBlockCandidate(p.node.el, ancestors) && !isRow) {
        throw new BlockError(`Mend: the element of the ${what} is not a block`)
      }
      return moveAt(state, p, op.direction === 'up' ? -1 : 1, `${what} ${op.direction}`)
    case 'insertRow':
      if (!isRow)
        throw new BlockError(`Mend: the element of the ${what} is not a row of an editable table`)
      return insertRowAt(state, p, op.id)
    case 'insertColumn':
      return eachCell(state, op, what, (s, cell, rowIndex) => {
        const at = rangeOf(cell.node).end
        // The whitespace between this cell and the next one (or the previous one, for the last cell).
        const next = cell.siblings[cell.index + 1]
        const after = cell.siblings[cell.index + 2]
        const prev = cell.siblings[cell.index - 1]
        const gapNode =
          next?.kind === 'text' && after?.kind === 'element'
            ? next
            : prev?.kind === 'text'
              ? prev
              : undefined
        const gap =
          gapNode?.kind === 'text' && !gapNode.virtual
            ? s.source.slice(gapNode.start, gapNode.end)
            : ''
        const made = emptyCopy(
          cell.node,
          s.source,
          at + gap.length,
          [op.id, ...cell.node.chain],
          -(rowIndex + 1),
        )
        const nodes: WNode[] = [...(gap ? [lineText(gap, at, [op.id])] : []), made.node]
        return insertAfter(s, cell, cell.index, at, gap + made.text, nodes)
      })
    case 'deleteColumn':
      return eachCell(state, op, what, (s, cell) => {
        const row = cell.ancestors[cell.ancestors.length - 1]
        if (!row || cellsOf(row).length <= 1)
          throw new BlockError(`Mend: the ${what} would leave no cell`)
        return deleteAt(s, cell)
      })
    case 'moveColumn':
      return eachCell(state, op, what, (s, cell) =>
        moveAt(s, cell, op.direction === 'left' ? -1 : 1, `${what} ${op.direction}`),
      )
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

export type TableOptions =
  | {
      readonly kind: 'row'
      readonly insert: boolean
      readonly delete: boolean
      readonly moveUp: boolean
      readonly moveDown: boolean
    }
  | {
      readonly kind: 'cell'
      readonly insert: boolean
      readonly delete: boolean
      readonly moveLeft: boolean
      readonly moveRight: boolean
    }

/**
 * What table operations are possible on the row or cell of `doc` whose start tag begins at `offset` (by the same
 * rules as applyBlocks), or undefined when it is not a row or cell of a table whose rows and columns can be edited.
 */
export function tableOptions(doc: MendDocument, offset: number): TableOptions | undefined {
  let tree = workTrees.get(doc)
  if (!tree) {
    tree = fromDoc(doc.tree.children, doc)
    workTrees.set(doc, tree)
  }
  const found = find(tree, { offset })
  const table = found ? editableTableOf(found, doc.source) : undefined
  if (!found || !table) return undefined
  const parent = found.ancestors[found.ancestors.length - 1]
  const siblings = parent ? parent.children : tree
  const index = found.path[found.path.length - 1] ?? 0
  const can = (step: -1 | 1): boolean => neighbor(siblings, index, step, doc.source) !== undefined
  if (found.node.el.tagName === 'tr') {
    return {
      kind: 'row',
      insert: true,
      delete: rowsOf(table).length > 1,
      moveUp: can(-1),
      moveDown: can(1),
    }
  }
  if (!CELLS.has(found.node.el.tagName) || !parent) return undefined
  // A column moves only when every row has a cell to swap with (cells are checked column by column).
  const column = cellsOf(parent).indexOf(found.node)
  const width = cellsOf(parent).length
  return {
    kind: 'cell',
    insert: true,
    delete: width > 1,
    moveLeft: column > 0 && can(-1),
    moveRight: column < width - 1 && can(1),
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
  const ids = ops.flatMap((o) =>
    o.kind === 'duplicate' || o.kind === 'insertRow' || o.kind === 'insertColumn' ? [o.id] : [],
  )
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
    const recordId = text.record?.id ?? text.newId
    if (recordId === undefined) return
    records.set(instanceKey(text.chain, recordId), i)
    keys.set(i, { recordId, copies: text.chain })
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
