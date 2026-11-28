// Parses the source with parse5 and derives the document tree and text records (requirements 5.1-5.3).
import { parse, type DefaultTreeAdapterMap } from 'parse5'
import { decodeText } from './decodeText'
import { buildLabel, normalizeHeading, type AncestorInfo } from './label'
import type {
  DocAttribute,
  DocDocument,
  DocElement,
  DocNode,
  DocText,
  DocumentMode,
  Segment,
  SourceRange,
  MendDocument,
  TextRecord,
  TextRecordStatus,
} from './types'

type P5Node = DefaultTreeAdapterMap['node']
type P5ChildNode = DefaultTreeAdapterMap['childNode']
type P5Element = DefaultTreeAdapterMap['element']
type P5Text = DefaultTreeAdapterMap['textNode']
type P5ParentNode = DefaultTreeAdapterMap['parentNode']
type P5Template = DefaultTreeAdapterMap['template']

const HTML_NS = 'http://www.w3.org/1999/xhtml'

/** Fixed parser options (CLAUDE.md: never change these). */
export const PARSE_OPTIONS = { sourceCodeLocationInfo: true, scriptingEnabled: false } as const

/** Elements whose text is never editable (requirements 5.2 + decisions in M1). */
const EXCLUDED_TAGS = new Set([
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
])

const PREFORMATTED_TAGS = new Set(['pre', 'listing', 'textarea', 'plaintext'])
const NEWLINE_DROPPING_TAGS = new Set(['pre', 'listing', 'textarea'])
const HEADING_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6'])
const ASCII_WHITESPACE_ONLY = /^[ \t\n\f\r]*$/

/**
 * What an old text node became in the new tree: texts, other new nodes (<br>, inline elements) and virtual
 * (emptied) text nodes. A virtual part without `anchor` sits next to a new node of the same old text and is anchored
 * at its edge (or, alone in a new element, right after its start tag). `children` describes the children of a new
 * element the same way. Texts that end up next to each other were parsed as one text node and are split again at
 * their old boundaries, one record each.
 */
export type RebasePart =
  | { readonly kind: 'text'; readonly value: string }
  | { readonly kind: 'node'; readonly children?: readonly RebasePart[] }
  | { readonly kind: 'virtual'; readonly anchor?: number }

/** Old-tree counterpart used when rebuilding after a save, to keep emptied text nodes as virtual nodes. */
export interface RebaseContext {
  readonly oldChildren: readonly DocNode[]
  /** The parts an old text node became, or undefined when it is one text with its old value. */
  readonly expand: (oldRecordId: number) => readonly RebasePart[] | undefined
  /** true for an old element whose tags were removed (its children moved up into its parent). */
  readonly removed?: (oldElement: DocElement) => boolean
}

interface WalkContext {
  readonly excluded: boolean
  readonly preformatted: boolean
  readonly ancestors: readonly AncestorInfo[]
}

const statusOf = (value: string, ctx: WalkContext, mapped: boolean): TextRecordStatus =>
  ctx.excluded
    ? 'excluded-context'
    : ASCII_WHITESPACE_ONLY.test(value)
      ? 'whitespace'
      : mapped
        ? 'editable'
        : 'mapping-mismatch'

const leadingNewlineLength = (source: string, at: number): number =>
  source.startsWith('\r\n', at) ? 2 : source[at] === '\n' || source[at] === '\r' ? 1 : 0

const isElement = (n: P5Node): n is P5Element => 'tagName' in n
const isText = (n: P5Node): n is P5Text => n.nodeName === '#text'
const isTemplate = (n: P5Element): n is P5Template => n.tagName === 'template' && 'content' in n

function textContent(node: P5Node): string {
  if (isText(node)) return node.value
  if ('childNodes' in node) return node.childNodes.map(textContent).join('')
  return ''
}

function firstClass(el: P5Element): string | undefined {
  const cls = el.attrs.find((a) => a.name === 'class')?.value.trim()
  return cls ? cls.split(/\s+/)[0] : undefined
}

function toAttributes(el: P5Element): readonly DocAttribute[] {
  return el.attrs.map((a) => ({
    name: a.name,
    value: a.value,
    ...(a.namespace !== undefined ? { namespace: a.namespace } : {}),
    ...(a.prefix !== undefined ? { prefix: a.prefix } : {}),
  }))
}

type P5Location = NonNullable<P5Element['sourceCodeLocation']>

const tagRanges = (
  loc: P5Location | null | undefined,
  el: P5Element,
): {
  startTag?: SourceRange
  endTag?: SourceRange
  attrRanges?: readonly (SourceRange | undefined)[]
} => ({
  ...(loc?.startTag
    ? {
        startTag: { start: loc.startTag.startOffset, end: loc.startTag.endOffset },
        attrRanges: el.attrs.map((a) => {
          // parse5 keys the locations by the name as written (lowercased), before adjusting SVG/MathML names.
          const name = a.prefix ? `${a.prefix}:${a.name}` : a.name
          const r = loc.attrs?.[name] ?? loc.attrs?.[name.toLowerCase()]
          return r ? { start: r.startOffset, end: r.endOffset } : undefined
        }),
      }
    : {}),
  ...(loc?.endTag ? { endTag: { start: loc.endTag.startOffset, end: loc.endTag.endOffset } } : {}),
})

/** The segments of [from, to) of a text, re-based to start at 0 (identity runs may be cut). */
function sliceSegments(segments: readonly Segment[], from: number, to: number): Segment[] {
  return segments.flatMap((g): Segment[] => {
    const a = Math.max(g.domStart, from)
    const b = Math.min(g.domEnd, to)
    if (a >= b) return []
    if (g.atomic && (a !== g.domStart || b !== g.domEnd)) {
      throw new Error('Mend: rebase failed: a text boundary falls inside a character reference')
    }
    const srcStart = g.atomic ? g.srcStart : g.srcStart + (a - g.domStart)
    const srcEnd = g.atomic ? g.srcEnd : g.srcStart + (b - g.domStart)
    return [{ domStart: a - from, domEnd: b - from, srcStart, srcEnd, atomic: g.atomic }]
  })
}

export type ParsedSource = DefaultTreeAdapterMap['document']

export function parseSource(source: string): ParsedSource {
  return parse(source, PARSE_OPTIONS)
}

const DOCUMENT_MODES: Readonly<Record<string, DocumentMode>> = {
  'no-quirks': 'no-quirks',
  quirks: 'quirks',
  'limited-quirks': 'limited-quirks',
}

/**
 * Builds a MendDocument. With `rebase`, emptied nodes of the previous document are kept as virtual nodes.
 * `parsed` may be passed to reuse a parse of the same source.
 */
export function buildDocument(
  source: string,
  rebase?: RebaseContext,
  parsed: ParsedSource = parseSource(source),
): MendDocument {
  const p5doc = parsed
  const mode = DOCUMENT_MODES[p5doc.mode]
  if (!mode) throw new Error(`Mend: unknown document mode "${p5doc.mode}"`)
  const records: TextRecord[] = []
  let lastHeading: string | undefined

  const addRecord = (fields: Omit<TextRecord, 'id'>): number => {
    const id = records.length
    records.push({ id, ...fields })
    return id
  }

  /**
   * Converts a text node. `pieces` (the old texts it was made of, in order) splits it into one record per piece.
   */
  function convertText(
    node: P5Text,
    parent: P5ParentNode,
    index: number,
    ctx: WalkContext,
    pieces?: readonly string[],
  ): DocText[] {
    const loc = node.sourceCodeLocation
    const label = buildLabel(lastHeading, ctx.ancestors)
    const base = { preformatted: ctx.preformatted, label, virtual: false }
    if (!loc) {
      const id = addRecord({
        ...base,
        value: node.value,
        start: 0,
        end: 0,
        segments: [],
        status: 'mapping-mismatch',
        leadingNewlineDropped: false,
      })
      return [{ kind: 'text', value: node.value, recordId: id }]
    }
    const parentStartTagEnd =
      isElement(parent) && NEWLINE_DROPPING_TAGS.has(parent.tagName) && index === 0
        ? parent.sourceCodeLocation?.startTag?.endOffset
        : undefined
    // In <pre>/<listing>/<textarea>, parse5 sometimes includes the ignored leading newline in the location.
    const ignoredNewline =
      parentStartTagEnd === loc.startOffset ? leadingNewlineLength(source, loc.startOffset) : 0
    const start = loc.startOffset + ignoredNewline
    const decoded = decodeText(source.slice(start, loc.endOffset), start)
    const mapped = decoded.value === node.value && !decoded.markup
    if (pieces === undefined || pieces.length <= 1) {
      const id = addRecord({
        ...base,
        value: node.value,
        start,
        end: loc.endOffset,
        segments: mapped ? decoded.segments : [],
        status: statusOf(node.value, ctx, mapped),
        leadingNewlineDropped: parentStartTagEnd === start,
      })
      return [{ kind: 'text', value: node.value, recordId: id }]
    }
    // Texts that were separate nodes before (e.g. around removed tags) are one node now: one record per old text.
    if (!mapped || pieces.join('') !== node.value) {
      throw new Error('Mend: rebase failed: merged text does not match the texts it was made of')
    }
    let from = 0
    return pieces.map((value, k): DocText => {
      const to = from + value.length
      const segments = sliceSegments(decoded.segments, from, to)
      const first = segments[0]
      const last = segments[segments.length - 1]
      if (!first || !last) throw new Error('Mend: rebase failed: an empty piece of a merged text')
      from = to
      const id = addRecord({
        ...base,
        value,
        start: first.srcStart,
        end: last.srcEnd,
        segments: segments.map((g) => ({ ...g })),
        status: statusOf(value, ctx, true),
        leadingNewlineDropped: k === 0 && parentStartTagEnd === first.srcStart,
      })
      return { kind: 'text', value, recordId: id }
    })
  }

  function virtualText(
    anchor: number,
    parent: P5ParentNode,
    index: number,
    ctx: WalkContext,
  ): DocText {
    const parentStartTagEnd =
      isElement(parent) && NEWLINE_DROPPING_TAGS.has(parent.tagName) && index === 0
        ? parent.sourceCodeLocation?.startTag?.endOffset
        : undefined
    const id = addRecord({
      value: '',
      start: anchor,
      end: anchor,
      segments: [],
      status: ctx.excluded ? 'excluded-context' : 'editable',
      preformatted: ctx.preformatted,
      label: buildLabel(lastHeading, ctx.ancestors),
      virtual: true,
      leadingNewlineDropped: parentStartTagEnd === anchor,
    })
    return { kind: 'text', value: '', recordId: id }
  }

  function convertElement(
    el: P5Element,
    ctx: WalkContext,
    old: DocNode | undefined,
    plan?: readonly RebasePart[],
  ): DocElement {
    if (el.namespaceURI === HTML_NS && HEADING_TAGS.has(el.tagName)) {
      lastHeading = normalizeHeading(textContent(el)) ?? lastHeading
    }
    const childCtx: WalkContext = {
      excluded: ctx.excluded || el.namespaceURI !== HTML_NS || EXCLUDED_TAGS.has(el.tagName),
      preformatted: ctx.preformatted || PREFORMATTED_TAGS.has(el.tagName),
      ancestors: [...ctx.ancestors, { tagName: el.tagName, className: firstClass(el) }],
    }
    const oldElement = old?.kind === 'element' ? old : undefined
    const children = convertChildren(el, childCtx, oldElement?.children, plan)
    const base = {
      kind: 'element' as const,
      tagName: el.tagName,
      namespace: el.namespaceURI,
      attrs: toAttributes(el),
      children,
      ...tagRanges(el.sourceCodeLocation, el),
    }
    if (isTemplate(el)) {
      return { ...base, templateContent: el.content.childNodes.map(convertTemplateNode) }
    }
    return base
  }

  /** Template content is inert and not part of the DOM tree; it gets no records. */
  function convertTemplateNode(node: P5ChildNode): DocNode {
    if (isText(node)) return { kind: 'text', value: node.value, recordId: -1 }
    if (isElement(node)) {
      const base = {
        kind: 'element' as const,
        tagName: node.tagName,
        namespace: node.namespaceURI,
        attrs: toAttributes(node),
        children: node.childNodes.map(convertTemplateNode),
      }
      return isTemplate(node)
        ? { ...base, templateContent: node.content.childNodes.map(convertTemplateNode) }
        : base
    }
    return convertLeaf(node)
  }

  function convertLeaf(node: P5ChildNode): DocNode {
    if (node.nodeName === '#comment' && 'data' in node) return { kind: 'comment', data: node.data }
    if (node.nodeName === '#documentType' && 'name' in node) {
      return { kind: 'doctype', name: node.name, publicId: node.publicId, systemId: node.systemId }
    }
    throw new Error(`Mend: unexpected parse5 node type "${node.nodeName}"`)
  }

  function convertChildren(
    parent: P5ParentNode,
    ctx: WalkContext,
    oldChildren: readonly DocNode[] | undefined,
    /** The children of a new element, as planned by the rebase (instead of old children). */
    plan?: readonly RebasePart[],
  ): DocNode[] {
    const nodes = parent.childNodes
    const convert = (
      n: P5ChildNode,
      i: number,
      old?: DocNode,
      childPlan?: readonly RebasePart[],
    ): DocNode[] =>
      isText(n)
        ? convertText(n, parent, i, ctx)
        : isElement(n)
          ? [convertElement(n, ctx, old, childPlan)]
          : [convertLeaf(n)]
    if (!plan && (!rebase || oldChildren === undefined)) {
      return nodes.flatMap((n, i) => convert(n, i))
    }
    // Walk what the old children became: emptied old text nodes become virtual nodes, children of removed elements
    // move up, runs of texts consume one new text node, and everything else consumes one new node.
    type Item =
      | { readonly kind: 'text'; readonly value: string }
      | { readonly kind: 'node'; readonly old?: DocNode; readonly children?: readonly RebasePart[] }
      | { readonly kind: 'virtual'; readonly anchor?: number; readonly side: 'end' | 'start' }
    const fromParts = (parts: readonly RebasePart[]): Item[] =>
      parts.map((part, k): Item =>
        part.kind === 'virtual' ? { ...part, side: k > 0 ? 'end' : 'start' } : part,
      )
    const flatten = (children: readonly DocNode[]): Item[] =>
      children.flatMap((c): Item[] => {
        if (c.kind === 'text') {
          return fromParts(rebase?.expand(c.recordId) ?? [{ kind: 'text', value: c.value }])
        }
        if (c.kind === 'element' && rebase?.removed?.(c)) return flatten(c.children)
        return [{ kind: 'node', old: c }]
      })
    const items = plan ? fromParts(plan) : flatten(oldChildren ?? [])

    const out: DocNode[] = []
    let j = 0
    const next = (): P5ChildNode => {
      const node = nodes[j]
      if (!node) throw new Error('Mend: rebase failed: new tree has fewer children than expected')
      return node
    }
    const edge = (node: P5ChildNode | undefined, side: 'start' | 'end'): number => {
      const loc = node?.sourceCodeLocation
      if (!loc) throw new Error('Mend: rebase failed: no source location next to an emptied line')
      return side === 'start' ? loc.startOffset : loc.endOffset
    }
    const startTagEnd = (): number => {
      const end = isElement(parent) ? parent.sourceCodeLocation?.startTag?.endOffset : undefined
      if (end === undefined)
        throw new Error('Mend: rebase failed: no start tag around an emptied text')
      return end
    }
    // Texts of one run are one text node in the new tree. Virtual texts between them (they always have an anchor:
    // only old virtual or emptied texts sit between two texts) go after the piece they followed.
    let run: string[] = []
    let between: { readonly anchor: number; readonly after: number }[] = []
    const endRun = (): void => {
      if (run.length === 0) return
      const node = next()
      if (run.length > 1 && !isText(node)) {
        throw new Error('Mend: rebase failed: texts that should have merged are not one text node')
      }
      const texts = isText(node) ? convertText(node, parent, j, ctx, run) : convert(node, j)
      texts.forEach((t, k) => {
        out.push(t)
        between
          .filter((b) => b.after === k)
          .forEach((b) => out.push(virtualText(b.anchor, parent, out.length, ctx)))
      })
      j += 1
      run = []
      between = []
    }
    items.forEach((item, k) => {
      if (item.kind === 'text') {
        run.push(item.value)
        return
      }
      if (item.kind === 'virtual' && run.length > 0 && item.anchor !== undefined) {
        const following = items.slice(k + 1).find((r) => r.kind !== 'virtual')
        if (following?.kind === 'text') {
          between.push({ anchor: item.anchor, after: run.length - 1 })
          return
        }
      }
      endRun()
      if (item.kind === 'node') {
        out.push(...convert(next(), j, item.old, item.children))
        j += 1
        return
      }
      // An emptied text: after the previous new node, or before the next one, or alone in a new element.
      const anchor =
        item.anchor ??
        (item.side === 'end'
          ? edge(nodes[j - 1], 'end')
          : nodes[j]
            ? edge(nodes[j], 'start')
            : startTagEnd())
      out.push(virtualText(anchor, parent, out.length, ctx))
    })
    endRun()
    if (j !== nodes.length)
      throw new Error('Mend: rebase failed: new tree has more children than expected')
    return out
  }

  const rootCtx: WalkContext = { excluded: false, preformatted: false, ancestors: [] }
  const tree: DocDocument = {
    kind: 'document',
    mode,
    children: convertChildren(p5doc, rootCtx, rebase?.oldChildren),
  }
  return { source, tree, records }
}

export function parseDocument(source: string): MendDocument {
  return buildDocument(source)
}
