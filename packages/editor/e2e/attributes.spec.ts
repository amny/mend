// Phase 4 (P4-2): choosing any element and editing its attributes in the editing view.
import { expect, test, type Page } from '@playwright/test'
import { caret, fixtureBytes, fixtureSource, frame, open, saveOk, state } from './helpers'

const FIXTURE = 'attributes.html'
const original = (): string => fixtureSource(FIXTURE)

const setAttr = (page: Page, name: string, value: string | null): Promise<boolean> =>
  page.evaluate(([n, v]) => window.mendTest.editor().setAttribute(n, v), [name, value] as const)

const level = (page: Page, n: number): Promise<void> =>
  page.evaluate((l) => window.mendTest.editor().setSelectionLevel(l), n)

/** The original source with each `[from, to]` replaced once. */
const replaced = (...pairs: readonly (readonly [string, string])[]): string =>
  pairs.reduce((s, [from, to]) => {
    expect(s.split(from)).toHaveLength(2)
    return s.replace(from, to)
  }, original())

const DOUBLE = '<p id="double" class="lead note" title="二重引用符">'
const offset = (markup: string): number => original().indexOf(markup)

test('every element around the caret can be chosen; the attributes of the chosen one are listed', async ({
  page,
}) => {
  await open(page, FIXTURE)
  await caret(page, '#double', '二重引用符の属性', 1)
  await expect
    .poll(async () => await state(page))
    .toMatchObject({
      selection: { path: ['p.lead', 'body.page'], level: 0 },
      attributes: {
        element: 'p.lead',
        canEdit: true,
        reason: null,
        items: [
          { name: 'id', value: 'double', editable: true },
          { name: 'class', value: 'lead note', editable: true },
          { name: 'title', value: '二重引用符', editable: true },
        ],
      },
    })
  await level(page, 1)
  expect((await state(page)).attributes).toMatchObject({
    element: 'body.page',
    items: [{ name: 'class', value: 'page' }],
  })
  // An inline element: no block around it, so the innermost element is chosen.
  await caret(page, '#link', 'リンク', 1)
  await expect
    .poll(async () => (await state(page)).selection)
    .toEqual({ path: ['a', 'body.page'], level: 0 })
  expect((await state(page)).block.canDelete).toBe(false)
  // Event handlers are listed but cannot be edited.
  await caret(page, '#btn', '押す', 1)
  await expect
    .poll(async () => (await state(page)).attributes.items)
    .toContainEqual({
      name: 'onclick',
      value: 'alert(1)',
      editable: false,
    })
  expect(await setAttr(page, 'onclick', 'x()')).toBe(false)
  expect(await setAttr(page, 'onmouseover', 'x()')).toBe(false)
})

test('changing, adding and removing attributes is saved inside the start tags only', async ({
  page,
}) => {
  await open(page, FIXTURE)
  await caret(page, '#double', '二重引用符の属性', 1)
  expect(await setAttr(page, 'class', 'lead')).toBe(true)
  expect(await setAttr(page, 'title', null)).toBe(true)
  expect(await setAttr(page, 'Data-Note', 'メモ & "引用"')).toBe(true)
  // The DOM shows the change at once.
  await expect(frame(page).locator('#double')).toHaveAttribute('class', 'lead')
  await caret(page, '#single', '単一引用符の属性', 1)
  expect(await setAttr(page, 'class', 'wide')).toBe(true)
  await caret(page, '#link', 'リンク', 1)
  expect(await setAttr(page, 'href', 'https://example.com/?a=1&b=3')).toBe(true)
  // A javascript: URL is refused.
  expect(await setAttr(page, 'href', ' javascript:alert(1)')).toBe(false)
  // The same value changes nothing.
  expect(await setAttr(page, 'target', '_blank')).toBe(false)

  const { source } = await saveOk(page)
  expect(source).toBe(
    replaced(
      [DOUBLE, '<p id="double" class="lead" data-note="メモ &amp; &quot;引用&quot;">'],
      ["class='lead'", "class='wide'"],
      ['href="https://example.com/?a=1&amp;b=2"', 'href="https://example.com/?a=1&amp;b=3"'],
    ),
  )
  const after = await state(page)
  expect(after.changes).toEqual([])
  expect(after.readOnly).toBeNull()
})

test('an image is chosen by clicking it', async ({ page }) => {
  await open(page, FIXTURE)
  await frame(page).locator('#pic').click()
  await expect
    .poll(async () => await state(page))
    .toMatchObject({
      selection: { path: ['img', 'body.page'], level: 0 },
      attributes: { element: 'img', canEdit: true },
    })
  expect(await setAttr(page, 'alt', '新しい説明')).toBe(true)
  expect(await setAttr(page, 'width', null)).toBe(true)
  const { source } = await saveOk(page)
  expect(source).toBe(replaced(['alt="画像の説明" width="100">', 'alt="新しい説明">']))
})

test('undo, redo, the change list and taking an attribute change back', async ({ page }) => {
  await open(page, FIXTURE)
  await caret(page, '#double', '二重引用符の属性', 1)
  await setAttr(page, 'class', 'x')
  const id = `attr:${offset(DOUBLE)}:class`
  expect((await state(page)).changes).toMatchObject([
    {
      id,
      kind: 'attr',
      attribute: { name: 'class', before: 'lead note', after: 'x' },
      before: 'lead note',
      after: 'x',
    },
  ])
  await page.keyboard.press('ControlOrMeta+z')
  await expect(frame(page).locator('#double')).toHaveAttribute('class', 'lead note')
  expect((await state(page)).changes).toEqual([])
  await page.keyboard.press('ControlOrMeta+Shift+z')
  await expect(frame(page).locator('#double')).toHaveAttribute('class', 'x')

  // An added attribute is listed with before null; taking it back removes it.
  await setAttr(page, 'lang', 'en')
  const added = `attr:${offset(DOUBLE)}:lang`
  expect((await state(page)).changes.find((c) => c.id === added)?.attribute).toEqual({
    name: 'lang',
    before: null,
    after: 'en',
  })
  expect(await page.evaluate((c) => window.mendTest.editor().revertChange(c), added)).toBe(true)
  await expect(frame(page).locator('#double')).not.toHaveAttribute('lang', /.*/)
  expect(await page.evaluate((c) => window.mendTest.editor().revertChange(c), id)).toBe(true)
  expect((await state(page)).changes).toEqual([])
  // Taking back is an undo step too.
  await page.keyboard.press('ControlOrMeta+z')
  await expect(frame(page).locator('#double')).toHaveAttribute('class', 'x')
  await page.keyboard.press('ControlOrMeta+z')
  await page.keyboard.press('ControlOrMeta+z')
  await page.keyboard.press('ControlOrMeta+z')
  expect((await state(page)).changes).toEqual([])
  const { bytes } = await saveOk(page)
  expect(bytes.equals(fixtureBytes(FIXTURE))).toBe(true)
})

test('a duplicate copies the changed attributes; a deleted element takes its changes with it', async ({
  page,
}) => {
  await open(page, FIXTURE)
  await caret(page, '#double', '二重引用符の属性', 1)
  await setAttr(page, 'class', 'x')
  expect(await page.evaluate(() => window.mendTest.editor().blockAction('duplicate'))).toBe(true)
  await caret(page, '#single', '単一引用符の属性', 1)
  await setAttr(page, 'class', 'gone')
  expect(await page.evaluate(() => window.mendTest.editor().blockAction('delete'))).toBe(true)
  expect((await state(page)).changes.filter((c) => c.kind === 'attr')).toHaveLength(2)
  const { source } = await saveOk(page)
  expect(source).toBe(
    replaced(
      [
        `${DOUBLE}二重引用符の属性</p>`,
        '<p id="double" class="x" title="二重引用符">二重引用符の属性</p>\n  <p class="x" title="二重引用符">二重引用符の属性</p>',
      ],
      ["\n  <p id='single' class='lead' title='単一引用符'>単一引用符の属性</p>", ''],
    ),
  )
  expect((await state(page)).readOnly).toBeNull()
})

test('new inline elements have no editable attributes', async ({ page }) => {
  await open(page, FIXTURE)
  await caret(page, '#upper', '大文字の属性名', 0, 3)
  expect(await page.evaluate(() => window.mendTest.editor().toggleFormat('strong'))).toBe(true)
  await caret(page, '#upper strong', '大文字', 1)
  // The innermost block is chosen first; the new element is one step in.
  await expect
    .poll(async () => (await state(page)).selection)
    .toEqual({ path: ['strong', 'p.Mixed', 'body.page'], level: 1 })
  await level(page, 0)
  expect((await state(page)).attributes).toMatchObject({
    element: 'strong',
    canEdit: false,
    reason: 'new-element',
  })
  expect(await setAttr(page, 'class', 'x')).toBe(false)
  // The element around it keeps its own attributes.
  await level(page, 1)
  expect(await setAttr(page, 'class', 'Other')).toBe(true)
  const { source } = await saveOk(page)
  expect(source).toBe(
    replaced([
      '<p id="upper" CLASS="Mixed">大文字の属性名',
      '<p id="upper" CLASS="Other"><strong>大文字</strong>の属性名',
    ]),
  )
})

test('changed attributes and their undo survive a navigation of the editing iframe', async ({
  page,
}) => {
  await open(page, FIXTURE)
  await caret(page, '#double', '二重引用符の属性', 1)
  await setAttr(page, 'class', 'x')
  await page.evaluate(() => {
    const win = document.querySelector('iframe')?.contentWindow
    if (!win) throw new Error('no editing iframe')
    win.location.replace('about:blank')
  })
  await page.waitForFunction(() => {
    const doc = document.querySelector('iframe')?.contentDocument
    return doc?.designMode === 'on' && doc.querySelector('#double') !== null
  })
  await expect(frame(page).locator('#double')).toHaveAttribute('class', 'x')
  expect((await state(page)).changes).toMatchObject([{ kind: 'attr', after: 'x' }])
  expect((await state(page)).canUndo).toBe(true)
  const { source } = await saveOk(page)
  expect(source).toBe(replaced(['class="lead note"', 'class="x"']))
  await page.evaluate(() => window.mendTest.editor().undo())
  await expect(frame(page).locator('#double')).toHaveAttribute('class', 'lead note')
})
