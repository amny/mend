// Editor screen (docs/screens/editor.png): header, change list, editing view / preview / history, status bar
// and the save flow (F-02 to F-05, S-03, S-04), including restoring an earlier version (P5-3).
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { parseDocument, type InlineTag, type SaveError } from '@mend/core'
import {
  createEditor,
  createPreview,
  type BlockAction,
  type BlockState,
  type ChangeEntry,
  type TableAction,
  type EditorState,
  type MendEditor,
  type PreparedSave,
  type Preview,
  type Shortcut,
} from '@mend/editor'
import type { Version } from '@mend/history'
import {
  FileError,
  type AfterSaveHook,
  type FileAdapter,
  type OpenedFile,
} from '../lib/fileAdapter'
import { formatVersionDate } from '../lib/diffView'
import { decodeVersion, type FileHistory } from '../lib/fileHistory'
import { caretLocation, encodingLabel } from '../lib/format'
import { formatAction } from '../lib/formatting'
import {
  describeIssue,
  fileErrorMessage,
  readOnlyMessage,
  saveErrorMessage,
  type Message,
} from '../lib/messages'
import { consumeSaveFault } from '../testHooks'
import { AttributePanel } from './AttributePanel'
import { BlockPath, BlockToolbar } from './BlockToolbar'
import { ChangeList } from './ChangeList'
import { Dialog, Toast } from './Dialog'
import { DiffView } from './DiffView'
import { FormatToolbar } from './FormatToolbar'
import { useVersions, VersionList, VersionView } from './HistoryView'
import { Logo, RedoIcon, RefreshIcon, SearchIcon, TagIcon, UndoIcon, WarningIcon } from './Icons'
import { LinkDialog } from './LinkDialog'
import { SearchBar } from './SearchBar'
import { TableBar } from './TableBar'

export interface EditorScreenProps {
  readonly file: OpenedFile
  readonly adapter: FileAdapter
  readonly afterSave: AfterSaveHook
  readonly history: FileHistory
  /** An earlier version was written back: the file is opened again with it (P5-3). */
  readonly onRestored: (file: OpenedFile, toast: ToastMessage) => void
  /** Shown once when the screen opens (after a restore). */
  readonly initialToast?: ToastMessage
  /** The file was saved (new timestamp, maybe a new handle after "別名で保存"). */
  readonly onFileChange: (file: OpenedFile) => void
  readonly onDirtyChange: (dirty: boolean) => void
  readonly onHome: () => void
}

export interface ToastMessage {
  readonly title: string
  readonly body: string
}

type Mode = 'edit' | 'preview' | 'diff' | 'history'

const MODES: readonly Mode[] = ['edit', 'preview', 'diff', 'history']

const MODE_LABELS: Record<Mode, string> = {
  edit: '編集',
  preview: 'プレビュー',
  diff: '差分',
  history: '履歴',
}

const MODE_STATUS: Record<Mode, string> = {
  edit: '編集モード：スクリプト無効',
  preview: 'プレビュー：スクリプト有効',
  diff: '差分：保存すると書き込まれる内容',
  history: '履歴：保存した版を表示中',
}

/** What a save would write now, or why it would be refused. */
type PendingSave =
  | { readonly kind: 'ready'; readonly source: string }
  | { readonly kind: 'refused'; readonly reason: string }

interface RestorePlan {
  readonly version: Version
  readonly source: string
  readonly hasBom: boolean
  /** The file changed on disk after it was opened or saved. */
  readonly outside: boolean
}

type Modal =
  | { readonly kind: 'save-error'; readonly error: SaveError }
  | { readonly kind: 'conflict'; readonly prepared: PreparedSave }
  | { readonly kind: 'message'; readonly message: Message }
  /** Asks for the URL of a new link around the selection (Phase 2). */
  | { readonly kind: 'link' }
  | { readonly kind: 'restore'; readonly plan: RestorePlan }
  | { readonly kind: 'remove-history'; readonly count: number }

const ROOT_PATH = '(document)'

const NO_BLOCK: BlockState = {
  canDuplicate: false,
  canDelete: false,
  canMoveUp: false,
  canMoveDown: false,
}

const errorMessage = (error: unknown, fallbackTitle: string): Message => {
  if (error instanceof FileError) return fileErrorMessage(error.code, error.fileName)
  return { title: fallbackTitle, body: `予期しないエラーが発生しました：${String(error)}` }
}

export function EditorScreen({
  file,
  adapter,
  afterSave,
  history,
  onRestored,
  initialToast,
  onFileChange,
  onDirtyChange,
  onHome,
}: EditorScreenProps): ReactElement {
  const editorHost = useRef<HTMLDivElement>(null)
  const previewHost = useRef<HTMLDivElement>(null)
  const editorRef = useRef<MendEditor | null>(null)
  const previewRef = useRef<Preview | null>(null)
  const savingRef = useRef(false)
  // The file at mount time: the editor is created once per opened file (saving does not remount it).
  const initialSource = useRef(file.source).current
  const [state, setState] = useState<EditorState | null>(null)
  const [loadError, setLoadError] = useState<Message | null>(null)
  const [mode, setMode] = useState<Mode>('edit')
  const [pending, setPending] = useState<PendingSave | null>(null)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchFocus, setSearchFocus] = useState(0)
  const [activeChange, setActiveChange] = useState<string | null>(null)
  const [modal, setModal] = useState<Modal | null>(null)
  const [toast, setToast] = useState<ToastMessage | null>(initialToast ?? null)
  const [saving, setSaving] = useState(false)
  const [panelOpen, setPanelOpen] = useState(false)
  /** Changes when the history may have new versions (a save was recorded, the history was removed). */
  const [historyToken, setHistoryToken] = useState(0)
  const [selectedVersion, setSelectedVersion] = useState<string | null>(null)

  const doc = useMemo(() => parseDocument(initialSource), [initialSource])
  const unmappable = useMemo(
    () => doc.records.filter((r) => r.status === 'mapping-mismatch').length,
    [doc],
  )

  // --- Save (F-02 / F-03 / F-05 / S-03 / S-04) ---
  const fileRef = useRef(file)
  fileRef.current = file

  const write = useCallback(
    async (prepared: PreparedSave, asNew: boolean, onDisk?: Uint8Array): Promise<void> => {
      const editor = editorRef.current
      if (!editor || !prepared.result.ok) return
      const current = fileRef.current
      const source = prepared.result.source
      const next =
        asNew || !current.handle
          ? await adapter.saveAs(current, source)
          : await adapter.save(current, source)
      if (!next) return
      editor.commitSave(prepared)
      onFileChange(next)
      const count = prepared.result.patches.length
      const body =
        count === 0
          ? '変更はありません。元のファイルと同じ内容で保存しました。'
          : `変更 ${count}箇所。それ以外の部分は元のファイルと一致しています。`
      setToast({ title: '保存しました', body })
      // The history is recorded after the save, without holding the editor: the file is already
      // written, so a failure here only adds a note to the toast.
      afterSave({
        before: current,
        after: next,
        changes: count,
        asNew: asNew || !current.handle,
        ...(onDisk ? { onDisk } : {}),
      }).then(
        () => {
          // A new version: the history shows it, as the latest, the next time it is read.
          setSelectedVersion(null)
          setHistoryToken((n) => n + 1)
        },
        (error: unknown) => {
          console.error('Mend: could not record the save in the history', error)
          setToast({ title: '保存しました', body: `${body}履歴には残せませんでした。` })
        },
      )
    },
    [adapter, afterSave, onFileChange],
  )

  const runSave = useCallback(async (task: () => Promise<void>): Promise<void> => {
    if (savingRef.current) return
    savingRef.current = true
    // Block operations would change what the save writes (unlocked by the effect below).
    editorRef.current?.setBlockLocked(true)
    setSaving(true)
    try {
      await task()
    } catch (error: unknown) {
      console.error('Mend: save failed', error)
      setModal({ kind: 'message', message: errorMessage(error, '保存できませんでした') })
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }, [])

  const save = useCallback(
    (asNew: boolean): Promise<void> =>
      runSave(async () => {
        const editor = editorRef.current
        if (!editor) return
        const prepared = editor.prepareSave(
          consumeSaveFault() ? { fault: 'corrupt-structure' } : {},
        )
        if (!prepared.result.ok) {
          console.warn('Mend: save stopped before writing', prepared.result.error)
          setModal({ kind: 'save-error', error: prepared.result.error })
          return
        }
        const current = fileRef.current
        if (!asNew && current.handle && (await adapter.modifiedOnDisk(current))) {
          setModal({ kind: 'conflict', prepared })
          return
        }
        await write(prepared, asNew)
      }),
    [adapter, runSave, write],
  )

  // --- Commands shared by buttons, parent-page keys and keys inside the iframe ---
  const openSearch = useCallback(() => {
    setMode('edit')
    setSearchOpen(true)
    setSearchFocus((n) => n + 1)
  }, [])

  // --- Inline formatting (Phase 2) ---
  const toggleFormat = (tag: InlineTag): void => {
    const editor = editorRef.current
    if (!editor) return
    // A new link needs its URL first; the selection in the editing view stays while the dialog is open.
    if (tag === 'a' && formatAction(editor.getState().formatting, 'a') === 'add') {
      setModal({ kind: 'link' })
      return
    }
    editor.toggleFormat(tag)
    editor.focus()
  }

  const addLink = (href: string): void => {
    setModal(null)
    const editor = editorRef.current
    if (!editor) return
    if (editor.toggleFormat('a', href)) {
      editor.focus()
      return
    }
    setModal({
      kind: 'message',
      message: {
        title: 'リンクを付けられませんでした',
        body: '選択していた文字が見つかりませんでした。リンクにする文字を選び直してから、もう一度操作してください。',
      },
    })
  }

  // --- Block operations (Phase 3) ---
  const blockAction = (action: BlockAction): void => {
    const editor = editorRef.current
    if (!editor) return
    editor.blockAction(action)
    editor.focus()
  }

  // --- Tables and attributes (Phase 4) ---
  const tableAction = (action: TableAction): void => {
    const editor = editorRef.current
    if (!editor) return
    editor.tableAction(action)
    editor.focus()
  }

  const setAttribute = (name: string, value: string | null): boolean =>
    editorRef.current?.setAttribute(name, value) ?? false

  const revertChange = (change: ChangeEntry): void => {
    const editor = editorRef.current
    if (!editor || editor.revertChange(change.id) || change.kind !== 'block') return
    setModal({
      kind: 'message',
      message: {
        title: 'この変更は戻せません',
        body: '後から行った操作（複製したコピーの移動や削除など）が、この操作を使っています。先にそちらを戻してください。',
      },
    })
  }

  const commands = useRef<Record<Shortcut, () => void>>({
    save: () => {},
    saveAs: () => {},
    find: () => {},
    link: () => {},
  })
  commands.current = {
    save: () => void save(false),
    saveAs: () => void save(true),
    find: openSearch,
    link: () => setModal({ kind: 'link' }),
  }

  // --- Editor lifecycle ---
  useEffect(() => {
    const host = editorHost.current
    if (!host) return
    let disposed = false
    let editor: MendEditor | undefined
    let unsubscribe: (() => void) | undefined
    // One container per run: a disposed run (React StrictMode) disappears at once, even while still loading.
    const container = host.ownerDocument.createElement('div')
    container.className = 'editor-frame'
    host.append(container)
    createEditor({ container, document: doc, onShortcut: (s) => commands.current[s]() }).then(
      (created) => {
        if (disposed) {
          created.destroy()
          return
        }
        editor = created
        editorRef.current = created
        setState(created.getState())
        unsubscribe = created.subscribe(setState)
      },
      (error: unknown) => {
        console.error('Mend: could not create the editor', error)
        if (!disposed) setLoadError(errorMessage(error, '編集ビューを開けませんでした'))
      },
    )
    return () => {
      disposed = true
      unsubscribe?.()
      editor?.destroy()
      container.remove()
      editorRef.current = null
    }
  }, [doc])

  useEffect(() => {
    const host = previewHost.current
    if (!host) return
    const preview = createPreview(host)
    previewRef.current = preview
    return () => {
      preview.destroy()
      previewRef.current = null
    }
  }, [])

  // A prepared save waits for the user's answer while the conflict dialog is open: keep the block operations.
  const blockLocked = saving || modal?.kind === 'conflict'
  const editorReady = state !== null
  useEffect(() => {
    if (editorReady) editorRef.current?.setBlockLocked(blockLocked)
  }, [blockLocked, editorReady])

  const dirty = (state?.changes.length ?? 0) > 0
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange])

  // Keys while the focus is in the parent page (the iframe reports its own through onShortcut).
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.isComposing) return
      const key = e.key.toLowerCase()
      const inField = e.target instanceof HTMLInputElement
      if (key === 's') {
        e.preventDefault()
        commands.current[e.shiftKey ? 'saveAs' : 'save']()
      } else if (key === 'f') {
        e.preventDefault()
        commands.current.find()
      } else if (!inField && (key === 'z' || key === 'y')) {
        e.preventDefault()
        if (key === 'z' && !e.shiftKey) editorRef.current?.undo()
        else editorRef.current?.redo()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // --- History (P5-3): versions, restoring one, removing the history ---
  const versionsState = useVersions(history, file.handle, mode === 'history', historyToken)
  useEffect(() => {
    if (versionsState.kind !== 'ready') return
    const [latest] = versionsState.versions
    if (!versionsState.versions.some((v) => v.oid === selectedVersion)) {
      setSelectedVersion(latest?.oid ?? null)
    }
  }, [versionsState, selectedVersion])

  const restoreBlocked = dirty
    ? '未保存の変更があります。保存するか、変更を戻してから復元してください。'
    : saving
      ? '保存の途中です。'
      : null

  const prepareRestore = (version: Version): void => {
    const current = fileRef.current
    const handle = current.handle
    if (!handle) return
    void (async () => {
      try {
        // The check before writing: the version must come back byte for byte.
        const decoded = decodeVersion(await history.readVersion(handle, version.oid))
        if (!decoded) {
          setModal({
            kind: 'message',
            message: {
              title: 'この版には戻せません',
              body: 'UTF-8 として読めないか、書き戻すと元のバイト列と一致しない版です。ファイルは書き換えていません。',
            },
          })
          return
        }
        const outside = await adapter.modifiedOnDisk(current)
        setModal({ kind: 'restore', plan: { version, ...decoded, outside } })
      } catch (error: unknown) {
        console.error('Mend: could not prepare the restore', error)
        setModal({ kind: 'message', message: errorMessage(error, 'この版に戻せませんでした') })
      }
    })()
  }

  const restore = (plan: RestorePlan): Promise<void> =>
    runSave(async () => {
      const current = fileRef.current
      // Checked again: the file may have changed while the dialog was open.
      const onDisk = (await adapter.modifiedOnDisk(current))
        ? await adapter.readBytes(current).catch((error: unknown) => {
            console.error('Mend: could not read the file before restoring', error)
            return undefined
          })
        : undefined
      const next = await adapter.save({ ...current, hasBom: plan.hasBom }, plan.source)
      let body = 'ファイルを書き換えました。戻す前の内容も履歴に残っています。'
      try {
        await history.recordRestore({
          before: current,
          after: next,
          restoredFrom: plan.version.oid,
          ...(onDisk ? { onDisk } : {}),
        })
      } catch (error: unknown) {
        console.error('Mend: could not record the restore in the history', error)
        body = 'ファイルを書き換えました。履歴には残せませんでした。'
      }
      onRestored(next, {
        title: `${formatVersionDate(plan.version.time, Date.now())} の版に戻しました`,
        body,
      })
    })

  const removeHistory = (): void => {
    setModal(null)
    const handle = fileRef.current.handle
    if (!handle) return
    history.removeHistory(handle).then(
      () => {
        setSelectedVersion(null)
        setHistoryToken((n) => n + 1)
      },
      (error: unknown) => {
        console.error('Mend: could not remove the history', error)
        setModal({ kind: 'message', message: errorMessage(error, '履歴を消せませんでした') })
      },
    )
  }

  // --- Preview (V-02) and diff (V-05): what a save would write now, never written from here ---
  // Computed again on every change, so taking back a change or undoing updates the open tab.
  const changeEntries = state?.changes
  useEffect(() => {
    if (mode !== 'preview' && mode !== 'diff') return
    const prepared = editorRef.current?.prepareSave()
    if (!prepared) return
    setPending(
      prepared.result.ok
        ? { kind: 'ready', source: prepared.result.source }
        : {
            kind: 'refused',
            reason: saveErrorMessage(prepared.result.error).body.replace(
              'ファイルは書き換えていません。',
              '',
            ),
          },
    )
  }, [mode, changeEntries])

  const pendingSource = pending?.kind === 'ready' ? pending.source : null
  useEffect(() => {
    if (mode === 'preview' && pendingSource !== null) previewRef.current?.show(pendingSource)
  }, [mode, pendingSource])

  const readOnly = state?.readOnly ?? null
  const changes = state?.changes ?? []
  const caret = state?.caret ?? null

  return (
    <div className="editor-screen">
      <header className="topbar">
        <button type="button" className="brand" onClick={onHome} title="最初の画面に戻る">
          <Logo />
          <span>Mend</span>
        </button>
        <span className="topbar-divider" />
        <div className="topbar-title">
          <span className="file-name" title={file.name}>
            {file.name}
          </span>
          {dirty && (
            <span className="dirty-badge" title={`未保存の変更 ${changes.length}件`}>
              未保存の変更 {changes.length}件
            </span>
          )}
        </div>
        <div className="segmented" role="tablist" aria-label="表示の切り替え">
          {MODES.map((m) => (
            <button
              key={m}
              type="button"
              role="tab"
              aria-selected={mode === m}
              className={mode === m ? 'segmented-active' : ''}
              onClick={() => setMode(m)}
            >
              {MODE_LABELS[m]}
            </button>
          ))}
        </div>
        <div className="topbar-tools">
          <FormatToolbar
            formatting={state?.formatting ?? { canWrap: false, active: {} }}
            disabled={!state || readOnly !== null || mode !== 'edit'}
            onToggle={toggleFormat}
          />
          <span className="topbar-divider" />
          <BlockToolbar
            block={state?.block ?? NO_BLOCK}
            disabled={!state || readOnly !== null || mode !== 'edit' || blockLocked}
            onAction={blockAction}
          />
          <button
            type="button"
            className="icon-button"
            aria-label="属性パネル"
            title="属性パネル"
            aria-pressed={panelOpen}
            disabled={mode === 'history'}
            onClick={() => setPanelOpen((open) => !open)}
          >
            <TagIcon />
          </button>
          <span className="topbar-divider" />
          <button
            type="button"
            className="icon-button"
            aria-label="元に戻す"
            title="元に戻す (Ctrl+Z)"
            disabled={!state?.canUndo || mode !== 'edit'}
            onClick={() => editorRef.current?.undo()}
          >
            <UndoIcon />
          </button>
          <button
            type="button"
            className="icon-button"
            aria-label="やり直す"
            title="やり直す (Ctrl+Y)"
            disabled={!state?.canRedo || mode !== 'edit'}
            onClick={() => editorRef.current?.redo()}
          >
            <RedoIcon />
          </button>
          <button
            type="button"
            className="icon-button"
            aria-label="検索"
            title="検索 (Ctrl+F)"
            onClick={openSearch}
          >
            <SearchIcon />
          </button>
        </div>
        <button
          type="button"
          className="button button-secondary"
          disabled={saving}
          onClick={() => void save(true)}
        >
          別名で保存
        </button>
        <button
          type="button"
          className="button button-primary"
          disabled={saving}
          onClick={() => void save(false)}
        >
          保存 <kbd>Ctrl+S</kbd>
        </button>
      </header>

      <div className={`workspace${panelOpen || mode === 'history' ? ' workspace-with-panel' : ''}`}>
        <ChangeList
          changes={changes}
          activeId={activeChange}
          readOnly={readOnly !== null}
          onReveal={(id) => {
            setActiveChange(id)
            setMode('edit')
            editorRef.current?.revealChange(id)
          }}
          onRevert={revertChange}
        />
        <main className="canvas">
          {readOnly && (
            <div className="banner banner-warning" role="alert">
              <WarningIcon />
              {readOnlyMessage(readOnly)}
            </div>
          )}
          {loadError && (
            <div className="banner banner-warning" role="alert">
              <WarningIcon />
              {loadError.title}：{loadError.body}
            </div>
          )}
          {mode === 'edit' && searchOpen && state && (
            <SearchBar
              search={state.search}
              focusToken={searchFocus}
              onQuery={(q) => editorRef.current?.find(q)}
              onNext={() => editorRef.current?.findNext()}
              onPrevious={() => editorRef.current?.findPrevious()}
              onClose={() => {
                setSearchOpen(false)
                editorRef.current?.clearFind()
                editorRef.current?.focus()
              }}
            />
          )}
          <div className="view" hidden={mode !== 'edit'} ref={editorHost} />
          <div className="view" hidden={mode !== 'preview'}>
            {pending?.kind === 'refused' && (
              <div className="banner banner-warning" role="alert">
                <WarningIcon />
                プレビューを作れませんでした。{pending.reason}
              </div>
            )}
            <div className="preview-frame" ref={previewHost} />
          </div>
          {mode === 'diff' && pending && (
            <div className="view">
              {pending.kind === 'refused' ? (
                <div className="banner banner-warning" role="alert">
                  <WarningIcon />
                  今の変更は保存できません。{pending.reason}
                </div>
              ) : (
                <div className="diff-scroll">
                  <DiffView
                    before={file.source}
                    after={pending.source}
                    emptyText="保存していない変更はありません。"
                  />
                </div>
              )}
            </div>
          )}
          <div className="view" hidden={mode !== 'history'}>
            <VersionView
              history={history}
              handle={file.handle}
              state={versionsState}
              selected={selectedVersion}
              currentSource={file.source}
              active={mode === 'history'}
            />
          </div>
          {mode === 'edit' && state && readOnly === null && state.table.row >= 0 && (
            <TableBar table={state.table} disabled={blockLocked} onAction={tableAction} />
          )}
        </main>
        {mode === 'history' && (
          <VersionList
            state={versionsState}
            selected={selectedVersion}
            onSelect={setSelectedVersion}
            restoreBlocked={restoreBlocked}
            onRestore={prepareRestore}
            onRemove={(count) => setModal({ kind: 'remove-history', count })}
            now={Date.now()}
          />
        )}
        {mode !== 'history' && panelOpen && (
          <AttributePanel
            // Errors and unfinished input belong to the element they were made on.
            key={state ? `${state.selection.path.join('>')}#${state.selection.level}` : ''}
            attributes={
              state && readOnly === null
                ? state.attributes
                : { element: null, items: [], canEdit: false, reason: null }
            }
            disabled={mode !== 'edit'}
            onSet={setAttribute}
            onClose={() => {
              setPanelOpen(false)
              editorRef.current?.focus()
            }}
          />
        )}
      </div>

      <footer className="statusbar">
        <span className={`status-mode${readOnly ? ' status-readonly' : ''}`}>
          {readOnly ? '読み取り専用' : MODE_STATUS[mode]}
        </span>
        <span>{encodingLabel(file.hasBom, file.source)}</span>
        {unmappable > 0 && <span>編集できないテキスト {unmappable}箇所</span>}
        <span className="statusbar-spacer" />
        {mode === 'edit' && state && readOnly === null && (
          <BlockPath
            selection={state.selection}
            onLevel={(level) => {
              editorRef.current?.setSelectionLevel(level)
              editorRef.current?.focus()
            }}
          />
        )}
        {caret && <span className="status-caret">{caretLocation(caret)}</span>}
      </footer>

      {modal?.kind === 'save-error' && (
        <SaveErrorDialog
          error={modal.error}
          onClose={() => setModal(null)}
          onReveal={(path) => {
            setModal(null)
            setMode('edit')
            editorRef.current?.revealPath(path)
          }}
        />
      )}
      {modal?.kind === 'conflict' && (
        <Dialog
          icon={<RefreshIcon />}
          title="ファイルが別の場所で更新されています"
          onClose={() => setModal(null)}
          actions={[
            { label: 'キャンセル', onClick: () => setModal(null) },
            {
              label: '別名で保存',
              onClick: () => {
                setModal(null)
                void runSave(() => write(modal.prepared, true))
              },
            },
            {
              label: '上書きする',
              kind: 'danger',
              onClick: () => {
                setModal(null)
                void runSave(async () => {
                  // The outside change is about to be lost: the history keeps it first.
                  const onDisk = await adapter
                    .readBytes(fileRef.current)
                    .catch((error: unknown) => {
                      console.error('Mend: could not read the file before overwriting it', error)
                      return undefined
                    })
                  await write(modal.prepared, false, onDisk)
                })
              },
            },
          ]}
        >
          <p>
            {`${file.name} は、開いた後に別のアプリで変更されました。このまま上書きすると、その変更は失われます。`}
          </p>
        </Dialog>
      )}
      {modal?.kind === 'restore' && (
        <Dialog
          icon={<RefreshIcon />}
          title="この版に戻しますか？"
          onClose={() => setModal(null)}
          actions={[
            { label: 'キャンセル', onClick: () => setModal(null) },
            {
              label: 'この版に戻す',
              kind: 'primary',
              onClick: () => {
                const plan = modal.plan
                setModal(null)
                void restore(plan)
              },
            },
          ]}
        >
          <p>
            {`${file.name} を ${formatVersionDate(modal.plan.version.time, Date.now())} の版の内容で書き換えます。今の内容は履歴に残るので、あとでまた戻せます。`}
          </p>
          {modal.plan.outside && (
            <p>
              このファイルは、開いた後に別のアプリで変更されています。その内容も履歴に残してから書き換えます。
            </p>
          )}
        </Dialog>
      )}
      {modal?.kind === 'remove-history' && (
        <Dialog
          icon={<WarningIcon />}
          tone="warning"
          title="このファイルの履歴を消しますか？"
          onClose={() => setModal(null)}
          actions={[
            { label: 'キャンセル', onClick: () => setModal(null) },
            { label: '履歴を消す', kind: 'danger', onClick: removeHistory },
          ]}
        >
          <p>
            {`${file.name} の履歴（${modal.count}版）を消します。元に戻せません。ファイル自体は消えません。`}
          </p>
        </Dialog>
      )}
      {modal?.kind === 'message' && (
        <Dialog
          icon={<WarningIcon />}
          tone="warning"
          title={modal.message.title}
          onClose={() => setModal(null)}
          actions={[{ label: '閉じる', kind: 'primary', onClick: () => setModal(null) }]}
        >
          <p>{modal.message.body}</p>
        </Dialog>
      )}
      {modal?.kind === 'link' && (
        <LinkDialog
          onSubmit={addLink}
          onClose={() => {
            setModal(null)
            editorRef.current?.focus()
          }}
        />
      )}
      {toast && <Toast title={toast.title} body={toast.body} onDone={() => setToast(null)} />}
    </div>
  )
}

function SaveErrorDialog({
  error,
  onClose,
  onReveal,
}: {
  error: SaveError
  onClose: () => void
  onReveal: (path: string) => void
}): ReactElement {
  const message = saveErrorMessage(error)
  const [first, ...rest] = error.issues
  const revealable = first && first.path !== ROOT_PATH ? first.path : undefined
  return (
    <Dialog
      icon={<WarningIcon />}
      tone="warning"
      title={message.title}
      onClose={onClose}
      actions={[
        { label: '閉じる', onClick: onClose },
        ...(revealable
          ? [
              {
                label: '該当箇所を表示',
                kind: 'primary' as const,
                onClick: () => onReveal(revealable),
              },
            ]
          : []),
      ]}
    >
      <p>{message.body}</p>
      {first ? (
        <pre className="issue">
          {first.path}
          {'\n'}
          {describeIssue(first)}
          {rest.length > 0 && `\nほか ${rest.length}件`}
        </pre>
      ) : (
        <pre className="issue">{error.message}</pre>
      )}
    </Dialog>
  )
}
