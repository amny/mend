// Test-only hooks, compiled in only when VITE_MEND_TEST_HOOKS=1 (Playwright, AC-08, P5-2).

import type { MendTestHooks } from './testHooksTypes'

declare global {
  interface Window {
    /** Present only in test builds. */
    __mendTestHooks?: MendTestHooks
  }
}

export interface HistoryReader {
  /** History ids of the files with this name. */
  readonly idsNamed: (name: string) => string[]
  readonly list: (id: string) => Promise<
    {
      readonly oid: string
      readonly kind: string
      readonly name: string
      readonly changes: number | null
    }[]
  >
  readonly read: (id: string, oid: string) => Promise<Uint8Array>
}

let failNextSave = false
let failNextHistory = false
let reader: HistoryReader | null = null

/** true once after window.__mendTestHooks.failNextSave() was called. */
export function consumeSaveFault(): boolean {
  const fail = failNextSave
  failNextSave = false
  return fail
}

/** true once after window.__mendTestHooks.failNextHistory() was called. */
export function consumeHistoryFault(): boolean {
  const fail = failNextHistory
  failNextHistory = false
  return fail
}

/** Lets readHistory reach the history (main.tsx, test builds only). */
export function installHistoryReader(next: HistoryReader): void {
  reader = next
}

const toBase64 = (bytes: Uint8Array): string => {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

if (import.meta.env.VITE_MEND_TEST_HOOKS === '1') {
  window.__mendTestHooks = {
    failNextSave: () => {
      failNextSave = true
    },
    failNextHistory: () => {
      failNextHistory = true
    },
    readHistory: async (name) => {
      if (!reader) throw new Error('Mend test hooks: the history reader is not installed')
      const ids = reader.idsNamed(name)
      if (ids.length > 1)
        throw new Error(`Mend test hooks: ${String(ids.length)} histories for ${name}`)
      const [id] = ids
      if (id === undefined) return []
      const versions = await reader.list(id)
      const r = reader
      return Promise.all(
        versions.map(async (v) => ({
          kind: v.kind,
          name: v.name,
          changes: v.changes,
          base64: toBase64(await r.read(id, v.oid)),
        })),
      )
    },
  }
}
