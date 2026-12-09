// Attribute edits (Phase 4): which attributes may be changed, and the patches that change only the attribute itself
// inside the start tag (the order and spelling of the other attributes stay as they are).
import type { DocAttribute, DocElement, Patch } from './types'

const HTML_NS = 'http://www.w3.org/1999/xhtml'

/** One change of an attribute: `value` null removes it. */
export interface AttributeChange {
  readonly name: string
  readonly value: string | null
}

/** Attributes whose value is a URL: `javascript:` (and `vbscript:`) would run scripts in the saved file. */
const URL_ATTRIBUTES = new Set([
  'href',
  'src',
  'action',
  'formaction',
  'poster',
  'cite',
  'background',
  'ping',
  'data',
  'xlink:href',
])

/** Elements whose attributes are never edited: not rendered, or a different language. */
const FIXED_ANCESTORS = new Set(['head', 'template', 'svg', 'math'])

const NAME = /^[a-z_:][a-z0-9_:.-]*$/

/**
 * The scheme a browser reads from a URL (it drops leading controls and spaces, tabs and newlines), lower case, or ''.
 */
export function urlScheme(url: string): string {
  const chars = [...url].filter((c) => c !== '\t' && c !== '\n' && c !== '\r')
  const start = chars.findIndex((c) => (c.codePointAt(0) ?? 0) > 0x20)
  const rest = start < 0 ? '' : chars.slice(start).join('')
  const colon = rest.search(/[:/?#]/)
  return colon < 0 || rest[colon] !== ':' ? '' : rest.slice(0, colon).toLowerCase()
}

/** Whether an attribute (by name) can be edited at all: event handlers and srcdoc cannot. */
export function isEditableAttributeName(name: string): boolean {
  return NAME.test(name) && !name.startsWith('on') && name !== 'srcdoc'
}

/** Why a change is refused (English, for logs), or undefined when it is allowed. */
export function checkAttributeChange(change: AttributeChange): string | undefined {
  if (!NAME.test(change.name)) return `"${change.name}" is not a valid attribute name`
  if (!isEditableAttributeName(change.name)) return `the ${change.name} attribute cannot be edited`
  if (change.value === null || !URL_ATTRIBUTES.has(change.name)) return undefined
  const scheme = urlScheme(change.value)
  return scheme === 'javascript' || scheme === 'vbscript'
    ? `a ${scheme}: URL cannot be written into ${change.name}`
    : undefined
}

/** Whether the attributes of an element can be edited: an HTML element with its start tag written in the source. */
export function hasEditableAttributes(el: DocElement, ancestors: readonly DocElement[]): boolean {
  return (
    el.namespace === HTML_NS &&
    el.startTag !== undefined &&
    el.attrRanges !== undefined &&
    !FIXED_ANCESTORS.has(el.tagName) &&
    ancestors.every((a) => a.namespace === HTML_NS && !FIXED_ANCESTORS.has(a.tagName))
  )
}

/** The attributes after the changes (a new attribute goes last, as in the source). */
export function changedAttributes(
  attrs: readonly DocAttribute[],
  changes: readonly AttributeChange[],
): DocAttribute[] {
  return changes.reduce<DocAttribute[]>(
    (list, c) => {
      const i = list.findIndex((a) => a.name === c.name && a.namespace === undefined)
      if (c.value === null) return i < 0 ? list : list.filter((_, k) => k !== i)
      const next: DocAttribute = { name: c.name, value: c.value }
      return i < 0
        ? [...list, next]
        : list.map((a, k) => (k === i ? { ...a, value: c.value ?? '' } : a))
    },
    [...attrs],
  )
}

const escapeValue = (value: string, quote: '"' | "'"): string =>
  value.replaceAll('&', '&amp;').replaceAll(quote, quote === '"' ? '&quot;' : '&#39;')

/** A value that can stay without quotes (no character a browser would read differently). */
const UNQUOTED = /^[^\s"'=<>`&]+$/

/** The source of `name=value`, keeping how the attribute was written (`kept`: its name and "=" as written). */
function writeAttribute(kept: string, quote: string, value: string): string {
  if (quote === '"' || quote === "'") return `${kept}${quote}${escapeValue(value, quote)}${quote}`
  return UNQUOTED.test(value) ? `${kept}${value}` : `${kept}"${escapeValue(value, '"')}"`
}

/**
 * The patches that apply `changes` to the start tag of `el` (one change per attribute name). Throws when an
 * attribute has no source range, or a removed attribute does not exist.
 */
export function attributePatches(
  source: string,
  el: DocElement,
  changes: readonly AttributeChange[],
): Patch[] {
  const tag = el.startTag
  const ranges = el.attrRanges
  if (!tag || !ranges) throw new Error(`Mend: <${el.tagName}> has no start tag in the source`)
  const names = new Set<string>()
  const patches: Patch[] = []
  const added: string[] = []
  for (const change of changes) {
    if (names.has(change.name)) throw new Error(`Mend: ${change.name} is changed twice`)
    names.add(change.name)
    const problem = checkAttributeChange(change)
    if (problem) throw new Error(`Mend: ${problem}`)
    const i = el.attrs.findIndex((a) => a.name === change.name && a.namespace === undefined)
    const range = i >= 0 ? ranges[i] : undefined
    if (i >= 0 && !range) throw new Error(`Mend: no source range for the ${change.name} attribute`)
    if (!range) {
      if (change.value === null) throw new Error(`Mend: <${el.tagName}> has no ${change.name}`)
      added.push(` ${change.name}="${escapeValue(change.value, '"')}"`)
      continue
    }
    if (change.value === null) {
      // The attribute and the whitespace in front of it.
      let start = range.start
      while (start > tag.start && /[\t\n\f\r ]/.test(source[start - 1] ?? '')) start -= 1
      patches.push({ start, end: range.end, text: '' })
      continue
    }
    if (el.attrs[i]?.value === change.value) continue
    const raw = source.slice(range.start, range.end)
    const eq = /^[^\t\n\f\r =]+[\t\n\f\r ]*=[\t\n\f\r ]*/.exec(raw)
    const text = eq
      ? writeAttribute(eq[0], raw[eq[0].length] ?? '', change.value)
      : writeAttribute(`${raw}=`, '"', change.value)
    patches.push({ start: range.start, end: range.end, text })
  }
  if (added.length > 0) {
    // After the last attribute, or after the tag name.
    const last = ranges.reduce((end, r) => Math.max(end, r?.end ?? 0), 0)
    const name = /^<[^\t\n\f\r />]+/.exec(source.slice(tag.start, tag.end))
    if (!name) throw new Error(`Mend: the start tag of <${el.tagName}> has no name`)
    const at = Math.max(last, tag.start + name[0].length)
    patches.push({ start: at, end: at, text: added.join('') })
  }
  return patches.sort((a, b) => a.start - b.start)
}
