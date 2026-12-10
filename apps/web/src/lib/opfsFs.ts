// A node-style promise fs on the origin private file system (OPFS), for isomorphic-git (P5-2).
// Only what isomorphic-git uses for bare repositories: files and directories (links are refused).
// Paths are absolute ("/mend-history/<id>.git/HEAD") and resolved from the OPFS root.
import { Buffer } from 'buffer'
import type { HistoryFs } from '@mend/history'

type Code = 'ENOENT' | 'EEXIST' | 'ENOTDIR' | 'EISDIR' | 'ENOTEMPTY' | 'EINVAL' | 'EPERM' | 'EIO'

/** An fs error with the node `code` isomorphic-git checks. */
export class FsError extends Error {
  constructor(
    readonly code: Code,
    operation: string,
    path: string,
    options?: { cause?: unknown },
  ) {
    super(`${code}: ${operation} ${path}`, options)
    this.name = 'FsError'
  }
}

const CODES: Readonly<Record<string, Code>> = {
  NotFoundError: 'ENOENT',
  TypeMismatchError: 'ENOTDIR',
  InvalidModificationError: 'ENOTEMPTY',
}

/** Maps a DOMException from OPFS to an FsError; other errors keep their meaning as EIO. */
const fail = (operation: string, path: string, error: unknown): FsError =>
  error instanceof FsError
    ? error
    : new FsError(
        (error instanceof DOMException ? CODES[error.name] : undefined) ?? 'EIO',
        operation,
        path,
        { cause: error },
      )

const segments = (path: string): string[] => path.split('/').filter((s) => s !== '' && s !== '.')

export interface Stats {
  readonly type: 'file' | 'dir'
  readonly mode: number
  readonly size: number
  readonly ino: number
  readonly mtimeMs: number
  readonly ctimeMs: number
  readonly uid: number
  readonly gid: number
  readonly dev: number
  readonly isFile: () => boolean
  readonly isDirectory: () => boolean
  readonly isSymbolicLink: () => boolean
}

const stats = (type: 'file' | 'dir', size: number, mtimeMs: number): Stats => ({
  type,
  mode: type === 'file' ? 0o100644 : 0o40000,
  size,
  ino: 0,
  mtimeMs,
  ctimeMs: mtimeMs,
  uid: 1,
  gid: 1,
  dev: 1,
  isFile: () => type === 'file',
  isDirectory: () => type === 'dir',
  isSymbolicLink: () => false,
})

const wantsText = (options: unknown): boolean =>
  options === 'utf8' ||
  (typeof options === 'object' &&
    options !== null &&
    'encoding' in options &&
    options.encoding === 'utf8')

export function createOpfsFs(
  root: () => Promise<FileSystemDirectoryHandle> = () => navigator.storage.getDirectory(),
): HistoryFs {
  /** The directory that holds the last segment, and that segment. */
  const parentOf = async (
    path: string,
  ): Promise<{ dir: FileSystemDirectoryHandle; name: string }> => {
    const parts = segments(path)
    const name = parts.pop()
    if (name === undefined) throw new FsError('EISDIR', 'resolve', path)
    let dir = await root()
    for (const part of parts) dir = await dir.getDirectoryHandle(part)
    return { dir, name }
  }

  const entry = async (path: string): Promise<FileSystemHandle> => {
    if (segments(path).length === 0) return root()
    const { dir, name } = await parentOf(path)
    try {
      return await dir.getFileHandle(name)
    } catch (error: unknown) {
      if (error instanceof DOMException && error.name === 'TypeMismatchError') {
        return dir.getDirectoryHandle(name)
      }
      throw error
    }
  }

  const run = async <T>(operation: string, path: string, task: () => Promise<T>): Promise<T> => {
    try {
      return await task()
    } catch (error: unknown) {
      throw fail(operation, path, error)
    }
  }

  const stat = (path: string): Promise<Stats> =>
    run('stat', path, async () => {
      const handle = await entry(path)
      if (handle.kind === 'directory') return stats('dir', 0, 0)
      const file = await (handle as FileSystemFileHandle).getFile()
      return stats('file', file.size, file.lastModified)
    })

  return {
    promises: {
      readFile: (path: string, options?: unknown): Promise<Buffer | string> =>
        run('readFile', path, async () => {
          const { dir, name } = await parentOf(path)
          const file = await (await dir.getFileHandle(name)).getFile()
          const bytes = Buffer.from(await file.arrayBuffer())
          return wantsText(options) ? bytes.toString('utf8') : bytes
        }),
      writeFile: (path: string, data: unknown): Promise<void> =>
        run('writeFile', path, async () => {
          const { dir, name } = await parentOf(path)
          const bytes =
            typeof data === 'string'
              ? new TextEncoder().encode(data)
              : data instanceof Uint8Array
                ? data
                : null
          if (bytes === null) throw new TypeError(`writeFile ${path}: unsupported data`)
          const stream = await (await dir.getFileHandle(name, { create: true })).createWritable()
          try {
            await stream.write(new Uint8Array(bytes))
            await stream.close()
          } catch (error: unknown) {
            await stream.abort().catch((abortError: unknown) => {
              console.error('Mend: could not abort an OPFS write', abortError)
            })
            throw error
          }
        }),
      unlink: (path: string): Promise<void> =>
        run('unlink', path, async () => {
          const { dir, name } = await parentOf(path)
          await dir.getFileHandle(name)
          await dir.removeEntry(name)
        }),
      readdir: (path: string): Promise<string[]> =>
        run('readdir', path, async () => {
          const handle = await entry(path)
          if (handle.kind !== 'directory') throw new FsError('ENOTDIR', 'readdir', path)
          const names: string[] = []
          for await (const name of (handle as FileSystemDirectoryHandle).keys()) names.push(name)
          return names.sort()
        }),
      mkdir: (path: string): Promise<void> =>
        run('mkdir', path, async () => {
          const { dir, name } = await parentOf(path)
          const exists = await dir.getDirectoryHandle(name).then(
            () => true,
            (error: unknown) => {
              if (error instanceof DOMException && error.name === 'NotFoundError') return false
              if (error instanceof DOMException && error.name === 'TypeMismatchError') return true
              throw error
            },
          )
          if (exists) throw new FsError('EEXIST', 'mkdir', path)
          await dir.getDirectoryHandle(name, { create: true })
        }),
      rmdir: (path: string): Promise<void> =>
        run('rmdir', path, async () => {
          const { dir, name } = await parentOf(path)
          await dir.getDirectoryHandle(name)
          await dir.removeEntry(name)
        }),
      stat,
      lstat: stat,
      // isomorphic-git binds these even though bare repositories never use links: OPFS has none,
      // so every path is "not a link" (EINVAL, as node reports it) and links cannot be made.
      readlink: (path: string): Promise<never> =>
        Promise.reject(new FsError('EINVAL', 'readlink', path)),
      symlink: (_target: string, path: string): Promise<never> =>
        Promise.reject(new FsError('EPERM', 'symlink', path)),
    },
  }
}
