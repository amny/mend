// P5-2: records every successful save in the file's history (requirements 8, S-04).
// The repositories live in OPFS under /mend-history; the git code is loaded on the first use.
import { encodeUtf8 } from '@mend/core'
import type { History, Version } from '@mend/history'
import type { OpenedFile, SavedFile } from './fileAdapter'
import type { HistoryIds } from './historyIds'

export interface FileHistory {
  readonly recordSave: (saved: SavedFile) => Promise<void>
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
    list: async (id) => (await get()).list(id),
    read: async (id, oid) => (await get()).read(id, oid),
  }
}
