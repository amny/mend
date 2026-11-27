// The save pipeline (requirements 4.4): patch generation -> application -> verification -> next document.
import { buildDocument, parseSource } from './document'
import { lineBreakMarkup } from './encodeEdit'
import { encodeInline, INLINE_TAGS, isUnchangedContent, toInlineNodes } from './inline'
import type { RebasePart } from './document'
import { applyPatches, mapOffset } from './patch'
import type {
  DocElement,
  DocNode,
  InlineNode,
  InlineNodes,
  MendDocument,
  Patch,
  TextEdit,
} from './types'
import { verifySave, type VerificationIssue } from './verify'

export type SaveErrorCode =
  | 'unknown-record'
  | 'non-editable'
  | 'non-removable'
  | 'encode-failed'
  | 'patch-failed'
  | 'verification-failed'
  | 'rebase-failed'

export interface SaveError {
  readonly code: SaveErrorCode
  /** English, for logs. The UI builds its own text from code and issues. */
  readonly message: string
  readonly issues: readonly VerificationIssue[]
}

export interface SaveSuccess {
  readonly ok: true
  /** Verified new source (without BOM). Only this may be written to disk. */
  readonly source: string
  readonly patches: readonly Patch[]
  /**
   * Record id (of the document passed in) -> what the DOM should hold after saving (one text unless new <br>s or
   * inline elements were inserted).
   */
  readonly expectedValues: ReadonlyMap<number, InlineNodes>
  /** The new source of truth, keeping emptied text nodes as virtual records (same ids/order as the input). */
  readonly document: MendDocument
}

export type SaveResult = SaveSuccess | { readonly ok: false; readonly error: SaveError }

export interface SaveOptions {
  /** Test hook (AC-08): corrupt the result so that verification must fail. */
  readonly fault?: 'corrupt-structure'
}

const fail = (
  code: SaveErrorCode,
  message: string,
  issues: readonly VerificationIssue[] = [],
): SaveResult => ({
  ok: false,
  error: { code, message, issues },
})

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

function injectFault(patches: readonly Patch[], doc: MendDocument): readonly Patch[] {
  const [first, ...rest] = patches
  if (first) return [{ ...first, text: `<b>${first.text}</b>` }, ...rest]
  const target = doc.records.find((r) => r.status === 'editable')
  return target ? [{ start: target.start, end: target.start, text: '<b></b>' }] : patches
}

const HTML_NS = 'http://www.w3.org/1999/xhtml'

/**
 * true when the tags of an element of the source can be removed (Phase 2): an inline formatting element with both
 * tags written in the source.
 */
export function isRemovableElement(el: DocElement): boolean {
  return (
    el.namespace === HTML_NS &&
    (INLINE_TAGS as ReadonlySet<string>).has(el.tagName) &&
    el.startTag !== undefined &&
    el.endTag !== undefined &&
    el.startTag.end > el.startTag.start &&
    el.endTag.end > el.endTag.start
  )
}

/** The elements of the tree whose start tag begins at `offset` (one, unless the parser cloned it). */
function elementsAt(nodes: readonly DocNode[], offset: number): DocElement[] {
  return nodes.flatMap((n): DocElement[] =>
    n.kind === 'element'
      ? [...(n.startTag?.start === offset ? [n] : []), ...elementsAt(n.children, offset)]
      : [],
  )
}

/** The patches that delete the tags of the elements starting at `removals` (start tag offsets). */
function removalPatches(doc: MendDocument, removals: readonly number[]): Patch[] {
  return [...new Set(removals)].flatMap((offset): Patch[] => {
    const found = elementsAt(doc.tree.children, offset)
    const [el] = found
    if (found.length !== 1 || !el?.startTag || !el.endTag || !isRemovableElement(el)) {
      throw new Error(`Mend: the element at source offset ${offset} cannot be removed`)
    }
    return [
      { start: el.startTag.start, end: el.startTag.end, text: '' },
      { start: el.endTag.start, end: el.endTag.end, text: '' },
    ]
  })
}

/** Folds an insertion at the start of a removed tag into the tag's patch (two patches cannot share an offset). */
function foldInsertions(tagPatches: readonly Patch[], textPatches: readonly Patch[]): Patch[] {
  const folded = new Set<Patch>()
  const tags = tagPatches.map((t) => {
    const ins = textPatches.find((p) => p.start === p.end && p.start === t.start)
    if (!ins) return t
    folded.add(ins)
    return { ...t, text: ins.text + t.text }
  })
  return [...textPatches.filter((p) => !folded.has(p)), ...tags]
}

/**
 * @param removals  start tag offsets of elements of the source whose tags are removed (their children stay)
 */
export function prepareSave(
  doc: MendDocument,
  edits: readonly TextEdit[],
  options: SaveOptions = {},
  removals: readonly number[] = [],
): SaveResult {
  const latest = new Map(edits.map((e) => [e.recordId, e]))
  let tagPatches: Patch[]
  try {
    tagPatches = removalPatches(doc, removals)
  } catch (error: unknown) {
    return fail('non-removable', describeError(error))
  }
  const removed = new Set(removals)

  const patches: Patch[] = []
  const expectedValues = new Map<number, InlineNodes>()
  const markup = lineBreakMarkup(doc.source)
  for (const edit of latest.values()) {
    const record = doc.records[edit.recordId]
    if (!record) return fail('unknown-record', `Unknown text record id ${edit.recordId}`)
    const nodes = toInlineNodes(edit.value)
    if (nodes.length === 0) return fail('encode-failed', `Text record ${record.id} has no nodes`)
    if (isUnchangedContent(record, nodes)) continue
    if (record.status !== 'editable') {
      return fail(
        'non-editable',
        `Text record ${record.id} (${record.label}) is not editable (${record.status})`,
      )
    }
    try {
      const result = encodeInline(doc.source, record, nodes, edit.preformatted ?? false, markup)
      if (result.patch) patches.push(result.patch)
      expectedValues.set(record.id, result.expected)
    } catch (error: unknown) {
      return fail('encode-failed', describeError(error))
    }
  }

  const allPatches = foldInsertions(tagPatches, patches)
  const finalPatches = options.fault ? injectFault(allPatches, doc) : allPatches
  let source: string
  try {
    source = applyPatches(doc.source, finalPatches)
  } catch (error: unknown) {
    return fail('patch-failed', describeError(error))
  }

  const parsed = parseSource(source)
  const verification = verifySave(doc, source, expectedValues, finalPatches, parsed, removed)
  if (!verification.ok) {
    return fail(
      'verification-failed',
      `Verification failed: ${verification.issues.map((i) => `${i.kind} at ${i.path}`).join('; ')}`,
      verification.issues,
    )
  }

  try {
    const document = buildDocument(
      source,
      {
        oldChildren: doc.tree.children,
        expand: (id): readonly RebasePart[] | undefined => {
          const record = doc.records[id]
          if (!record) return undefined
          const content = expectedValues.get(id) ?? [{ kind: 'text', value: record.value }]
          const [only] = content
          if (content.length === 1 && only?.kind === 'text') {
            return only.value === ''
              ? [{ kind: 'virtual', anchor: mapOffset(finalPatches, record.start) }]
              : [{ kind: 'text', value: only.value }]
          }
          // Emptied texts stay as virtual nodes (also inside new elements); everything else is a new node.
          const toPart = (n: InlineNode): RebasePart =>
            n.kind === 'text'
              ? n.value === ''
                ? { kind: 'virtual' }
                : { kind: 'text', value: n.value }
              : n.kind === 'element'
                ? { kind: 'node', children: n.children.map(toPart) }
                : { kind: 'node' }
          return content.map(toPart)
        },
        removed: (el) => el.startTag !== undefined && removed.has(el.startTag.start),
      },
      parsed,
    )
    return { ok: true, source, patches: finalPatches, expectedValues, document }
  } catch (error: unknown) {
    return fail('rebase-failed', describeError(error))
  }
}
