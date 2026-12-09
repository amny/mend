// The save pipeline (requirements 4.4): patch generation -> application -> verification -> next document.
import { attributePatches, hasEditableAttributes, type AttributeChange } from './attributes'
import { applyBlocks, instanceKey } from './blocks'
import { buildDocument, parseSource } from './document'
import { lineBreakMarkup } from './encodeEdit'
import { encodeInline, INLINE_TAGS, isUnchangedContent, toInlineNodes } from './inline'
import type { RebasePart } from './document'
import { applyPatches, composePatches, mapOffset } from './patch'
import type {
  AttributeEdit,
  BlockOp,
  DocElement,
  ElementRef,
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
  | 'non-block'
  /** An attribute edit is not allowed (event handlers, javascript: URLs, elements without a start tag, ...). */
  | 'invalid-attribute'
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
  /** The same for texts in copies made by block operations, by instanceKey(copies, record id). */
  readonly copyExpectedValues: ReadonlyMap<string, InlineNodes>
  /**
   * The new source of truth, keeping emptied text nodes as virtual records. Without block operations its records
   * have the ids and order of the input; with them, the order of the new tree.
   */
  readonly document: MendDocument
  /** Start tag offset in the new source of an element of the input (or of a copy); undefined when it is gone. */
  readonly mapElement: (ref: ElementRef) => number | undefined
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

type TextSaveResult =
  | Omit<SaveSuccess, 'copyExpectedValues' | 'mapElement'>
  | { readonly ok: false; readonly error: SaveError }

/**
 * @param removals  elements of the source (start tag offsets) or of copies whose tags are removed (their children
 *                  stay)
 * @param blocks    block operations (Phase 3), applied in order before the text edits. Edits and removals of texts
 *                  and elements in copies name them with `copies`.
 * @param attributes attribute changes (Phase 4), the last one per element and name wins
 */
export function prepareSave(
  doc: MendDocument,
  edits: readonly TextEdit[],
  options: SaveOptions = {},
  removals: readonly (number | ElementRef)[] = [],
  blocks: readonly BlockOp[] = [],
  attributes: readonly AttributeEdit[] = [],
): SaveResult {
  const refs = removals.map((r): ElementRef => (typeof r === 'number' ? { offset: r } : r))
  const inCopy = (copies: readonly number[] | undefined): boolean => (copies?.length ?? 0) > 0
  if (blocks.length === 0) {
    if (
      edits.some((e) => inCopy(e.copies)) ||
      refs.some((r) => inCopy(r.copies)) ||
      attributes.some((a) => inCopy(a.element.copies))
    ) {
      return fail('unknown-record', 'Edits of copies were given without block operations')
    }
    const result = prepareTextSave(
      doc,
      edits,
      options,
      refs.map((r) => r.offset),
      attributes.map((a) => ({ offset: a.element.offset, name: a.name, value: a.value })),
    )
    if (!result.ok) return result
    return {
      ...result,
      copyExpectedValues: new Map(),
      mapElement: (ref) => (inCopy(ref.copies) ? undefined : mapOffset(result.patches, ref.offset)),
    }
  }

  const blocked = applyBlocks(doc, blocks)
  if (!blocked.ok) {
    return fail(blocked.code, blocked.message, blocked.issues)
  }
  const mappedEdits: TextEdit[] = []
  for (const e of edits) {
    const id = blocked.records.get(instanceKey(e.copies, e.recordId))
    if (id === undefined) {
      return fail(
        'unknown-record',
        `Text record ${e.recordId}${inCopy(e.copies) ? ` (copy ${(e.copies ?? []).join('.')})` : ''} is gone after the block operations`,
      )
    }
    mappedEdits.push({
      recordId: id,
      value: e.value,
      ...(e.preformatted !== undefined ? { preformatted: e.preformatted } : {}),
    })
  }
  const mappedRemovals: number[] = []
  for (const r of refs) {
    const offset = blocked.elements.get(instanceKey(r.copies, r.offset))
    if (offset === undefined) {
      return fail(
        'non-removable',
        `The element at source offset ${r.offset} is gone after the block operations`,
      )
    }
    mappedRemovals.push(offset)
  }
  const mappedAttributes: OffsetChange[] = []
  for (const a of attributes) {
    const offset = blocked.elements.get(instanceKey(a.element.copies, a.element.offset))
    if (offset === undefined) {
      return fail(
        'invalid-attribute',
        `The element at source offset ${a.element.offset} is gone after the block operations`,
      )
    }
    mappedAttributes.push({ offset, name: a.name, value: a.value })
  }
  const result = prepareTextSave(
    blocked.document,
    mappedEdits,
    options,
    mappedRemovals,
    mappedAttributes,
  )
  if (!result.ok) return result
  let patches: readonly Patch[]
  try {
    patches = composePatches(doc.source, blocked.patches, result.patches, result.source)
  } catch (error: unknown) {
    return fail('patch-failed', describeError(error))
  }
  const expectedValues = new Map<number, InlineNodes>()
  const copyExpectedValues = new Map<string, InlineNodes>()
  for (const [id, content] of result.expectedValues) {
    const key = blocked.keys.get(id)
    if (!key) continue
    if (key.copies.length === 0) expectedValues.set(key.recordId, content)
    else copyExpectedValues.set(instanceKey(key.copies, key.recordId), content)
  }
  return {
    ok: true,
    source: result.source,
    patches,
    expectedValues,
    copyExpectedValues,
    document: result.document,
    mapElement: (ref) => {
      const offset = blocked.elements.get(instanceKey(ref.copies, ref.offset))
      return offset === undefined ? undefined : mapOffset(result.patches, offset)
    },
  }
}

/** An attribute change of the element whose start tag begins at `offset`. */
interface OffsetChange extends AttributeChange {
  readonly offset: number
}

/** The element whose start tag begins at `offset` and its ancestors (outermost first), when there is exactly one. */
function elementWithAncestors(
  nodes: readonly DocNode[],
  offset: number,
  ancestors: readonly DocElement[] = [],
): { readonly el: DocElement; readonly ancestors: readonly DocElement[] }[] {
  return nodes.flatMap((n) =>
    n.kind === 'element'
      ? [
          ...(n.startTag?.start === offset ? [{ el: n, ancestors }] : []),
          ...elementWithAncestors(n.children, offset, [...ancestors, n]),
        ]
      : [],
  )
}

/** The attribute changes per element (the last one per name wins) and their patches. */
function attributeEdits(
  doc: MendDocument,
  changes: readonly OffsetChange[],
  removed: ReadonlySet<number>,
): { readonly byElement: Map<number, AttributeChange[]>; readonly patches: Patch[] } {
  const byElement = new Map<number, AttributeChange[]>()
  for (const c of changes) {
    const list = (byElement.get(c.offset) ?? []).filter((x) => x.name !== c.name)
    byElement.set(c.offset, [...list, { name: c.name, value: c.value }])
  }
  const patches = [...byElement].flatMap(([offset, list]) => {
    const found = elementWithAncestors(doc.tree.children, offset)
    const [only] = found
    if (found.length !== 1 || !only || !hasEditableAttributes(only.el, only.ancestors)) {
      throw new Error(
        `Mend: the attributes of the element at source offset ${offset} cannot be edited`,
      )
    }
    if (removed.has(offset)) {
      throw new Error(`Mend: the tags of the element at source offset ${offset} are removed`)
    }
    return attributePatches(doc.source, only.el, list)
  })
  return { byElement, patches }
}

function prepareTextSave(
  doc: MendDocument,
  edits: readonly TextEdit[],
  options: SaveOptions,
  removals: readonly number[],
  attributeChanges: readonly OffsetChange[] = [],
): TextSaveResult {
  const latest = new Map(edits.map((e) => [e.recordId, e]))
  let tagPatches: Patch[]
  try {
    tagPatches = removalPatches(doc, removals)
  } catch (error: unknown) {
    return fail('non-removable', describeError(error))
  }
  const removed = new Set(removals)
  let attrs: ReturnType<typeof attributeEdits>
  try {
    attrs = attributeEdits(doc, attributeChanges, removed)
  } catch (error: unknown) {
    return fail('invalid-attribute', describeError(error))
  }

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

  const textAndTags = foldInsertions(tagPatches, patches)
  const allPatches =
    attrs.patches.length === 0
      ? textAndTags
      : [...textAndTags, ...attrs.patches].sort((a, b) => a.start - b.start || a.end - b.end)
  const finalPatches = options.fault ? injectFault(allPatches, doc) : allPatches
  let source: string
  try {
    source = applyPatches(doc.source, finalPatches)
  } catch (error: unknown) {
    return fail('patch-failed', describeError(error))
  }

  const parsed = parseSource(source)
  const verification = verifySave(
    doc,
    source,
    expectedValues,
    finalPatches,
    parsed,
    removed,
    attrs.byElement,
  )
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
