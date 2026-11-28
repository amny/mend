// Phase 2 through the app UI: the formatting toolbar, Ctrl+K and the link dialog (AC-13, AC-14).
import { expect, test, type Page } from '@playwright/test'
import {
  caret,
  expectSaved,
  expectSingleReplacement,
  fixtureBytes,
  fixtureSource,
  innerHtml,
  openFixture,
  readFile,
  readText,
  writes,
} from './helpers'

const FIXTURE = 'inline-format.html'
const original = (): string => fixtureSource(FIXTURE)

async function saveFile(page: Page): Promise<{ bytes: Buffer; source: string }> {
  const before = await writes(page)
  await page.getByRole('button', { name: /^保存/ }).click()
  await expect.poll(() => writes(page)).toBe(before + 1)
  await expectSaved(page)
  return { bytes: await readFile(page, FIXTURE), source: await readText(page, FIXTURE) }
}

const button = (page: Page, name: string) =>
  page.getByRole('toolbar', { name: '装飾' }).getByRole('button', { name })

const linkDialog = (page: Page) => page.getByRole('dialog', { name: 'リンクを付ける' })

test('AC-13: the toolbar adds formatting around a selection; only the tags are saved', async ({
  page,
}) => {
  await openFixture(page, FIXTURE)
  await caret(page, '#plain', '普通の', 1)
  // A caret without a selection outside formatting: nothing to add or remove.
  await expect(button(page, '太字')).toBeDisabled()
  await caret(page, '#plain', '普通の', 0, 3)
  await expect(button(page, '太字')).toBeEnabled()
  await button(page, '太字').click()
  expect(await innerHtml(page, '#plain')).toBe('装飾のない<strong>普通の</strong>段落です。')
  await expect(button(page, '太字')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('complementary')).toContainText(
    '装飾のない<strong>普通の</strong>段落です。',
  )
  // The selection stayed in the editing view: the next button nests inside.
  await button(page, '斜体').click()
  await button(page, 'コード').click()
  expect(await innerHtml(page, '#plain')).toBe(
    '装飾のない<strong><em><code>普通の</code></em></strong>段落です。',
  )
  const { source } = await saveFile(page)
  expectSingleReplacement(
    original(),
    source,
    '普通の',
    '<strong><em><code>普通の</code></em></strong>',
  )
})

test('AC-14: the toolbar removes elements of the source; undoing everything saves the original bytes', async ({
  page,
}) => {
  await openFixture(page, FIXTURE)
  await caret(page, '#existing strong', '強調', 1)
  await expect(button(page, '太字')).toHaveAttribute('aria-pressed', 'true')
  await button(page, '太字').click()
  await caret(page, '#in-link a', '中の', 1)
  await expect(button(page, 'リンク')).toHaveAttribute('aria-pressed', 'true')
  await button(page, 'リンク').click()
  await expect(linkDialog(page)).toHaveCount(0)
  const first = await saveFile(page)
  expect(first.source).toBe(
    original()
      .replace('既存の<strong>強調</strong>と', '既存の強調と')
      .replace('<a href="#top">リンクの中の文</a>', 'リンクの中の文'),
  )
  // An element without an end tag cannot be removed.
  await caret(page, '#unclosed-strong strong', '強調', 1)
  await expect(button(page, '太字')).toBeDisabled()
  await expect(button(page, '太字')).toHaveAttribute('aria-pressed', 'true')
})

test('undoing a removal before saving gives back the original bytes', async ({ page }) => {
  await openFixture(page, FIXTURE)
  await caret(page, '#nested em', '内側', 1)
  await button(page, '斜体').click()
  await caret(page, '#nested', '外側', 1)
  await button(page, '太字').click()
  expect(await innerHtml(page, '#nested')).toBe('外側の内側強調の文。')
  await page.getByRole('button', { name: '元に戻す' }).click()
  await page.getByRole('button', { name: '元に戻す' }).click()
  const { bytes } = await saveFile(page)
  expect(bytes.equals(fixtureBytes(FIXTURE))).toBe(true)
})

test('Ctrl+K asks for the URL; empty and javascript: URLs are refused, Escape cancels', async ({
  page,
}) => {
  await openFixture(page, FIXTURE)
  await caret(page, '#plain', '普通の', 0, 3)
  await page.keyboard.press('ControlOrMeta+k')
  await expect(linkDialog(page)).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(linkDialog(page)).toHaveCount(0)
  expect(await innerHtml(page, '#plain')).toBe('装飾のない普通の段落です。')

  await page.keyboard.press('ControlOrMeta+k')
  const input = linkDialog(page).getByLabel('URL')
  await expect(input).toBeFocused()
  await linkDialog(page).getByRole('button', { name: 'リンクを付ける' }).click()
  await expect(linkDialog(page).getByRole('alert')).toHaveText('URLを入力してください。')
  await input.fill('javascript:alert(1)')
  await input.press('Enter')
  await expect(linkDialog(page).getByRole('alert')).toContainText('javascript:')
  await input.fill(' https://example.com/?a=1&b="2" ')
  await input.press('Enter')
  await expect(linkDialog(page)).toHaveCount(0)
  expect(await innerHtml(page, '#plain')).toBe(
    '装飾のない<a href="https://example.com/?a=1&amp;b=&quot;2&quot;">普通の</a>段落です。',
  )
  const { source } = await saveFile(page)
  expectSingleReplacement(
    original(),
    source,
    '普通の',
    '<a href="https://example.com/?a=1&amp;b=&quot;2&quot;">普通の</a>',
  )
  // Inside the link, Ctrl+K removes it (changing the URL is Phase 4).
  await caret(page, '#plain a', '普通の', 1)
  await page.keyboard.press('ControlOrMeta+k')
  await expect(linkDialog(page)).toHaveCount(0)
  expect(await innerHtml(page, '#plain')).toBe('装飾のない普通の段落です。')
})

test('the link button opens the same dialog; formatting is off in the preview', async ({
  page,
}) => {
  await openFixture(page, FIXTURE)
  await caret(page, '#plain', '段落', 0, 2)
  await button(page, 'リンク').click()
  await linkDialog(page).getByLabel('URL').fill('#top')
  await linkDialog(page).getByRole('button', { name: 'リンクを付ける' }).click()
  expect(await innerHtml(page, '#plain')).toBe('装飾のない普通の<a href="#top">段落</a>です。')
  await page.getByRole('tab', { name: 'プレビュー' }).click()
  for (const name of ['太字', '斜体', 'コード', 'リンク']) {
    await expect(button(page, name)).toBeDisabled()
  }
})
