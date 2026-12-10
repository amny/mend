// Phase 4 through the app UI: the table bar and the change list (E-11, AC-19, AC-20).
import { expect, test, type Page } from '@playwright/test'
import { caret, expectSaved, fixtureSource, frame, openFixture, readText, writes } from './helpers'

const FIXTURE = 'tables.html'
const original = (): string => fixtureSource(FIXTURE)

const bar = (page: Page) => page.getByRole('toolbar', { name: '表' })
const changes = (page: Page) => page.getByRole('complementary', { name: '変更箇所' })

test('AC-19: the table bar appears in editable tables; a new row and typing into it are saved', async ({
  page,
}) => {
  await openFixture(page, FIXTURE)
  await caret(page, 'caption', '料金表', 1)
  await expect(bar(page)).toHaveCount(0)
  await caret(page, '#span tr:nth-of-type(2) td', '左', 0)
  await expect(bar(page)).toHaveCount(0)
  await caret(page, '#implicit td', '一', 0)
  await expect(bar(page)).toContainText('表（1行目・1列目）')
  await expect(bar(page).getByRole('button', { name: '行を上へ' })).toBeDisabled()
  await expect(bar(page).getByRole('button', { name: '列を右へ' })).toBeEnabled()
  await bar(page).getByRole('button', { name: '行を追加' }).click()
  await page.keyboard.type('新')
  await bar(page).getByRole('button', { name: '列を右へ' }).click()
  await expect(changes(page).locator('.change-badge')).toHaveText(['行を追加', '列を右へ'])
  const before = await writes(page)
  await page.getByRole('button', { name: /^保存/ }).click()
  await expect.poll(() => writes(page)).toBe(before + 1)
  await expectSaved(page)
  const start = original().indexOf('<table id="implicit">')
  const end = original().indexOf('</table>', start)
  expect(await readText(page, FIXTURE)).toBe(
    original().slice(0, start) +
      [
        '<table id="implicit">',
        '    <tr><td>二</td><td>一</td></tr>',
        '    <tr><td></td><td>新</td></tr>',
        '    <tr><td>四</td><td>三</td></tr>',
        '  ',
      ].join('\n') +
      original().slice(end),
  )
})

test('AC-20: the table bar is disabled while a save waits for the conflict dialog', async ({
  page,
}) => {
  await openFixture(page, FIXTURE)
  await caret(page, '#cell-a1', 'りんご', 0)
  await bar(page).getByRole('button', { name: '列を削除' }).click()
  await expect(changes(page).locator('.change-badge')).toHaveText(['列を削除'])
  // The column is summed up by its heading.
  await expect(changes(page).locator('.change-before')).toHaveText(['<th>名前</th>'])
  await page.evaluate(
    (b) => window.__fakeFs.modifyExternally('tables.html', b),
    Buffer.from('<p>external</p>').toString('base64'),
  )
  await page.getByRole('button', { name: /^保存/ }).click()
  const dialog = page.getByRole('dialog', { name: 'ファイルが別の場所で更新されています' })
  await expect(dialog).toBeVisible()
  await expect(bar(page).getByRole('button', { name: '行を追加' })).toBeDisabled()
  await dialog.getByRole('button', { name: 'キャンセル' }).click()
  await caret(page, '#plain tbody tr:nth-of-type(2) td', '80', 0)
  await expect(bar(page).getByRole('button', { name: '行を追加' })).toBeEnabled()
  await expect(frame(page).locator('#plain th')).toHaveText(['価格', '備考'])
})
