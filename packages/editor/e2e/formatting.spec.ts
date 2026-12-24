// Phase 2: adding and removing new inline elements (strong / em / code / a) around a selection in one text node.
import { expect, test, type Page } from '@playwright/test'
import {
  caret,
  expectSingleReplacement,
  fixtureBytes,
  fixtureSource,
  innerHtml,
  open,
  saveOk,
  state,
  structure,
} from './helpers'

const FIXTURE = 'inline-format.html'
const original = (): string => fixtureSource(FIXTURE)

const toggle = (page: Page, tag: 'strong' | 'em' | 'code' | 'a', href?: string): Promise<boolean> =>
  page.evaluate(([t, h]) => window.mendTest.editor().toggleFormat(t, h), [tag, href] as const)

test('Ctrl+B wraps the selection in <strong> and saves only the new tags', async ({ page }) => {
  await open(page, FIXTURE)
  await caret(page, '#plain', '普通の', 0, 3)
  await page.keyboard.press('ControlOrMeta+b')
  expect(await innerHtml(page, '#plain')).toBe('装飾のない<strong>普通の</strong>段落です。')
  const s = await state(page)
  expect(s.formatting.active.strong).toBe('new')
  expect(s.changes.map((c) => c.after)).toEqual(['装飾のない<strong>普通の</strong>段落です。'])
  const { source } = await saveOk(page)
  expectSingleReplacement(original(), source, '普通の段落', '<strong>普通の</strong>段落')
})

test('Ctrl+I and Ctrl+E add <em> and <code>; nesting works inside a new element', async ({
  page,
}) => {
  await open(page, FIXTURE)
  await caret(page, '#plain', '普通の段落', 0, 5)
  await page.keyboard.press('ControlOrMeta+i')
  await caret(page, '#plain', '段落', 0, 2)
  await page.keyboard.press('ControlOrMeta+e')
  expect(await innerHtml(page, '#plain')).toBe('装飾のない<em>普通の<code>段落</code></em>です。')
  const { source } = await saveOk(page)
  expectSingleReplacement(original(), source, '普通の段落', '<em>普通の<code>段落</code></em>')
  // The empty text after the <code> stays as a virtual record: the editor resyncs and stays editable.
  expect((await state(page)).readOnly).toBeNull()
})

test('the same shortcut removes the new element again, and undo/redo step through it', async ({
  page,
}) => {
  await open(page, FIXTURE)
  const before = await structure(page)
  await caret(page, '#plain', '普通の', 0, 3)
  await page.keyboard.press('ControlOrMeta+b')
  await page.keyboard.press('ControlOrMeta+b')
  expect(await structure(page)).toBe(before)
  expect((await state(page)).changes).toEqual([])

  await page.keyboard.press('ControlOrMeta+z')
  expect(await innerHtml(page, '#plain')).toBe('装飾のない<strong>普通の</strong>段落です。')
  await page.keyboard.press('ControlOrMeta+z')
  expect(await structure(page)).toBe(before)
  await page.keyboard.press('ControlOrMeta+y')
  expect(await innerHtml(page, '#plain')).toBe('装飾のない<strong>普通の</strong>段落です。')
  await page.keyboard.press('ControlOrMeta+z')
  const { bytes } = await saveOk(page)
  expect(bytes.equals(fixtureBytes(FIXTURE))).toBe(true)
})

test('AC-13: formatting taken off with the same shortcut saves the original bytes', async ({
  page,
}) => {
  await open(page, FIXTURE)
  for (const [key, tag] of [
    ['b', 'strong'],
    ['i', 'em'],
    ['e', 'code'],
  ] as const) {
    await caret(page, '#plain', '普通の', 0, 3)
    await page.keyboard.press(`ControlOrMeta+${key}`)
    expect(await innerHtml(page, '#plain')).toBe(`装飾のない<${tag}>普通の</${tag}>段落です。`)
    await page.keyboard.press(`ControlOrMeta+${key}`)
    expect((await state(page)).changes).toEqual([])
  }
  await caret(page, '#plain', '普通の', 0, 3)
  expect(await toggle(page, 'a', '#x')).toBe(true)
  expect(await innerHtml(page, '#plain')).toBe('装飾のない<a href="#x">普通の</a>段落です。')
  expect(await toggle(page, 'a')).toBe(true)
  expect((await state(page)).changes).toEqual([])
  const { bytes } = await saveOk(page)
  expect(bytes.equals(fixtureBytes(FIXTURE))).toBe(true)
})

test('typing inside and next to a new element keeps the structure', async ({ page }) => {
  await open(page, FIXTURE)
  await caret(page, '#plain', '普通の', 0, 3)
  await page.keyboard.press('ControlOrMeta+b')
  await caret(page, '#plain strong', '普通の', 2)
  await page.keyboard.type('X')
  // At the boundary Chrome types into the element before it (like most editors), so type after one character.
  await caret(page, '#plain', '段落', 1)
  await page.keyboard.type('Y')
  expect(await innerHtml(page, '#plain')).toBe('装飾のない<strong>普通Xの</strong>段Y落です。')
  const { source } = await saveOk(page)
  expectSingleReplacement(original(), source, '普通の段落', '<strong>普通Xの</strong>段Y落')
})

test('Shift+Enter inside a new element writes the file’s <br> notation', async ({ page }) => {
  await open(page, FIXTURE)
  await caret(page, '#plain', '普通の', 0, 3)
  await page.keyboard.press('ControlOrMeta+b')
  await caret(page, '#plain strong', '普通の', 2)
  await page.keyboard.press('Shift+Enter')
  const { source } = await saveOk(page)
  expectSingleReplacement(original(), source, '普通の段落', '<strong>普通<br />の</strong>段落')
})

test('a new <a> gets its href; inside a link the link is removed instead of nested', async ({
  page,
}) => {
  await open(page, FIXTURE)
  await caret(page, '#plain', '普通の', 0, 3)
  expect(await toggle(page, 'a')).toBe(false)
  expect(await toggle(page, 'a', 'https://example.com/?x=1&y="2"')).toBe(true)
  await caret(page, '#plain a', '普通の', 0, 1)
  await expect.poll(async () => (await state(page)).formatting.active.a).toBe('new')
  await caret(page, '#in-link', '中の', 0, 2)
  expect(await toggle(page, 'a', '#x')).toBe(true)
  expect(await innerHtml(page, '#in-link')).toBe('リンクの中の文')
  const { source } = await saveOk(page)
  expect(source).toBe(
    original()
      .replace(
        '普通の段落',
        '<a href="https://example.com/?x=1&amp;y=&quot;2&quot;">普通の</a>段落',
      )
      .replace('<a href="#top">リンクの中の文</a>', 'リンクの中の文'),
  )
})

test('selections across nodes are not wrapped', async ({ page }) => {
  await open(page, FIXTURE)
  const before = await structure(page)
  await caret(page, '#existing', '既存の', 0, 1)
  // The focus is in a <strong> of the source: Ctrl+I finds no <em> to remove and does not wrap either.
  await page.evaluate(() => window.mendTest.selectAcross('既存の', 1, '強調', 1))
  // selectionchange is dispatched asynchronously.
  await expect.poll(async () => (await state(page)).formatting.canWrap).toBe(false)
  await page.keyboard.press('ControlOrMeta+i')
  expect(await structure(page)).toBe(before)
  expect((await state(page)).changes).toEqual([])
})

test('reverting the change removes all new elements in one undo step', async ({ page }) => {
  await open(page, FIXTURE)
  await caret(page, '#plain', '普通の段落', 0, 5)
  await page.keyboard.press('ControlOrMeta+b')
  await caret(page, '#plain strong', '段落', 0, 2)
  await page.keyboard.press('ControlOrMeta+i')
  await caret(page, '#plain em', '段落', 1)
  await page.keyboard.press('Shift+Enter')
  await page.keyboard.type('Z')
  const [change] = (await state(page)).changes
  if (!change) throw new Error('no change')
  await page.evaluate((id) => window.mendTest.editor().revertChange(id), change.id)
  expect(await innerHtml(page, '#plain')).toBe('装飾のない普通の段落です。')
  expect((await state(page)).changes).toEqual([])
  await page.keyboard.press('ControlOrMeta+z')
  expect(await innerHtml(page, '#plain')).toBe(
    '装飾のない<strong>普通の<em>段<br>Z落</em></strong>です。',
  )
  await page.keyboard.press('ControlOrMeta+y')
  const { bytes } = await saveOk(page)
  expect(bytes.equals(fixtureBytes(FIXTURE))).toBe(true)
})

test('after saving, the element is part of the file and editing goes on', async ({ page }) => {
  await open(page, FIXTURE)
  await caret(page, '#plain', '普通の', 0, 3)
  await page.keyboard.press('ControlOrMeta+b')
  const first = await saveOk(page)
  const s = await state(page)
  expect(s.changes).toEqual([])
  expect(s.readOnly).toBeNull()
  // The saved element now belongs to the source: undo does not remove it; the shortcut removes it as an element of
  // the source (P2-3), and undo puts it back.
  await page.keyboard.press('ControlOrMeta+z')
  expect(await innerHtml(page, '#plain')).toBe('装飾のない<strong>普通の</strong>段落です。')
  await caret(page, '#plain strong', '普通の', 0, 3)
  await expect.poll(async () => (await state(page)).formatting.active.strong).toBe('source')
  await page.keyboard.press('ControlOrMeta+b')
  expect(await innerHtml(page, '#plain')).toBe('装飾のない普通の段落です。')
  await page.keyboard.press('ControlOrMeta+z')
  expect(await innerHtml(page, '#plain')).toBe('装飾のない<strong>普通の</strong>段落です。')
  // New formatting and typing in the saved element still work.
  await caret(page, '#plain', '段落', 0, 2)
  await page.keyboard.press('ControlOrMeta+i')
  await caret(page, '#plain strong', '普通の', 3)
  await page.keyboard.type('!')
  const second = await saveOk(page)
  expectSingleReplacement(
    first.source,
    second.source,
    '普通の</strong>段落',
    '普通の!</strong><em>段落</em>',
  )
})

test('new elements survive a navigation of the editing iframe', async ({ page }) => {
  await open(page, FIXTURE)
  await caret(page, '#plain', '普通の段落', 0, 5)
  await page.keyboard.press('ControlOrMeta+b')
  await caret(page, '#plain strong', '段落', 0, 2)
  await page.keyboard.press('ControlOrMeta+i')
  await page.evaluate(() => {
    const win = document.querySelector('iframe')?.contentWindow
    if (!win) throw new Error('no editing iframe')
    win.location.replace('about:blank')
  })
  await page.waitForFunction(() => {
    const doc = document.querySelector('iframe')?.contentDocument
    return doc?.designMode === 'on' && doc.querySelector('#plain em') !== null
  })
  expect(await innerHtml(page, '#plain')).toBe(
    '装飾のない<strong>普通の<em>段落</em></strong>です。',
  )
  expect((await state(page)).readOnly).toBeNull()
  await page.keyboard.press('ControlOrMeta+z')
  expect(await innerHtml(page, '#plain')).toBe('装飾のない<strong>普通の段落</strong>です。')
  const { source } = await saveOk(page)
  expectSingleReplacement(original(), source, '普通の段落', '<strong>普通の段落</strong>')
})

test('Ctrl+K asks the app for a URL on a selection, and removes the link inside one', async ({
  page,
}) => {
  await open(page, FIXTURE)
  const before = await structure(page)
  await caret(page, '#plain', '普通の', 0, 3)
  await expect.poll(async () => (await state(page)).formatting.canWrap).toBe(true)
  await page.keyboard.press('ControlOrMeta+k')
  expect(await page.evaluate(() => window.mendTest.shortcuts)).toEqual(['link'])
  expect(await structure(page)).toBe(before)
  await caret(page, '#in-link', '中の', 1)
  await expect.poll(async () => (await state(page)).formatting.active.a).toBe('source')
  await page.keyboard.press('ControlOrMeta+k')
  expect(await innerHtml(page, '#in-link')).toBe('リンクの中の文')
  expect(await page.evaluate(() => window.mendTest.shortcuts)).toEqual(['link'])
})
