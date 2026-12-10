// @mend/history: per-file save history in git repositories, and the source diff shown with it.
// Environment-independent: the file system is injected (requirements 8).
export {
  createHistory,
  type History,
  type HistoryFs,
  type HistoryOptions,
  type RecordInput,
  type SaveInput,
  type Version,
  type VersionKind,
} from './history'
export {
  diffSequences,
  diffText,
  type DiffLine,
  type DiffOptions,
  type Hunk,
  type Run,
  type RunKind,
  type Segment,
} from './diff'
