// P5-2: history ids (IndexedDB through fake-indexeddb) and how saves are recorded.
import * as fs from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHistory } from '@mend/history'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { OpenedFile } from '../src/lib/fileAdapter'
import { createFileHistory, decodeVersion } from '../src/lib/fileHistory'
import { createHistoryIds, createMemoryHistoryIds } from '../src/lib/historyIds'

/** A structured-cloneable stand-in for a file handle. */
interface Token {
  readonly path: string
}
const sameToken = (a: Token, b: Token): Promise<boolean> => Promise.resolve(a.path === b.path)

function counter(): () => string {
  let n = 0
  return () => `id${String(++n)}`
}

describe('createHistoryIds', () => {
  it('gives one id per file and keeps it across instances', async () => {
    const factory = new IDBFactory()
    const newId = counter()
    const ids = createHistoryIds(factory, sameToken, newId)
    expect(await ids.idOf({ path: 'a' })).toBe('id1')
    expect(await ids.idOf({ path: 'b' })).toBe('id2')
    expect(await ids.idOf({ path: 'a' })).toBe('id1')
    const reopened = createHistoryIds(factory, sameToken, newId)
    expect(await reopened.idOf({ path: 'b' })).toBe('id2')
  })

  it('adds one entry when a new file is looked up twice at once', async () => {
    const ids = createHistoryIds(new IDBFactory(), sameToken, counter())
    const [a, b] = await Promise.all([ids.idOf({ path: 'x' }), ids.idOf({ path: 'x' })])
    expect(a).toBe('id1')
    expect(b).toBe('id1')
  })

  it('reports IndexedDB failures with context', async () => {
    const ids = createHistoryIds<unknown>(new IDBFactory(), () => Promise.resolve(false))
    // A function cannot be stored (the same DataCloneError the E2E fake handles cause).
    await expect(ids.idOf(() => undefined)).rejects.toThrow(
      /IndexedDB write failed|could not be cloned/,
    )
  })
})

describe('createMemoryHistoryIds', () => {
  it('finds ids by a property of the handle', async () => {
    const ids = createMemoryHistoryIds(sameToken, counter())
    await ids.idOf({ path: 'a.html' })
    await ids.idOf({ path: 'b.html' })
    expect(ids.find((t) => t.path === 'b.html')).toEqual(['id2'])
  })
})

describe('createFileHistory', () => {
  let root = ''
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'mend-web-history-'))
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  const handle = (path: string): FileSystemFileHandle =>
    ({ name: path, path }) as unknown as FileSystemFileHandle
  const file = (path: string, source: string, hasBom = false): OpenedFile => ({
    name: path,
    source,
    hasBom,
    lastModified: 0,
    handle: handle(path),
  })
  const setup = () => {
    const ids = createMemoryHistoryIds<FileSystemFileHandle>(
      (a, b) => Promise.resolve(a.name === b.name),
      counter(),
    )
    const locks: string[] = []
    const history = createFileHistory({
      ids,
      load: () => Promise.resolve(createHistory({ fs, root })),
      lock: (name, task) => {
        locks.push(name)
        return task()
      },
    })
    return { history, locks }
  }
  const text = (bytes: Uint8Array): string =>
    new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)

  it('records an overwrite with the bytes before it, BOM included', async () => {
    const { history, locks } = setup()
    await history.recordSave({
      before: file('a.html', 'old', true),
      after: file('a.html', 'new', true),
      changes: 1,
      asNew: false,
    })
    const versions = await history.list('id1')
    expect(versions.map((v) => v.kind)).toEqual(['save', 'opened'])
    const bytes = await history.read('id1', versions[0]?.oid ?? '')
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
    expect(text(bytes.slice(3))).toBe('new')
    expect(locks).toEqual(['mend-history:id1'])
  })

  it('records a save as in the history of the new file only', async () => {
    const { history } = setup()
    await history.recordSave({
      before: file('a.html', 'a'),
      after: file('a.html', 'b'),
      changes: 1,
      asNew: false,
    })
    await history.recordSave({
      before: file('a.html', 'b'),
      after: file('copy.html', 'c'),
      changes: 2,
      asNew: true,
    })
    expect((await history.list('id1')).map((v) => v.kind)).toEqual(['save', 'opened'])
    expect(
      (await history.list('id2')).map((v) => `${v.kind}:${v.name}:${String(v.changes)}`),
    ).toEqual(['save:copy.html:2'])
  })

  it('records the bytes on disk before an overwrite that follows an outside change', async () => {
    const { history } = setup()
    await history.recordSave({
      before: file('a.html', 'a'),
      after: file('a.html', 'b'),
      changes: 1,
      asNew: false,
    })
    await history.recordSave({
      before: file('a.html', 'b'),
      after: file('a.html', 'c'),
      changes: 1,
      asNew: false,
      onDisk: new TextEncoder().encode('outside'),
    })
    const versions = await history.list('id1')
    expect(versions.map((v) => v.kind)).toEqual(['save', 'external', 'save', 'opened'])
    expect(text(await history.read('id1', versions[1]?.oid ?? ''))).toBe('outside')
  })

  it('lists, reads, restores and removes by handle', async () => {
    const { history } = setup()
    await history.recordSave({
      before: file('a.html', 'v1'),
      after: file('a.html', 'v2'),
      changes: 1,
      asNew: false,
    })
    const [, first] = await history.versions(handle('a.html'))
    expect(text(await history.readVersion(handle('a.html'), first?.oid ?? ''))).toBe('v1')
    await history.recordRestore({
      before: file('a.html', 'v2'),
      after: file('a.html', 'v1'),
      restoredFrom: first?.oid ?? '',
    })
    expect((await history.versions(handle('a.html'))).map((v) => v.kind)).toEqual([
      'restore',
      'save',
      'opened',
    ])
    await history.removeHistory(handle('a.html'))
    expect(await history.versions(handle('a.html'))).toEqual([])
    expect(await history.versions(handle('never-saved.html'))).toEqual([])
  })

  it('refuses a saved file without a handle', async () => {
    const { history } = setup()
    await expect(
      history.recordSave({
        before: file('a.html', 'a'),
        after: { ...file('a.html', 'b'), handle: null },
        changes: 1,
        asNew: true,
      }),
    ).rejects.toThrow(/has no handle/)
  })

  it('reports a failure to load the history code, and tries again next time', async () => {
    let attempts = 0
    const history = createFileHistory({
      ids: createMemoryHistoryIds<FileSystemFileHandle>(() => Promise.resolve(true)),
      load: () => {
        attempts++
        return Promise.reject(new Error('chunk failed'))
      },
      lock: (_name, task) => task(),
    })
    await expect(history.list('x')).rejects.toThrow(/could not load the history code/)
    await expect(history.list('x')).rejects.toThrow(/could not load the history code/)
    expect(attempts).toBe(2)
  })
})

describe('decodeVersion', () => {
  it('accepts bytes that are written back unchanged, BOM included', () => {
    const bom = Uint8Array.of(0xef, 0xbb, 0xbf, 0x61)
    expect(decodeVersion(bom)).toEqual({ source: 'a', hasBom: true })
    expect(decodeVersion(new TextEncoder().encode('<p>x</p>\r\n'))).toEqual({
      source: '<p>x</p>\r\n',
      hasBom: false,
    })
  })

  it('refuses bytes that are not UTF-8', () => {
    expect(decodeVersion(Uint8Array.of(0x61, 0xff))).toBeNull()
  })
})
