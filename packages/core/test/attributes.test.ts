// Phase 4 (P4-1): attribute edits as patches inside start tags.
import { describe, expect, it } from 'vitest'
import { checkAttributeChange, urlScheme } from '../src/attributes'
import { parseDocument } from '../src/document'
import { prepareSave, type SaveResult, type SaveSuccess } from '../src/save'
import type { AttributeEdit, BlockOp, ElementRef } from '../src/types'
import { loadFixture } from './helpers'

const { doc } = loadFixture('attributes.html')
const src = doc.source

function at(source: string, markup: string): number {
  const i = source.indexOf(markup)
  if (i < 0 || source.indexOf(markup, i + 1) >= 0) throw new Error(`${markup} not unique`)
  return i
}

const el = (markup: string, copies?: readonly number[]): ElementRef => ({
  offset: at(src, markup),
  ...(copies ? { copies } : {}),
})

const edit = (markup: string, name: string, value: string | null): AttributeEdit => ({
  element: el(markup),
  name,
  value,
})

function ok(result: SaveResult): SaveSuccess {
  if (!result.ok) throw new Error(result.error.message)
  return result
}

const save = (attrs: readonly AttributeEdit[], blocks: readonly BlockOp[] = []): SaveResult =>
  prepareSave(doc, [], {}, [], blocks, attrs)

/** The new source must equal the original with `from` replaced by `to` (exactly one occurrence). */
function expectReplaced(source: string, from: string, to: string): void {
  const i = at(src, from)
  expect(source).toBe(src.slice(0, i) + to + src.slice(i + from.length))
}

describe('changing values', () => {
  it('keeps double quotes, single quotes and no quotes', () => {
    expectReplaced(
      ok(save([edit('<p id="double"', 'class', 'lead')])).source,
      'class="lead note"',
      'class="lead"',
    )
    expectReplaced(
      ok(save([edit("<p id='single'", 'class', 'a "b"')])).source,
      "class='lead'",
      `class='a "b"'`,
    )
    expectReplaced(
      ok(save([edit('<p id=bare', 'class', 'wide')])).source,
      'class=lead',
      'class=wide',
    )
  })

  it('quotes an unquoted value that needs it, and escapes quotes and ampersands', () => {
    expectReplaced(
      ok(save([edit('<p id=bare', 'class', 'two words')])).source,
      'class=lead',
      'class="two words"',
    )
    expectReplaced(
      ok(save([edit('<p id="double"', 'title', 'A & "B"')])).source,
      'title="二重引用符"',
      'title="A &amp; &quot;B&quot;"',
    )
    expectReplaced(
      ok(save([edit("<p id='single'", 'title', "it's")])).source,
      "title='単一引用符'",
      "title='it&#39;s'",
    )
    // Spaces around "=" are kept.
    expectReplaced(
      ok(save([edit('<p id=bare', 'data-x', 'y')])).source,
      'data-x = "spaced"',
      'data-x = "y"',
    )
  })

  it('rewrites only the edited value of a URL with a reference; other attributes keep their references', () => {
    const result = ok(save([edit('<a id="link"', 'target', '_self')]))
    expectReplaced(result.source, 'target="_blank"', 'target="_self"')
    const href = ok(save([edit('<a id="link"', 'href', 'https://example.com/?a=1&b=3')])).source
    expectReplaced(
      href,
      'href="https://example.com/?a=1&amp;b=2"',
      'href="https://example.com/?a=1&amp;b=3"',
    )
  })

  it('gives a value to a bare attribute, and keeps the name as written', () => {
    expectReplaced(
      ok(save([edit('<input id="flag"', 'disabled', 'disabled')])).source,
      'disabled>',
      'disabled="disabled">',
    )
    expectReplaced(
      ok(save([edit('<p id="upper"', 'class', 'Other')])).source,
      'CLASS="Mixed"',
      'CLASS="Other"',
    )
  })

  it('an unchanged value writes nothing', () => {
    const result = ok(save([edit('<p id="double"', 'class', 'lead note')]))
    expect(result.patches).toEqual([])
    expect(result.source).toBe(src)
  })
})

describe('adding and removing', () => {
  it('adds after the last attribute, or after the tag name (also before "/>")', () => {
    expectReplaced(
      ok(save([edit('<img id="pic"', 'title', 'タイトル')])).source,
      'width="100">',
      'width="100" title="タイトル">',
    )
    expectReplaced(ok(save([edit('<hr/>', 'class', 'sep')])).source, '<hr/>', '<hr class="sep"/>')
  })

  it('removes the attribute with the whitespace before it', () => {
    expectReplaced(ok(save([edit('<img id="pic"', 'alt', null)])).source, ' alt="画像の説明"', '')
    expectReplaced(ok(save([edit('<input id="flag"', 'disabled', null)])).source, ' disabled>', '>')
  })

  it('several changes of one element; the last change of a name wins', () => {
    const result = ok(
      save([
        edit('<img id="pic"', 'alt', '一'),
        edit('<img id="pic"', 'width', null),
        edit('<img id="pic"', 'alt', '二'),
        edit('<img id="pic"', 'loading', 'lazy'),
      ]),
    )
    expectReplaced(
      result.source,
      '<img id="pic" src="a.png" alt="画像の説明" width="100">',
      '<img id="pic" src="a.png" alt="二" loading="lazy">',
    )
    // Saving again from the new document finds the element by its new attributes.
    const again = parseDocument(result.source)
    expect(again.source).toBe(result.document.source)
  })
})

describe('refused changes', () => {
  const refused = (attrs: readonly AttributeEdit[]): string => {
    const result = save(attrs)
    if (result.ok) throw new Error('expected a refusal')
    return result.error.code
  }

  it('event handlers, srcdoc and invalid names', () => {
    expect(refused([edit('<button id="btn"', 'onclick', 'x()')])).toBe('invalid-attribute')
    expect(refused([edit('<button id="btn"', 'onclick', null)])).toBe('invalid-attribute')
    expect(refused([edit('<div id="empty"', 'onmouseover', 'x()')])).toBe('invalid-attribute')
    expect(refused([edit('<div id="empty"', 'srcdoc', '<p>')])).toBe('invalid-attribute')
    expect(refused([edit('<div id="empty"', 'a b', 'x')])).toBe('invalid-attribute')
    expect(refused([edit('<div id="empty"', 'Class', 'x')])).toBe('invalid-attribute')
  })

  it('javascript: URLs in URL attributes (but not in other attributes)', () => {
    expect(refused([edit('<a id="link"', 'href', ' JavaScript:alert(1)')])).toBe(
      'invalid-attribute',
    )
    expect(refused([edit('<img id="pic"', 'src', 'java\tscript:x')])).toBe('invalid-attribute')
    expect(ok(save([edit('<img id="pic"', 'alt', 'javascript:x')])).source).toContain(
      'alt="javascript:x"',
    )
  })

  it('elements in SVG and in <head>, and removing an attribute that does not exist', () => {
    expect(refused([edit('<svg id="svg"', 'class', 'x')])).toBe('invalid-attribute')
    expect(refused([edit('<rect', 'width', '5')])).toBe('invalid-attribute')
    expect(refused([edit('<meta', 'charset', 'x')])).toBe('invalid-attribute')
    expect(refused([edit('<div id="empty"', 'title', null)])).toBe('invalid-attribute')
  })

  it('checkAttributeChange and urlScheme', () => {
    expect(checkAttributeChange({ name: 'href', value: 'https://a' })).toBeUndefined()
    expect(checkAttributeChange({ name: 'href', value: 'vbscript:x' })).toContain('vbscript')
    expect(checkAttributeChange({ name: 'title', value: null })).toBeUndefined()
    expect(urlScheme('  javascript:x')).toBe('javascript')
    expect(urlScheme('/path:x')).toBe('')
    expect(urlScheme('a?b:c')).toBe('')
    expect(urlScheme('mailto:a@b')).toBe('mailto')
  })
})

describe('with text edits, removals and block operations', () => {
  it('an attribute and the text of the same element', () => {
    const { doc: d } = loadFixture('attributes.html')
    const record = d.records.find((r) => r.value === '二重引用符の属性')
    if (!record) throw new Error('no record')
    const result = ok(
      prepareSave(
        d,
        [{ recordId: record.id, value: '直した' }],
        {},
        [],
        [],
        [edit('<p id="double"', 'class', 'x')],
      ),
    )
    expectReplaced(
      result.source,
      '<p id="double" class="lead note" title="二重引用符">二重引用符の属性</p>',
      '<p id="double" class="x" title="二重引用符">直した</p>',
    )
  })

  it('an attribute of a copy made by a duplicate (the copy has no id)', () => {
    const op: BlockOp = { kind: 'duplicate', id: 1, target: el('<p id="double"') }
    const result = ok(
      save([{ element: el('<p id="double"', [1]), name: 'class', value: 'copy' }], [op]),
    )
    expectReplaced(
      result.source,
      '<p id="double" class="lead note" title="二重引用符">二重引用符の属性</p>',
      '<p id="double" class="lead note" title="二重引用符">二重引用符の属性</p>\n  <p class="copy" title="二重引用符">二重引用符の属性</p>',
    )
    // Without the block operations, the copy is unknown.
    const lone = save([{ element: el('<p id="double"', [1]), name: 'class', value: 'copy' }])
    expect(lone.ok).toBe(false)
  })

  it('the attributes of an element whose tags are removed cannot change', () => {
    const d = parseDocument('<p>a <strong class="x">b</strong> c</p>')
    const offset = d.source.indexOf('<strong')
    const result = prepareSave(
      d,
      [],
      {},
      [offset],
      [],
      [{ element: { offset }, name: 'class', value: 'y' }],
    )
    expect(result.ok ? 'ok' : result.error.code).toBe('invalid-attribute')
  })

  it('verification compares the changed attributes (a fault is caught)', () => {
    const result = prepareSave(
      doc,
      [],
      { fault: 'corrupt-structure' },
      [],
      [],
      [edit('<div id="empty"', 'class', 'x')],
    )
    expect(result.ok ? 'ok' : result.error.code).toBe('verification-failed')
  })
})
