// P5-2 / P5-3: records every successful save in the file's history (requirements 8, S-04), and lets
// the history screen list, read, restore and remove versions.
// The repositories live in OPFS under /mend-history; the git code is loaded on the first use.
import { decodeUtf8, encodeUtf8 } from '@mend/core'
import type { History, Version } from '@mend/history'
import type { OpenedFile, SavedFile } from './fileAdapter'
import type { HistoryIds } from './historyIds'

export interface RestoredFile {
  /** The file before the restore, as Mend knows it. */
  readonly before: OpenedFile
  /** The file as written back. */
  readonly after: OpenedFile
  /** The bytes on disk when they changed outside Mend (kept in the history first). */
  readonly onDisk?: Uint8Array
  /** The version that was written back. */
  readonly restoredFrom: string
}

export interface FileHistory {
  readonly recordSave: (saved: SavedFile) => Promise<void>
  readonly recordRestore: (restored: RestoredFile) => Promise<void>
  /** Versions of the file, newest first; empty before its first save. */
  readonly versions: (handle: FileSystemFileHandle) => Promise<Version[]>
  readonly readVersion: (handle: FileSystemFileHandle, oid: string) => Promise<Uint8Array>
  readonly removeHistory: (handle: FileSystemFileHandle) => Promise<void>
  /** By history id (test hooks). */
  readonly list: (id: string) => Promise<Version[]>
  readonly read: (id: string, oid: string) => Promise<Uint8Array>
}

export interface FileHistoryOptions {
  readonly ids: HistoryIds<FileSystemFileHandle>
  /** Loads the git code and the file system (tests may pass another). */
  readonly load?: () => Promise<History>
  /** Cross-tab lock: two tabs saving the same file must not write one repository at once. */
  readonly lock?: <T>(name: string, task: () => Promise<T>) => Promise<T>
}

export const HISTORY_ROOT = '/mend-history'

const loadHistory = async (): Promise<History> => {
  const runtime = await import('./historyRuntime')
  return runtime.createHistory({ fs: runtime.createOpfsFs(), root: HISTORY_ROOT })
}

const webLock = <T>(name: string, task: () => Promise<T>): Promise<T> =>
  navigator.locks.request(name, task)

const bytesOf = (file: OpenedFile): Uint8Array => encodeUtf8(file.source, file.hasBom)

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((byte, i) => byte === b[i])

/**
 * The source of a version when writing it back gives exactly its bytes (the check before a
 * restore writes the file); null when it is not UTF-8 or would not round-trip.
 */
export function decodeVersion(bytes: Uint8Array): { source: string; hasBom: boolean } | null {
  const decoded = decodeUtf8(bytes)
  if (!decoded.ok) return null
  return sameBytes(encodeUtf8(decoded.source, decoded.hasBom), bytes)
    ? { source: decoded.source, hasBom: decoded.hasBom }
    : null
}

export function createFileHistory({
  ids,
  load = loadHistory,
  lock = webLock,
}: FileHistoryOptions): FileHistory {
  let history: Promise<History> | undefined
  const get = (): Promise<History> => {
    history ??= load().catch((error: unknown) => {
      history = undefined
      throw new Error('Mend: could not load the history code', { cause: error })
    })
    return history
  }

  let persisted = false
  const persist = (): void => {
    if (persisted) return
    persisted = true
    // Asks the browser not to clear OPFS under storage pressure; Chrome decides without a prompt.
    navigator.storage?.persist?.().catch((error: unknown) => {
      console.error('Mend: could not request persistent storage', error)
    })
  }

  return {
    recordSave: async ({ before, after, changes, asNew, onDisk }) => {
      if (!after.handle) throw new Error(`Mend: the saved file ${after.name} has no handle`)
      const id = await ids.idOf(after.handle)
      const h = await get()
      persist()
      await lock(`mend-history:${id}`, async () => {
        if (asNew) {
          await h.record(id, { kind: 'save', name: after.name, bytes: bytesOf(after), changes })
        } else {
          await h.recordSave(id, {
            name: after.name,
            before: onDisk ?? bytesOf(before),
            after: bytesOf(after),
            changes,
          })
        }
      })
    },
    recordRestore: async ({ before, after, onDisk, restoredFrom }) => {
      if (!after.handle) throw new Error(`Mend: the restored file ${after.name} has no handle`)
      const id = await ids.idOf(after.handle)
      const h = await get()
      await lock(`mend-history:${id}`, async () => {
        await h.recordSave(id, {
          kind: 'restore',
          name: after.name,
          before: onDisk ?? bytesOf(before),
          after: bytesOf(after),
          restoredFrom,
        })
      })
    },
    versions: async (handle) => (await get()).list(await ids.idOf(handle)),
    readVersion: async (handle, oid) => (await get()).read(await ids.idOf(handle), oid),
    removeHistory: async (handle) => {
      const id = await ids.idOf(handle)
      const h = await get()
      await lock(`mend-history:${id}`, () => h.remove(id))
    },
    list: async (id) => (await get()).list(id),
    read: async (id, oid) => (await get()).read(id, oid),
  }
}
