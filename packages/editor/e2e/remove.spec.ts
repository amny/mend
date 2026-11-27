// Phase 2 (P2-3): removing inline elements of the source. Only their two tags are deleted from the file.
import { expect, test, type Page } from '@playwright/test'
import {
  expectSingleReplacement,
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

const FIXTURE = 'inline-format.html'
const original = (): string => fixtureSource(FIXTURE)

/** Clicks the element and puts the caret (or selection) into its first text node. */
async function caretIn(page: Page, selector: string, start: number, end?: number): Promise<void> {
  const el = frame(page).locator(selector).first()
  await el.click()
  await el.evaluate(
    (node, [s, e]) => {
      const doc = node.ownerDocument
      const text = doc.createTreeWalker(node, NodeFilter.SHOW_TEXT).nextNode()
      if (!text) throw new Error('no text node')
      doc.getSelection()?.setBaseAndExtent(text, s, text, e ?? s)
    },
    [start, end] as const,
  )
}

const active = async (page: Page, tag: 'strong' | 'em' | 'code' | 'a'): Promise<unknown> =>
  (await state(page)).formatting.active[tag]

test('Ctrl+B in a <strong> of the source removes its tags; saving deletes only the tags', async ({
  page,
}) => {
  await open(page, FIXTURE)
  await caretIn(page, '#existing strong', 1)
  await expect.poll(() => active(page, 'strong')).toBe('source')
  await page.keyboard.press('ControlOrMeta+b')
  expect(await innerHtml(page, '#existing')).toMatch(/^既存の強調と<em>/)
  const s = await state(page)
  expect(s.changes).toMatchObject([
    { kind: 'remove', before: '<strong>強調</strong>', after: '強調' },
  ])
  expect(s.canUndo).toBe(true)
  const { source } = await saveOk(page)
  expectSingleReplacement(original(), source, '既存の<strong>強調</strong>と', '既存の強調と')
  const after = await state(page)
  expect(after.changes).toEqual([])
  expect(after.readOnly).toBeNull()
})

test('undo and redo put the tags back and remove them again', async ({ page }) => {
  await open(page, FIXTURE)
  const before = await structure(page)
  await caretIn(page, '#existing em', 1)
  await page.keyboard.press('ControlOrMeta+i')
  expect(await structure(page)).not.toBe(before)
  await page.keyboard.press('ControlOrMeta+z')
  expect(await structure(page)).toBe(before)
  expect((await state(page)).changes).toEqual([])
  await page.keyboard.press('ControlOrMeta+y')
  expect(await innerHtml(page, '#existing')).toContain('と斜体と')
  await page.keyboard.press('ControlOrMeta+z')
  const { bytes } = await saveOk(page)
  expect(bytes.equals(fixtureBytes(FIXTURE))).toBe(true)
})

test('elements with attributes or other elements inside are removed as a whole', async ({
  page,
}) => {
  await open(page, FIXTURE)
  await caretIn(page, '#attrs strong', 1)
  await page.keyboard.press('ControlOrMeta+b')
  await caretIn(page, '#nested em', 1)
  await expect.poll(() => active(page, 'strong')).toBe('source')
  await page.keyboard.press('ControlOrMeta+b')
  expect(await innerHtml(page, '#nested')).toBe('外側の<em>内側</em>強調の文。')
  await caretIn(page, '#nested em', 1)
  await page.keyboard.press('ControlOrMeta+i')
  await caretIn(page, '#existing a', 1)
  await page.evaluate(() => window.mendTest.editor().toggleFormat('a', 'ignored'))
  await caretIn(page, '#existing code', 1)
  await page.keyboard.press('ControlOrMeta+e')
  expect((await state(page)).changes.map((c) => c.before)).toEqual([
    '<code>code()</code>',
    '<a>リンク</a>',
    '<strong>強調</strong>',
    '<strong>外側の内側強調</strong>',
    '<em>内側</em>',
  ])
  const { source } = await saveOk(page)
  expect(source).toBe(
    original()
      .replace('<code>code()</code>', 'code()')
      .replace('<a href="https://example.com/?a=1&amp;b=2">リンク</a>', 'リンク')
      .replace('<strong class="hl" data-x="1">強調</strong>', '強調')
      .replace('<strong>外側の<em>内側</em>強調</strong>', '外側の内側強調'),
  )
  expect((await state(page)).readOnly).toBeNull()
})

test('an element without an end tag is not removed', async ({ page }) => {
  await open(page, FIXTURE)
  const before = await structure(page)
  await caretIn(page, '#unclosed-strong strong', 1)
  await expect.poll(() => active(page, 'strong')).toBe('fixed')
  await page.keyboard.press('ControlOrMeta+b')
  expect(await structure(page)).toBe(before)
  expect((await state(page)).changes).toEqual([])
})

test('a removal that would change how a reference reads is stopped before writing', async ({
  page,
}) => {
  await open(page, FIXTURE)
  await caretIn(page, '#ref-join em', 1)
  await page.keyboard.press('ControlOrMeta+i')
  const outcome = await save(page)
  expect(outcome).toMatchObject({ ok: false, code: 'verification-failed' })
  // Nothing was committed: the change is still there and can be undone.
  expect((await state(page)).changes).toHaveLength(1)
  await page.keyboard.press('ControlOrMeta+z')
  expect(await innerHtml(page, '#ref-join')).toBe('AT&amp;<em>;T</em>の表記')
})

test('reverting the change puts the tags back as one undo step', async ({ page }) => {
  await open(page, FIXTURE)
  await caretIn(page, '#existing strong', 1)
  await page.keyboard.press('ControlOrMeta+b')
  const [change] = (await state(page)).changes
  if (!change) throw new Error('no change')
  expect(change.id).toMatch(/^remove:/)
  await page.evaluate((id) => window.mendTest.editor().revealChange(id), change.id)
  await page.evaluate((id) => window.mendTest.editor().revertChange(id), change.id)
  expect(await innerHtml(page, '#existing')).toMatch(/^既存の<strong>強調<\/strong>と/)
  expect((await state(page)).changes).toEqual([])
  await page.keyboard.press('ControlOrMeta+z')
  expect(await innerHtml(page, '#existing')).toMatch(/^既存の強調と/)
  await page.keyboard.press('ControlOrMeta+y')
  const { bytes } = await saveOk(page)
  expect(bytes.equals(fixtureBytes(FIXTURE))).toBe(true)
})

test('the texts of a removed element can be edited and formatted before and after saving', async ({
  page,
}) => {
  await open(page, FIXTURE)
  await caretIn(page, '#existing strong', 1)
  await page.keyboard.press('ControlOrMeta+b')
  // The texts stay separate nodes: type into the former <strong> text and wrap part of it.
  await page.evaluate(() => window.mendTest.select('強調', 1))
  await page.keyboard.type('X')
  await page.evaluate(() => window.mendTest.select('強X調', 2, 3))
  await page.keyboard.press('ControlOrMeta+i')
  const first = await saveOk(page)
  expectSingleReplacement(
    original(),
    first.source,
    '既存の<strong>強調</strong>と',
    '既存の強X<em>調</em>と',
  )
  expect((await state(page)).readOnly).toBeNull()
  // After saving, the joined text is still edited piece by piece, and the saved <em> can be removed again.
  await page.evaluate(() => window.mendTest.select('強X', 2))
  await page.keyboard.type('Y')
  await caretIn(page, '#existing em', 1)
  await page.keyboard.press('ControlOrMeta+i')
  await caretIn(page, '#existing code', 1)
  await page.keyboard.press('ControlOrMeta+e')
  const second = await saveOk(page)
  expectSingleReplacement(
    first.source,
    second.source,
    '既存の強X<em>調</em>と<em>斜体</em>と<code>code()</code>',
    '既存の強XY調と<em>斜体</em>とcode()',
  )
  expect((await state(page)).readOnly).toBeNull()
})

test('removals survive a navigation of the editing iframe, saved and unsaved', async ({ page }) => {
  await open(page, FIXTURE)
  await caretIn(page, '#existing strong', 1)
  await page.keyboard.press('ControlOrMeta+b')
  const first = await saveOk(page)
  await caretIn(page, '#existing em', 1)
  await page.keyboard.press('ControlOrMeta+i')
  await page.evaluate(() => {
    const win = document.querySelector('iframe')?.contentWindow
    if (!win) throw new Error('no editing iframe')
    win.location.replace('about:blank')
  })
  await page.waitForFunction(() => {
    const doc = document.querySelector('iframe')?.contentDocument
    return doc?.designMode === 'on' && doc.querySelector('#existing') !== null
  })
  expect((await state(page)).readOnly).toBeNull()
  expect(await innerHtml(page, '#existing')).toMatch(/^既存の強調と斜体と<code>/)
  // The texts joined by the saved removal are separate nodes again.
  expect(
    await frame(page)
      .locator('#existing')
      .evaluate((p) =>
        Array.from(p.childNodes.values())
          .slice(0, 3)
          .map((n) => n.textContent),
      ),
  ).toEqual(['既存の', '強調', 'と'])
  await page.keyboard.press('ControlOrMeta+z')
  expect(await innerHtml(page, '#existing')).toMatch(/^既存の強調と<em>斜体<\/em>と/)
  await page.keyboard.press('ControlOrMeta+y')
  const second = await saveOk(page)
  expectSingleReplacement(first.source, second.source, '<em>斜体</em>', '斜体')
})
