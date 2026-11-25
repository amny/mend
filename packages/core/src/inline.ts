// A text node split by new markup: <br>s (E-07) and inline elements (Phase 2). The new markup is written into the
// text node's source range; untouched characters keep their notation (encodeEdit does the work, with markers).
import { encodeEdit, type Markers } from './encodeEdit'
import type { InlineNode, InlineNodes, InlineTag, Patch, TextEdit, TextRecord } from './types'

export const INLINE_TAGS: ReadonlySet<InlineTag> = new Set<InlineTag>(['strong', 'em', 'a', 'code'])
const ATTR_NAME = /^[a-z][a-z0-9-]*$/

const text = (value: string): InlineNode => ({ kind: 'text', value })

/** Merges adjacent text nodes (they would be parsed as one). Empty texts are kept: they stand for DOM text nodes. */
export function normalizeInline(nodes: InlineNodes): InlineNodes {
  const out: InlineNode[] = []
  for (const n of nodes) {
    const node: InlineNode =
      n.kind === 'element' ? { ...n, children: normalizeInline(n.children) } : n
    const last = out[out.length - 1]
    if (node.kind === 'text' && last?.kind === 'text') {
      out[out.length - 1] = text(last.value + node.value)
      continue
    }
    out.push(node)
  }
  return out
}

/** The value of an edit as inline nodes. Lines become texts separated by <br>s. */
export function toInlineNodes(value: TextEdit['value']): InlineNodes {
  if (typeof value === 'string') return [text(value)]
  if ('nodes' in value) return normalizeInline(value.nodes)
  return value.flatMap((line, i): InlineNode[] =>
    i === 0 ? [text(line)] : [{ kind: 'br' }, text(line)],
  )
}

/** The lines of content made of top-level texts and <br>s only; undefined when it has inline elements. */
export function contentLines(nodes: InlineNodes): string[] | undefined {
  const lines: string[] = ['']
  for (const n of nodes) {
    if (n.kind === 'element') return undefined
    if (n.kind === 'br') lines.push('')
    else lines[lines.length - 1] += n.value
  }
  return lines
}

/** The text content (what the DOM shows; <br> as "\n"). */
export function contentText(nodes: InlineNodes): string {
  return nodes
    .map((n) => (n.kind === 'text' ? n.value : n.kind === 'br' ? '\n' : contentText(n.children)))
    .join('')
}

/** true when the content is the record's original value as one text. */
export function isUnchangedContent(record: TextRecord, nodes: InlineNodes): boolean {
  const [only] = nodes
  return nodes.length === 1 && only?.kind === 'text' && only.value === record.value
}

const escapeAttributeValue = (v: string): string => v.replace(/&/g, '&amp;').replace(/"/g, '&quot;')

function startTag(n: Extract<InlineNode, { kind: 'element' }>): string {
  if (!INLINE_TAGS.has(n.tagName)) {
    throw new Error(`Mend: <${String(n.tagName)}> cannot be added as an inline element`)
  }
  const names = new Set<string>()
  const attrs = n.attrs.map((a) => {
    if (a.namespace !== undefined || a.prefix !== undefined || !ATTR_NAME.test(a.name)) {
      throw new Error(`Mend: invalid attribute name "${a.name}" on a new <${n.tagName}>`)
    }
    if (names.has(a.name)) {
      throw new Error(`Mend: duplicate attribute "${a.name}" on a new <${n.tagName}>`)
    }
    names.add(a.name)
    return ` ${a.name}="${escapeAttributeValue(a.value)}"`
  })
  return `<${n.tagName}${attrs.join('')}>`
}

/** The markup of every new node, in document order (start tag, children, end tag). */
function markupsOf(nodes: InlineNodes, brMarkup: string): string[] {
  return nodes.flatMap((n): string[] => {
    if (n.kind === 'text') return []
    if (n.kind === 'br') return [brMarkup]
    return [startTag(n), ...markupsOf(n.children, brMarkup), `</${n.tagName}>`]
  })
}

/** `count` code points that occur in none of the strings (private use area). */
function unusedCodePoints(count: number, strings: readonly string[]): string[] {
  const out: string[] = []
  for (let cp = 0xe000; cp <= 0xf8ff && out.length < count; cp++) {
    const c = String.fromCodePoint(cp)
    if (strings.every((s) => !s.includes(c))) out.push(c)
  }
  if (out.length < count)
    throw new Error('Mend: not enough unused code points to mark new markup with')
  return out
}

/** The texts of the content in document order (one per DOM text node). */
export function contentTexts(nodes: InlineNodes): string[] {
  return nodes.flatMap((n) =>
    n.kind === 'text' ? [n.value] : n.kind === 'element' ? contentTexts(n.children) : [],
  )
}

export interface EncodeInlineResult {
  /** null when the content is unchanged. */
  readonly patch: Patch | null
  /** The content the patched source decodes to (same shape as the input, U+00A0 normalized). */
  readonly expected: InlineNodes
}

/**
 * Computes the patch for a text node that became `nodes` (texts, new <br>s written as `brMarkup`, new inline
 * elements). Throws if the result cannot be encoded safely.
 */
export function encodeInline(
  source: string,
  record: TextRecord,
  nodes: InlineNodes,
  preformattedHint: boolean,
  brMarkup: string,
): EncodeInlineResult {
  const content = normalizeInline(nodes)
  const [only] = content
  if (content.length === 1 && only?.kind === 'text') {
    const result = encodeEdit(source, record, only.value, preformattedHint)
    return { patch: result.patch, expected: [text(result.expectedValue)] }
  }

  const markups = [...new Set(markupsOf(content, brMarkup))]
  const codePoints = unusedCodePoints(markups.length, [record.value, ...contentTexts(content)])
  const markerOf = new Map(markups.map((m, i) => [m, codePoints[i] ?? '']))
  const markers: Markers = new Map(markups.map((m, i) => [codePoints[i] ?? '', m]))
  const marker = (markup: string): string => {
    const m = markerOf.get(markup)
    if (m === undefined) throw new Error(`Mend: no marker for ${markup}`)
    return m
  }
  const flatten = (ns: InlineNodes): string =>
    ns
      .map((n) => {
        if (n.kind === 'text') return n.value
        if (n.kind === 'br') return marker(brMarkup)
        return marker(startTag(n)) + flatten(n.children) + marker(`</${n.tagName}>`)
      })
      .join('')

  const result = encodeEdit(source, record, flatten(content), preformattedHint, markers)

  // encodeEdit only normalizes U+00A0 (one code unit for one): read the texts back at the same positions.
  const expectedFlat = result.expectedValue
  let pos = 0
  const expectMarker = (markup: string): void => {
    if (expectedFlat[pos] !== marker(markup)) {
      throw new Error(`Mend: new markup ${markup} moved while encoding text record ${record.id}`)
    }
    pos += 1
  }
  const rebuild = (ns: InlineNodes): InlineNode[] =>
    ns.map((n): InlineNode => {
      if (n.kind === 'text') {
        const value = expectedFlat.slice(pos, pos + n.value.length)
        pos += n.value.length
        return text(value)
      }
      if (n.kind === 'br') {
        expectMarker(brMarkup)
        return n
      }
      expectMarker(startTag(n))
      const children = rebuild(n.children)
      expectMarker(`</${n.tagName}>`)
      return { ...n, children }
    })
  const expected = rebuild(content)
  if (pos !== expectedFlat.length) {
    throw new Error(`Mend: encoded text record ${record.id} has an unexpected length`)
  }
  return { patch: result.patch, expected }
}
