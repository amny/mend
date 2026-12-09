// Phase 4 (P4-1): rows and columns of tables as block operations.
import { describe, expect, it } from 'vitest'
import { instanceKey, tableOptions } from '../src/blocks'
import { prepareSave, type SaveResult, type SaveSuccess } from '../src/save'
import type { BlockOp, ElementRef, TextEdit } from '../src/types'
import { loadFixture } from './helpers'

const { doc } = loadFixture('tables.html')
const src = doc.source

function at(markup: string, from = 0): number {
  const i = src.indexOf(markup, from)
  if (i < 0) throw new Error(`${markup} not found`)
  return i
}

function unique(markup: string): number {
  const i = at(markup)
  if (src.indexOf(markup, i + 1) >= 0) throw new Error(`${markup} not unique`)
  return i
}

const ref = (offset: number, copies?: readonly number[]): ElementRef => ({
  offset,
  ...(copies ? { copies } : {}),
})

function ok(result: SaveResult): SaveSuccess {
  if (!result.ok) throw new Error(result.error.message)
  return result
}

const save = (ops: readonly BlockOp[], edits: readonly TextEdit[] = []): SaveResult =>
  prepareSave(doc, edits, {}, [], ops)

/** The source of a table (by its id) in a source. */
function table(source: string, id: string): string {
  const start = source.indexOf(`<table id="${id}"`)
  return source.slice(start, source.indexOf('</table>', start) + '</table>'.length)
}

const rowA = unique('<tr id="row-a"')
const rowB = at('<tr>', at('<tbody>'))
const headRow = at('<tr><th>')
const cellA1 = unique('<td id="cell-a1"')
const cellA2 = at('<td class="num">')
const implicitRow1 = unique('<tr><td>一')
const implicitCell1 = at('<td>', implicitRow1)

describe('tableOptions', () => {
  it('rows and cells of editable tables', () => {
    expect(tableOptions(doc, rowA)).toEqual({
      kind: 'row',
      insert: true,
      delete: true,
      moveUp: false,
      moveDown: true,
    })
    expect(tableOptions(doc, headRow)).toMatchObject({
      kind: 'row',
      moveUp: false,
      moveDown: false,
    })
    expect(tableOptions(doc, cellA1)).toEqual({
      kind: 'cell',
      insert: true,
      delete: true,
      moveLeft: false,
      moveRight: true,
    })
    expect(tableOptions(doc, implicitCell1)).toMatchObject({ kind: 'cell', moveRight: true })
  })

  it('no options for tables with colspan, nested tables or unclosed cells, nor for other elements', () => {
    expect(tableOptions(doc, unique('<td colspan'))).toBeUndefined()
    expect(tableOptions(doc, at('<tr>', unique('<table id="nested"')))).toBeUndefined()
    expect(tableOptions(doc, at('<td>', unique('<table id="open"')))).toBeUndefined()
    expect(tableOptions(doc, unique('<caption>'))).toBeUndefined()
    expect(tableOptions(doc, unique('<table id="plain"'))).toBeUndefined()
  })
})

describe('rows', () => {
  it('inserts an empty row after the target: tags without id, whitespace kept, comments left out', () => {
    const result = ok(save([{ kind: 'insertRow', id: 1, target: ref(rowA) }]))
    const old = src.slice(rowA, at('</tr>', rowA) + 5)
    const added = [
      '\n      <tr class="odd">',
      '\n        <td></td>',
      '\n        <td class="num"></td>',
      '\n        \n        <td></td>',
      '\n      </tr>',
    ].join('')
    expect(result.source).toBe(src.replace(old, old + added))
  })

  it('a row whose cells share a line', () => {
    const result = ok(save([{ kind: 'insertRow', id: 1, target: ref(implicitRow1) }]))
    expect(table(result.source, 'implicit')).toBe(
      [
        '<table id="implicit">',
        '    <tr><td>一</td><td>二</td></tr>',
        '    <tr><td></td><td></td></tr>',
        '    <tr><td>三</td><td>四</td></tr>',
        '  </table>',
      ].join('\n'),
    )
  })

  it('the empty texts of new cells are records that can be edited', () => {
    const blocks: BlockOp[] = [{ kind: 'insertRow', id: 7, target: ref(implicitRow1) }]
    const first = ok(save(blocks))
    expect(first.document.records.filter((r) => r.virtual && r.status === 'editable')).toHaveLength(
      2,
    )
    const key = instanceKey([7], -2)
    // Edit through the copy key of the second new cell.
    const edited = ok(save(blocks, [{ recordId: -2, copies: [7], value: '新しい' }]))
    expect(table(edited.source, 'implicit')).toContain('<tr><td></td><td>新しい</td></tr>')
    expect(edited.copyExpectedValues.get(key)).toEqual([{ kind: 'text', value: '新しい' }])
  })

  it('deletes and moves rows; the last row cannot be deleted', () => {
    const deleted = ok(save([{ kind: 'delete', target: ref(rowB) }]))
    expect(table(deleted.source, 'plain')).not.toContain('みかん')
    expect(table(deleted.source, 'plain')).toContain('りんご')

    const moved = ok(save([{ kind: 'move', target: ref(rowA), direction: 'down' }]))
    const t = table(moved.source, 'plain')
    expect(t.indexOf('みかん')).toBeLessThan(t.indexOf('りんご'))

    const head = save([{ kind: 'delete', target: ref(headRow) }])
    expect(head.ok).toBe(true)
    const all = save([
      { kind: 'delete', target: ref(implicitRow1) },
      { kind: 'delete', target: ref(at('<tr>', implicitRow1 + 1)) },
    ])
    expect(all.ok ? 'ok' : all.error.code).toBe('non-block')
  })

  it('a row of a table that cannot be edited is refused', () => {
    const span = at('<tr>', unique('<table id="span"'))
    const result = save([{ kind: 'insertRow', id: 1, target: ref(span) }])
    expect(result.ok ? 'ok' : result.error.code).toBe('non-block')
  })
})

describe('columns', () => {
  it('inserts an empty column after the target, in every row, with the whitespace between cells', () => {
    const result = ok(save([{ kind: 'insertColumn', id: 3, target: ref(cellA1) }]))
    const t = table(result.source, 'plain')
    expect(t).toContain('<tr><th>名前</th><th></th><th>価格</th>')
    expect(t).toContain(
      '<td id="cell-a1">りんご</td>\n        <td></td>\n        <td class="num">100</td>',
    )
    expect(t).toContain('<td>みかん</td>\n        <td></td>\n        <td class="num">80</td>')
  })

  it('after the last column, the whitespace before the last cell is used', () => {
    const last = at('<td>四')
    const result = ok(save([{ kind: 'insertColumn', id: 3, target: ref(last) }]))
    expect(table(result.source, 'implicit')).toContain('<tr><td>一</td><td>二</td><td></td></tr>')
    expect(table(result.source, 'implicit')).toContain('<tr><td>三</td><td>四</td><td></td></tr>')
  })

  it('new cells are keyed by row index; their texts can be edited', () => {
    const blocks: BlockOp[] = [{ kind: 'insertColumn', id: 4, target: ref(implicitCell1) }]
    const result = ok(
      save(blocks, [
        { recordId: -1, copies: [4], value: '上' },
        { recordId: -2, copies: [4], value: '下' },
      ]),
    )
    expect(table(result.source, 'implicit')).toContain('<tr><td>一</td><td>上</td><td>二</td></tr>')
    expect(table(result.source, 'implicit')).toContain('<tr><td>三</td><td>下</td><td>四</td></tr>')
  })

  it('deletes a column in every row; the last column cannot be deleted', () => {
    const result = ok(save([{ kind: 'deleteColumn', target: ref(cellA2) }]))
    const t = table(result.source, 'plain')
    expect(t).not.toContain('価格')
    expect(t).not.toContain('100')
    expect(t).not.toContain('80')
    expect(t).toContain('<!-- 備考の列 -->')
    const twice = save([
      { kind: 'deleteColumn', target: ref(implicitCell1) },
      { kind: 'deleteColumn', target: ref(at('<td>二')) },
    ])
    expect(twice.ok ? 'ok' : twice.error.code).toBe('non-block')
  })

  it('moves a column in every row (also across a comment)', () => {
    const result = ok(save([{ kind: 'moveColumn', target: ref(cellA2), direction: 'right' }]))
    const t = table(result.source, 'plain')
    expect(t).toContain('<tr><th>名前</th><th>備考</th><th>価格</th></tr>')
    expect(t).toContain(
      '<td>赤い</td>\n        <!-- 備考の列 -->\n        <td class="num">100</td>',
    )
    const edge = save([{ kind: 'moveColumn', target: ref(cellA1), direction: 'left' }])
    expect(edge.ok).toBe(false)
  })

  it('operations on new rows and columns combine', () => {
    const ops: BlockOp[] = [
      { kind: 'insertRow', id: 1, target: ref(implicitRow1) },
      { kind: 'insertColumn', id: 2, target: ref(implicitCell1) },
      { kind: 'moveColumn', target: ref(implicitCell1, [2]), direction: 'right' },
      { kind: 'move', target: ref(implicitRow1, [1]), direction: 'up' },
    ]
    const result = ok(
      save(ops, [
        { recordId: -1, copies: [1], value: 'A' },
        { recordId: -2, copies: [2, 1], value: 'B' },
      ]),
    )
    expect(table(result.source, 'implicit')).toBe(
      [
        '<table id="implicit">',
        '    <tr><td>A</td><td></td><td>B</td></tr>',
        '    <tr><td>一</td><td>二</td><td></td></tr>',
        '    <tr><td>三</td><td>四</td><td></td></tr>',
        '  </table>',
      ].join('\n'),
    )
  })
})
