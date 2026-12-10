// Phase 3 (P3-2): duplicating, deleting and moving blocks in the editing view.
import { expect, test, type Page } from '@playwright/test'
import type { BlockAction } from '../src/editor'
import {
  caret,
  fixtureBytes,
  fixtureSource,
  frame,
  innerHtml,
  open,
  save,
  saveOk,
  state,
  structure,
} from './helpers'

const FIXTURE = 'blocks.html'
const original = (): string => fixtureSource(FIXTURE)

const act = (page: Page, action: BlockAction): Promise<boolean> =>
  page.evaluate((a) => window.mendTest.editor().blockAction(a), action)

const level = (page: Page, n: number): Promise<void> =>
  page.evaluate((l) => window.mendTest.editor().setSelectionLevel(l), n)

const CARD_A = [
  '<div class="card" id="card-a">',
  '      <h3 id="card-a-title">カードA</h3>',
  '      <p>カードAの<strong>本文</strong>。</p>',
  '    </div>',
].join('\n')
const CARD_A_COPY = CARD_A.replace(' id="card-a"', '').replace(' id="card-a-title"', '')

test('duplicating a list item puts a copy after it; typing into the copy is saved with it', async ({
  page,
}) => {
  await open(page, FIXTURE)
  await caret(page, '#list li', '一つ目', 1)
  await expect
    .poll(async () => await state(page))
    .toMatchObject({
      selection: { path: ['li', 'ul', 'body'], level: 0 },
      block: { canDuplicate: true, canDelete: true, canMoveUp: false, canMoveDown: true },
    })
  expect(await act(page, 'duplicate')).toBe(true)
  expect(await frame(page).locator('#list li').count()).toBe(4)
  // The caret is at the start of the copy.
  await page.keyboard.type('新')
  expect(await frame(page).locator('#list li').nth(1).textContent()).toBe('新一つ目の項目')
  expect((await state(page)).canUndo).toBe(true)
  const { source } = await saveOk(page)
  expect(source).toBe(
    original().replace(
      '<li>一つ目の項目</li>',
      '<li>一つ目の項目</li>\n    <li>新一つ目の項目</li>',
    ),
  )
  expect((await state(page)).readOnly).toBeNull()
})

test('delete, move, undo and redo; undoing everything saves the original bytes', async ({
  page,
}) => {
  await open(page, FIXTURE)
  const before = await structure(page)
  await caret(page, '#sec p', '段落一', 1)
  expect(await act(page, 'moveDown')).toBe(true)
  expect(await innerHtml(page, '#sec')).toContain('<p>段落二。</p>\n    <p>段落一。</p>')
  await caret(page, '#list li', '三つ目', 1)
  expect(await act(page, 'delete')).toBe(true)
  expect(await innerHtml(page, '#list')).not.toContain('三つ目')
  await caret(page, '.card h3', 'カードB', 1)
  await level(page, 1)
  expect((await state(page)).selection).toMatchObject({
    path: ['h3', 'div.card', 'div.grid', 'body'],
    level: 1,
  })
  expect(await act(page, 'moveUp')).toBe(true)
  const moved = await saveOk(page).then((r) => r.source)
  expect(moved).toContain('<p>段落二。</p>\n    <p>段落一。</p>')
  expect(moved).toContain('<li class="item" id="second">二つ目 &amp; 項目</li>\n  </ul>')
  expect(moved.indexOf('カードB')).toBeLessThan(moved.indexOf('カードA'))
  expect(moved).toContain('</div>\n    <!-- カードの区切り -->\n    <div class="card" id="card-a">')
  // Saved block operations are part of the file: there is nothing left to undo.
  expect((await state(page)).canUndo).toBe(false)

  await open(page, FIXTURE)
  await caret(page, '#list li', '一つ目', 1)
  await act(page, 'duplicate')
  await caret(page, '#list li', '二つ目', 1)
  await act(page, 'delete')
  await caret(page, '#tight li', '詰めた二', 1)
  await act(page, 'moveUp')
  expect(await structure(page)).not.toBe(before)
  for (let i = 0; i < 3; i++) await page.keyboard.press('ControlOrMeta+z')
  expect(await structure(page)).toBe(before)
  await page.keyboard.press('ControlOrMeta+y')
  await page.keyboard.press('ControlOrMeta+y')
  expect(await frame(page).locator('#list li').count()).toBe(3)
  await page.keyboard.press('ControlOrMeta+z')
  await page.keyboard.press('ControlOrMeta+z')
  const { bytes } = await saveOk(page)
  expect(bytes.equals(fixtureBytes(FIXTURE))).toBe(true)
})

test('a duplicated card has no ids; formatting inside the copy is saved', async ({ page }) => {
  await open(page, FIXTURE)
  // Remove the <strong> of card A first: the copy has it removed as well.
  await caret(page, '#card-a strong', '本文', 1)
  await page.keyboard.press('ControlOrMeta+b')
  await caret(page, '#card-a h3', 'カードA', 1)
  await level(page, 1)
  expect(await act(page, 'duplicate')).toBe(true)
  const copy = frame(page).locator('.card').nth(1)
  expect(await copy.evaluate((el) => el.outerHTML.includes('id='))).toBe(false)
  // Put the <strong> back in the copy only, and emphasise a word of its title.
  const removed = (await state(page)).changes.filter((c) => c.kind === 'remove')
  expect(removed).toHaveLength(2)
  const inCopy = removed.find((c) => /^remove:\d+:/.test(c.id))
  if (!inCopy) throw new Error('no removal in the copy')
  await page.evaluate((id) => window.mendTest.editor().revertChange(id), inCopy.id)
  await page.evaluate(() => {
    const doc = document.querySelector('iframe')?.contentDocument
    const h3 = doc?.querySelectorAll('.card h3')[1]?.firstChild
    if (!h3) throw new Error('no title in the copy')
    doc.getSelection()?.setBaseAndExtent(h3, 3, h3, 4)
  })
  await page.keyboard.press('ControlOrMeta+i')
  const { source } = await saveOk(page)
  expect(source).toBe(
    original().replace(
      CARD_A,
      `${CARD_A.replace('<strong>本文</strong>', '本文')}\n    ${CARD_A_COPY.replace('カードA</h3>', 'カード<em>A</em></h3>')}`,
    ),
  )
  expect((await state(page)).readOnly).toBeNull()
})

test('edits inside a deleted block come back with the undo', async ({ page }) => {
  await open(page, FIXTURE)
  await caret(page, '#sec p', '段落二', 0)
  await page.keyboard.type('第')
  await act(page, 'delete')
  // The edit is inside the deleted block: only the deletion is listed.
  expect((await state(page)).changes).toEqual([
    {
      id: 'block:1',
      kind: 'block',
      action: 'delete',
      recordId: -1,
      label: expect.any(String) as unknown,
      before: '<p>第段落二。</p>',
      after: '',
    },
  ])
  await page.keyboard.press('ControlOrMeta+z')
  expect((await state(page)).changes).toMatchObject([{ before: '段落二。', after: '第段落二。' }])
  const { source } = await saveOk(page)
  expect(source).toBe(original().replace('<p>段落二。</p>', '<p>第段落二。</p>'))
})

test('blocks without an end tag, in tables or with scripts are not offered', async ({ page }) => {
  await open(page, FIXTURE)
  await caret(page, '#implied p', '終了タグのない', 1)
  await expect
    .poll(async () => (await state(page)).selection)
    .toMatchObject({ path: ['p', 'div', 'body'], level: 1 })
  await caret(page, '#table p', '表の中', 1)
  await expect
    .poll(async () => await state(page))
    .toMatchObject({
      selection: { path: ['p', 'td', 'tr', 'tbody', 'table', 'body'], level: 0 },
      block: { canDelete: false },
    })
  expect(await act(page, 'delete')).toBe(false)
  await caret(page, '#scripted p', 'スクリプト', 1)
  await level(page, 1)
  await expect
    .poll(async () => await state(page))
    .toMatchObject({
      selection: { path: ['p', 'div', 'body'], level: 1 },
      block: { canDuplicate: false, canDelete: true },
    })
  expect(await act(page, 'duplicate')).toBe(false)
  await caret(page, '#between p', '前の段落', 1)
  await expect.poll(async () => (await state(page)).block).toMatchObject({ canMoveDown: false })
  expect(await act(page, 'moveDown')).toBe(false)
  expect((await state(page)).canUndo).toBe(false)
})

test('block operations survive a navigation of the editing iframe and are saved', async ({
  page,
}) => {
  await open(page, FIXTURE)
  await caret(page, '#list li', '一つ目', 1)
  await act(page, 'duplicate')
  await page.keyboard.type('写')
  await caret(page, '#sec p', '段落一', 1)
  await act(page, 'moveDown')
  await page.evaluate(() => {
    const win = document.querySelector('iframe')?.contentWindow
    if (!win) throw new Error('no editing iframe')
    win.location.replace('about:blank')
  })
  await page.waitForFunction(() => {
    const doc = document.querySelector('iframe')?.contentDocument
    return doc?.designMode === 'on' && doc.querySelector('#list') !== null
  })
  expect((await state(page)).readOnly).toBeNull()
  expect(await frame(page).locator('#list li').nth(1).textContent()).toBe('写一つ目の項目')
  const outcome = await save(page)
  if (!outcome.ok) throw new Error(outcome.message)
  expect(outcome.source).toBe(
    original()
      .replace('<li>一つ目の項目</li>', '<li>一つ目の項目</li>\n    <li>写一つ目の項目</li>')
      .replace('<p>段落一。</p>\n    <p>段落二。</p>', '<p>段落二。</p>\n    <p>段落一。</p>'),
  )
})

test('copies are plain elements after saving and can be edited and moved again', async ({
  page,
}) => {
  await open(page, FIXTURE)
  await caret(page, '#list li', '三つ目', 1)
  await act(page, 'duplicate')
  await page.keyboard.type('四')
  const first = await saveOk(page)
  await caret(page, '#list li', '四三つ目', 1)
  await page.keyboard.type('X')
  expect(await act(page, 'moveUp')).toBe(true)
  const second = await saveOk(page)
  expect(second.source).toBe(
    first.source.replace(
      '<li>三つ目の項目</li>\n    <li>四三つ目の項目</li>',
      '<li>四X三つ目の項目</li>\n    <li>三つ目の項目</li>',
    ),
  )
  expect((await state(page)).readOnly).toBeNull()
})

test('shortcuts: Alt+Up/Down move, Alt+Shift+Down duplicates, Ctrl+Shift+K deletes', async ({
  page,
}) => {
  await open(page, FIXTURE)
  await caret(page, '#sec p', '段落一', 1)
  await page.keyboard.press('Alt+ArrowDown')
  expect(await frame(page).locator('#sec p').allTextContents()).toEqual(['段落二。', '段落一。'])
  await page.keyboard.press('Alt+ArrowUp')
  expect(await frame(page).locator('#sec p').allTextContents()).toEqual(['段落一。', '段落二。'])
  await page.keyboard.press('Alt+Shift+ArrowDown')
  expect(await frame(page).locator('#sec p').allTextContents()).toEqual([
    '段落一。',
    '段落一。',
    '段落二。',
  ])
  // The caret is in the copy: Ctrl+Shift+K deletes it (Ctrl+K stays the link).
  await page.keyboard.press('ControlOrMeta+Shift+K')
  expect(await frame(page).locator('#sec p').allTextContents()).toEqual(['段落一。', '段落二。'])
  expect((await state(page)).changes.map((c) => c.action)).toEqual([
    'moveDown',
    'moveUp',
    'duplicate',
    'delete',
  ])
  for (let i = 0; i < 4; i++) await page.keyboard.press('ControlOrMeta+z')
  const { bytes } = await saveOk(page)
  expect(bytes.equals(fixtureBytes(FIXTURE))).toBe(true)
})

test('setBlockLocked: block operations, their undo and taking them back wait for the unlock', async ({
  page,
}) => {
  await open(page, FIXTURE)
  await caret(page, '#list li', '一つ目', 1)
  await act(page, 'duplicate')
  await page.evaluate(() => window.mendTest.editor().setBlockLocked(true))
  expect((await state(page)).selection).toMatchObject({ path: ['li', 'ul', 'body'] })
  expect((await state(page)).block).toMatchObject({
    canDuplicate: false,
    canDelete: false,
    canMoveUp: false,
    canMoveDown: false,
  })
  expect(await act(page, 'moveDown')).toBe(false)
  expect(await page.evaluate(() => window.mendTest.editor().revertChange('block:1'))).toBe(false)
  await page.keyboard.press('ControlOrMeta+z')
  expect(await frame(page).locator('#list li').count()).toBe(4)
  // Text editing goes on.
  await page.keyboard.type('写')
  expect(await frame(page).locator('#list li').nth(1).textContent()).toBe('写一つ目の項目')
  await page.evaluate(() => window.mendTest.editor().setBlockLocked(false))
  expect(await act(page, 'moveDown')).toBe(true)
  expect(await frame(page).locator('#list li').allTextContents()).toEqual([
    '一つ目の項目',
    '二つ目 & 項目',
    '写一つ目の項目',
    '三つ目の項目',
  ])
  expect((await state(page)).readOnly).toBeNull()
})
