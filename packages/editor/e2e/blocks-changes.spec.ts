// Phase 3 (P3-3): block operations in the change list, taking them back one by one, and their combinations with text
// edits, new <br>s and formatting.
import { expect, test, type Page } from '@playwright/test'
import type { BlockAction, ChangeEntry } from '../src/editor'
import {
  caret,
  fixtureBytes,
  fixtureSource,
  frame,
  open,
  saveOk,
  state,
  structure,
} from './helpers'

const FIXTURE = 'blocks.html'
const original = (): string => fixtureSource(FIXTURE)

const act = (page: Page, action: BlockAction): Promise<boolean> =>
  page.evaluate((a) => window.mendTest.editor().blockAction(a), action)

const revert = (page: Page, id: string): Promise<boolean> =>
  page.evaluate((i) => window.mendTest.editor().revertChange(i), id)

const changes = async (page: Page): Promise<readonly ChangeEntry[]> => (await state(page)).changes

/** Puts the selection into the text of the n-th element matching `selector` (copies have the same text). */
const selectIn = (page: Page, selector: string, n: number, start: number, end = start) =>
  page.evaluate(
    ([sel, i, s, e]) => {
      const doc = document.querySelector('iframe')?.contentDocument
      const text = doc?.querySelectorAll(sel)[i]?.firstChild
      if (!doc || !text) throw new Error(`no text in ${sel} #${i}`)
      doc.getSelection()?.setBaseAndExtent(text, s, text, e)
    },
    [selector, n, start, end] as const,
  )

const listTexts = (page: Page, selector: string): Promise<string[]> =>
  frame(page).locator(selector).allTextContents()

test('block operations are listed with text edits in document order', async ({ page }) => {
  await open(page, FIXTURE)
  await caret(page, '#list li', '一つ目', 1)
  expect(await act(page, 'duplicate')).toBe(true)
  await caret(page, '#list li', '三つ目', 1)
  expect(await act(page, 'delete')).toBe(true)
  await caret(page, '#sec p', '段落一', 1)
  expect(await act(page, 'moveDown')).toBe(true)
  await caret(page, '#sec h2', '見出し', 3)
  await page.keyboard.type('X')
  expect(await changes(page)).toMatchObject([
    {
      id: 'block:1',
      kind: 'block',
      action: 'duplicate',
      before: '',
      after: '<li>一つ目の項目</li>',
    },
    { id: 'block:2', kind: 'block', action: 'delete', before: '<li>三つ目の項目</li>', after: '' },
    { kind: 'text', before: '見出し', after: '見出しX' },
    {
      id: 'block:3',
      kind: 'block',
      action: 'moveDown',
      before: '<p>段落一。</p>',
      after: '<p>段落一。</p>',
    },
  ])
  // The copy and the moved block are highlighted as changes; the label is the place of their text.
  const [copy, , , moved] = await changes(page)
  expect(copy?.recordId).toBeGreaterThanOrEqual(0)
  expect(moved?.label).toContain('見出し')
  await page.evaluate(() => window.mendTest.editor().revealChange('block:3'))
  await expect
    .poll(async () => (await state(page)).caret)
    .toMatchObject({ element: 'p', label: expect.stringContaining('見出し') as unknown })
})

test('a block operation in the middle is taken back on its own; undo and redo work across it', async ({
  page,
}) => {
  await open(page, FIXTURE)
  const before = await structure(page)
  await caret(page, '#list li', '一つ目', 1)
  await act(page, 'duplicate')
  await caret(page, '#list li', '三つ目', 1)
  await act(page, 'delete')
  await caret(page, '#sec p', '段落一', 1)
  await act(page, 'moveDown')
  expect(await revert(page, 'block:1')).toBe(true)
  expect(await listTexts(page, '#list li')).toEqual(['一つ目の項目', '二つ目 & 項目'])
  expect(await listTexts(page, '#sec p')).toEqual(['段落二。', '段落一。'])
  expect((await changes(page)).map((c) => c.id)).toEqual(['block:2', 'block:3'])
  // Undo puts the copy back; redo takes it back again.
  await page.keyboard.press('ControlOrMeta+z')
  expect(await listTexts(page, '#list li')).toEqual([
    '一つ目の項目',
    '一つ目の項目',
    '二つ目 & 項目',
  ])
  expect((await changes(page)).map((c) => c.id)).toEqual(['block:1', 'block:2', 'block:3'])
  await page.keyboard.press('ControlOrMeta+y')
  expect(await listTexts(page, '#list li')).toEqual(['一つ目の項目', '二つ目 & 項目'])
  // Taking back the deletion as well.
  expect(await revert(page, 'block:2')).toBe(true)
  expect(await listTexts(page, '#list li')).toEqual([
    '一つ目の項目',
    '二つ目 & 項目',
    '三つ目の項目',
  ])
  const { source } = await saveOk(page)
  expect(source).toBe(
    original().replace(
      '<p>段落一。</p>\n    <p>段落二。</p>',
      '<p>段落二。</p>\n    <p>段落一。</p>',
    ),
  )
  expect((await state(page)).readOnly).toBeNull()

  // Undoing everything (taking back, operations) gives the original bytes.
  await open(page, FIXTURE)
  await caret(page, '#list li', '一つ目', 1)
  await act(page, 'duplicate')
  await caret(page, '#sec p', '段落一', 1)
  await act(page, 'moveDown')
  expect(await revert(page, 'block:2')).toBe(true)
  expect(await revert(page, 'block:1')).toBe(true)
  expect(await structure(page)).toBe(before)
  for (let i = 0; i < 4; i++) await page.keyboard.press('ControlOrMeta+z')
  expect((await state(page)).canUndo).toBe(false)
  expect(await structure(page)).toBe(before)
  for (let i = 0; i < 4; i++) await page.keyboard.press('ControlOrMeta+y')
  expect(await structure(page)).toBe(before)
  expect(await changes(page)).toEqual([])
  const { bytes } = await saveOk(page)
  expect(bytes.equals(fixtureBytes(FIXTURE))).toBe(true)
})

test('later operations are made again without the one taken back', async ({ page }) => {
  await open(page, FIXTURE)
  await caret(page, '#list li', '一つ目', 1)
  await act(page, 'duplicate')
  // Moves the second item up: past the copy, not past the first item.
  await caret(page, '#list li', '二つ目', 1)
  await act(page, 'moveUp')
  expect(await listTexts(page, '#list li')).toEqual([
    '一つ目の項目',
    '二つ目 & 項目',
    '一つ目の項目',
    '三つ目の項目',
  ])
  expect(await revert(page, 'block:1')).toBe(true)
  // Without the copy, moving up passes the first item.
  expect(await listTexts(page, '#list li')).toEqual([
    '二つ目 & 項目',
    '一つ目の項目',
    '三つ目の項目',
  ])
  const { source } = await saveOk(page)
  expect(source).toBe(
    original().replace(
      '<li>一つ目の項目</li>\n    <li class="item" id="second">二つ目 &amp; 項目</li>',
      '<li class="item" id="second">二つ目 &amp; 項目</li>\n    <li>一つ目の項目</li>',
    ),
  )
})

test('an operation a later one depends on is not taken back', async ({ page }) => {
  await open(page, FIXTURE)
  await caret(page, '#list li', '一つ目', 1)
  await act(page, 'duplicate')
  // The caret is in the copy: this moves the copy.
  expect(await act(page, 'moveDown')).toBe(true)
  const shown = await structure(page)
  const listed = await changes(page)
  expect(await revert(page, 'block:1')).toBe(false)
  expect(await structure(page)).toBe(shown)
  expect(await changes(page)).toEqual(listed)
  expect((await state(page)).readOnly).toBeNull()
  // The move does not depend on anything later: it can be taken back.
  expect(await revert(page, 'block:2')).toBe(true)
  expect(await revert(page, 'block:1')).toBe(true)
  expect(await changes(page)).toEqual([])
  const { bytes } = await saveOk(page)
  expect(bytes.equals(fixtureBytes(FIXTURE))).toBe(true)
})

test('taking back a deletion brings the edits inside it back', async ({ page }) => {
  await open(page, FIXTURE)
  await caret(page, '#sec p', '段落二', 0)
  await page.keyboard.type('第')
  await act(page, 'delete')
  await caret(page, '#list li', '一つ目', 1)
  await act(page, 'delete')
  expect(await revert(page, 'block:1')).toBe(true)
  expect(await changes(page)).toMatchObject([
    { id: 'block:2', action: 'delete' },
    { kind: 'text', before: '段落二。', after: '第段落二。' },
  ])
  const { source } = await saveOk(page)
  expect(source).toBe(
    original()
      .replace('<li>一つ目の項目</li>\n    ', '')
      .replace('<p>段落二。</p>', '<p>第段落二。</p>'),
  )
})

test('texts of copies: entities, new line breaks and taking back a text edit', async ({ page }) => {
  await open(page, FIXTURE)
  await caret(page, '#list li', '二つ目', 1)
  expect(await act(page, 'duplicate')).toBe(true)
  // A new <br> inside the copy (before "項目").
  await selectIn(page, '#list li', 2, 6)
  await page.keyboard.press('Shift+Enter')
  // A text edit in the copy of the first item, then taken back from the change list.
  await caret(page, '#list li', '一つ目', 1)
  await act(page, 'duplicate')
  await page.keyboard.type('新')
  const edit = (await changes(page)).find((c) => c.kind === 'text' && c.after === '新一つ目の項目')
  if (!edit) throw new Error('the edit in the copy is not listed')
  expect(await revert(page, edit.id)).toBe(true)
  expect(await listTexts(page, '#list li')).toEqual([
    '一つ目の項目',
    '一つ目の項目',
    '二つ目 & 項目',
    '二つ目 & 項目',
    '三つ目の項目',
  ])
  const { source } = await saveOk(page)
  expect(source).toBe(
    original().replace(
      '<li>一つ目の項目</li>\n    <li class="item" id="second">二つ目 &amp; 項目</li>',
      [
        '<li>一つ目の項目</li>',
        '    <li>一つ目の項目</li>',
        '    <li class="item" id="second">二つ目 &amp; 項目</li>',
        '    <li class="item">二つ目 &amp; <br>項目</li>',
      ].join('\n'),
    ),
  )
  expect((await state(page)).readOnly).toBeNull()
})

test('a text edit, then a duplicate: undo and redo keep both', async ({ page }) => {
  await open(page, FIXTURE)
  await caret(page, '#list li', '一つ目', 0)
  await page.keyboard.type('新')
  await act(page, 'duplicate')
  expect(await listTexts(page, '#list li')).toHaveLength(4)
  await page.keyboard.press('ControlOrMeta+z')
  await page.keyboard.press('ControlOrMeta+z')
  expect(await listTexts(page, '#list li')).toEqual([
    '一つ目の項目',
    '二つ目 & 項目',
    '三つ目の項目',
  ])
  await page.keyboard.press('ControlOrMeta+y')
  await page.keyboard.press('ControlOrMeta+y')
  expect(await listTexts(page, '#list li')).toEqual([
    '新一つ目の項目',
    '新一つ目の項目',
    '二つ目 & 項目',
    '三つ目の項目',
  ])
  const { source } = await saveOk(page)
  expect(source).toBe(
    original().replace(
      '<li>一つ目の項目</li>',
      '<li>新一つ目の項目</li>\n    <li>新一つ目の項目</li>',
    ),
  )
})

test('formatting inside a moved block, then the move is taken back', async ({ page }) => {
  await open(page, FIXTURE)
  await caret(page, '#sec p', '段落一', 1)
  await act(page, 'moveDown')
  await selectIn(page, '#sec p', 1, 0, 2)
  await page.keyboard.press('ControlOrMeta+b')
  expect(await frame(page).locator('#sec p').nth(1).innerHTML()).toBe('<strong>段落</strong>一。')
  expect(await revert(page, 'block:1')).toBe(true)
  expect(await listTexts(page, '#sec p')).toEqual(['段落一。', '段落二。'])
  const { source } = await saveOk(page)
  expect(source).toBe(original().replace('<p>段落一。</p>', '<p><strong>段落</strong>一。</p>'))
})

test('AC-17: undoing block operations, typing, a <br> and formatting saves the original bytes', async ({
  page,
}) => {
  await open(page, FIXTURE)
  const before = await structure(page)
  await caret(page, '#list li', '一つ目', 1)
  expect(await act(page, 'duplicate')).toBe(true)
  // In the copy: typing and a new <br>.
  await selectIn(page, '#list li', 1, 3)
  await page.keyboard.type('新')
  await page.keyboard.press('Shift+Enter')
  await caret(page, '#sec p', '段落一', 1)
  expect(await act(page, 'moveDown')).toBe(true)
  // In the moved block: formatting.
  await selectIn(page, '#sec p', 1, 0, 2)
  await page.keyboard.press('ControlOrMeta+b')
  await caret(page, '#sec h2', '見出し', 3)
  await page.keyboard.type('X')
  await caret(page, '#list li', '三つ目', 1)
  expect(await act(page, 'delete')).toBe(true)
  expect(await frame(page).locator('#list li').nth(1).innerHTML()).toBe('一つ目新<br>の項目')
  expect(await frame(page).locator('#sec p').nth(1).innerHTML()).toBe('<strong>段落</strong>一。')
  expect(await listTexts(page, '#sec h2')).toEqual(['見出しX'])
  expect(await listTexts(page, '#list li')).toHaveLength(3)

  for (let i = 0; i < 20 && (await state(page)).canUndo; i++) {
    await page.keyboard.press('ControlOrMeta+z')
  }
  expect((await state(page)).canUndo).toBe(false)
  expect((await state(page)).changes).toEqual([])
  expect(await structure(page)).toBe(before)
  const { bytes } = await saveOk(page)
  expect(bytes.equals(fixtureBytes(FIXTURE))).toBe(true)
})

test('CRLF and tabs: a copy taken back from the change list gives the original bytes', async ({
  page,
}) => {
  await open(page, 'crlf.html')
  await caret(page, 'li', 'タブで', 1)
  expect(await act(page, 'duplicate')).toBe(true)
  const first = await saveOk(page)
  const crlf = fixtureSource('crlf.html')
  const item = crlf.slice(crlf.indexOf('<li>'), crlf.indexOf('</li>') + '</li>'.length)
  expect(first.source).toBe(crlf.replace(item, `${item}\r\n\t\t\t${item}`))

  await open(page, 'crlf.html')
  await caret(page, 'li', 'タブで', 1)
  await act(page, 'duplicate')
  await caret(page, 'li', '末尾に', 1)
  await act(page, 'moveUp')
  expect(await revert(page, 'block:1')).toBe(true)
  expect(await revert(page, 'block:2')).toBe(true)
  const { bytes } = await saveOk(page)
  expect(bytes.equals(fixtureBytes('crlf.html'))).toBe(true)
})
