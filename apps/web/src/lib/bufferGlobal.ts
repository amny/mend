// isomorphic-git uses a global Buffer without importing it; the browser has none.
// Imported before @mend/history (lib/historyRuntime.ts), so it is in place when git code runs.
import { Buffer } from 'buffer'

const scope = globalThis as { Buffer?: unknown }
scope.Buffer ??= Buffer
