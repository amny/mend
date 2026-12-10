// Phase 4 through the app UI: the attribute panel and the change list (E-10, AC-18, AC-20).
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

const FIXTURE = 'attributes.html'
const original = (): string => fixtureSource(FIXTURE)

async function saveFile(page: Page): Promise<{ bytes: Buffer; source: string }> {
  const before = await writes(page)
  await page.getByRole('button', { name: /^保存/ }).click()
  await expect.poll(() => writes(page)).toBe(before + 1)
  await expectSaved(page)
  return { bytes: await readFile(page, FIXTURE), source: await readText(page, FIXTURE) }
}

const panel = (page: Page) => page.getByRole('complementary', { name: /属性/ })
const changes = (page: Page) => page.getByRole('complementary', { name: '変更箇所' })

async function openPanel(page: Page): Promise<void> {
  await page.getByRole('button', { name: '属性パネル' }).click()
  await expect(panel(page)).toBeVisible()
}

test('AC-18: the panel shows the chosen element; a value is written on Enter, inside its start tag only', async ({
  page,
}) => {
  await openFixture(page, FIXTURE)
  await openPanel(page)
  await expect(panel(page)).toContainText('編集ビューで要素を選ぶと')
  await caret(page, '#link', 'リンク', 1)
  await expect(panel(page).locator('.attr-element')).toHaveText('a')
  const href = panel(page).getByLabel('href', { exact: true })
  await expect(href).toHaveValue('https://example.com/?a=1&b=2')
  await href.fill('https://example.com/?a=1&b=3')
  await href.press('Enter')
  await expect(frame(page).locator('#link')).toHaveAttribute('href', 'https://example.com/?a=1&b=3')
  await expect(changes(page).locator('.change-badge')).toHaveText(['属性'])
  await expect(changes(page).locator('.change-before')).toHaveText([
    'href: https://example.com/?a=1&b=2',
  ])
  await expect(changes(page).locator('.change-after')).toHaveText([
    'href: https://example.com/?a=1&b=3',
  ])
  // Removing and adding (blur writes too).
  await panel(page).getByRole('button', { name: 'target を削除' }).click()
  await panel(page).getByLabel('追加する属性の名前').fill('Title')
  await panel(page).getByLabel('追加する属性の値').fill('説明 & "引用"')
  await panel(page).getByRole('button', { name: '追加' }).click()
  await expect(panel(page).getByLabel('title', { exact: true })).toHaveValue('説明 & "引用"')
  await expect(changes(page).locator('.change-before')).toHaveText([
    'href: https://example.com/?a=1&b=2',
    'target: _blank',
    'title:（なし）',
  ])
  const { source } = await saveFile(page)
  expect(source).toBe(
    original().replace(
      '<a id="link" href="https://example.com/?a=1&amp;b=2" target="_blank">',
      '<a id="link" href="https://example.com/?a=1&amp;b=3" title="説明 &amp; &quot;引用&quot;">',
    ),
  )
})

test('AC-18: refused values and names show why; event handlers are read-only', async ({ page }) => {
  await openFixture(page, FIXTURE)
  await openPanel(page)
  await caret(page, '#link', 'リンク', 1)
  const href = panel(page).getByLabel('href', { exact: true })
  await href.fill('javascript:alert(1)')
  await href.press('Enter')
  await expect(panel(page).getByRole('alert')).toContainText('このURLは使えません')
  await expect(href).toHaveValue('https://example.com/?a=1&b=2')
  await expect(frame(page).locator('#link')).toHaveAttribute('href', 'https://example.com/?a=1&b=2')
  // Escape puts the field back.
  await href.fill('https://other.example/')
  await href.press('Escape')
  await expect(href).toHaveValue('https://example.com/?a=1&b=2')

  for (const [name, message] of [
    ['onclick', 'イベント属性'],
    ['target', 'すでにあります'],
    ['a b', '使えない文字'],
  ] as const) {
    await panel(page).getByLabel('追加する属性の名前').fill(name)
    await panel(page).getByRole('button', { name: '追加' }).click()
    await expect(panel(page).getByRole('alert')).toContainText(message)
  }
  await caret(page, '#btn', '押す', 1)
  const onclick = panel(page).getByLabel('onclick', { exact: true })
  await expect(onclick).toHaveJSProperty('readOnly', true)
  await expect(panel(page).getByRole('button', { name: 'onclick を削除' })).toHaveCount(0)
  await expect(changes(page).locator('.change')).toHaveCount(0)
})

test('AC-20: an image is chosen by clicking; undo and taking a change back restore the bytes', async ({
  page,
}) => {
  await openFixture(page, FIXTURE)
  await openPanel(page)
  await frame(page).locator('#pic').click()
  await expect(panel(page).locator('.attr-element')).toHaveText('img')
  const alt = panel(page).getByLabel('alt', { exact: true })
  await alt.fill('新しい説明')
  await alt.press('Enter')
  await panel(page).getByRole('button', { name: 'width を削除' }).click()
  await expect(changes(page).locator('.change')).toHaveCount(2)
  await changes(page).getByRole('button', { name: 'この変更を戻す', exact: true }).first().click()
  await expect(changes(page).locator('.change')).toHaveCount(1)
  await page.getByRole('button', { name: '元に戻す' }).click()
  await page.getByRole('button', { name: '元に戻す' }).click()
  await page.getByRole('button', { name: '元に戻す' }).click()
  await expect(changes(page).locator('.change')).toHaveCount(0)
  await expect(panel(page).getByLabel('alt', { exact: true })).toHaveValue('画像の説明')
  const { bytes } = await saveFile(page)
  expect(bytes.equals(fixtureBytes(FIXTURE))).toBe(true)
  await page.getByRole('button', { name: '属性パネルを閉じる' }).click()
  await expect(panel(page)).toHaveCount(0)
})
