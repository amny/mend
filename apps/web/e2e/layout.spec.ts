// Layout of the editor screen: nothing important is cut off or covered.
import { expect, test, type Locator, type Page } from '@playwright/test'
import {
  caret,
  expectSaved,
  fixtureBytes,
  frame,
  launch,
  openFixture,
  openWithPicker,
} from './helpers'

interface Box {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

const boxOf = async (locator: Locator): Promise<Box> => {
  const box = await locator.boundingBox()
  if (!box) throw new Error(`no box: ${locator.toString()}`)
  return box
}
const overlaps = (a: Box, b: Box): boolean =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height

const bar = (page: Page): Locator => page.getByRole('toolbar', { name: '表' })
const saveButton = (page: Page): Locator => page.getByRole('button', { name: /^保存/ })
const innerHeight = (page: Page): Promise<number> =>
  frame(page)
    .locator('html')
    .evaluate((el) => el.ownerDocument.defaultView?.innerHeight ?? 0)

for (const width of [1024, 1280, 1439, 1440]) {
  test(`the top bar shows the whole file name and every button at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 768 })
    const name = 'quarterly-report.html'
    await launch(page, { [name]: fixtureBytes('basic.html') })
    await openWithPicker(page, name)
    await caret(page, 'p.lead', '月次', 0)
    await page.keyboard.type('X')
    await expect(page.locator('.dirty-badge')).toBeVisible()
    const fileName = page.locator('.file-name')
    expect(await fileName.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await expect(fileName).toHaveAttribute('title', name)
    for (const button of await page.locator('.topbar button').all()) {
      const box = await boxOf(button)
      expect(box.x).toBeGreaterThanOrEqual(0)
      expect(box.x + box.width).toBeLessThanOrEqual(width)
    }
  })
}

test('a very long file name is shortened and leaves the save buttons in the first row', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1024, height: 768 })
  const name = `${'long-name-'.repeat(20)}.html`
  await launch(page, { [name]: fixtureBytes('basic.html') })
  await openWithPicker(page, name)
  const save = await boxOf(saveButton(page))
  expect(save.x + save.width).toBeLessThanOrEqual(1024)
  expect(save.y).toBeLessThan((await boxOf(page.getByRole('button', { name: '検索' }))).y)
})

for (const width of [1024, 1280]) {
  test(`the save toast covers neither the history panel nor the table bar at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 768 })
    await openFixture(page, 'tables.html')
    await caret(page, '#cell-a1', 'りんご', 0)
    await page.keyboard.type('X')
    await saveButton(page).click()
    await expectSaved(page)
    const toast = page.locator('.toast')
    await expect(bar(page)).toBeVisible()
    expect(overlaps(await boxOf(toast), await boxOf(bar(page)))).toBe(false)
    await page.getByRole('tab', { name: '履歴' }).click()
    await expect(page.locator('.history-panel')).toBeVisible()
    expect(overlaps(await boxOf(toast), await boxOf(page.locator('.history-panel')))).toBe(false)
  })
}

test('the table bar takes its own row, and the clicked cell stays in view', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 600 })
  await openFixture(page, 'tables.html')
  const cell = frame(page).locator('#cell-a1')
  const full = await innerHeight(page)
  // Put the cell at the bottom edge of the view, where the bar is about to appear.
  await cell.evaluate((el, height) => {
    const win = el.ownerDocument.defaultView
    const spacer = el.ownerDocument.documentElement
    spacer.style.paddingBlock = '1000px'
    win?.scrollBy(0, el.getBoundingClientRect().bottom - height + 2)
  }, full)
  await cell.click()
  await expect(bar(page)).toBeVisible()
  await expect.poll(() => innerHeight(page)).toBeLessThan(full)
  const height = await innerHeight(page)
  await expect
    .poll(() => cell.evaluate((el) => el.getBoundingClientRect().bottom))
    .toBeLessThanOrEqual(height)
  expect(
    await cell.evaluate((el) => el.ownerDocument.getSelection()?.isCollapsed),
    'the click did not become a selection',
  ).toBe(true)
  expect(
    overlaps(
      await boxOf(bar(page)),
      await boxOf(page.locator('iframe[title="Mend editing view"]')),
    ),
  ).toBe(false)
})

test('the table bar waits for the mouse button to be released', async ({ page }) => {
  await openFixture(page, 'tables.html')
  const cell = await boxOf(frame(page).locator('#cell-a1'))
  await page.mouse.move(cell.x + cell.width / 2, cell.y + cell.height / 2)
  await page.mouse.down()
  await expect
    .poll(() =>
      frame(page)
        .locator('#cell-a1')
        .evaluate((el) => el.contains(el.ownerDocument.getSelection()?.focusNode ?? null)),
    )
    .toBe(true)
  await page.waitForTimeout(200)
  await expect(bar(page)).toHaveCount(0)
  await page.mouse.up()
  await expect(bar(page)).toBeVisible()
})
