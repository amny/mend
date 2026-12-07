// Phase 3 (P3-1): block operations (duplicate, delete, move) as whole ranges of the source.
import { describe, expect, it } from 'vitest'
import { blockOptions, instanceKey, isBlockCandidate, lineBreakBefore } from '../src/blocks'
import { applyPatches, composePatches } from '../src/patch'
import { prepareSave, type SaveResult, type SaveSuccess } from '../src/save'
import type {
  BlockOp,
  DocElement,
  DocNode,
  ElementRef,
  InlineNode,
  MendDocument,
  Patch,
  TextEdit,
  TextRecord,
} from '../src/types'
import { loadFixture } from './helpers'

const { doc } = loadFixture('blocks.html')
const src = doc.source

/** Start tag offset of the element whose source starts with `markup` (must be unique). */
function at(source: string, markup: string): number {
  const i = source.indexOf(markup)
  if (i < 0 || source.indexOf(markup, i + 1) >= 0) throw new Error(`${markup} not unique`)
  return i
}

const ref = (markup: string, copies?: readonly number[]): ElementRef => ({
  offset: at(src, markup),
  ...(copies ? { copies } : {}),
})

function ok(result: SaveResult): SaveSuccess {
  if (!result.ok) throw new Error(result.error.message)
  return result
}

const save = (
  ops: readonly BlockOp[],
  edits: readonly TextEdit[] = [],
  removals: readonly (number | ElementRef)[] = [],
  d: MendDocument = doc,
): SaveResult => prepareSave(d, edits, {}, removals, ops)

/** The one record (not virtual) with exactly this value. */
function record(d: MendDocument, value: string): TextRecord {
  const found = d.records.filter((r) => r.value === value && !r.virtual)
  const [r] = found
  if (found.length !== 1 || !r)
    throw new Error(`expected one record "${value}", found ${found.length}`)
  return r
}

/** Every editable record's source range holds the source of its value, and a no-op save keeps the source. */
function expectConsistent(d: MendDocument): void {
  for (const r of d.records) {
    if (r.virtual || r.status !== 'editable') continue
    const last = r.segments[r.segments.length - 1]
    expect(last?.domEnd).toBe(r.value.length)
    expect(last?.srcEnd).toBe(r.end)
  }
  expect(ok(prepareSave(d, [])).source).toBe(d.source)
}

const failure = (result: SaveResult): string => (result.ok ? 'ok' : result.error.code)

describe('duplicating blocks', () => {
  it('inserts a copy after the element on a line of its own, with the same indentation', () => {
    const result = ok(save([{ kind: 'duplicate', id: 1, target: ref('<li>一つ目') }]))
    expect(result.source).toBe(
      src.replace('<li>一つ目の項目</li>', '<li>一つ目の項目</li>\n    <li>一つ目の項目</li>'),
    )
    expect(result.patches).toEqual([
      {
        start: at(src, '<li>一つ目') + '<li>一つ目の項目</li>'.length,
        end: at(src, '<li>一つ目') + '<li>一つ目の項目</li>'.length,
        text: '\n    <li>一つ目の項目</li>',
      },
    ])
    expectConsistent(result.document)
  })

  it('removes id attributes from the copy and keeps class and references as written', () => {
    const li = ok(save([{ kind: 'duplicate', id: 1, target: ref('<li class="item"') }]))
    expect(li.source).toBe(
      src.replace(
        '<li class="item" id="second">二つ目 &amp; 項目</li>',
        '<li class="item" id="second">二つ目 &amp; 項目</li>\n    <li class="item">二つ目 &amp; 項目</li>',
      ),
    )
    const card = ok(
      save([{ kind: 'duplicate', id: 1, target: ref('<div class="card" id="card-a">') }]),
    )
    const cardA = [
      '<div class="card" id="card-a">',
      '      <h3 id="card-a-title">カードA</h3>',
      '      <p>カードAの<strong>本文</strong>。</p>',
      '    </div>',
    ].join('\n')
    expect(card.source).toBe(
      src.replace(
        cardA,
        `${cardA}\n    ${cardA.replace(' id="card-a"', '').replace(' id="card-a-title"', '')}`,
      ),
    )
    expectConsistent(card.document)
  })

  it('puts the copy right after an element that does not start a line', () => {
    const result = ok(save([{ kind: 'duplicate', id: 1, target: ref('<li>詰めた一') }]))
    expect(result.source).toBe(
      src.replace('<li>詰めた一</li>', '<li>詰めた一</li><li>詰めた一</li>'),
    )
    expectConsistent(result.document)
  })

  it('keeps CRLF and tabs of the line before the element', () => {
    const { doc: crlf } = loadFixture('crlf.html')
    const offset = at(crlf.source, '<li>末尾に空白')
    const result = ok(
      prepareSave(crlf, [], {}, [], [{ kind: 'duplicate', id: 1, target: { offset } }]),
    )
    expect(result.source).toBe(
      crlf.source.replace(
        '<li>末尾に空白 </li>',
        '<li>末尾に空白 </li>\r\n\t\t\t<li>末尾に空白 </li>',
      ),
    )
    expectConsistent(result.document)
  })
})

describe('deleting blocks', () => {
  it('removes the element with the line break and indentation before it', () => {
    const first = ok(save([{ kind: 'delete', target: ref('<li>一つ目') }]))
    expect(first.source).toBe(src.replace('\n    <li>一つ目の項目</li>', ''))
    const last = ok(save([{ kind: 'delete', target: ref('<li>三つ目') }]))
    expect(last.source).toBe(src.replace('\n    <li>三つ目の項目</li>', ''))
    expectConsistent(first.document)
    expectConsistent(last.document)
  })

  it('removes every item of a list, leaving the line of the end tag', () => {
    const result = ok(
      save([
        { kind: 'delete', target: ref('<li>一つ目') },
        { kind: 'delete', target: ref('<li class="item"') },
        { kind: 'delete', target: ref('<li>三つ目') },
      ]),
    )
    expect(result.source).toBe(
      src.replace(/<ul id="list">[\s\S]*?<\/ul>/, '<ul id="list">\n  </ul>'),
    )
    expectConsistent(result.document)
  })

  it('removes only the element when it does not start a line', () => {
    const result = ok(save([{ kind: 'delete', target: ref('<li>詰めた二') }]))
    expect(result.source).toBe(src.replace('<li>詰めた二</li>', ''))
    expectConsistent(result.document)
  })
})

describe('moving blocks', () => {
  it('swaps the element with its neighbour and leaves the whitespace in place', () => {
    const down = ok(save([{ kind: 'move', target: ref('<li>一つ目'), direction: 'down' }]))
    expect(down.source).toBe(
      src.replace(
        '<li>一つ目の項目</li>\n    <li class="item" id="second">二つ目 &amp; 項目</li>',
        '<li class="item" id="second">二つ目 &amp; 項目</li>\n    <li>一つ目の項目</li>',
      ),
    )
    expect(down.patches).toHaveLength(2)
    expectConsistent(down.document)
    const up = ok(save([{ kind: 'move', target: ref('<li class="item"'), direction: 'up' }]))
    expect(up.source).toBe(down.source)
  })

  it('moves across comments, which stay where they are', () => {
    const result = ok(
      save([{ kind: 'move', target: ref('<div class="card">\n'), direction: 'up' }]),
    )
    const a = src.slice(at(src, '<div class="card" id="card-a">'), at(src, '\n    <!--'))
    const b = src.slice(
      at(src, '<div class="card">\n'),
      at(src, '<div class="card">\n') +
        src.slice(at(src, '<div class="card">\n')).indexOf('</div>') +
        6,
    )
    expect(result.source).toBe(
      src.replace(
        `${a}\n    <!-- カードの区切り -->\n    ${b}`,
        `${b}\n    <!-- カードの区切り -->\n    ${a}`,
      ),
    )
    expectConsistent(result.document)
  })

  it('moves elements written next to each other', () => {
    const result = ok(save([{ kind: 'move', target: ref('<li>詰めた二'), direction: 'up' }]))
    expect(result.source).toBe(
      src.replace('<li>詰めた一</li><li>詰めた二</li>', '<li>詰めた二</li><li>詰めた一</li>'),
    )
  })
})

describe('refusing block operations', () => {
  it('refuses elements that are not blocks or lack an end tag, tables, scripts in copies and texts in the way', () => {
    expect(failure(save([{ kind: 'move', target: ref('<li>一つ目'), direction: 'up' }]))).toBe(
      'non-block',
    )
    expect(failure(save([{ kind: 'move', target: ref('<li>三つ目'), direction: 'down' }]))).toBe(
      'non-block',
    )
    expect(failure(save([{ kind: 'delete', target: ref('<p>終了タグのない') }]))).toBe('non-block')
    expect(failure(save([{ kind: 'delete', target: ref('<p>表の中') }]))).toBe('non-block')
    expect(failure(save([{ kind: 'delete', target: ref('<strong>') }]))).toBe('non-block')
    expect(failure(save([{ kind: 'duplicate', id: 1, target: ref('<div id="scripted">') }]))).toBe(
      'non-block',
    )
    expect(failure(save([{ kind: 'move', target: ref('<p>前の段落'), direction: 'down' }]))).toBe(
      'non-block',
    )
    expect(failure(save([{ kind: 'delete', target: { offset: 1 } }]))).toBe('non-block')
    expect(
      failure(
        save([
          { kind: 'duplicate', id: 1, target: ref('<li>一つ目') },
          { kind: 'duplicate', id: 1, target: ref('<li>一つ目') },
        ]),
      ),
    ).toBe('non-block')
    // An operation on a deleted element.
    expect(
      failure(
        save([
          { kind: 'delete', target: ref('<li>一つ目') },
          { kind: 'move', target: ref('<li>一つ目'), direction: 'down' },
        ]),
      ),
    ).toBe('non-block')
  })

  it('reports block candidates', () => {
    const walk = (nodes: readonly DocNode[], ancestors: readonly DocElement[]): string[] =>
      nodes.flatMap((n) =>
        n.kind === 'element'
          ? [
              ...(isBlockCandidate(n, ancestors)
                ? [src.slice(n.startTag?.start, n.startTag?.end)]
                : []),
              ...walk(n.children, [...ancestors, n]),
            ]
          : [],
      )
    expect(walk(doc.tree.children, [])).toEqual([
      '<li>',
      '<li class="item" id="second">',
      '<li>',
      '<li>',
      '<li>',
      '<div class="grid">',
      '<div class="card" id="card-a">',
      '<h3 id="card-a-title">',
      '<p>',
      '<div class="card">',
      '<h3>',
      '<p>',
      '<section id="sec">',
      '<h2>',
      '<p>',
      '<p>',
      '<div id="implied">',
      '<p>',
      '<div id="scripted">',
      '<p>',
      '<div id="between">',
      '<p>',
      '<p>',
    ])
  })
})

describe('block operations with text edits', () => {
  const edit = (
    r: TextRecord,
    value: string | readonly InlineNode[],
    copies?: readonly number[],
  ): TextEdit => ({
    recordId: r.id,
    value: typeof value === 'string' ? value : { nodes: value },
    ...(copies ? { copies } : {}),
  })

  it('edits the source element and its copy separately (a copy starts from the source as written)', () => {
    const first = record(doc, '一つ目の項目')
    const result = ok(
      save(
        [{ kind: 'duplicate', id: 7, target: ref('<li>一つ目') }],
        [edit(first, '最初の項目'), edit(first, '複製した項目', [7])],
      ),
    )
    expect(result.source).toBe(
      src.replace('<li>一つ目の項目</li>', '<li>最初の項目</li>\n    <li>複製した項目</li>'),
    )
    expect(result.expectedValues.get(first.id)).toEqual([{ kind: 'text', value: '最初の項目' }])
    expect(result.copyExpectedValues.get(instanceKey([7], first.id))).toEqual([
      { kind: 'text', value: '複製した項目' },
    ])
    expectConsistent(result.document)
  })

  it('carries edits, new elements and removals inside moved elements and copies', () => {
    const body = record(doc, 'カードAの')
    const strong = ref('<strong>本文')
    const result = ok(
      save(
        [
          { kind: 'duplicate', id: 1, target: ref('<div class="card" id="card-a">') },
          { kind: 'move', target: ref('<div class="card" id="card-a">', [1]), direction: 'down' },
        ],
        [
          edit(body, [
            { kind: 'text', value: 'カード' },
            { kind: 'element', tagName: 'em', attrs: [], children: [{ kind: 'text', value: 'A' }] },
            { kind: 'text', value: 'の' },
          ]),
        ],
        [{ offset: strong.offset, copies: [1] }],
      ),
    )
    const lines = result.source.split('\n')
    const cards = lines.filter((l) => l.includes('<p>カード'))
    // Source card (edited) first, then card B (moved up past the copy), then the copy (strong removed).
    expect(cards).toEqual([
      '      <p>カード<em>A</em>の<strong>本文</strong>。</p>',
      '      <p>カードBの本文。</p>',
      '      <p>カードAの本文。</p>',
    ])
    expect(result.source).toContain(
      '<!-- カードの区切り -->\n    <div class="card">\n      <h3>カードA</h3>',
    )
    expectConsistent(result.document)
  })

  it('copies a copy (two ids) and finds elements by their keys after saving', () => {
    const first = record(doc, '一つ目の項目')
    const result = ok(
      save(
        [
          { kind: 'duplicate', id: 1, target: ref('<li>一つ目') },
          { kind: 'duplicate', id: 2, target: ref('<li>一つ目', [1]) },
        ],
        [edit(first, '孫', [2, 1])],
      ),
    )
    expect(result.source).toBe(
      src.replace(
        '<li>一つ目の項目</li>',
        '<li>一つ目の項目</li>\n    <li>一つ目の項目</li>\n    <li>孫</li>',
      ),
    )
    const offset = result.mapElement(ref('<li>一つ目', [2, 1]))
    expect(offset).toBe(result.source.indexOf('<li>孫'))
    expect(result.mapElement(ref('<li>三つ目'))).toBe(result.source.indexOf('<li>三つ目'))
    expect(result.mapElement({ offset: at(src, '<li>一つ目'), copies: [9] })).toBeUndefined()
  })

  it('refuses edits of texts that were deleted', () => {
    const first = record(doc, '一つ目の項目')
    const result = save([{ kind: 'delete', target: ref('<li>一つ目') }], [edit(first, 'x')])
    expect(failure(result)).toBe('unknown-record')
    expect(failure(prepareSave(doc, [edit(first, 'x', [1])]))).toBe('unknown-record')
  })

  it('keeps emptied texts as virtual records through moves and copies, and saves again', () => {
    const second = record(doc, '段落二。')
    const first = ok(prepareSave(doc, [{ recordId: second.id, value: '' }]))
    const d1 = first.document
    const virtual = d1.records.find((r) => r.virtual)
    if (!virtual) throw new Error('no virtual record')
    const p2 = at(d1.source, '<p></p>')
    const moved = ok(
      save(
        [
          { kind: 'move', target: { offset: p2 }, direction: 'up' },
          { kind: 'duplicate', id: 3, target: { offset: p2 } },
        ],
        [{ recordId: virtual.id, value: '移動した' }],
        [],
        d1,
      ),
    )
    expect(moved.source).toBe(
      d1.source.replace(
        '<p>段落一。</p>\n    <p></p>',
        '<p>移動した</p>\n    <p></p>\n    <p>段落一。</p>',
      ),
    )
    expect(moved.document.records.filter((r) => r.virtual)).toHaveLength(1)
    expectConsistent(moved.document)
  })

  it('saves again after block operations (the new document is a plain source of truth)', () => {
    const first = ok(save([{ kind: 'duplicate', id: 1, target: ref('<li>三つ目') }]))
    const d1 = first.document
    const copies = d1.records.filter((r) => r.value === '三つ目の項目')
    expect(copies).toHaveLength(2)
    const [, copy] = copies
    if (!copy) throw new Error('no copy')
    const second = ok(
      prepareSave(
        d1,
        [{ recordId: copy.id, value: '四つ目の項目' }],
        {},
        [],
        [{ kind: 'move', target: { offset: copy.start - 4 }, direction: 'up' }],
      ),
    )
    expect(second.source).toBe(
      src.replace('<li>三つ目の項目</li>', '<li>四つ目の項目</li>\n    <li>三つ目の項目</li>'),
    )
    expectConsistent(second.document)
  })
})

describe('composing patches', () => {
  const run = (a: string, p1: readonly Patch[], p2: readonly Patch[]): string => {
    const b = applyPatches(a, p1)
    const c = applyPatches(b, p2)
    const composed = composePatches(a, p1, p2, c)
    expect(applyPatches(a, composed)).toBe(c)
    return c
  }

  it('moves separate patches back and merges touching or overlapping ones', () => {
    const a = 'abcdefghij'
    expect(run(a, [{ start: 2, end: 4, text: 'XYZ' }], [{ start: 7, end: 8, text: '' }])).toBe(
      'abXYZefhij',
    )
    expect(run(a, [{ start: 2, end: 4, text: 'XYZ' }], [{ start: 3, end: 6, text: 'q' }])).toBe(
      'abXqfghij',
    )
    expect(run(a, [{ start: 5, end: 5, text: '__' }], [{ start: 7, end: 7, text: '!' }])).toBe(
      'abcde__!fghij',
    )
    expect(run(a, [{ start: 5, end: 5, text: '__' }], [{ start: 5, end: 5, text: '!' }])).toBe(
      'abcde!__fghij',
    )
    expect(
      run(
        a,
        [
          { start: 0, end: 2, text: 'ji' },
          { start: 8, end: 10, text: 'ab' },
        ],
        [{ start: 1, end: 9, text: '-' }],
      ),
    ).toBe('j-b')
    expect(composePatches(a, [], [{ start: 1, end: 2, text: 'B' }], 'aBcdefghij')).toEqual([
      { start: 1, end: 2, text: 'B' },
    ])
  })
})

describe('helpers for the editor', () => {
  it('blockOptions follows the rules of the block operations', () => {
    expect(blockOptions(doc, at(src, '<li>一つ目'))).toEqual({
      duplicate: true,
      delete: true,
      moveUp: false,
      moveDown: true,
    })
    expect(blockOptions(doc, at(src, '<div id="scripted">'))).toMatchObject({ duplicate: false })
    expect(blockOptions(doc, at(src, '<p>前の段落'))).toMatchObject({ moveDown: false })
    expect(blockOptions(doc, at(src, '<p>終了タグのない'))).toBeUndefined()
    expect(blockOptions(doc, at(src, '<p>表の中'))).toBeUndefined()
  })

  it('lineBreakBefore gives the line break a duplicate writes and what a deletion keeps', () => {
    const before = (markup: string): TextRecord => {
      const offset = at(src, markup)
      const r = doc.records.find((x) => x.end === offset)
      if (!r) throw new Error(`no text before ${markup}`)
      return r
    }
    expect(lineBreakBefore(src, before('<li>一つ目'))).toEqual({ value: '\n    ', rest: '' })
    expect(lineBreakBefore(src, before('<p>後の段落'))).toBeUndefined()
    const { doc: crlf } = loadFixture('crlf.html')
    const offset = at(crlf.source, '<li>末尾に空白')
    const r = crlf.records.find((x) => x.end === offset)
    if (!r) throw new Error('no text before the item')
    expect(lineBreakBefore(crlf.source, r)).toEqual({ value: '\n\t\t\t', rest: '' })
  })
})
