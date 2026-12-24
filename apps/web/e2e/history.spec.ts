// P5-2: every save is recorded in the file's history, in the real OPFS with isomorphic-git.
// The history is read through window.__mendTestHooks.readHistory (the history screen comes in P5-3).
import { expect, test, type Page } from '@playwright/test'
import type { HistoryVersionDump } from '../src/testHooksTypes'
import {
  caret,
  expectSaved,
  fixtureBytes,
  fixtureSource,
  openFixture,
  readFile,
  writes,
} from './helpers'

const readHistory = (page: Page, name: string): Promise<HistoryVersionDump[]> =>
  page.evaluate((n) => {
    if (!window.__mendTestHooks) throw new Error('test hooks are not compiled in')
    return window.__mendTestHooks.readHistory(n)
  }, name)

const kinds = async (page: Page, name: string): Promise<string[]> =>
  (await readHistory(page, name)).map((v) => `${v.kind}:${String(v.changes)}`)

const bytesOf = (v: HistoryVersionDump | undefined): Buffer =>
  Buffer.from(v?.base64 ?? '', 'base64')

async function editLead(page: Page, text: string): Promise<void> {
  await caret(page, 'p.lead', '月次', 2)
  await page.keyboard.type(text)
}

async function save(page: Page, button: RegExp | string = /^保存/): Promise<void> {
  const before = await writes(page)
  await page.getByRole('button', { name: button }).click()
  await expect.poll(() => writes(page)).toBe(before + 1)
  await expectSaved(page)
}

test.beforeEach(async ({ page }) => {
  // OPFS belongs to the origin and outlives the page: start every test from an empty one.
  await page.goto('/')
  await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory()
    for await (const name of root.keys()) await root.removeEntry(name, { recursive: true })
  })
})

test('AC-21: the first save records the file as opened, then the save, byte for byte', async ({
  page,
}) => {
  await openFixture(page, 'bom.html')
  await editLead(page, 'XY')
  await save(page)
  await expect.poll(() => kinds(page, 'bom.html')).toEqual(['save:1', 'opened:null'])
  const [saved, opened] = await readHistory(page, 'bom.html')
  expect(bytesOf(opened).equals(fixtureBytes('bom.html'))).toBe(true)
  expect(bytesOf(saved).equals(await readFile(page, 'bom.html'))).toBe(true)
  expect(bytesOf(saved).subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]))

  // A save without changes adds nothing.
  await save(page)
  await page.waitForTimeout(300)
  expect(await kinds(page, 'bom.html')).toEqual(['save:1', 'opened:null'])
})

test('AC-21: a change made outside Mend is recorded before the overwrite', async ({ page }) => {
  await openFixture(page, 'basic.html')
  await editLead(page, 'A')
  await save(page)
  await expect.poll(() => kinds(page, 'basic.html')).toHaveLength(2)
  const outside = fixtureSource('basic.html').replace('受注', '発注')
  await page.evaluate(
    (b) => window.__fakeFs.modifyExternally('basic.html', b),
    Buffer.from(outside).toString('base64'),
  )
  await editLead(page, 'B')
  await page.getByRole('button', { name: /^保存/ }).click()
  await page
    .getByRole('dialog', { name: 'ファイルが別の場所で更新されています' })
    .getByRole('button', { name: '上書きする' })
    .click()
  await expectSaved(page)
  await expect
    .poll(() => kinds(page, 'basic.html'))
    .toEqual(['save:1', 'external:null', 'save:1', 'opened:null'])
  const versions = await readHistory(page, 'basic.html')
  expect(bytesOf(versions[1]).toString('utf8')).toBe(outside)
  expect(bytesOf(versions[0]).equals(await readFile(page, 'basic.html'))).toBe(true)
})

test('save as starts the history of the new file', async ({ page }) => {
  await openFixture(page, 'basic.html')
  await editLead(page, 'A')
  await save(page)
  await editLead(page, 'B')
  await page.evaluate(() => {
    window.__fakeFs.nextSave = 'copy.html'
  })
  await save(page, '別名で保存')
  await expect.poll(() => kinds(page, 'copy.html')).toEqual(['save:1'])
  expect(await kinds(page, 'basic.html')).toEqual(['save:1', 'opened:null'])
  const [copy] = await readHistory(page, 'copy.html')
  expect(bytesOf(copy).equals(await readFile(page, 'copy.html'))).toBe(true)

  // Later saves go to the new file's history.
  await editLead(page, 'C')
  await save(page)
  await expect.poll(() => kinds(page, 'copy.html')).toEqual(['save:1', 'save:1'])
})

test('AC-23: a failure to record the history keeps the save and says so', async ({ page }) => {
  const errors: string[] = []
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text())
  })
  await openFixture(page, 'basic.html')
  await editLead(page, 'A')
  await page.evaluate(() => window.__mendTestHooks?.failNextHistory())
  await save(page)
  await expect(page.getByRole('status')).toContainText('履歴には残せませんでした')
  expect(errors.some((e) => e.includes('could not record the save in the history'))).toBe(true)
  expect(await kinds(page, 'basic.html')).toEqual([])
  // The next save is recorded (with the file as it was before it).
  await editLead(page, 'B')
  await save(page)
  await expect.poll(() => kinds(page, 'basic.html')).toEqual(['save:1', 'opened:null'])
})
