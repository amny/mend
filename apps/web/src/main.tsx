import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { createWebFileAdapter, type AfterSaveHook } from './lib/fileAdapter'
import { createFileHistory } from './lib/fileHistory'
import { createHistoryIds, createMemoryHistoryIds } from './lib/historyIds'
import { createRecentFiles } from './lib/recentFiles'
import './styles.css'
import { consumeHistoryFault, installHistoryReader } from './testHooks'

const rootElement = document.getElementById('root')
if (!rootElement) {
  throw new Error('Mend: #root element not found in index.html')
}

const sameEntry = (a: FileSystemFileHandle, b: FileSystemFileHandle): Promise<boolean> =>
  a.isSameEntry(b)

// Test builds keep the history ids in memory: the E2E fake file handles cannot be stored in IndexedDB.
const testIds =
  import.meta.env.VITE_MEND_TEST_HOOKS === '1' ? createMemoryHistoryIds(sameEntry) : null
const fileHistory = createFileHistory({ ids: testIds ?? createHistoryIds(indexedDB, sameEntry) })
if (testIds) {
  installHistoryReader({
    idsNamed: (name) => testIds.find((handle) => handle.name === name),
    list: fileHistory.list,
    read: fileHistory.read,
  })
}

/** S-04: every successful save is recorded in the file's history (P5-2). */
const afterSave: AfterSaveHook = (saved) =>
  consumeHistoryFault()
    ? Promise.reject(new Error('Mend: history fault injected by a test'))
    : fileHistory.recordSave(saved)

createRoot(rootElement).render(
  <StrictMode>
    <App
      adapter={createWebFileAdapter()}
      recentFiles={createRecentFiles()}
      afterSave={afterSave}
      history={fileHistory}
    />
  </StrictMode>,
)
