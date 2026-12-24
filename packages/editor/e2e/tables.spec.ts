// Phase 4 (P4-3): rows and columns of tables in the editing view.
import { expect, test, type Page } from '@playwright/test'
import type { TableAction } from '../src/editor'
import { caret, fixtureBytes, fixtureSource, frame, open, saveOk, state } from './helpers'

const FIXTURE = 'tables.html'
const original = (): string => fixtureSource(FIXTURE)

const act = (page: Page, action: TableAction): Promise<boolean> =>
  page.evaluate((a) => window.mendTest.editor().tableAction(a), action)

/** The source of a table (by its id). */
function table(source: string, id: string): string {
  const start = source.indexOf(`<table id="${id}"`)
  return source.slice(start, source.indexOf('</table>', start) + '</table>'.length)
}

/** The original source with the table `id` replaced by `lines`. */
const withTable = (id: string, lines: readonly string[]): string =>
  original().replace(table(original(), id), lines.join('\n'))

const ROW_A = [
  '<tr id="row-a" class="odd">',
  '        <td id="cell-a1">りんご</td>',
  '        <td class="num">100</td>',
  '        <!-- 備考の列 -->',
  '        <td>赤い</td>',
  '      </tr>',
].join('\n')

test('a new row below; typing into its empty cells (also after a click) is saved', async ({
  page,
}) => {
  await open(page, FIXTURE)
  await caret(page, '#cell-a1', 'りんご', 1)
  await expect
    .poll(async () => (await state(page)).table)
    .toMatchObject({
      row: 1,
      column: 0,
      can: { insertRow: true, deleteRow: true, moveRowUp: false, moveRowDown: true },
    })
  expect(await act(page, 'insertRow')).toBe(true)
  // The caret is in the first new cell.
  await page.keyboard.type('X')
  await frame(page).locator('#plain tbody tr:nth-child(2) td:nth-child(2)').click()
  await page.keyboard.type('90')
  await expect(frame(page).locator('#plain tbody tr:nth-child(2)')).toHaveText(/X\s*90/)
  const { source } = await saveOk(page)
  expect(source).toBe(
    original().replace(
      ROW_A,
      `${ROW_A}\n      <tr class="odd">\n        <td>X</td>\n        <td class="num">90</td>\n        \n        <td></td>\n      </tr>`,
    ),
  )
  expect((await state(page)).readOnly).toBeNull()
})

test('rows of an implicit tbody: the first row gets the line break after it', async ({ page }) => {
  await open(page, FIXTURE)
  await caret(page, '#implicit td', '一', 0)
  expect(await act(page, 'insertRow')).toBe(true)
  await page.keyboard.type('新')
  await caret(page, '#implicit td', '四', 0)
  expect(await act(page, 'moveRowUp')).toBe(true)
  const { source } = await saveOk(page)
  expect(source).toBe(
    withTable('implicit', [
      '<table id="implicit">',
      '    <tr><td>一</td><td>二</td></tr>',
      '    <tr><td>三</td><td>四</td></tr>',
      '    <tr><td>新</td><td></td></tr>',
      '  </table>',
    ]),
  )
})

test('columns: a new column to the right in every row, deleting and moving a column', async ({
  page,
}) => {
  await open(page, FIXTURE)
  await caret(page, '#cell-a1', 'りんご', 1)
  await expect
    .poll(async () => (await state(page)).table.can)
    .toMatchObject({
      insertColumn: true,
      deleteColumn: true,
      moveColumnLeft: false,
      moveColumnRight: true,
    })
  expect(await act(page, 'insertColumn')).toBe(true)
  await page.keyboard.type('産地')
  expect(await frame(page).locator('#plain tr').first().locator('th').count()).toBe(4)
  const inserted = await saveOk(page)
  const t = table(inserted.source, 'plain')
  expect(t).toContain('<tr><th>名前</th><th></th><th>価格</th><th>備考</th></tr>')
  expect(t).toContain(
    '<td id="cell-a1">りんご</td>\n        <td>産地</td>\n        <td class="num">100</td>',
  )
  expect(t).toContain('<td>みかん</td>\n        <td></td>\n        <td class="num">80</td>')

  // After the save: move the price column right (across the comment), then delete the new column.
  await caret(page, '#plain td.num', '100', 0)
  expect(await act(page, 'moveColumnRight')).toBe(true)
  await caret(page, '#cell-a1', 'りんご', 0)
  await page.evaluate(() => {
    // The new column is the second one now: put the caret into its cell of the first body row.
    const doc = document.querySelector('iframe')?.contentDocument
    const cell = doc?.querySelector('#row-a td:nth-of-type(2)')
    const text = cell?.firstChild
    if (!doc || !text) throw new Error('no new cell')
    doc.getSelection()?.collapse(text, 0)
  })
  expect(await act(page, 'deleteColumn')).toBe(true)
  const moved = table((await saveOk(page)).source, 'plain')
  expect(moved).toContain('<tr><th>名前</th><th>備考</th><th>価格</th></tr>')
  expect(moved).toContain(
    '<td id="cell-a1">りんご</td>\n        <td>赤い</td>\n        <!-- 備考の列 -->\n        <td class="num">100</td>',
  )
})

test('tables with colspan, nested tables or unclosed cells offer nothing', async ({ page }) => {
  await open(page, FIXTURE)
  for (const [selector, needle] of [
    ['#span td', '左'],
    ['#nested td td', '内側'],
    ['#open td', '閉じない'],
  ] as const) {
    await caret(page, selector, needle, 0)
    await expect.poll(async () => (await state(page)).table.row).toBe(-1)
    expect(Object.values((await state(page)).table.can).some(Boolean)).toBe(false)
    expect(await act(page, 'insertRow')).toBe(false)
  }
  // Outside tables too.
  await caret(page, 'caption', '料金表', 0)
  await expect.poll(async () => (await state(page)).table.row).toBe(-1)
})

test('undo, redo, the change list, taking one back on its own, and the lock', async ({ page }) => {
  await open(page, FIXTURE)
  await caret(page, '#implicit td', '一', 0)
  await act(page, 'insertRow')
  await caret(page, '#implicit td', '二', 0)
  await act(page, 'insertColumn')
  expect((await state(page)).changes).toMatchObject([
    // In document order: the new cell of the first row comes before the new row.
    { id: 'block:2', kind: 'block', action: 'insertColumn', before: '' },
    { id: 'block:1', kind: 'block', action: 'insertRow', before: '' },
  ])
  // Taking the row back keeps the column (made again without the row).
  expect(await page.evaluate(() => window.mendTest.editor().revertChange('block:1'))).toBe(true)
  expect((await state(page)).changes).toMatchObject([{ action: 'insertColumn' }])
  expect(await frame(page).locator('#implicit tr').count()).toBe(2)
  expect(await frame(page).locator('#implicit td').count()).toBe(6)
  await page.keyboard.press('ControlOrMeta+z')
  expect(await frame(page).locator('#implicit tr').count()).toBe(3)
  await page.keyboard.press('ControlOrMeta+z')
  await page.keyboard.press('ControlOrMeta+z')
  expect(await frame(page).locator('#implicit td').count()).toBe(4)
  await page.keyboard.press('ControlOrMeta+Shift+z')
  expect(await frame(page).locator('#implicit tr').count()).toBe(3)

  await page.evaluate(() => window.mendTest.editor().setBlockLocked(true))
  await caret(page, '#implicit td', '三', 0)
  await expect.poll(async () => (await state(page)).table.row).toBe(2)
  expect(Object.values((await state(page)).table.can).some(Boolean)).toBe(false)
  expect(await act(page, 'deleteRow')).toBe(false)
  await page.evaluate(() => window.mendTest.editor().setBlockLocked(false))
  await page.keyboard.press('ControlOrMeta+z')
  expect((await state(page)).changes).toEqual([])
  const { bytes } = await saveOk(page)
  expect(bytes.equals(fixtureBytes(FIXTURE))).toBe(true)
})

test('AC-20: undoing attributes, table operations, typing and block operations saves the original', async ({
  page,
}) => {
  // The fixture has no block outside its tables, so one is added for the block operation.
  const source = original().replace('<body>', '<body>\n  <p id="note" class=\'x\'>注記の文章</p>')
  await page.goto('/')
  await page.evaluate((s) => window.mendTest.openSource(s), source)
  const setClass = (value: string): Promise<boolean> =>
    page.evaluate((v) => window.mendTest.editor().setAttribute('class', v), value)

  await caret(page, '#note', '注記', 0)
  await expect.poll(async () => (await state(page)).attributes.element).toBe('p.x')
  expect(await setClass('y')).toBe(true)
  await page.keyboard.type('新')
  expect(await page.evaluate(() => window.mendTest.editor().blockAction('duplicate'))).toBe(true)
  await caret(page, '#cell-a1', 'りんご', 1)
  expect(await act(page, 'insertRow')).toBe(true)
  await page.keyboard.type('X')
  await expect.poll(async () => (await state(page)).attributes.element).toBe('td')
  expect(await setClass('new')).toBe(true)
  await caret(page, '#plain td.num', '100', 0)
  expect(await act(page, 'moveColumnRight')).toBe(true)
  await caret(page, '#implicit td', '四', 0)
  expect(await act(page, 'deleteRow')).toBe(true)
  await expect(frame(page).locator('p.y')).toHaveText(['新注記の文章', '新注記の文章'])
  await expect(frame(page).locator('#plain td.new')).toHaveText('X')
  await expect(frame(page).locator('#row-a td')).toHaveText(['りんご', '赤い', '100'])
  await expect(frame(page).locator('#implicit tr')).toHaveCount(1)

  for (let i = 0; i < 20 && (await state(page)).canUndo; i++) {
    await page.keyboard.press('ControlOrMeta+z')
  }
  expect((await state(page)).canUndo).toBe(false)
  expect((await state(page)).changes).toEqual([])
  const saved = await saveOk(page)
  expect(saved.source).toBe(source)
  expect(saved.bytes.equals(Buffer.from(source, 'utf8'))).toBe(true)
})

test('deleting a row; the attributes of a new cell can be edited', async ({ page }) => {
  await open(page, FIXTURE)
  await caret(page, '#plain td', 'みかん', 0)
  expect(await act(page, 'deleteRow')).toBe(true)
  expect((await state(page)).changes).toMatchObject([
    { kind: 'block', action: 'deleteRow', after: '' },
  ])
  await caret(page, '#cell-a1', 'りんご', 0)
  await act(page, 'insertRow')
  await expect
    .poll(async () => (await state(page)).attributes)
    .toMatchObject({ element: 'td', canEdit: true })
  expect(await page.evaluate(() => window.mendTest.editor().setAttribute('class', 'new'))).toBe(
    true,
  )
  const { source } = await saveOk(page)
  expect(table(source, 'plain')).toContain(
    `${ROW_A}\n      <tr class="odd">\n        <td class="new"></td>\n        <td class="num"></td>\n        \n        <td></td>\n      </tr>\n    </tbody>`,
  )
  expect(table(source, 'plain')).not.toContain('みかん')
})

test('table operations and their undo survive a navigation of the editing iframe', async ({
  page,
}) => {
  await open(page, FIXTURE)
  await caret(page, '#implicit td', '一', 0)
  await act(page, 'insertColumn')
  await page.keyboard.type('新')
  await page.evaluate(() => {
    const win = document.querySelector('iframe')?.contentWindow
    if (!win) throw new Error('no editing iframe')
    win.location.replace('about:blank')
  })
  await page.waitForFunction(() => {
    const doc = document.querySelector('iframe')?.contentDocument
    return doc?.designMode === 'on' && (doc.body?.textContent ?? '').includes('新')
  })
  expect(await frame(page).locator('#implicit td').count()).toBe(6)
  expect((await state(page)).canUndo).toBe(true)
  // Undo the typing, then the column.
  await page.evaluate(() => window.mendTest.editor().undo())
  await page.evaluate(() => window.mendTest.editor().undo())
  expect(await frame(page).locator('#implicit td').count()).toBe(4)
  const { bytes } = await saveOk(page)
  expect(bytes.equals(fixtureBytes(FIXTURE))).toBe(true)
})
