// Phase 2 (P2-3): removing inline elements of the source (their tags are deleted, their children stay).
import { describe, expect, it } from 'vitest'
import { isRemovableElement, prepareSave, type SaveSuccess } from '../src/save'
import type {
  DocElement,
  DocNode,
  InlineNode,
  MendDocument,
  TextEdit,
  TextRecord,
} from '../src/types'
import { loadFixture } from './helpers'

const { doc } = loadFixture('inline-format.html')
const src = doc.source

/** Start tag offset of the element whose source starts with `markup` (must be unique). */
function at(source: string, markup: string): number {
  const i = source.indexOf(markup)
  if (i < 0 || source.indexOf(markup, i + 1) >= 0) throw new Error(`${markup} not unique`)
  return i
}

function ok(result: ReturnType<typeof prepareSave>): SaveSuccess {
  if (!result.ok) throw new Error(result.error.message)
  return result
}

/** The records of an element with the given id attribute, in document order (virtual ones as null). */
function texts(d: MendDocument, id: string): (string | null)[] {
  const find = (nodes: readonly DocNode[]): DocElement | undefined => {
    for (const n of nodes) {
      if (n.kind !== 'element') continue
      if (n.attrs.some((a) => a.name === 'id' && a.value === id)) return n
      const found = find(n.children)
      if (found) return found
    }
    return undefined
  }
  const el = find(d.tree.children)
  if (!el) throw new Error(`#${id} not found`)
  const collect = (nodes: readonly DocNode[]): (string | null)[] =>
    nodes.flatMap((n) =>
      n.kind === 'text'
        ? [d.records[n.recordId]?.virtual ? null : n.value]
        : n.kind === 'element'
          ? collect(n.children)
          : [],
    )
  return collect(el.children)
}

/** The one record of #existing with exactly this value. */
function record(d: MendDocument, value: string): TextRecord {
  const found = d.records.filter(
    (r) =>
      r.value === value && !r.virtual && d.source.slice(r.start - 40, r.start).includes('existing'),
  )
  const [r] = found
  if (found.length !== 1 || !r)
    throw new Error(`expected one record "${value}", found ${found.length}`)
  return r
}

const edit = (r: TextRecord, value: string | readonly InlineNode[]): TextEdit => ({
  recordId: r.id,
  value: typeof value === 'string' ? value : { nodes: value },
})

/** Every record's source range holds the source of its value (checked through a no-op save). */
function expectConsistent(d: MendDocument): void {
  for (const r of d.records) {
    if (r.virtual || r.status !== 'editable') continue
    const last = r.segments[r.segments.length - 1]
    expect(last?.domEnd).toBe(r.value.length)
    expect(last?.srcEnd).toBe(r.end)
  }
  expect(ok(prepareSave(d, [])).source).toBe(d.source)
}

describe('removing elements of the source (P2-3)', () => {
  it('deletes only the two tags and keeps the texts as separate records', () => {
    const offset = at(src, '<strong>強調</strong>と<em>')
    const result = ok(prepareSave(doc, [], {}, [offset]))
    expect(result.source).toBe(src.replace('既存の<strong>強調</strong>と', '既存の強調と'))
    expect(result.patches).toHaveLength(2)
    expect(result.patches.every((p) => p.text === '')).toBe(true)
    // One text node in the new source, three records (as the editor's DOM still has three text nodes).
    expect(texts(result.document, 'existing').slice(0, 3)).toEqual(['既存の', '強調', 'と'])
    const piece = record(result.document, '既存の')
    expect(result.document.source.slice(piece.start, piece.end)).toBe('既存の')
    expectConsistent(result.document)
  })

  it('keeps attributes out of the result and removes elements holding other elements', () => {
    const attrs = ok(prepareSave(doc, [], {}, [at(src, '<strong class="hl"')]))
    expect(attrs.source).toBe(src.replace('<strong class="hl" data-x="1">強調</strong>', '強調'))
    const nested = ok(prepareSave(doc, [], {}, [at(src, '<strong>外側の')]))
    expect(nested.source).toBe(
      src.replace('<strong>外側の<em>内側</em>強調</strong>', '外側の<em>内側</em>強調'),
    )
    expect(texts(nested.document, 'nested')).toEqual(['外側の', '内側', '強調', 'の文。'])
    expectConsistent(nested.document)
    const inner = ok(prepareSave(doc, [], {}, [at(src, '<em>内側')]))
    expect(inner.source).toBe(src.replace('<em>内側</em>', '内側'))
    expectConsistent(inner.document)
  })

  it('removes links and code', () => {
    const result = ok(
      prepareSave(doc, [], {}, [at(src, '<a href="https://'), at(src, '<code>code()')]),
    )
    expect(result.source).toBe(
      src
        .replace('<a href="https://example.com/?a=1&amp;b=2">リンク</a>', 'リンク')
        .replace('<code>code()</code>', 'code()'),
    )
    expectConsistent(result.document)
  })

  it('refuses elements without an explicit end tag, other tags and offsets without an element', () => {
    for (const offset of [
      at(src, '<strong>強調</p>'),
      at(src, '<b>太字'),
      at(src, '<p id="plain">'),
      at(src, '普通の'),
    ]) {
      const result = prepareSave(doc, [], {}, [offset])
      expect(result.ok || result.error.code).toBe('non-removable')
    }
  })

  it('reports whether an element can be removed', () => {
    const elements = (nodes: readonly DocNode[]): DocElement[] =>
      nodes.flatMap((n) => (n.kind === 'element' ? [n, ...elements(n.children)] : []))
    const removable = elements(doc.tree.children)
      .filter(isRemovableElement)
      .map((e) => src.slice(e.startTag?.start, e.startTag?.end))
    expect(removable).toEqual([
      '<strong>',
      '<em>',
      '<code>',
      '<a href="https://example.com/?a=1&amp;b=2">',
      '<strong class="hl" data-x="1">',
      '<strong>',
      '<em>',
      '<a href="#top">',
      '<em>',
    ])
  })

  it('stops when the joined texts would be read differently (a reference completed by the next text)', () => {
    const result = prepareSave(doc, [], {}, [at(src, '<em>;T')])
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe('verification-failed')
  })

  it('combines a removal with edits inside and next to the element', () => {
    const inner = record(doc, '強調')
    const before = record(doc, '既存の')
    const offset = at(src, '<strong>強調</strong>と<em>')
    const result = ok(
      prepareSave(doc, [edit(inner, '強い調子'), edit(before, '前の')], {}, [offset]),
    )
    expect(result.source).toBe(src.replace('既存の<strong>強調</strong>と', '前の強い調子と'))
    expect(texts(result.document, 'existing').slice(0, 3)).toEqual(['前の', '強い調子', 'と'])
    expectConsistent(result.document)
  })

  it('combines a removal with a new element inside it', () => {
    const inner = record(doc, '強調')
    const offset = at(src, '<strong>強調</strong>と<em>')
    const nodes: InlineNode[] = [
      { kind: 'text', value: '強' },
      { kind: 'element', tagName: 'em', attrs: [], children: [{ kind: 'text', value: '調' }] },
      { kind: 'text', value: '' },
    ]
    const result = ok(prepareSave(doc, [edit(inner, nodes)], {}, [offset]))
    expect(result.source).toBe(
      src.replace('既存の<strong>強調</strong>と', '既存の強<em>調</em>と'),
    )
    expect(texts(result.document, 'existing').slice(0, 5)).toEqual([
      '既存の',
      '強',
      '調',
      null,
      'と',
    ])
    expectConsistent(result.document)
  })

  it('edits and removes again after a save (split records stay separate)', () => {
    const first = ok(prepareSave(doc, [], {}, [at(src, '<strong>強調</strong>と<em>')]))
    const d1 = first.document
    // Edit the middle piece only.
    const second = ok(prepareSave(d1, [edit(record(d1, '強調'), '強く')]))
    expect(second.source).toBe(first.source.replace('既存の強調と', '既存の強くと'))
    // Only the changed character of that piece is rewritten.
    const piece = record(d1, '強調')
    expect(second.patches).toEqual([{ start: piece.start + 1, end: piece.end, text: 'く' }])
    // Remove the next element: the run grows to five pieces.
    const d2 = second.document
    const third = ok(prepareSave(d2, [], {}, [at(d2.source, '<em>斜体')]))
    expect(texts(third.document, 'existing').slice(0, 5)).toEqual([
      '既存の',
      '強く',
      'と',
      '斜体',
      'と',
    ])
    expectConsistent(third.document)
  })

  it('keeps an emptied text next to removed tags as a virtual record, and can type into it later', () => {
    const offset = at(src, '<strong>強調</strong>と<em>')
    const first = ok(prepareSave(doc, [edit(record(doc, '強調'), '')], {}, [offset]))
    expect(first.source).toBe(src.replace('既存の<strong>強調</strong>と', '既存のと'))
    expect(texts(first.document, 'existing').slice(0, 3)).toEqual(['既存の', null, 'と'])
    expectConsistent(first.document)
    const virtual = first.document.records.find((r) => r.virtual && r.label.includes('p'))
    if (!virtual) throw new Error('no virtual record')
    const second = ok(prepareSave(first.document, [edit(virtual, '間')]))
    expect(second.source).toBe(src.replace('既存の<strong>強調</strong>と', '既存の間と'))
  })

  it('folds an insertion at a removed start tag into the tag patch', () => {
    // Empty the text before <strong>: its virtual record is anchored where <strong> starts.
    const first = ok(prepareSave(doc, [edit(record(doc, '既存の'), '')]))
    const d1 = first.document
    const virtual = d1.records.find((r) => r.virtual)
    if (!virtual) throw new Error('no virtual record')
    const offset = at(d1.source, '<strong>強調</strong>と<em>')
    expect(virtual.start).toBe(offset)
    const second = ok(prepareSave(d1, [edit(virtual, '新しい')], {}, [offset]))
    expect(second.source).toBe(src.replace('既存の<strong>強調</strong>と', '新しい強調と'))
    expectConsistent(second.document)
  })
})
