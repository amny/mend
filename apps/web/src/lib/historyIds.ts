// P5-2: which history belongs to which file. File handles have no path, so the handles are kept
// in IndexedDB and compared with isSameEntry, as for the recent files (F-06), but in a store of
// their own: recent files drop old entries, and a dropped entry must not cut a file's history.

export interface HistoryIds<H> {
  /** The history id of the file, created on first use. */
  readonly idOf: (handle: H) => Promise<string>
}

interface Entry<H> {
  readonly id: string
  readonly handle: H
}

const DB_NAME = 'mend-history'
const STORE = 'files'

const request = <T>(req: IDBRequest<T>, what: string): Promise<T> =>
  new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(new Error(`Mend: IndexedDB ${what} failed`, { cause: req.error }))
  })

function openDb(factory: IDBFactory): Promise<IDBDatabase> {
  const req = factory.open(DB_NAME, 1)
  req.onupgradeneeded = () => {
    req.result.createObjectStore(STORE, { keyPath: 'id' })
  }
  return request(req, 'open')
}

const isEntry = (v: unknown): v is Entry<unknown> =>
  typeof v === 'object' && v !== null && 'id' in v && 'handle' in v && typeof v.id === 'string'

/** The entry of the handle among known entries, or null. */
async function lookup<H>(
  entries: readonly Entry<H>[],
  handle: H,
  same: (a: H, b: H) => Promise<boolean>,
): Promise<Entry<H> | null> {
  for (const entry of entries) {
    if (await same(entry.handle, handle)) return entry
  }
  return null
}

/**
 * IndexedDB-backed ids. `same` compares two handles (isSameEntry for real handles); `newId`
 * makes ids (crypto.randomUUID by default).
 */
export function createHistoryIds<H>(
  factory: IDBFactory,
  same: (a: H, b: H) => Promise<boolean>,
  newId: () => string = () => crypto.randomUUID(),
): HistoryIds<H> {
  let db: Promise<IDBDatabase> | undefined
  const store = async (mode: IDBTransactionMode): Promise<IDBObjectStore> => {
    db ??= openDb(factory)
    return (await db).transaction(STORE, mode).objectStore(STORE)
  }
  const idOf = async (handle: H): Promise<string> => {
    const all: unknown[] = await request((await store('readonly')).getAll(), 'read')
    // Entries are written only by this module, so a valid entry holds a handle of type H.
    const entries = all.filter(isEntry) as Entry<H>[]
    const found = await lookup(entries, handle, same)
    if (found) return found.id
    const entry: Entry<H> = { id: newId(), handle }
    await request((await store('readwrite')).put(entry), 'write')
    return entry.id
  }
  return { idOf: serialized(idOf) }
}

/** Runs calls one after another: two saves must not both add an entry for the same new file. */
function serialized<A, R>(task: (arg: A) => Promise<R>): (arg: A) => Promise<R> {
  let queue: Promise<unknown> = Promise.resolve()
  return (arg) => {
    const next = queue.then(
      () => task(arg),
      () => task(arg),
    )
    queue = next.catch(() => undefined)
    return next
  }
}

/** In-memory ids for test builds: the E2E fake file handles cannot be stored in IndexedDB. */
export interface MemoryHistoryIds<H> extends HistoryIds<H> {
  /** Ids of the known handles that match (tests look files up by name). */
  readonly find: (match: (handle: H) => boolean) => string[]
}

export function createMemoryHistoryIds<H>(
  same: (a: H, b: H) => Promise<boolean>,
  newId: () => string = () => crypto.randomUUID(),
): MemoryHistoryIds<H> {
  const entries: Entry<H>[] = []
  return {
    idOf: serialized(async (handle: H) => {
      const found = await lookup(entries, handle, same)
      if (found) return found.id
      const entry = { id: newId(), handle }
      entries.push(entry)
      return entry.id
    }),
    find: (match) => entries.filter((e) => match(e.handle)).map((e) => e.id),
  }
}
