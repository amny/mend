// P5-3: the history screen: versions, preview, diff, restoring a version and removing the history.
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

const NAME = 'basic.html'

test.beforeEach(async ({ page }) => {
  await page.goto('/')
  await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory()
    for await (const name of root.keys()) await root.removeEntry(name, { recursive: true })
  })
})

async function editLead(page: Page, text: string): Promise<void> {
  await caret(page, 'p.lead', '月次', 2)
  await page.keyboard.type(text)
}

async function save(page: Page): Promise<void> {
  const before = await writes(page)
  await page.getByRole('button', { name: /^保存/ }).click()
  await expect.poll(() => writes(page)).toBe(before + 1)
  await expectSaved(page)
}

const versionTab = (page: Page, name: string) =>
  page.getByRole('tablist', { name: '版の表示' }).getByRole('tab', { name })
const versionList = (page: Page) => page.getByRole('list', { name: '版' })
const versions = (page: Page) => versionList(page).getByRole('listitem')

async function openHistory(page: Page, count: number): Promise<void> {
  await page.getByRole('tab', { name: '履歴' }).click()
  // Saves are recorded after the save finishes; reopening the tab reads the list again.
  await expect(async () => {
    await page.getByRole('tab', { name: '編集' }).click()
    await page.getByRole('tab', { name: '履歴' }).click()
    await expect(versions(page)).toHaveCount(count, { timeout: 500 })
  }).toPass()
}

/** Opens basic.html and saves twice ("A", then "B" after 月次). */
async function twoSaves(page: Page): Promise<void> {
  await openFixture(page, NAME)
  await editLead(page, 'A')
  await save(page)
  await editLead(page, 'B')
  await save(page)
}

test('the history lists the versions; a version shows as a preview and as a diff', async ({
  page,
}) => {
  await openFixture(page, NAME)
  await page.getByRole('tab', { name: '履歴' }).click()
  await expect(page.getByRole('complementary', { name: '履歴' })).toContainText(
    '保存すると、ここに版が記録されます。',
  )
  await page.getByRole('tab', { name: '編集' }).click()
  await editLead(page, 'A')
  await save(page)
  await editLead(page, 'B')
  await save(page)
  await openHistory(page, 3)
  await expect(versions(page).locator('.change-badge')).toHaveText(['保存', '保存', '開いたとき'])
  await expect(versions(page).first()).toContainText('最新')
  await expect(versions(page).first()).toContainText('変更 1箇所')
  await expect(page.locator('.status-mode')).toHaveText('履歴：保存した版を表示中')

  // The latest version is chosen first; its diff against the one before is the "B".
  await versionTab(page, '差分').click()
  const diff = page.getByRole('region', { name: '差分' })
  await expect(diff.locator('del')).toHaveCount(0)
  await expect(diff.locator('ins')).toHaveText(['B'])
  await expect(diff.locator('.diff-del .diff-text')).toContainText('月次Aで集計')
  await expect(diff.locator('.diff-ins .diff-text')).toContainText('月次BAで集計')

  // The first version: a preview of the file as opened, and no version before it.
  await versions(page).nth(2).getByRole('button').first().click()
  await expect(page.getByText('最初の版です。比べる前の版はありません。')).toBeVisible()
  await page.locator('.history-compare select').selectOption('current')
  await expect(diff.locator('ins')).toHaveText(['BA'])
  await versionTab(page, 'プレビュー').click()
  await expect(page.frameLocator('.history-view iframe').locator('p.lead')).toHaveText(
    '現行システムでは受注データを月次で集計している。',
  )
})

test('AC-22: restoring a version writes its bytes back and opens it', async ({ page }) => {
  await twoSaves(page)
  await openHistory(page, 3)
  // The latest version has nothing to restore.
  await expect(versions(page).first().getByRole('button', { name: 'この版に戻す' })).toHaveCount(0)
  await versions(page).nth(2).getByRole('button').first().click()
  await versions(page).nth(2).getByRole('button', { name: 'この版に戻す' }).click()
  const dialog = page.getByRole('dialog', { name: 'この版に戻しますか？' })
  await expect(dialog).toContainText('今の内容は履歴に残る')
  await expect(dialog).not.toContainText('別のアプリ')
  await dialog.getByRole('button', { name: 'この版に戻す' }).click()
  await expect(page.getByRole('status')).toContainText('の版に戻しました')
  expect((await readFile(page, NAME)).equals(fixtureBytes(NAME))).toBe(true)
  await expect(frame(page).locator('p.lead')).toHaveText(
    '現行システムでは受注データを月次で集計している。',
  )
  await expect(page.getByRole('button', { name: '元に戻す' })).toBeDisabled()

  await openHistory(page, 4)
  await expect(versions(page).first().locator('.change-badge')).toHaveText('復元')
  await expect(versions(page).first()).toContainText('の版から')

  // Restored and edited again: the next save is a normal save on top.
  await page.getByRole('tab', { name: '編集' }).click()
  await editLead(page, 'C')
  await save(page)
  expect(await readText(page, NAME)).toBe(fixtureSource(NAME).replace('月次で', '月次Cで'))
})

test('AC-22: unsaved changes block restoring', async ({ page }) => {
  await twoSaves(page)
  await editLead(page, 'X')
  await openHistory(page, 3)
  await versions(page).nth(1).getByRole('button').first().click()
  await expect(versions(page).nth(1).getByRole('button', { name: 'この版に戻す' })).toBeDisabled()
  await expect(versions(page).nth(1)).toContainText('未保存の変更があります')
})

test('AC-22: restoring over an outside change keeps that change in the history', async ({
  page,
}) => {
  await twoSaves(page)
  const outside = fixtureSource(NAME).replace('受注', '発注')
  await page.evaluate(
    (b) => window.__fakeFs.modifyExternally('basic.html', b),
    Buffer.from(outside).toString('base64'),
  )
  await openHistory(page, 3)
  await versions(page).nth(2).getByRole('button').first().click()
  await versions(page).nth(2).getByRole('button', { name: 'この版に戻す' }).click()
  const dialog = page.getByRole('dialog', { name: 'この版に戻しますか？' })
  await expect(dialog).toContainText('別のアプリで変更されています')
  await dialog.getByRole('button', { name: 'この版に戻す' }).click()
  await expect(page.getByRole('status')).toContainText('の版に戻しました')
  expect((await readFile(page, NAME)).equals(fixtureBytes(NAME))).toBe(true)
  await openHistory(page, 5)
  await expect(versions(page).locator('.change-badge')).toHaveText([
    '復元',
    '外部の変更',
    '保存',
    '保存',
    '開いたとき',
  ])
})

test('the history of a file can be removed', async ({ page }) => {
  await twoSaves(page)
  await openHistory(page, 3)
  await page.getByRole('button', { name: 'このファイルの履歴を消す' }).click()
  const dialog = page.getByRole('dialog', { name: 'このファイルの履歴を消しますか？' })
  await expect(dialog).toContainText('（3版）')
  await expect(dialog).toContainText('元に戻せません')
  await dialog.getByRole('button', { name: '履歴を消す' }).click()
  await expect(page.getByRole('complementary', { name: '履歴' })).toContainText(
    '保存すると、ここに版が記録されます。',
  )
  expect(await readText(page, NAME)).toBe(fixtureSource(NAME).replace('月次で', '月次BAで'))
})
