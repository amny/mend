import { describe, expect, it } from 'vitest'
import { parseDocument } from '../src/document'
import { contentLines, contentText, normalizeInline, toInlineNodes } from '../src/inline'
import { prepareSave, type SaveSuccess } from '../src/save'
import type { InlineNode, InlineNodes, InlineTag, MendDocument } from '../src/types'
import { diffConfinedTo, loadFixture, NBSP, recordContaining } from './helpers'

const t = (value: string): InlineNode => ({ kind: 'text', value })
const el = (tagName: InlineTag, children: InlineNodes, href?: string): InlineNode => ({
  kind: 'element',
  tagName,
  attrs: href === undefined ? [] : [{ name: 'href', value: href }],
  children,
})
const br: InlineNode = { kind: 'br' }

/** Wraps value[from, to) of the record containing `needle` in a new element. */
function wrap(
  doc: MendDocument,
  needle: string,
  part: string,
  tagName: InlineTag,
  href?: string,
): ReturnType<typeof prepareSave> {
  const record = recordContaining(doc, needle)
  const from = record.value.indexOf(part)
  if (from < 0) throw new Error(`${part} not in ${record.value}`)
  const to = from + part.length
  const nodes = [
    t(record.value.slice(0, from)),
    el(tagName, [t(part)], href),
    t(record.value.slice(to)),
  ]
  return prepareSave(doc, [{ recordId: record.id, value: { nodes } }])
}

function ok(result: ReturnType<typeof prepareSave>): SaveSuccess {
  if (!result.ok) throw new Error(result.error.message)
  return result
}

describe('inline content helpers', () => {
  it('turns strings and lines into nodes', () => {
    expect(toInlineNodes('a')).toEqual([t('a')])
    expect(toInlineNodes(['a', 'b'])).toEqual([t('a'), br, t('b')])
  })

  it('merges adjacent texts but keeps empty texts between other nodes', () => {
    expect(normalizeInline([t('a'), t('b'), el('em', [t('x'), t('y')]), t('')])).toEqual([
      t('ab'),
      el('em', [t('xy')]),
      t(''),
    ])
  })

  it('reads lines and text', () => {
    expect(contentLines([t('a'), br, t('b')])).toEqual(['a', 'b'])
    expect(contentLines([t('a'), el('em', [t('b')])])).toBeUndefined()
    expect(contentText([t('a'), el('em', [t('b'), br, t('c')])])).toBe('ab\nc')
  })
})

describe('adding inline elements (Phase 2)', () => {
  const { doc } = loadFixture('inline-format.html')
  const src = doc.source

  it.each<[InlineTag, string]>([
    ['strong', '<strong>普通の</strong>'],
    ['em', '<em>普通の</em>'],
    ['code', '<code>普通の</code>'],
  ])('wraps part of a text in <%s> and changes nothing else', (tag, markup) => {
    const result = ok(wrap(doc, '装飾のない', '普通の', tag))
    expect(result.source).toBe(src.replace('普通の', markup))
    const start = src.indexOf('普通の')
    expect(diffConfinedTo(src, result.source, start, start + '普通の'.length)).toBe(true)
    // Only the tags are new: the text between them is not rewritten.
    expect(result.patches).toEqual([{ start, end: start + '普通の'.length, text: markup }])
  })

  it('writes an escaped href for a new <a>', () => {
    const result = ok(wrap(doc, '装飾のない', '普通の', 'a', 'https://example.com/?a=1&b="2"'))
    expect(result.source).toBe(
      src.replace('普通の', '<a href="https://example.com/?a=1&amp;b=&quot;2&quot;">普通の</a>'),
    )
  })

  it('keeps references next to and inside the new element', () => {
    const copy = String.fromCodePoint(0xa9)
    const result = ok(wrap(doc, 'Tom &', `Jerry${NBSP}と ${copy}`, 'strong'))
    expect(result.source).toBe(
      src.replace('Jerry&nbsp;と &copy', '<strong>Jerry&nbsp;と &copy</strong>'),
    )
  })

  it('wraps a whole text and keeps the emptied sides as virtual records', () => {
    const record = recordContaining(doc, '装飾のない')
    const result = ok(
      prepareSave(doc, [
        { recordId: record.id, value: { nodes: [t(''), el('strong', [t(record.value)]), t('')] } },
      ]),
    )
    expect(result.source).toBe(src.replace(record.value, `<strong>${record.value}</strong>`))
    expect(result.expectedValues.get(record.id)).toEqual([
      t(''),
      el('strong', [t(record.value)]),
      t(''),
    ])
    // The old record keeps its id as a virtual (emptied) record; the wrapped text is a new record.
    const next = result.document
    expect(next.records[record.id]).toMatchObject({ value: '', virtual: true })
    expect(next.records.filter((r) => r.value === record.value)).toHaveLength(1)
    // Saving the new document without edits keeps it byte for byte.
    expect(ok(prepareSave(next, [])).source).toBe(result.source)
  })

  it('keeps emptied texts inside new elements as virtual records after saving', () => {
    const record = recordContaining(doc, '装飾のない')
    const nodes = [
      t('装飾のない'),
      el('em', [t('普通の'), el('code', [t('段落')]), t('')]),
      t('です。'),
      el('strong', [t('')]),
      t(''),
    ]
    const result = ok(prepareSave(doc, [{ recordId: record.id, value: { nodes } }]))
    expect(result.source).toBe(
      src.replace(
        '装飾のない普通の段落です。',
        '装飾のない<em>普通の<code>段落</code></em>です。<strong></strong>',
      ),
    )
    const p = result.document.tree.children
      .flatMap((n) => (n.kind === 'element' ? n.children : []))
      .flatMap((n) => (n.kind === 'element' && n.tagName === 'body' ? n.children : []))
      .find((n) => n.kind === 'element' && n.attrs.some((a) => a.value === 'plain'))
    if (p?.kind !== 'element') throw new Error('no #plain')
    const shape = (n: (typeof p.children)[number]): unknown =>
      n.kind === 'text'
        ? result.document.records[n.recordId]?.virtual
          ? 'virtual'
          : n.value
        : n.kind === 'element'
          ? { [n.tagName]: n.children.map(shape) }
          : n.kind
    expect(p.children.map(shape)).toEqual([
      '装飾のない',
      { em: ['普通の', { code: ['段落'] }, 'virtual'] },
      'です。',
      { strong: ['virtual'] },
      'virtual',
    ])
    expect(ok(prepareSave(result.document, [])).source).toBe(result.source)
  })

  it('nests new elements and combines them with new <br>s', () => {
    const record = recordContaining(doc, '装飾のない')
    const nodes = [
      t('装飾'),
      el('strong', [t('の'), el('em', [t('ない')]), br, t('普通')]),
      t('の段落です。'),
    ]
    const result = ok(prepareSave(doc, [{ recordId: record.id, value: { nodes } }]))
    expect(result.source).toBe(
      src.replace(
        '装飾のない普通の段落です。',
        '装飾<strong>の<em>ない</em><br />普通</strong>の段落です。',
      ),
    )
  })

  it('uses the <br> notation of the file inside new elements', () => {
    const record = recordContaining(doc, 'の後ろ')
    const nodes = [t(''), el('em', [t('の'), br, t('後ろ')])]
    const result = ok(prepareSave(doc, [{ recordId: record.id, value: { nodes } }]))
    expect(result.source).toBe(src.replace('の後ろ</p>', '<em>の<br />後ろ</em></p>'))
  })

  it('wraps text inside an existing element (nested formatting)', () => {
    const result = ok(wrap(doc, '外側の', '外側', 'em'))
    expect(result.source).toBe(src.replace('<strong>外側の', '<strong><em>外側</em>の'))
  })

  it('wraps preformatted text without touching its line breaks', () => {
    const result = ok(wrap(doc, '整形済み', '\n  テキスト', 'code'))
    expect(result.source).toBe(
      src.replace('整形済み\n  テキスト', '整形済み<code>\n  テキスト</code>'),
    )
  })

  it('refuses a new <a> inside an existing <a> (the parser would move it)', () => {
    const result = wrap(doc, 'リンクの中の文', '中の', 'a', '#x')
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe('verification-failed')
  })

  it('refuses tags that are not inline formatting tags', () => {
    const record = recordContaining(doc, '装飾のない')
    const nodes = [el('div' as unknown as InlineTag, [t(record.value)])]
    const result = prepareSave(doc, [{ recordId: record.id, value: { nodes } }])
    expect(result.ok || result.error.code).toBe('encode-failed')
  })

  it('refuses invalid attribute names', () => {
    const record = recordContaining(doc, '装飾のない')
    const nodes: InlineNodes = [
      { kind: 'element', tagName: 'a', attrs: [{ name: 'on"x', value: '' }], children: [t('a')] },
    ]
    const result = prepareSave(doc, [{ recordId: record.id, value: { nodes } }])
    expect(result.ok || result.error.code).toBe('encode-failed')
  })

  it('gives back the original bytes when the content is the original text again', () => {
    const record = recordContaining(doc, '装飾のない')
    const result = ok(
      prepareSave(doc, [{ recordId: record.id, value: { nodes: [t(record.value)] } }]),
    )
    expect(result.source).toBe(src)
    expect(result.patches).toEqual([])
  })

  it('normalizes a lone typed U+00A0 inside a new element', () => {
    const record = recordContaining(doc, '装飾のない')
    const nodes = [t('装飾の'), el('strong', [t(`な${NBSP}い`)]), t('普通の段落です。')]
    const result = ok(prepareSave(doc, [{ recordId: record.id, value: { nodes } }]))
    expect(result.source).toBe(src.replace('装飾のない', '装飾の<strong>な い</strong>'))
    expect(result.expectedValues.get(record.id)).toEqual([
      t('装飾の'),
      el('strong', [t('な い')]),
      t('普通の段落です。'),
    ])
  })

  it('works on a parsed string with CRLF line endings too', () => {
    const crlf = '<!doctype html>\r\n<p>one\r\ntwo</p>\r\n'
    const d = parseDocument(crlf)
    const result = ok(wrap(d, 'one', 'two', 'strong'))
    expect(result.source).toBe('<!doctype html>\r\n<p>one\r\n<strong>two</strong></p>\r\n')
  })
})
