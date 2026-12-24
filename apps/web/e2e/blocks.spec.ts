// Phase 3 through the app UI: the block toolbar, the block path, the change list and the lock while saving
// (AC-15 to AC-17).
import { expect, test, type Page } from '@playwright/test'
import {
  caret,
  expectSaved,
  fixtureBytes,
  fixtureSource,
  frame,
  openFixture,
  readFile,
  readText,
  writes,
} from './helpers'

const FIXTURE = 'blocks.html'
const original = (): string => fixtureSource(FIXTURE)

async function saveFile(page: Page): Promise<{ bytes: Buffer; source: string }> {
  const before = await writes(page)
  await page.getByRole('button', { name: /^保存/ }).click()
  await expect.poll(() => writes(page)).toBe(before + 1)
  await expectSaved(page)
  return { bytes: await readFile(page, FIXTURE), source: await readText(page, FIXTURE) }
}

const button = (page: Page, name: string) =>
  page.getByRole('toolbar', { name: 'ブロック' }).getByRole('button', { name })

const blockPath = (page: Page) => page.getByRole('navigation', { name: '選んでいる要素' })

const CARD_A = [
  '<div class="card" id="card-a">',
  '      <h3 id="card-a-title">カードA</h3>',
  '      <p>カードAの<strong>本文</strong>。</p>',
  '    </div>',
].join('\n')
const CARD_A_COPY = CARD_A.replace(' id="card-a"', '').replace(' id="card-a-title"', '')

test('AC-15: the block path chooses the block; the toolbar duplicates it without ids', async ({
  page,
}) => {
  await openFixture(page, FIXTURE)
  await caret(page, '#card-a h3', 'カードA', 1)
  await expect(blockPath(page).getByRole('button')).toHaveText([
    'body',
    'div.grid',
    'div.card',
    'h3',
  ])
  await expect(blockPath(page).getByRole('button', { name: 'h3' })).toHaveAttribute(
    'aria-current',
    'true',
  )
  // The frame of the chosen block is drawn over the editing view.
  await expect(page.locator('[data-mend-overlay="block"]')).toBeVisible()
  await expect(button(page, '上へ移動')).toBeDisabled()
  await blockPath(page).getByRole('button', { name: 'div.card' }).click()
  await expect(blockPath(page).getByRole('button', { name: 'div.card' })).toHaveAttribute(
    'aria-current',
    'true',
  )
  await expect(button(page, '下へ移動')).toBeEnabled()
  await button(page, '複製').click()
  expect(await frame(page).locator('.card').count()).toBe(3)
  const list = page.getByRole('complementary')
  await expect(list.locator('.change-badge')).toHaveText(['複製'])
  // A copy has no "before".
  await expect(list.locator('.change-before')).toHaveCount(0)
  await expect(list.locator('.change-after')).toHaveText(['<div>カードA カードAの本文。</div>'])
  await expect(page.locator('.dirty-badge')).toHaveText('未保存の変更 1件')
  const { source } = await saveFile(page)
  expect(source).toBe(original().replace(CARD_A, `${CARD_A}\n    ${CARD_A_COPY}`))
})

test('AC-16: an operation a later one uses cannot be taken back; the others can', async ({
  page,
}) => {
  await openFixture(page, FIXTURE)
  await caret(page, '#list li', '一つ目', 1)
  await button(page, '複製').click()
  // The caret is in the copy: this moves the copy.
  await button(page, '下へ移動').click()
  const list = page.getByRole('complementary')
  await expect(list.locator('.change-badge')).toHaveText(['複製', '下へ移動'])
  await list.getByRole('button', { name: 'この変更を戻す', exact: true }).first().click()
  const dialog = page.getByRole('dialog', { name: 'この変更は戻せません' })
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('後から行った操作')
  await expect(dialog).toContainText('先にそちらを戻してください')
  await dialog.getByRole('button', { name: '閉じる' }).click()
  await expect(list.locator('.change-badge')).toHaveText(['複製', '下へ移動'])
  // Taking back the move first, then the copy.
  await list.getByRole('button', { name: 'この変更を戻す', exact: true }).nth(1).click()
  await expect(list.locator('.change-badge')).toHaveText(['複製'])
  await list.getByRole('button', { name: 'この変更を戻す', exact: true }).click()
  await expect(list.locator('.change')).toHaveCount(0)
  const { bytes } = await saveFile(page)
  expect(bytes.equals(fixtureBytes(FIXTURE))).toBe(true)
})

test('AC-15: shortcuts in the editing view; a deletion is listed without "after"', async ({
  page,
}) => {
  await openFixture(page, FIXTURE)
  await caret(page, '#sec p', '段落一', 1)
  await page.keyboard.press('Alt+ArrowDown')
  await expect(frame(page).locator('#sec p')).toHaveText(['段落二。', '段落一。'])
  await caret(page, '#list li:nth-child(3)', '三つ目', 1)
  await page.keyboard.press('ControlOrMeta+Shift+K')
  await expect(frame(page).locator('#list li')).toHaveCount(2)
  const list = page.getByRole('complementary')
  await expect(list.locator('.change-badge')).toHaveText(['削除', '下へ移動'])
  await expect(list.locator('.change').first().locator('.change-after')).toHaveCount(0)
  await expect(list.locator('.change').first().locator('.change-before')).toHaveText(
    '<li>三つ目の項目</li>',
  )
  const { source } = await saveFile(page)
  expect(source).toBe(
    original()
      .replace('\n    <li>三つ目の項目</li>', '')
      .replace('<p>段落一。</p>\n    <p>段落二。</p>', '<p>段落二。</p>\n    <p>段落一。</p>'),
  )
})

test('AC-17: block operations are locked while a save waits for the conflict dialog', async ({
  page,
}) => {
  await openFixture(page, FIXTURE)
  await caret(page, '#list li', '一つ目', 1)
  await button(page, '複製').click()
  await page.evaluate(
    (b) => window.__fakeFs.modifyExternally('blocks.html', b),
    Buffer.from('<p>external</p>').toString('base64'),
  )
  await page.getByRole('button', { name: /^保存/ }).click()
  const dialog = page.getByRole('dialog', { name: 'ファイルが別の場所で更新されています' })
  await expect(dialog).toBeVisible()
  // The editor refuses block operations (and their undo) while the prepared save is pending.
  const refused = await page.evaluate(() => {
    const doc = document.querySelector('iframe')?.contentDocument
    if (!doc) throw new Error('no editing document')
    const press = (init: KeyboardEventInit): void => {
      doc.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }))
    }
    press({ key: 'ArrowDown', altKey: true })
    press({ key: 'z', ctrlKey: true })
    return doc.querySelectorAll('#list li').length
  })
  expect(refused).toBe(4)
  await expect(button(page, '複製')).toBeDisabled()
  await dialog.getByRole('button', { name: '上書きする' }).click()
  await expectSaved(page)
  expect(await readText(page, FIXTURE)).toBe(
    original().replace('<li>一つ目の項目</li>', '<li>一つ目の項目</li>\n    <li>一つ目の項目</li>'),
  )
  // Unlocked after the save: the saved copy can be moved.
  await caret(page, '#list li', '一つ目', 1)
  await expect(button(page, '下へ移動')).toBeEnabled()
})
