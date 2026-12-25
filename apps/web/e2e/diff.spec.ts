// The diff tab (V-05, AC-24): what a save would write, before saving.
import { expect, test, type Locator, type Page } from '@playwright/test'
import { caret, expectSaved, fixtureSource, frame, openFixture, readText, writes } from './helpers'

const tab = (page: Page, name: string): Locator =>
  page.getByRole('tablist', { name: '表示の切り替え' }).getByRole('tab', { name })
const diff = (page: Page): Locator => page.getByRole('region', { name: '差分' })
const changes = (page: Page): Locator => page.getByRole('complementary', { name: '変更箇所' })

/** The text of the shown lines of one kind. */
const lines = (page: Page, kind: 'ins' | 'del'): Promise<string[]> =>
  diff(page).locator(`.diff-${kind} .diff-text`).allTextContents()

test('AC-24: the diff shows what the save then writes, and opening it writes nothing', async ({
  page,
}) => {
  await openFixture(page, 'basic.html')
  await tab(page, '差分').click()
  await expect(page.getByText('保存していない変更はありません。')).toBeVisible()
  await tab(page, '編集').click()
  await caret(page, 'p.lead', '月次', 0)
  await page.keyboard.type('XY')
  const before = await writes(page)
  await tab(page, '差分').click()
  await expect(diff(page).locator('ins')).toHaveText(['XY'])
  const removed = await lines(page, 'del')
  const added = await lines(page, 'ins')
  expect(removed).toHaveLength(1)
  expect(added).toHaveLength(1)
  expect(await writes(page)).toBe(before)

  // Saving from the tab writes exactly the shown difference, and nothing is left to show.
  await page.getByRole('button', { name: /^保存/ }).click()
  await expectSaved(page)
  expect(await readText(page, 'basic.html')).toBe(
    fixtureSource('basic.html').replace(removed[0] ?? '', () => added[0] ?? ''),
  )
  await expect(page.getByText('保存していない変更はありません。')).toBeVisible()
})

test('AC-24: taking back a change and undo update the open diff', async ({ page }) => {
  await openFixture(page, 'basic.html')
  await caret(page, 'p.lead', '月次', 0)
  await page.keyboard.type('XY')
  await caret(page, 'h1', '', 0)
  await page.keyboard.type('Z')
  await tab(page, '差分').click()
  await expect(diff(page).locator('ins')).toHaveText(['Z', 'XY'])
  await changes(page).getByRole('button', { name: 'この変更を戻す', exact: true }).last().click()
  await expect(diff(page).locator('ins')).toHaveText(['Z'])
  await page.keyboard.press('ControlOrMeta+z')
  await expect(diff(page).locator('ins')).toHaveText(['Z', 'XY'])
})

test('AC-24: the diff tab tells why the changes cannot be saved', async ({ page }) => {
  await openFixture(page, 'malformed.html')
  // Emptying this text drops the <i> the parser repeats after the misnested </b> (known-limitations.md).
  const text = 'の続き'
  await caret(page, 'p:has(b > i)', text, 0, text.length)
  await page.keyboard.press('Delete')
  await expect(changes(page).locator('.change')).toHaveCount(1)
  await tab(page, '差分').click()
  await expect(page.getByRole('alert')).toContainText('今の変更は保存できません。')
  await expect(diff(page)).toHaveCount(0)
  await changes(page).getByRole('button', { name: 'この変更を戻す', exact: true }).click()
  await expect(page.getByRole('alert')).toHaveCount(0)
  await expect(page.getByText('保存していない変更はありません。')).toBeVisible()
})

test('V-02: taking back a change updates the open preview', async ({ page }) => {
  await openFixture(page, 'basic.html')
  await caret(page, 'p.lead', '月次', 0)
  await page.keyboard.type('XY')
  await tab(page, 'プレビュー').click()
  const lead = page.frameLocator('iframe[title="Mend preview"]').first().locator('p.lead')
  await expect(lead).toContainText('XY月次')
  await changes(page).getByRole('button', { name: 'この変更を戻す', exact: true }).click()
  await expect(lead).not.toContainText('XY')
  await tab(page, '編集').click()
  await expect(frame(page).locator('p.lead')).not.toContainText('XY')
})
