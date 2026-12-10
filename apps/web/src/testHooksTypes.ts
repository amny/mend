// Types of window.__mendTestHooks, shared with the E2E tests (which do not compile src/testHooks.ts).

/** One history version as the E2E tests read it (newest first). */
export interface HistoryVersionDump {
  readonly kind: string
  readonly name: string
  readonly changes: number | null
  readonly base64: string
}

export interface MendTestHooks {
  readonly failNextSave: () => void
  /** Makes the next history record fail (the save itself still succeeds). */
  readonly failNextHistory: () => void
  /** The history of the file with this name; [] before its first save. */
  readonly readHistory: (name: string) => Promise<HistoryVersionDump[]>
}
