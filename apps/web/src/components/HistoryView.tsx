// P5-3: the history screen. The version list sits in the right column; the chosen version is shown
// in the canvas as a preview or as a diff (requirements 8, "Git履歴管理").
import { useEffect, useRef, useState, type ReactElement } from 'react'
import { decodeUtf8 } from '@mend/core'
import { createPreview, type Preview } from '@mend/editor'
import type { Version } from '@mend/history'
import { VERSION_LABELS, formatVersionDate, formatVersionTime } from '../lib/diffView'
import type { FileHistory } from '../lib/fileHistory'
import { DiffView } from './DiffView'
import { WarningIcon } from './Icons'

export type VersionsState =
  | { readonly kind: 'no-handle' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly versions: readonly Version[] }
  | { readonly kind: 'error'; readonly message: string }

const LOADING: VersionsState = { kind: 'loading' }

/** Versions of the file, read again whenever `token` changes (after a save is recorded). */
export function useVersions(
  history: FileHistory,
  handle: FileSystemFileHandle | null,
  active: boolean,
  token: number,
): VersionsState {
  // Each result remembers the token it was read for. A new token means the versions changed (a
  // save was recorded, the history was removed): until they are read again the hook reports
  // 'loading', so the old list is never selectable in the same render as the new token.
  const [loaded, setLoaded] = useState<{ token: number; state: VersionsState } | null>(null)
  useEffect(() => {
    if (!active) return
    if (!handle) {
      setLoaded({ token, state: { kind: 'no-handle' } })
      return
    }
    let current = true
    history.versions(handle).then(
      (versions) => {
        if (current) setLoaded({ token, state: { kind: 'ready', versions } })
      },
      (error: unknown) => {
        console.error('Mend: could not read the history', error)
        if (current) setLoaded({ token, state: { kind: 'error', message: String(error) } })
      },
    )
    return () => {
      current = false
    }
  }, [history, handle, active, token])
  return loaded?.token === token ? loaded.state : LOADING
}

export interface VersionListProps {
  readonly state: VersionsState
  readonly selected: string | null
  readonly onSelect: (oid: string) => void
  /** Why restoring is not possible now; null when it is. */
  readonly restoreBlocked: string | null
  readonly onRestore: (version: Version) => void
  readonly onRemove: (count: number) => void
  readonly now: number
}

function detail(version: Version, versions: readonly Version[], now: number): string | null {
  if (version.kind === 'save' && version.changes !== null) return `変更 ${version.changes}箇所`
  if (version.kind === 'restore') {
    const from = versions.find((v) => v.oid === version.restoredFrom)
    return from ? `${formatVersionDate(from.time, now)} の版から` : null
  }
  return null
}

export function VersionList({
  state,
  selected,
  onSelect,
  restoreBlocked,
  onRestore,
  onRemove,
  now,
}: VersionListProps): ReactElement {
  const versions = state.kind === 'ready' ? state.versions : []
  return (
    <aside className="history-panel" aria-labelledby="history-title">
      <div className="sidebar-head">
        <h2 id="history-title">履歴</h2>
        {versions.length > 0 && <span className="sidebar-count">{versions.length}版</span>}
      </div>
      {state.kind === 'loading' && <p className="sidebar-empty">読み込んでいます…</p>}
      {state.kind === 'error' && (
        <p className="attr-error" role="alert">
          履歴を読めませんでした。{state.message}
        </p>
      )}
      {(state.kind === 'no-handle' || (state.kind === 'ready' && versions.length === 0)) && (
        <p className="sidebar-empty">保存すると、ここに版が記録されます。</p>
      )}
      {versions.length > 0 && (
        <ol className="version-list" aria-label="版">
          {versions.map((v, i) => {
            const isSelected = v.oid === selected
            const extra = detail(v, versions, now)
            return (
              <li key={v.oid} className={`version${isSelected ? ' version-selected' : ''}`}>
                <button
                  type="button"
                  className="version-button"
                  aria-current={isSelected ? 'true' : undefined}
                  onClick={() => onSelect(v.oid)}
                >
                  <span className="version-head">
                    <span className="change-badge">{VERSION_LABELS[v.kind]}</span>
                    {i === 0 && <span className="version-latest">最新</span>}
                  </span>
                  <span className="version-time">{formatVersionTime(v.time, now)}</span>
                  {extra && <span className="version-detail">{extra}</span>}
                </button>
                {isSelected && i > 0 && (
                  <div className="version-actions">
                    <button
                      type="button"
                      className="button button-secondary"
                      disabled={restoreBlocked !== null}
                      onClick={() => onRestore(v)}
                    >
                      この版に戻す
                    </button>
                    {restoreBlocked && <p className="version-note">{restoreBlocked}</p>}
                  </div>
                )}
              </li>
            )
          })}
        </ol>
      )}
      {versions.length > 0 && (
        <button type="button" className="history-remove" onClick={() => onRemove(versions.length)}>
          このファイルの履歴を消す
        </button>
      )}
    </aside>
  )
}

type Loaded =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly message: string }
  | {
      readonly kind: 'ready'
      /** null when the version is not UTF-8 (it came in as an outside change). */
      readonly source: string | null
      /** The version before it; undefined for the first version. */
      readonly previous: string | null | undefined
    }

type Tab = 'preview' | 'diff'
type Compare = 'previous' | 'current'

export interface VersionViewProps {
  readonly history: FileHistory
  readonly handle: FileSystemFileHandle | null
  readonly state: VersionsState
  readonly selected: string | null
  /** The file as last opened or saved (unsaved edits are not part of it). */
  readonly currentSource: string
  readonly active: boolean
}

const decode = (bytes: Uint8Array): string | null => {
  const decoded = decodeUtf8(bytes)
  return decoded.ok ? decoded.source : null
}

export function VersionView({
  history,
  handle,
  state,
  selected,
  currentSource,
  active,
}: VersionViewProps): ReactElement {
  const [tab, setTab] = useState<Tab>('preview')
  const [compare, setCompare] = useState<Compare>('previous')
  const [loaded, setLoaded] = useState<Loaded>({ kind: 'loading' })
  const previewHost = useRef<HTMLDivElement>(null)
  const previewRef = useRef<Preview | null>(null)

  const versions = state.kind === 'ready' ? state.versions : []
  const index = versions.findIndex((v) => v.oid === selected)
  const version = versions[index]
  const previousOid = versions[index + 1]?.oid

  useEffect(() => {
    if (!active || !handle || !version) return
    let current = true
    setLoaded({ kind: 'loading' })
    Promise.all([
      history.readVersion(handle, version.oid),
      previousOid === undefined
        ? Promise.resolve(undefined)
        : history.readVersion(handle, previousOid),
    ]).then(
      ([bytes, previous]) => {
        if (!current) return
        setLoaded({
          kind: 'ready',
          source: decode(bytes),
          previous: previous === undefined ? undefined : decode(previous),
        })
      },
      (error: unknown) => {
        console.error('Mend: could not read a version', error)
        if (current) setLoaded({ kind: 'error', message: String(error) })
      },
    )
    return () => {
      current = false
    }
  }, [history, handle, version, previousOid, active])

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

  const source = loaded.kind === 'ready' ? loaded.source : null
  useEffect(() => {
    if (active && tab === 'preview' && source !== null) previewRef.current?.show(source)
  }, [active, tab, source])

  const diffSides = ((): { before: string; after: string } | string => {
    if (loaded.kind !== 'ready' || loaded.source === null) return ''
    if (compare === 'current') return { before: loaded.source, after: currentSource }
    if (loaded.previous === undefined) return '最初の版です。比べる前の版はありません。'
    if (loaded.previous === null) return 'ひとつ前の版は表示できない版です。'
    return { before: loaded.previous, after: loaded.source }
  })()

  return (
    <div className="history-view">
      {version && (
        <div className="history-toolbar">
          <div className="segmented" role="tablist" aria-label="版の表示">
            {(['preview', 'diff'] as const).map((t) => (
              <button
                key={t}
                type="button"
                role="tab"
                aria-selected={tab === t}
                className={tab === t ? 'segmented-active' : ''}
                onClick={() => setTab(t)}
              >
                {t === 'preview' ? 'プレビュー' : '差分'}
              </button>
            ))}
          </div>
          {tab === 'diff' && (
            <label className="history-compare">
              比べる相手
              <select
                value={compare}
                onChange={(e) => setCompare(e.target.value === 'current' ? 'current' : 'previous')}
              >
                <option value="previous">ひとつ前の版</option>
                <option value="current">今のファイル</option>
              </select>
            </label>
          )}
        </div>
      )}
      {!version && (
        <p className="history-empty">
          {versions.length > 0 ? '右の一覧から版を選んでください。' : 'まだ版がありません。'}
        </p>
      )}
      {version && loaded.kind === 'error' && (
        <div className="banner banner-warning" role="alert">
          <WarningIcon />
          この版を読めませんでした。{loaded.message}
        </div>
      )}
      {version && loaded.kind === 'ready' && loaded.source === null && (
        <div className="banner banner-warning" role="alert">
          <WarningIcon />
          表示できない版です（UTF-8 として読めません）。
        </div>
      )}
      <div className="preview-frame" hidden={!version || tab !== 'preview'} ref={previewHost} />
      {version && tab === 'diff' && (
        <div className="history-diff">
          {typeof diffSides === 'string' ? (
            diffSides && <p className="diff-empty">{diffSides}</p>
          ) : (
            <DiffView before={diffSides.before} after={diffSides.after} />
          )}
        </div>
      )}
    </div>
  )
}
