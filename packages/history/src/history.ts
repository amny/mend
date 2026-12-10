// Phase 5: per-file save history in bare git repositories (requirements 8, "Git履歴管理").
// Environment-independent: the file system is injected (OPFS in the web app, node:fs in tests / desktop).
import git, { type PromiseFsClient } from 'isomorphic-git'

export type HistoryFs = PromiseFsClient

/** Why a version was recorded. */
export type VersionKind = 'opened' | 'save' | 'external' | 'restore'

export interface Version {
  readonly oid: string
  readonly kind: VersionKind
  /** File name at the time of the commit. */
  readonly name: string
  /** Milliseconds since the epoch (git keeps seconds). */
  readonly time: number
  /** Number of patches the save wrote; null when not a save. */
  readonly changes: number | null
  /** The version a restore copied; null otherwise. */
  readonly restoredFrom: string | null
}

export interface RecordInput {
  readonly kind: VersionKind
  readonly name: string
  readonly bytes: Uint8Array
  readonly changes?: number
  readonly restoredFrom?: string
}

interface WriteInput {
  readonly name: string
  /** Bytes the file had before this write (as opened, or as last written by Mend). */
  readonly before: Uint8Array
  /** Bytes written. */
  readonly after: Uint8Array
}

/** A save by the editor, or a restore of an earlier version (written back to the file as is). */
export type SaveInput =
  | (WriteInput & { readonly kind?: 'save'; readonly changes: number })
  | (WriteInput & { readonly kind: 'restore'; readonly restoredFrom: string })

export interface History {
  /** Commits `bytes` unless they equal the latest version; returns the latest version either way. */
  readonly record: (id: string, input: RecordInput) => Promise<Version>
  /**
   * Records one save or restore: first the bytes before it when they are not the latest version
   * ('opened' for a new history, 'external' when the file changed outside Mend), then the save.
   */
  readonly recordSave: (id: string, input: SaveInput) => Promise<Version>
  /** Newest first; empty when the file has no history. */
  readonly list: (id: string) => Promise<Version[]>
  readonly read: (id: string, oid: string) => Promise<Uint8Array>
  /** Deletes the whole history of one file. */
  readonly remove: (id: string) => Promise<void>
}

export interface HistoryOptions {
  readonly fs: HistoryFs
  /** Directory that holds one bare repository per file. */
  readonly root: string
  /** Clock for commit times (tests). */
  readonly now?: () => number
}

const AUTHOR_NAME = 'Mend'
const AUTHOR_EMAIL = 'mend@localhost'
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
const TRAILER = /^Mend-([A-Za-z-]+): (.*)$/
const KINDS: readonly VersionKind[] = ['opened', 'save', 'external', 'restore']
const SUBJECTS: Record<VersionKind, string> = {
  opened: 'Record the file as opened',
  save: 'Save',
  external: 'Record a change made outside Mend',
  restore: 'Restore an earlier version',
}

const isKind = (value: string): value is VersionKind => (KINDS as readonly string[]).includes(value)

const describe = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error)

const isNotFound = (error: unknown): boolean =>
  error instanceof Error &&
  (error.name === 'NotFoundError' || ('code' in error && error.code === 'NotFoundError'))

function message(input: RecordInput): string {
  const trailers = [
    `Mend-Kind: ${input.kind}`,
    `Mend-Name: ${input.name.replace(/[\r\n]/g, ' ')}`,
    ...(input.changes === undefined ? [] : [`Mend-Changes: ${String(input.changes)}`]),
    ...(input.restoredFrom === undefined ? [] : [`Mend-Restored-From: ${input.restoredFrom}`]),
  ]
  return `${SUBJECTS[input.kind]}\n\n${trailers.join('\n')}\n`
}

function parseTrailers(text: string): ReadonlyMap<string, string> {
  return new Map(
    text
      .split('\n')
      .map((line) => TRAILER.exec(line))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => [m[1] ?? '', m[2] ?? '']),
  )
}

function toVersion(oid: string, text: string, timestamp: number): Version {
  const trailers = parseTrailers(text)
  const kind = trailers.get('Kind') ?? ''
  const changes = trailers.get('Changes')
  return {
    oid,
    kind: isKind(kind) ? kind : 'save',
    name: trailers.get('Name') ?? '',
    time: timestamp * 1000,
    changes: changes !== undefined && /^\d+$/.test(changes) ? Number(changes) : null,
    restoredFrom: trailers.get('Restored-From') ?? null,
  }
}

export function createHistory({ fs, root, now = Date.now }: HistoryOptions): History {
  const gitdirOf = (id: string): string => {
    if (!ID_PATTERN.test(id)) throw new Error(`Mend: invalid history id ${JSON.stringify(id)}`)
    return `${root}/${id}.git`
  }

  // One queue per history: a save and the history screen may touch the same repository.
  const queues = new Map<string, Promise<unknown>>()
  const serial = <T>(id: string, task: () => Promise<T>): Promise<T> => {
    const previous = queues.get(id) ?? Promise.resolve()
    const next = previous.then(task, task)
    queues.set(
      id,
      next.catch(() => undefined),
    )
    return next
  }

  const head = async (gitdir: string): Promise<string | null> => {
    try {
      return await git.resolveRef({ fs, gitdir, ref: 'HEAD' })
    } catch (error: unknown) {
      if (isNotFound(error)) return null
      throw error
    }
  }

  const exists = async (path: string): Promise<boolean> => {
    try {
      await fs.promises.stat(path)
      return true
    } catch {
      return false
    }
  }

  const blobOf = async (gitdir: string, commitOid: string): Promise<string> => {
    const { tree } = await git.readTree({ fs, gitdir, oid: commitOid })
    const entry = tree.find((e) => e.type === 'blob')
    if (!entry) throw new Error(`Mend: history commit ${commitOid} holds no file`)
    return entry.oid
  }

  const versionOf = async (gitdir: string, oid: string): Promise<Version> => {
    const { commit } = await git.readCommit({ fs, gitdir, oid })
    return toVersion(oid, commit.message, commit.committer.timestamp)
  }

  const commitLocked = async (id: string, input: RecordInput): Promise<Version> => {
    const gitdir = gitdirOf(id)
    if (!(await exists(gitdir))) {
      await git.init({ fs, dir: gitdir, gitdir, bare: true, defaultBranch: 'main' })
    }
    const parent = await head(gitdir)
    const { oid: blob } = await git.hashBlob({ object: input.bytes })
    if (parent !== null && (await blobOf(gitdir, parent)) === blob) {
      return versionOf(gitdir, parent)
    }
    await git.writeBlob({ fs, gitdir, blob: input.bytes })
    const tree = await git.writeTree({
      fs,
      gitdir,
      tree: [{ mode: '100644', path: 'source.html', oid: blob, type: 'blob' }],
    })
    const date = new Date(now())
    const person = {
      name: AUTHOR_NAME,
      email: AUTHOR_EMAIL,
      timestamp: Math.floor(date.getTime() / 1000),
      timezoneOffset: date.getTimezoneOffset(),
    }
    const oid = await git.commit({
      fs,
      gitdir,
      message: message(input),
      author: person,
      committer: person,
      tree,
      parent: parent === null ? [] : [parent],
    })
    return versionOf(gitdir, oid)
  }

  const wrap = async <T>(what: string, id: string, task: () => Promise<T>): Promise<T> => {
    try {
      return await serial(id, task)
    } catch (error: unknown) {
      throw new Error(`Mend: could not ${what} history ${id}: ${describe(error)}`, { cause: error })
    }
  }

  const removeTree = async (path: string): Promise<void> => {
    const stat: unknown = await fs.promises.lstat(path)
    const isDirectory =
      typeof stat === 'object' &&
      stat !== null &&
      'isDirectory' in stat &&
      typeof stat.isDirectory === 'function' &&
      stat.isDirectory() === true
    if (!isDirectory) {
      await fs.promises.unlink(path)
      return
    }
    const names: unknown = await fs.promises.readdir(path)
    if (!Array.isArray(names)) throw new Error(`readdir ${path} returned no list`)
    for (const name of names) await removeTree(`${path}/${String(name)}`)
    await fs.promises.rmdir(path)
  }

  return {
    record: (id, input) => wrap('record', id, () => commitLocked(id, input)),
    recordSave: (id, input) =>
      wrap('record a save in', id, async () => {
        const gitdir = gitdirOf(id)
        const latest = (await exists(gitdir)) ? await head(gitdir) : null
        const { oid: before } = await git.hashBlob({ object: input.before })
        if (latest === null) {
          await commitLocked(id, { kind: 'opened', name: input.name, bytes: input.before })
        } else if ((await blobOf(gitdir, latest)) !== before) {
          await commitLocked(id, { kind: 'external', name: input.name, bytes: input.before })
        }
        return commitLocked(
          id,
          input.kind === 'restore'
            ? {
                kind: 'restore',
                name: input.name,
                bytes: input.after,
                restoredFrom: input.restoredFrom,
              }
            : { kind: 'save', name: input.name, bytes: input.after, changes: input.changes },
        )
      }),
    list: (id) =>
      wrap('list', id, async () => {
        const gitdir = gitdirOf(id)
        if (!(await exists(gitdir)) || (await head(gitdir)) === null) return []
        const commits = await git.log({ fs, gitdir, ref: 'HEAD' })
        return commits.map((c) => toVersion(c.oid, c.commit.message, c.commit.committer.timestamp))
      }),
    read: (id, oid) =>
      wrap('read', id, async () => {
        const gitdir = gitdirOf(id)
        const { blob } = await git.readBlob({ fs, gitdir, oid: await blobOf(gitdir, oid) })
        return blob
      }),
    remove: (id) =>
      wrap('remove', id, async () => {
        const gitdir = gitdirOf(id)
        if (await exists(gitdir)) await removeTree(gitdir)
      }),
  }
}
