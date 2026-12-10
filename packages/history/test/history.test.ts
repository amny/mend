import * as fs from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { createHistory, type History } from '../src'

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text)
const text = (data: Uint8Array): string => new TextDecoder().decode(data)

let root = ''
let clock = 0
let history: History

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'mend-history-'))
  clock = Date.UTC(2026, 11, 1, 9, 0, 0)
  history = createHistory({
    fs,
    root,
    now: () => {
      clock += 60_000
      return clock
    },
  })
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('history', () => {
  test('the first save records the file as opened, then the save', async () => {
    const saved = await history.recordSave('a1', {
      name: 'page.html',
      before: bytes('<p>old</p>'),
      after: bytes('<p>new</p>'),
      changes: 1,
    })
    expect(saved).toMatchObject({ kind: 'save', name: 'page.html', changes: 1, restoredFrom: null })
    const versions = await history.list('a1')
    expect(versions.map((v) => v.kind)).toEqual(['save', 'opened'])
    expect(versions[0]?.time).toBe(Date.UTC(2026, 11, 1, 9, 2, 0))
    expect(text(await history.read('a1', versions[1]?.oid ?? ''))).toBe('<p>old</p>')
    expect(text(await history.read('a1', saved.oid))).toBe('<p>new</p>')
  })

  test('keeps the exact bytes, BOM and CRLF included', async () => {
    const data = Uint8Array.of(0xef, 0xbb, 0xbf, ...bytes('<p>a</p>\r\n'))
    const v = await history.record('b', { kind: 'opened', name: 'b.html', bytes: data })
    expect(await history.read('b', v.oid)).toEqual(data)
  })

  test('records a change made outside Mend before the next save', async () => {
    await history.recordSave('c', {
      name: 'c.html',
      before: bytes('1'),
      after: bytes('2'),
      changes: 1,
    })
    await history.recordSave('c', {
      name: 'c.html',
      before: bytes('2'),
      after: bytes('3'),
      changes: 1,
    })
    await history.recordSave('c', {
      name: 'c.html',
      before: bytes('outside'),
      after: bytes('4'),
      changes: 2,
    })
    const versions = await history.list('c')
    expect(versions.map((v) => `${v.kind}:${String(v.changes)}`)).toEqual([
      'save:2',
      'external:null',
      'save:1',
      'save:1',
      'opened:null',
    ])
  })

  test('does not add a version when the bytes did not change', async () => {
    const first = await history.recordSave('d', {
      name: 'd.html',
      before: bytes('x'),
      after: bytes('x'),
      changes: 0,
    })
    expect(first.kind).toBe('opened')
    await history.recordSave('d', {
      name: 'd.html',
      before: bytes('x'),
      after: bytes('x'),
      changes: 0,
    })
    expect(await history.list('d')).toHaveLength(1)
  })

  test('a restore records where it came from', async () => {
    const saved = await history.recordSave('e', {
      name: 'e.html',
      before: bytes('v1'),
      after: bytes('v2'),
      changes: 1,
    })
    const [, opened] = await history.list('e')
    const restored = await history.record('e', {
      kind: 'restore',
      name: 'e.html',
      bytes: await history.read('e', opened?.oid ?? ''),
      restoredFrom: opened?.oid ?? '',
    })
    expect(restored).toMatchObject({ kind: 'restore', restoredFrom: opened?.oid, changes: null })
    expect(restored.oid).not.toBe(saved.oid)
    expect(text(await history.read('e', restored.oid))).toBe('v1')
  })

  test('a restore through recordSave keeps an outside change first', async () => {
    await history.recordSave('r', {
      name: 'r.html',
      before: bytes('v1'),
      after: bytes('v2'),
      changes: 1,
    })
    const [, first] = await history.list('r')
    const restored = await history.recordSave('r', {
      kind: 'restore',
      name: 'r.html',
      before: bytes('outside'),
      after: bytes('v1'),
      restoredFrom: first?.oid ?? '',
    })
    expect(restored).toMatchObject({ kind: 'restore', restoredFrom: first?.oid, changes: null })
    expect((await history.list('r')).map((v) => v.kind)).toEqual([
      'restore',
      'external',
      'save',
      'opened',
    ])
  })

  test('histories are separate, and one can be removed', async () => {
    await history.record('f', { kind: 'opened', name: 'f.html', bytes: bytes('f') })
    await history.record('g', { kind: 'opened', name: 'g.html', bytes: bytes('g') })
    await history.remove('f')
    expect(await history.list('f')).toEqual([])
    expect(await history.list('g')).toHaveLength(1)
    expect(fs.existsSync(join(root, 'f.git'))).toBe(false)
    await history.remove('missing')
  })

  test('parallel saves are recorded one after another', async () => {
    await Promise.all(
      ['1', '2', '3', '4'].map((n, i) =>
        history.record('h', { kind: 'save', name: 'h.html', bytes: bytes(n), changes: i }),
      ),
    )
    expect((await history.list('h')).map((v) => v.changes)).toEqual([3, 2, 1, 0])
  })

  test('refuses ids that are not plain names, with context', async () => {
    await expect(history.list('../x')).rejects.toThrow(/could not list history \.\.\/x/)
    await expect(history.read('a1', 'f'.repeat(40))).rejects.toThrow(/could not read history a1/)
  })
})
