// The source diff between two versions (P5-3), or between the file and what a save would write (V-05), with line numbers on both sides.
import { useMemo, type ReactElement, type ReactNode } from 'react'
import { diffText, type DiffLine } from '@mend/history'
import { excerptSegments, excerptText, type Piece } from '../lib/diffView'

export interface DiffViewProps {
  readonly before: string
  readonly after: string
  /** Shown when both sides are the same. */
  readonly emptyText?: string
}

/** Lines drawn at most; a diff between very different versions stops there. */
const MAX_LINES = 2000

function pieces(list: readonly Piece[]): ReactNode[] {
  return list.map((p, i) => {
    if (p.kind === 'del') return <del key={i}>{p.text}</del>
    if (p.kind === 'ins') return <ins key={i}>{p.text}</ins>
    if (p.kind === 'gap')
      return (
        <span key={i} className="diff-gap" title="変わっていない部分を省いています">
          …
        </span>
      )
    return <span key={i}>{p.text}</span>
  })
}

function Row({ line }: { readonly line: DiffLine }): ReactElement {
  const sign = line.kind === 'del' ? '-' : line.kind === 'ins' ? '+' : ''
  return (
    <tr className={`diff-line diff-${line.kind}`}>
      <td className="diff-no">{line.kind === 'ins' ? '' : line.oldNo}</td>
      <td className="diff-no">{line.kind === 'del' ? '' : line.newNo}</td>
      <td className="diff-sign" aria-hidden="true">
        {sign}
      </td>
      <td className="diff-text">
        {pieces(line.kind === 'same' ? excerptText(line.text) : excerptSegments(line.segments))}
      </td>
    </tr>
  )
}

export function DiffView({
  before,
  after,
  emptyText = '違いはありません。',
}: DiffViewProps): ReactElement {
  const hunks = useMemo(() => diffText(before, after), [before, after])
  if (hunks.length === 0) {
    return <p className="diff-empty">{emptyText}</p>
  }
  let budget = MAX_LINES
  const shown = hunks.flatMap((hunk) => {
    if (budget <= 0) return []
    const lines = hunk.lines.slice(0, budget)
    budget -= lines.length
    return [{ ...hunk, lines }]
  })
  const total = hunks.reduce((n, h) => n + h.lines.length, 0)
  return (
    <div className="diff" role="region" aria-label="差分">
      {shown.map((hunk, i) => (
        <section className="diff-hunk" key={i}>
          <h3 className="diff-hunk-head">{hunk.newStart}行目付近</h3>
          <table className="diff-table">
            <tbody>
              {hunk.lines.map((line, j) => (
                <Row key={j} line={line} />
              ))}
            </tbody>
          </table>
        </section>
      ))}
      {total > MAX_LINES && (
        <p className="diff-empty">差分が大きいため、最初の{MAX_LINES}行だけを表示しています。</p>
      )}
    </div>
  )
}
