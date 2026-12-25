// The editing view: iframe display, structure guard, IME, undo/redo, change list, search and post-save resync.
// All side effects on the iframe live here; the decisions are made by the pure modules it imports.
import {
  blockOptions,
  checkAttributeChange,
  contentTexts,
  hasEditableAttributes,
  INLINE_TAGS,
  instanceKey,
  isEditableAttributeName,
  isRemovableElement,
  lineBreakBefore,
  normalizeEditedValue,
  prepareSave as coreSave,
  tableOptions,
  type AttributeEdit,
  type BlockOp,
  type BlockOptions,
  type DocElement,
  type ElementRef,
  type DocNode,
  type InlineNode,
  type InlineNodes,
  type InlineTag,
  type MendDocument,
  type SaveOptions,
  type SaveResult,
  type SaveSuccess,
  type TextEdit,
  type TextRecord,
} from '@mend/core'
import {
  emptyHistory,
  filterEntries,
  isTextEntry,
  mapNodes as mapHistoryNodes,
  mapTargets,
  mapValues,
  record as recordEntry,
  redo as redoStep,
  undo as undoStep,
  type AttrEntry,
  type BlockEntry,
  type BreakEntry,
  type CellInsertion,
  type CellRemoval,
  type EntryKind,
  type History,
  type HistoryEntry,
  type Part,
  type TextEntry,
  type UnblockEntry,
  type UnwrapEntry,
  type WrapEntry,
} from './history'
import {
  emptyNodeMap,
  flattenRemoved,
  mapNodes,
  restoreVirtualTexts,
  type NewNodeKind,
  type NodeMap,
} from './mapping'
import { createOverlay } from './overlay'
import { revertMutations } from './revert'
import { changedRange, findMatches, flattenLineBreaks } from './textRange'
import { baseView, blockView, elementsAt, refKey, type View } from './view'

export type ReadOnlyReason =
  /** The browser DOM did not match the parse (requirements 5.2). `detail` is the path and reason. */
  | { readonly code: 'mapping-mismatch'; readonly detail: string }
  /** The guard could not restore the structure after a blocked edit. */
  | { readonly code: 'guard-failed'; readonly detail: string }
  /** The node map could not be rebuilt after saving (the file itself was saved). */
  | { readonly code: 'resync-failed'; readonly detail: string }
  /** The iframe kept loading other documents, or the document could not be loaded again (requirements 5.1). */
  | { readonly code: 'navigated'; readonly detail: string }

export interface ChangeEntry {
  /**
   * Unique key of the change: "text:<record id>", "remove:<start tag offset>", "block:<number>" or
   * "attr:<start tag offset>[:<copies>]:<name>".
   */
  readonly id: string
  /**
   * 'text': a text node changed (also with new <br>s and elements); 'remove': an element of the source lost its tags;
   * 'block': a block was duplicated, deleted or moved (Phase 3, `action`); 'attr': an attribute of an element was
   * changed, added or removed (Phase 4, `attribute`).
   */
  readonly kind: 'text' | 'remove' | 'block' | 'attr'
  /** For 'block': the operation (a block operation, or a row or column operation of a table, Phase 4). */
  readonly action?: BlockAction | TableAction
  /** For 'attr': the attribute and its values in the source and now (null: the attribute is not there). */
  readonly attribute?: {
    readonly name: string
    readonly before: string | null
    readonly after: string | null
  }
  /**
   * The changed text node; for 'remove', the first text node inside the element; for 'block', the first text node
   * inside the copy or the moved block (-1 when there is none, and for deletions).
   */
  readonly recordId: number
  /** e.g. "1. 背景と目的 › .card › p" */
  readonly label: string
  /** For 'block': a summary of the block (e.g. "<li>一つ目の項目</li>"), '' for a duplicate. */
  readonly before: string
  /**
   * The current text; new <br> line breaks appear as "\n", new elements as tags. For 'block': a summary of the copy or
   * the moved block, '' for a deletion.
   */
  readonly after: string
}

export interface SearchState {
  readonly query: string
  readonly count: number
  /** Index of the current match, -1 when there is none. */
  readonly current: number
}

export interface EditorState {
  readonly readOnly: ReadOnlyReason | null
  /** Unsaved changes in document order. */
  readonly changes: readonly ChangeEntry[]
  readonly canUndo: boolean
  readonly canRedo: boolean
  readonly search: SearchState
  /** Where the caret is: the element (e.g. "p.lead") and the record label, or null outside editable text. */
  readonly caret: { readonly element: string; readonly label: string } | null
  readonly formatting: FormattingState
  readonly selection: SelectionState
  readonly block: BlockState
  readonly table: TableState
  readonly attributes: AttributeState
}

/** The elements around the selection (Phase 4: every element, not only blocks). */
export interface SelectionState {
  /** Innermost first, up to <body>, e.g. ["a", "li", "ul", "div.card", "body"]. */
  readonly path: readonly string[]
  /**
   * Index into path of the chosen element (setSelectionLevel), which block operations and attribute edits act on;
   * -1 when there is none. It starts at the innermost block (or the innermost element when there is no block).
   */
  readonly level: number
}

/** Block operations on the chosen element (Phase 3); all false when it is not a block. */
export interface BlockState {
  readonly canDuplicate: boolean
  readonly canDelete: boolean
  readonly canMoveUp: boolean
  readonly canMoveDown: boolean
}

export type BlockAction = 'duplicate' | 'delete' | 'moveUp' | 'moveDown'

/** Row and column operations of a table (Phase 4): new rows go below, new columns to the right. */
export type TableAction =
  | 'insertRow'
  | 'deleteRow'
  | 'moveRowUp'
  | 'moveRowDown'
  | 'insertColumn'
  | 'deleteColumn'
  | 'moveColumnLeft'
  | 'moveColumnRight'

/**
 * Table operations on the row and column of the innermost cell around the caret (Phase 4); every action is false
 * outside tables whose rows and columns can be edited, and while block operations are locked.
 */
export interface TableState {
  readonly can: Readonly<Record<TableAction, boolean>>
  /** 0-based row (in the table) and column of the cell, -1 when there is none. */
  readonly row: number
  readonly column: number
}

/** The attributes of the chosen element (Phase 4). */
export interface AttributeState {
  /** The chosen element (e.g. "img"), or null when there is none. */
  readonly element: string | null
  /** Its attributes in the order of the DOM; `editable` is false for event handlers and srcdoc. */
  readonly items: readonly {
    readonly name: string
    readonly value: string
    readonly editable: boolean
  }[]
  /** Whether setAttribute can change its attributes. */
  readonly canEdit: boolean
  /**
   * Why it cannot: 'new-element' (added in this editor, not in the file yet), 'not-editable' (no start tag in the
   * file, or inside SVG, MathML or a template).
   */
  readonly reason: 'new-element' | 'not-editable' | null
}

/** Inline formatting at the selection (Phase 2). */
export interface FormattingState {
  /** The selection is a non-empty range inside one editable text node, so toggleFormat can add an element. */
  readonly canWrap: boolean
  /**
   * Inline elements around the caret: 'new' ones (added in this editor and not saved) and 'source' ones (part of the
   * file, both tags written) can be removed with toggleFormat; 'fixed' ones (part of the file, e.g. without an end
   * tag) cannot.
   */
  readonly active: Readonly<Partial<Record<InlineTag, 'new' | 'source' | 'fixed'>>>
}

/** 'link': Ctrl+K on a selection outside links; the host asks for a URL and calls toggleFormat('a', url). */
export type Shortcut = 'save' | 'saveAs' | 'find' | 'link'

export interface EditorOptions {
  /** The element the editor fills. It should have a size. */
  readonly container: HTMLElement
  readonly document: MendDocument
  /** Keyboard shortcuts pressed while the iframe has focus (its key events do not reach the parent page). */
  readonly onShortcut?: (shortcut: Shortcut) => void
}

/** The outcome of prepareSave. Pass it to commitSave after the file was written. */
export interface PreparedSave {
  readonly result: SaveResult
  /** The document the save was prepared from. */
  readonly document: MendDocument
  /**
   * Record id -> the values of its DOM text nodes at the time of preparing, in document order (one unless new <br>s
   * or inline elements were inserted).
   */
  readonly values: ReadonlyMap<number, readonly string[]>
  /** New <br>s and inline elements, and the text nodes around and inside them, that this save writes. */
  readonly structure: { readonly elements: ReadonlySet<Element>; readonly texts: ReadonlySet<Text> }
  /** Elements of the source (refKey) whose tags this save removes. */
  readonly removed: ReadonlySet<string>
  /** The block operations this save writes. */
  readonly ops: readonly BlockOp[]
  /** The attribute changes this save writes (Phase 4). */
  readonly attributes: readonly AttributeEdit[]
}

export interface MendEditor {
  readonly getState: () => EditorState
  readonly subscribe: (listener: (state: EditorState) => void) => () => void
  /** The current source of truth (changes after each commitSave). */
  readonly getDocument: () => MendDocument
  readonly undo: () => void
  readonly redo: () => void
  /**
   * E-06: undoes one change of the change list (ChangeEntry.id): puts a text node back to its saved value, puts the
   * tags of a removed element back, or takes back a block operation (only when no later block operation depends on
   * it). Recorded in the undo history. Returns false when nothing was done.
   */
  readonly revertChange: (id: string) => boolean
  /**
   * Phase 2: adds a new `tag` element around the selection, or removes the `tag` element around the caret (a new
   * one, or one of the source with both tags written). `href` is required for 'a'. Returns false when nothing was
   * done (e.g. the selection spans several nodes, or the element cannot be removed).
   */
  readonly toggleFormat: (tag: InlineTag, href?: string) => boolean
  /** Chooses the element block operations and attribute edits act on (an index into EditorState.selection.path). */
  readonly setSelectionLevel: (level: number) => void
  /**
   * Phase 4: sets (or, with null, removes) an attribute of the chosen element; recorded as one undo step. Returns
   * false when nothing was done (the attribute or value is refused, e.g. an event handler or a javascript: URL, or
   * the value is the same).
   */
  readonly setAttribute: (name: string, value: string | null) => boolean
  /**
   * Phase 3: duplicates, deletes or moves the chosen block (recorded in the undo history). Returns false when nothing
   * was done (no block, or core refuses the operation).
   */
  readonly blockAction: (action: BlockAction) => boolean
  /**
   * Phase 4: an operation on the row or column of the cell around the caret (recorded in the undo history, and listed
   * in the change list as one change). Returns false when nothing was done.
   */
  readonly tableAction: (action: TableAction) => boolean
  /**
   * Phase 3: while true, block operations, taking them back and undo/redo of them do nothing (call it around writing
   * a save: they would change what the save wrote). Text editing goes on.
   */
  readonly setBlockLocked: (locked: boolean) => void
  /** E-06: scrolls to a change (ChangeEntry.id) and puts the caret or selection at it. */
  readonly revealChange: (id: string) => void
  /**
   * Scrolls to the element of a verification issue path (e.g. "section:nth-of-type(2) › table").
   * Returns false when the path does not resolve to an element.
   */
  readonly revealPath: (path: string) => boolean
  readonly find: (query: string) => void
  readonly findNext: () => void
  readonly findPrevious: () => void
  readonly clearFind: () => void
  /** Builds and verifies the new source. Nothing is changed until commitSave. */
  readonly prepareSave: (options?: SaveOptions) => PreparedSave
  /** Call after the verified source was written: syncs the DOM and history and rebuilds the node map (S-05). */
  readonly commitSave: (prepared: PreparedSave) => void
  readonly focus: () => void
  readonly destroy: () => void
}

type FrameWindow = Window & typeof globalThis

const NBSP = String.fromCodePoint(0xa0)
/** How long the mouse rests before the element name shows: the label covers the line above. */
const HOVER_LABEL_DELAY_MS = 500
/** Space left under the caret when the view scrolls to keep it visible. */
const CARET_MARGIN_PX = 8
const HIGHLIGHT_CHANGED = 'mend-changed'
const HIGHLIGHT_SEARCH = 'mend-search'
const HIGHLIGHT_SEARCH_CURRENT = 'mend-search-current'
const HIGHLIGHT_CSS = `
::highlight(${HIGHLIGHT_CHANGED}) { background-color: rgba(255, 224, 138, 0.75); }
::highlight(${HIGHLIGHT_SEARCH}) { background-color: rgba(47, 163, 154, 0.25); }
::highlight(${HIGHLIGHT_SEARCH_CURRENT}) { background-color: rgba(47, 163, 154, 0.6); }
`

/** Input types that would change the structure (E-02). */
const BLOCKED_INPUT_TYPES = new Set([
  'insertParagraph',
  'insertLineBreak',
  'insertOrderedList',
  'insertUnorderedList',
  'insertHorizontalRule',
  'insertLink',
  'insertFromDrop',
  'insertFromYank',
  'insertTranspose',
  'deleteByDrag',
])

/** Text inside these elements is not searched (not rendered as text). */
const UNSEARCHED = new Set(['head', 'script', 'style', 'template', 'textarea', 'title'])

/** More reloads than this within RELOAD_WINDOW_MS stop editing instead of reloading forever. */
const MAX_RELOADS = 3
const RELOAD_WINDOW_MS = 10_000

const OBSERVE_OPTIONS: MutationObserverInit = {
  subtree: true,
  childList: true,
  characterData: true,
  characterDataOldValue: true,
  attributes: true,
  attributeOldValue: true,
}

const isText = (n: Node | null | undefined): n is Text => n?.nodeType === Node.TEXT_NODE
const ZWSP = String.fromCodePoint(0x200b)

const sameLines = (a: readonly string[] | undefined, b: readonly string[]): boolean =>
  a !== undefined && a.length === b.length && a.every((line, i) => line === b[i])

/** Deletions that join two lines when the caret is at the start (Backward) or end (Forward) of a line. */
const JOINING_DELETES = new Set([
  'deleteContentBackward',
  'deleteWordBackward',
  'deleteSoftLineBackward',
  'deleteHardLineBackward',
  'deleteContentForward',
  'deleteWordForward',
  'deleteSoftLineForward',
  'deleteHardLineForward',
])

type Entry = HistoryEntry<Text, Element>

/** Characters of a block's text shown in the change list. */
const SUMMARY_LENGTH = 30

const NO_FORMATTING: FormattingState = { canWrap: false, active: {} }

const TABLE_ACTIONS: readonly TableAction[] = [
  'insertRow',
  'deleteRow',
  'moveRowUp',
  'moveRowDown',
  'insertColumn',
  'deleteColumn',
  'moveColumnLeft',
  'moveColumnRight',
]

const NO_TABLE: TableState = {
  can: Object.fromEntries(TABLE_ACTIONS.map((a) => [a, false])) as Record<TableAction, boolean>,
  row: -1,
  column: -1,
}

const sameTable = (a: TableState, b: TableState | undefined): boolean =>
  b !== undefined &&
  a.row === b.row &&
  a.column === b.column &&
  TABLE_ACTIONS.every((t) => a.can[t] === b.can[t])

const NO_ATTRIBUTES: AttributeState = { element: null, items: [], canEdit: false, reason: null }

const sameSelection = (a: SelectionState, b: SelectionState | undefined): boolean =>
  b !== undefined &&
  a.level === b.level &&
  a.path.length === b.path.length &&
  a.path.every((p, i) => p === b.path[i])

const sameBlock = (a: BlockState, b: BlockState | undefined): boolean =>
  b !== undefined &&
  a.canDuplicate === b.canDuplicate &&
  a.canDelete === b.canDelete &&
  a.canMoveUp === b.canMoveUp &&
  a.canMoveDown === b.canMoveDown

const isInlineTag = (tag: string): tag is InlineTag => (INLINE_TAGS as ReadonlySet<string>).has(tag)

const sameFormatting = (a: FormattingState, b: FormattingState | undefined): boolean =>
  b !== undefined &&
  a.canWrap === b.canWrap &&
  [...INLINE_TAGS].every((tag) => a.active[tag] === b.active[tag])

/** The content as shown in the change list: new <br>s as "\n", new elements as tags (e.g. "a<strong>b</strong>"). */
function describeContent(nodes: InlineNodes): string {
  return nodes
    .map((n) => {
      if (n.kind === 'text') return n.value
      if (n.kind === 'br') return '\n'
      const attrs = n.attrs.map((a) => ` ${a.name}="${a.value}"`).join('')
      return `<${n.tagName}${attrs}>${describeContent(n.children)}</${n.tagName}>`
    })
    .join('')
}

/** The text of a part of the source tree (as the DOM shows it). */
const docText = (nodes: readonly DocNode[]): string =>
  nodes
    .map((n) => (n.kind === 'text' ? n.value : n.kind === 'element' ? docText(n.children) : ''))
    .join('')

/** The first record inside a part of the source tree, or -1. */
const firstRecord = (nodes: readonly DocNode[]): number => {
  for (const n of nodes) {
    const id = n.kind === 'text' ? n.recordId : n.kind === 'element' ? firstRecord(n.children) : -1
    if (id >= 0) return id
  }
  return -1
}

const htmlBlobUrl = (source: string): string =>
  URL.createObjectURL(new Blob([source], { type: 'text/html;charset=utf-8' }))

function loadFrame(frame: HTMLIFrameElement, url: string): Promise<void> {
  return new Promise((resolve) => {
    frame.addEventListener('load', () => resolve(), { once: true })
    frame.src = url
  })
}

export async function createEditor(options: EditorOptions): Promise<MendEditor> {
  const { container, onShortcut } = options
  const host = container.ownerDocument

  // --- Display: blob URL + sandbox without scripts (CLAUDE.md, spikes/README.md) ---
  const wrapper = host.createElement('div')
  Object.assign(wrapper.style, { position: 'relative', width: '100%', height: '100%' })
  const frame = host.createElement('iframe')
  frame.setAttribute('sandbox', 'allow-same-origin')
  frame.title = 'Mend editing view'
  Object.assign(frame.style, { border: '0', width: '100%', height: '100%', display: 'block' })
  const layer = host.createElement('div')
  Object.assign(layer.style, {
    position: 'absolute',
    inset: '0',
    pointerEvents: 'none',
    overflow: 'hidden',
  })
  wrapper.append(frame, layer)
  container.append(wrapper)
  const overlay = createOverlay(layer, frame)
  const blockFrame = createOverlay(layer, frame, 'block')

  let frameUrl = htmlBlobUrl(options.document.source)
  await loadFrame(frame, frameUrl)
  const loadedDoc = frame.contentDocument
  const loadedWin = frame.contentWindow as FrameWindow | null
  if (!loadedDoc || !loadedWin) {
    throw new Error('Mend: the editing iframe is not accessible (sandbox must allow same origin)')
  }
  // Replaced only when the iframe navigated and the document was loaded again (reload()).
  let doc: Document = loadedDoc
  let win: FrameWindow = loadedWin

  // --- State (mutable only inside this closure) ---
  /** The source of truth (what the file holds). */
  let base = options.document
  /** Unsaved block operations (Phase 3), in order. */
  let ops: readonly BlockOp[] = []
  /** The document the DOM shows: `base` with `ops` applied. */
  let view: View = baseView(base)
  /** view.doc: records, tree and labels of what the DOM shows. */
  let mend = view.doc
  let nextOpId = 1
  /** Change list data of each block operation (Phase 3): its number ("block:<seq>"), summary and label. */
  const blockInfos = new WeakMap<
    BlockOp,
    {
      readonly seq: number
      readonly action: BlockAction | TableAction
      readonly summary: string
      readonly label: string
    }
  >()
  let nextBlockSeq = 1
  /** The chosen block: an index into the blocks around the selection, reset when the innermost one changes. */
  let selectionLevel = 0
  let selectionInnermost: Element | undefined
  /** The block the frame is drawn around (the chosen block at the last emit). */
  let framedBlock: Element | undefined
  /** While a save is being written (setBlockLocked): block operations would change what the save wrote. */
  let blockLocked = false
  let map: NodeMap = emptyNodeMap()
  let history: History<Text, Element> = emptyHistory()
  /** <br> elements this editor inserted (Shift+Enter) that are not in the source of truth yet. */
  let newBreaks = new Set<Element>()
  /** Inline elements this editor inserted (Phase 2) that are not in the source of truth yet. */
  let newInlines = new Set<Element>()
  /**
   * Elements of the source (or copies) whose tags were removed (P2-3), not saved yet: refKey -> the reference and the
   * (detached) DOM element. An entry whose element was deleted by a block operation is kept but not saved.
   */
  let removedElements = new Map<string, { readonly ref: ElementRef; readonly element: Element }>()
  let readOnly: ReadOnlyReason | null = null
  /** Record ids whose node may differ from the record value. */
  let touched = new Set<number>()
  /** Elements whose attributes were changed (Phase 4), with the names; compared with the source when needed. */
  let attrTouched = new Map<Element, ReadonlySet<string>>()
  let composing = false
  let compositionBuffer: MutationRecord[] = []
  let pendingKind: EntryKind = 'typing'
  let lastCaret: { readonly node: Text; readonly offset: number } | undefined
  let caretNode: Text | undefined
  let searchQuery = ''
  let searchRanges: Range[] = []
  let searchCurrent = -1
  let state: EditorState
  let reloading = false
  let destroyed = false
  let recentReloads: readonly number[] = []
  /** Last known white-space mode per node, for saving while the document is being loaded again. */
  const preformattedCache = new WeakMap<Text, boolean>()
  const listeners = new Set<(s: EditorState) => void>()
  /** Cleanups of the editor itself. */
  const cleanups: (() => void)[] = []
  /** Cleanups of the current document (listeners, observer); run when it is replaced. */
  const docCleanups: (() => void)[] = []

  const on = <K extends keyof DocumentEventMap>(
    type: K,
    handler: (e: DocumentEventMap[K]) => void,
    capture = true,
  ): void => {
    const target = doc
    target.addEventListener(type, handler, capture)
    docCleanups.push(() => target.removeEventListener(type, handler, capture))
  }

  const isNewBreak = (n: Node): boolean => newBreaks.has(n as Element)
  const isRemoved = (d: DocElement): boolean => {
    const ref = view.refOf(d)
    return ref !== undefined && removedElements.has(refKey(ref))
  }
  const newKind = (n: Node): NewNodeKind =>
    newBreaks.has(n as Element) ? 'br' : newInlines.has(n as Element) ? 'inline' : undefined
  /** The text nodes of a record: its lines when split by new <br>s, else the one node. */
  const linesOfRecord = (id: number): readonly Text[] => {
    const lines = map.linesOf.get(id)
    if (lines) return lines
    const node = map.nodeOf[id]
    return node ? [node] : []
  }
  /**
   * Empty lines after a <br> hold one U+200B in the DOM only (never saved, never in values): without it the line has
   * no rendered position, and Chrome puts the caret and typed text before the <br>.
   */
  const placeholders = new WeakSet<Text>()
  /** The text of a node as the user sees it (without the placeholder). */
  const textValue = (t: Text): string => (placeholders.has(t) ? '' : t.data)
  /** Writes a value, using the placeholder for an empty line after a <br>. */
  const writeText = (t: Text, value: string): void => {
    if (value === '' && t.previousSibling?.nodeName === 'BR') {
      t.data = ZWSP
      placeholders.add(t)
    } else {
      t.data = value
      placeholders.delete(t)
    }
  }
  /** Removes the placeholder after the user typed into the line (keeps the caret on the typed text). */
  const settlePlaceholder = (t: Text): void => {
    if (!placeholders.has(t) || t.data === ZWSP) return
    placeholders.delete(t)
    const at = t.data.indexOf(ZWSP)
    if (at < 0) return
    const sel = selection()
    const offset = sel?.focusNode === t ? sel.focusOffset : undefined
    t.data = t.data.slice(0, at) + t.data.slice(at + 1)
    if (offset !== undefined) sel?.collapse(t, offset > at ? offset - 1 : offset)
  }
  /** `value` of a node with [start, end) replaced by `insert`, offsets in DOM data. */
  const splice = (t: Text, start: number, end: number, insert: string): string =>
    placeholders.has(t) ? insert : t.data.slice(0, start) + insert + t.data.slice(end)
  /** The new elements of a record in document order (an element before the ones inside it). */
  const newElementsOf = (id: number): Element[] => {
    const out: Element[] = []
    const visit = (el: Element): void => {
      out.push(el)
      if (newKind(el) === 'inline') {
        el.childNodes.forEach((c) => {
          if (newKind(c)) visit(c as Element)
        })
      }
    }
    let cur: Node | undefined = map.nodeOf[id]
    for (let m = cur?.nextSibling; cur && m && newKind(m); m = cur.nextSibling) {
      visit(m as Element)
      const t = m.nextSibling
      if (!isText(t)) break
      cur = t
    }
    return out
  }
  /** What the record's text became in the DOM: texts, new <br>s and new inline elements. */
  const contentOf = (id: number): InlineNodes => {
    const first = map.nodeOf[id]
    if (!first) return []
    const fromNode = (n: Node): InlineNode => {
      if (isText(n)) return { kind: 'text', value: textValue(n) }
      const el = n as Element
      if (newKind(el) === 'br') return { kind: 'br' }
      if (!isInlineTag(el.localName)) {
        throw new Error(`Mend: <${el.localName}> is not a new inline element`)
      }
      return {
        kind: 'element',
        tagName: el.localName,
        attrs: Array.from(el.attributes, (a) => ({ name: a.name, value: a.value })),
        children: Array.from(el.childNodes, fromNode),
      }
    }
    if (!map.linesOf.has(id)) return [fromNode(first)]
    const out: InlineNode[] = [fromNode(first)]
    let cur: Node = first
    for (let m = cur.nextSibling; m && newKind(m); m = cur.nextSibling) {
      const t = m.nextSibling
      if (!isText(t)) break
      out.push(fromNode(m), fromNode(t))
      cur = t
    }
    return out
  }
  const isChanged = (content: InlineNodes, rec: TextRecord): boolean => {
    const [only] = content
    return content.length !== 1 || only?.kind !== 'text' || only.value !== rec.value
  }

  const recordOfNode = (n: Node | null | undefined): TextRecord | undefined => {
    if (!isText(n)) return undefined
    const id = map.recordOf.get(n)
    return id === undefined ? undefined : mend.records[id]
  }
  const isEditableText = (n: Node | null | undefined): n is Text =>
    readOnly === null && recordOfNode(n)?.status === 'editable'

  const isPreformatted = (node: Text): boolean => {
    // A node of a document that was navigated away has no computed style: use what was seen before.
    if (node.ownerDocument !== doc) {
      return preformattedCache.get(node) ?? recordOfNode(node)?.preformatted ?? false
    }
    const el = node.parentElement
    if (!el) return false
    const style = win.getComputedStyle(el)
    const collapse = style.getPropertyValue('white-space-collapse')
    const pre = collapse
      ? collapse === 'preserve' || collapse === 'break-spaces'
      : ['pre', 'pre-wrap', 'break-spaces'].includes(style.getPropertyValue('white-space'))
    preformattedCache.set(node, pre)
    return pre
  }

  /** Elements whose line breaks are rendered (pre, pre-wrap, pre-line, break-spaces): Enter inserts "\n" there. */
  const keepsLineBreaks = (node: Text): boolean => {
    const el = node.parentElement
    if (!el || node.ownerDocument !== doc) return recordOfNode(node)?.preformatted ?? false
    const style = win.getComputedStyle(el)
    const collapse = style.getPropertyValue('white-space-collapse')
    if (collapse) return ['preserve', 'preserve-breaks', 'break-spaces'].includes(collapse)
    return ['pre', 'pre-wrap', 'pre-line', 'break-spaces'].includes(
      style.getPropertyValue('white-space'),
    )
  }

  /** The editable text node holding the whole selection, or undefined. */
  const selectedText = (): Text | undefined => {
    const sel = selection()
    if (!sel || sel.rangeCount === 0) return undefined
    const range = sel.getRangeAt(0)
    const node = range.startContainer
    return node === range.endContainer && isEditableText(node) ? node : undefined
  }

  // --- Selection helpers ---
  const selection = (): Selection | null => doc.getSelection()
  const setCaret = (node: Text, offset: number): void => {
    const sel = selection()
    if (!sel || !node.isConnected) return
    sel.collapse(node, Math.min(offset, node.data.length))
    lastCaret = { node, offset }
  }
  /** Sets node.data while keeping a selection inside the node at the same offsets. */
  const setDataKeepingSelection = (node: Text, value: string): void => {
    const sel = selection()
    const anchor = sel?.anchorNode === node ? sel.anchorOffset : undefined
    const focusOffset = sel?.focusNode === node ? sel.focusOffset : undefined
    node.data = value
    if (sel && anchor !== undefined && focusOffset !== undefined) {
      sel.setBaseAndExtent(
        node,
        Math.min(anchor, value.length),
        node,
        Math.min(focusOffset, value.length),
      )
    }
  }

  // --- Mutation guard (requirements 5.4, step 2) ---
  function onMutations(records: MutationRecord[]): void {
    if (composing) compositionBuffer.push(...records)
    else processRecords(records, pendingKind)
  }
  // Recreated for each loaded document (attachDocument).
  let observer = new win.MutationObserver(onMutations)
  /** Drops records caused by our own changes. Callers flush pending user records first. */
  const discardOwnRecords = (): void => {
    observer.takeRecords()
  }

  const markTouched = (node: Text): void => {
    const id = map.recordOf.get(node)
    if (id !== undefined) touched.add(id)
  }

  const pushHistory = (node: Text, before: string, after: string, kind: EntryKind): void => {
    history = recordEntry(history, { node, before, after, kind, time: Date.now() })
    markTouched(node)
  }

  /** Rebuilds the node map after the editor changed the structure itself (new <br>s). */
  const remap = (): void => {
    const next = mapNodes(doc, mend, false, newKind, isRemoved)
    if (next.ok) {
      map = next.map
      return
    }
    setReadOnly({
      code: 'guard-failed',
      detail: `${next.mismatch.reason} at ${next.mismatch.path}`,
    })
  }

  function processRecords(records: readonly MutationRecord[], kind: EntryKind): void {
    pendingKind = 'typing'
    if (records.length === 0) return
    const before = new Map<Text, string>()
    const rejected: MutationRecord[] = []
    const newTexts: { node: Text; prev: Node | null; next: Node | null }[] = []
    const sel = selection()
    const focus = sel?.focusNode ?? null
    const focusOffset = sel?.focusOffset ?? 0

    let settled = false
    for (const r of records) {
      if (r.type === 'characterData' && isEditableText(r.target)) {
        const target = r.target
        const wasPlaceholder = placeholders.has(target)
        if (!before.has(target)) before.set(target, wasPlaceholder ? '' : (r.oldValue ?? ''))
        if (wasPlaceholder && !composing) {
          settlePlaceholder(target)
          settled = true
        }
        continue
      }
      rejected.push(r)
      if (r.type === 'childList') {
        r.addedNodes.forEach((n) => {
          if (isText(n) && n.parentNode === r.target && !map.recordOf.has(n)) {
            newTexts.push({ node: n, prev: n.previousSibling, next: n.nextSibling })
          }
        })
      }
    }

    if (settled) discardOwnRecords()
    let caret: { node: Text; offset: number } | undefined
    if (rejected.length > 0) {
      // Text typed at an element boundary lands in a new text node: keep it by merging it into its neighbour.
      const typed = newTexts.map((t) => ({ ...t, data: t.node.data }))
      revertMutations(rejected)
      for (const t of typed) {
        if (t.data === '') continue
        const target = isEditableText(t.prev) ? t.prev : isEditableText(t.next) ? t.next : undefined
        if (!target) continue
        const current = textValue(target)
        if (!before.has(target)) before.set(target, current)
        const atEnd = target === t.prev
        const offset = atEnd ? current.length : 0
        writeText(target, atEnd ? current + t.data : t.data + current)
        if (focus === t.node) caret = { node: target, offset: offset + focusOffset }
      }
      discardOwnRecords()
      // Make sure the guard really restored the structure; otherwise stop editing (requirements 6.1).
      const check = mapNodes(doc, mend, false, newKind, isRemoved)
      if (!check.ok) {
        setReadOnly({
          code: 'guard-failed',
          detail: `${check.mismatch.reason} at ${check.mismatch.path}`,
        })
      } else {
        map = check.map
        const restore =
          caret ??
          (isEditableText(focus) ? { node: focus, offset: focusOffset } : undefined) ??
          lastCaret
        if (restore) setCaret(restore.node, restore.offset)
      }
    }

    for (const [node, value] of before) {
      if (textValue(node) !== value) pushHistory(node, value, textValue(node), kind)
    }
    emit()
  }

  /** Flushes user mutations not yet seen by the observer callback (never during IME composition). */
  const flush = (): void => {
    if (!composing) processRecords(observer.takeRecords(), pendingKind)
  }

  /** A programmatic change of one text node, recorded in the history. */
  const change = (node: Text, value: string, kind: EntryKind, caretOffset: number): void => {
    flush()
    const old = textValue(node)
    if (old === value) return
    writeText(node, value)
    discardOwnRecords()
    pushHistory(node, old, value, kind)
    setCaret(node, caretOffset)
    emit()
  }

  /** Inserts (`insert`) or removes the <br> of a break entry, with the texts on both sides. */
  const applyBreak = (e: BreakEntry<Text, Element>, insert: boolean): void => {
    if (insert) {
      e.left.after(e.br, e.right)
      writeText(e.left, e.leftText)
      writeText(e.right, e.rightText)
      newBreaks.add(e.br)
    } else {
      e.br.remove()
      e.right.remove()
      writeText(e.left, e.leftText + e.rightText)
    }
    discardOwnRecords()
    markTouched(e.left)
    remap()
    if (insert) setCaret(e.right, 0)
    else setCaret(e.left, e.leftText.length)
  }

  /** Inserts (`insert`) or removes the element of a wrap entry, with the texts around and inside it. */
  const applyWrap = (e: WrapEntry<Text, Element>, insert: boolean): void => {
    if (insert) {
      e.left.after(e.element, e.right)
      e.element.replaceChildren(e.inner)
      writeText(e.left, e.leftText)
      writeText(e.inner, e.innerText)
      writeText(e.right, e.rightText)
      newInlines.add(e.element)
    } else {
      e.element.remove()
      e.right.remove()
      writeText(e.left, e.leftText + e.innerText + e.rightText)
    }
    discardOwnRecords()
    markTouched(e.left)
    remap()
    const sel = selection()
    if (!sel) return
    if (insert && e.inner.isConnected) {
      sel.setBaseAndExtent(e.inner, 0, e.inner, e.inner.data.length)
    } else if (!insert && e.left.isConnected) {
      const start = e.leftText.length
      sel.setBaseAndExtent(e.left, start, e.left, start + e.innerText.length)
    }
  }

  /**
   * The DOM nodes the children of an element of the source take while its tags are removed: from the node of its
   * first child to the node of its last child (with the new elements and texts of that child's record). undefined
   * when a child has no DOM node (e.g. a comment): such elements are never removed.
   */
  const childNodesOf = (ref: ElementRef): ChildNode[] | undefined => {
    const target = view.elementOf(ref)
    if (!target) return undefined
    const kids = flattenRemoved(target.children, isRemoved)
    const nodeOf = (d: DocNode | undefined, last: boolean): ChildNode | undefined => {
      if (d?.kind === 'text') {
        const lines = linesOfRecord(d.recordId)
        return last ? lines[lines.length - 1] : lines[0]
      }
      return d?.kind === 'element' ? map.domOf.get(d) : undefined
    }
    if (kids.some((d) => d.kind !== 'text' && d.kind !== 'element')) return undefined
    const first = nodeOf(kids[0], false)
    const last = nodeOf(kids[kids.length - 1], true)
    if (!first || !last || first.parentNode !== last.parentNode) return undefined
    const out: ChildNode[] = []
    for (let n: ChildNode | null = first; n; n = n.nextSibling) {
      out.push(n)
      if (n === last) return out
    }
    return undefined
  }

  /** Removes (`remove`) the tags of an element of the source, or puts them back. */
  const applyUnwrap = (e: UnwrapEntry<Element>, remove: boolean): void => {
    let nodes: ChildNode[]
    if (remove) {
      nodes = Array.from(e.element.childNodes)
      e.element.replaceWith(...nodes)
      removedElements = new Map([
        ...removedElements,
        [refKey(e.target), { ref: e.target, element: e.element }],
      ])
    } else {
      const children = childNodesOf(e.target)
      const first = children?.[0]
      if (!children || !first) {
        setReadOnly({
          code: 'guard-failed',
          detail: `the children of a removed <${e.element.localName}> were not found`,
        })
        return
      }
      first.before(e.element)
      e.element.append(...children)
      removedElements = new Map([...removedElements].filter(([key]) => key !== refKey(e.target)))
      nodes = [e.element]
    }
    discardOwnRecords()
    const touchedText = nodes.find(isText)
    if (touchedText) markTouched(touchedText)
    remap()
    const sel = selection()
    const first = nodes[0]
    const last = nodes[nodes.length - 1]
    const parent = first?.parentNode
    if (!sel || !first || !last || !parent) return
    // Select the texts (like removing a new element), or the nodes when they do not start and end with a text.
    if (isText(first) && isText(last)) {
      sel.setBaseAndExtent(first, 0, last, last.data.length)
      return
    }
    const index = (n: ChildNode): number =>
      Array.prototype.indexOf.call(parent.childNodes, n) as number
    sel.setBaseAndExtent(parent, index(first), parent, index(last) + 1)
  }

  // --- Block operations (Phase 3) ---
  const textsIn = (root: Node): Text[] => {
    const walker = (root.ownerDocument ?? doc).createTreeWalker(root, NodeFilter.SHOW_TEXT)
    const out: Text[] = []
    for (let n = walker.nextNode(); n; n = walker.nextNode()) if (isText(n)) out.push(n)
    return out
  }
  const firstEditableText = (root: Node): Text | undefined => textsIn(root).find(isEditableText)

  /** Whether an element of a view has its tags removed (removedElements). */
  const removedIn =
    (v: View) =>
    (d: DocElement): boolean => {
      const ref = v.refOf(d)
      return ref !== undefined && removedElements.has(refKey(ref))
    }

  /**
   * The nodes the current map and `next` share must be the same records and elements (by key): block operations move
   * nodes of the DOM, and the structure alone does not tell two <li>s apart.
   */
  const sameIdentities = (next: View, nextMap: NodeMap): string | undefined => {
    const refText = (ref: ElementRef | undefined): string => (ref ? refKey(ref) : '')
    for (const [el, d] of nextMap.elementOf) {
      const was = map.elementOf.get(el)
      if (was && refText(view.refOf(was)) !== refText(next.refOf(d))) {
        return `<${el.localName}> would refer to another element of the source`
      }
    }
    const keyText = (key: { recordId: number; copies: readonly number[] } | undefined): string =>
      key ? instanceKey(key.copies, key.recordId) : ''
    for (const [t, id] of nextMap.recordOf) {
      const was = map.recordOf.get(t)
      if (was !== undefined && keyText(view.keyOf(was)) !== keyText(next.keyOf(id))) {
        return 'a text node would refer to another text of the source'
      }
    }
    return undefined
  }

  /**
   * Switches to the view of `nextOps`: the node map is rebuilt against it, touched records are carried over by their
   * keys and the texts inside `affected` are marked touched. Changes nothing and returns false when the DOM does not
   * match the new view (structure, the texts the user cannot edit, and the identity of the nodes kept).
   */
  const switchView = (
    nextOps: readonly BlockOp[],
    next: View,
    affected: readonly Node[],
  ): boolean => {
    const mapped = mapNodes(doc, next.doc, 'fixed', newKind, removedIn(next))
    const problem = mapped.ok
      ? sameIdentities(next, mapped.map)
      : `${mapped.mismatch.reason} at ${mapped.mismatch.path}`
    if (!mapped.ok || problem !== undefined) {
      console.warn(`Mend: the editing view does not match the block operations: ${problem ?? ''}`)
      return false
    }
    const old = view
    touched = new Set(
      [...touched].flatMap((id) => {
        const key = old.keyOf(id)
        const nextId = key ? next.idOf(instanceKey(key.copies, key.recordId)) : undefined
        return nextId === undefined ? [] : [nextId]
      }),
    )
    ops = nextOps
    view = next
    mend = next.doc
    map = mapped.map
    affected.forEach((n) => {
      if (n.isConnected) textsIn(n).forEach(markTouched)
    })
    return true
  }

  type Removal = readonly [string, { readonly ref: ElementRef; readonly element: Element }]

  /** The removed elements inside a block of the view, as removed elements of its copy made by duplicate `id`. */
  const copiedRemovals = (target: DocElement, id: number): Removal[] => {
    const start = target.startTag?.start ?? 0
    const end = target.endTag?.end ?? 0
    return [...removedElements.values()].flatMap(({ ref, element }): Removal[] => {
      const at = view.elementOf(ref)?.startTag?.start
      if (at === undefined || at <= start || at >= end) return []
      const copy: ElementRef = { offset: ref.offset, copies: [id, ...(ref.copies ?? [])] }
      return [[refKey(copy), { ref: copy, element: element.cloneNode(false) as Element }]]
    })
  }

  /** A copy of a block has the new <br>s, new inline elements and placeholders of the block. */
  const registerCopy = (orig: Node, copy: Node): void => {
    if (newBreaks.has(orig as Element)) newBreaks.add(copy as Element)
    if (newInlines.has(orig as Element)) newInlines.add(copy as Element)
    if (isText(orig) && placeholders.has(orig)) placeholders.add(copy as Text)
    const names = attrTouched.get(orig as Element)
    if (names) attrTouched = new Map([...attrTouched, [copy as Element, names]])
    orig.childNodes.forEach((c, i) => {
      const k = copy.childNodes[i]
      if (k) registerCopy(c, k)
    })
  }

  const swapNodes = (a: Element, b: Element): void => {
    const parent = a.parentNode
    if (!parent || b.parentNode !== parent) {
      throw new Error(`Mend: cannot swap <${a.localName}> with an element of another parent`)
    }
    if (a.nextSibling === b) parent.insertBefore(b, a)
    else if (b.nextSibling === a) parent.insertBefore(a, b)
    else {
      const after = a.nextSibling
      parent.insertBefore(a, b)
      parent.insertBefore(b, after)
    }
  }

  /** Applies the DOM part of a block entry. Throws when the DOM is not where the entry expects it. */
  /** Deletes an element (a block, or a cell of a column) with the line break before it, or puts it back. */
  const applyRemoval = (r: CellRemoval<Text, Element>, forward: boolean): void => {
    if (forward) {
      r.element.remove()
      if (r.prev && r.prevAfter === '') r.prev.remove()
      else if (r.prev) r.prev.data = r.prevAfter
    } else {
      if (r.prev && r.prevAfter === '') {
        r.parent.insertBefore(r.prev, r.parent.childNodes[r.index - 1] ?? null)
      }
      if (r.prev) r.prev.data = r.prevBefore
      r.parent.insertBefore(r.element, r.parent.childNodes[r.index] ?? null)
    }
  }

  const applyBlockDom = (e: BlockEntry<Text, Element>, forward: boolean): void => {
    if (e.action === 'duplicate' || e.action === 'insertRow') {
      if (forward) e.element.after(...(e.line ? [e.line] : []), e.copy)
      else {
        e.copy.remove()
        e.line?.remove()
      }
    } else if (e.action === 'delete') {
      applyRemoval(e, forward)
    } else if (e.action === 'insertColumn') {
      if (forward) e.cells.forEach((c) => c.after.after(...(c.gap ? [c.gap] : []), c.cell))
      else
        [...e.cells].reverse().forEach((c) => {
          c.cell.remove()
          c.gap?.remove()
        })
    } else if (e.action === 'deleteColumn') {
      ;(forward ? e.cells : [...e.cells].reverse()).forEach((c) => applyRemoval(c, forward))
    } else if (e.action === 'moveColumn') {
      const left = e.op.kind === 'moveColumn' && e.op.direction === 'left'
      e.cells.forEach((cell) => {
        const other = forward === left ? cell.previousElementSibling : cell.nextElementSibling
        if (!other) throw new Error(`Mend: no cell to swap a moved <${cell.localName}> with`)
        swapNodes(cell, other)
      })
    } else {
      // Moved up: swapped with the element before it, which is after it afterwards (and the other way round).
      const up = e.op.kind === 'move' && e.op.direction === 'up'
      const other = forward === up ? e.element.previousElementSibling : e.element.nextElementSibling
      if (!other) throw new Error(`Mend: no element to swap a moved <${e.element.localName}> with`)
      swapNodes(e.element, other)
    }
    discardOwnRecords()
  }

  /**
   * Applies DOM steps in order and puts the inverse of each done step at the front of `inverse` (the order to roll
   * them back in), so a step that throws leaves `inverse` ready for rollbackDom.
   */
  type DomStep = readonly [BlockEntry<Text, Element>, boolean]
  const runDomSteps = (steps: readonly DomStep[], inverse: DomStep[]): void => {
    for (const [e, forward] of steps) {
      applyBlockDom(e, forward)
      inverse.unshift([e, !forward])
    }
  }
  const rollbackDom = (inverse: readonly DomStep[]): void => {
    try {
      inverse.forEach(([e, forward]) => applyBlockDom(e, forward))
    } catch (error: unknown) {
      setReadOnly({
        code: 'guard-failed',
        detail: `a block operation could not be rolled back: ${String(error)}`,
      })
    }
  }

  /** The text records the DOM nodes have in a view (for building block entries). */
  interface BlockContext {
    readonly source: string
    readonly recordOf: (n: Node | null) => TextRecord | undefined
  }
  const currentContext = (): BlockContext => ({ source: mend.source, recordOf: recordOfNode })

  // --- Tables (Phase 4): the DOM side of the row and column operations, by the same rules as core ---
  const TABLE_SECTIONS = new Set(['thead', 'tbody', 'tfoot'])
  const isCell = (n: Node | null | undefined): n is Element =>
    n?.nodeType === Node.ELEMENT_NODE &&
    ((n as Element).localName === 'td' || (n as Element).localName === 'th')
  /** The rows of a table in document order (directly in it, or in its sections). */
  const rowsOfTable = (table: Element): Element[] =>
    Array.from(table.children).flatMap((c) =>
      c.localName === 'tr'
        ? [c]
        : TABLE_SECTIONS.has(c.localName)
          ? Array.from(c.children).filter((r) => r.localName === 'tr')
          : [],
    )
  const cellsOfRow = (row: Element): Element[] => Array.from(row.children).filter(isCell)
  /** The cell of the column of `cell` in every row of its table, in document order. */
  const columnCells = (cell: Element): Element[] | undefined => {
    const row = cell.parentElement
    const table = row?.closest('table')
    if (!row || !table) return undefined
    const column = cellsOfRow(row).indexOf(cell)
    const out = rowsOfTable(table).map((r) => cellsOfRow(r)[column])
    return column >= 0 && out.every((c) => c !== undefined) ? out : undefined
  }
  /** An empty copy of an element (its attributes without id; changed attributes stay changed, as in a duplicate). */
  const emptyShell = (el: Element): Element => {
    const copy = el.cloneNode(false) as Element
    copy.removeAttribute('id')
    const names = attrTouched.get(el)
    if (names) attrTouched = new Map([...attrTouched, [copy, names]])
    return copy
  }
  /** A new cell: an empty copy holding the empty text that core makes a record of. */
  const emptyCell = (cell: Element): Element => {
    const copy = emptyShell(cell)
    copy.append(doc.createTextNode(''))
    return copy
  }

  /** How deleting `element` changes the DOM: it goes with the line break and indentation before it. */
  const removalOf = (
    element: Element,
    ctx: BlockContext,
  ): CellRemoval<Text, Element> | undefined => {
    const parent = element.parentElement
    if (!parent) return undefined
    const prev = element.previousSibling
    const prevRecord = isText(prev) ? ctx.recordOf(prev) : undefined
    const lineBreak = prevRecord ? lineBreakBefore(ctx.source, prevRecord) : undefined
    return {
      element,
      parent,
      index: Array.prototype.indexOf.call(parent.childNodes, element) as number,
      prev: lineBreak && isText(prev) ? prev : undefined,
      prevBefore: isText(prev) ? prev.data : '',
      prevAfter: lineBreak?.rest ?? '',
    }
  }

  /** The elements an entry adds to the DOM, removes from it, or both (with its target). */
  const addedBy = (e: BlockEntry<Text, Element>): Element[] =>
    e.action === 'duplicate' || e.action === 'insertRow'
      ? [e.copy]
      : e.action === 'insertColumn'
        ? e.cells.map((c) => c.cell)
        : []
  const removedBy = (e: BlockEntry<Text, Element>): Element[] =>
    e.action === 'delete'
      ? [e.element]
      : e.action === 'deleteColumn'
        ? e.cells.map((c) => c.element)
        : []
  const entryElements = (e: BlockEntry<Text, Element>): Element[] => [
    e.element,
    ...addedBy(e),
    ...removedBy(e),
    ...(e.action === 'moveColumn' ? e.cells : []),
  ]

  /**
   * The history entry of a block operation on `element`, made against the DOM as it is now. `reuse` (the entry made
   * before, when an earlier operation is taken back) keeps its copy and its line break text when it fits.
   */
  const makeEntry = (
    op: BlockOp,
    element: Element,
    ctx: BlockContext,
    time: number,
    reuse?: BlockEntry<Text, Element>,
  ): BlockEntry<Text, Element> | undefined => {
    const prev = element.previousSibling
    const prevRecord = isText(prev) ? ctx.recordOf(prev) : undefined
    const lineBreak = prevRecord ? lineBreakBefore(ctx.source, prevRecord) : undefined
    if (op.kind === 'duplicate') {
      const old = reuse?.action === 'duplicate' ? reuse : undefined
      let copy = old?.copy
      if (!copy) {
        copy = element.cloneNode(true) as Element
        registerCopy(element, copy)
        ;[copy, ...Array.from(copy.querySelectorAll('[id]'))].forEach((el) =>
          el.removeAttribute('id'),
        )
      }
      const line =
        lineBreak === undefined
          ? undefined
          : old?.line?.data === lineBreak.value
            ? old.line
            : doc.createTextNode(lineBreak.value)
      return { kind: 'block', action: 'duplicate', op, element, copy, line, time }
    }
    if (op.kind === 'delete') {
      const removal = removalOf(element, ctx)
      return removal ? { kind: 'block', action: 'delete', op, ...removal, time } : undefined
    }
    if (op.kind === 'insertRow') {
      const old = reuse?.action === 'insertRow' ? reuse : undefined
      // The row's start tag (without id), its whitespace and empty cells; comments are left out.
      let copy = old?.copy
      if (!copy) {
        const row = emptyShell(element)
        for (const child of Array.from(element.childNodes)) {
          const last = row.lastChild
          if (isText(child) && isText(last)) last.data += child.data
          else if (isText(child)) row.append(doc.createTextNode(child.data))
          else if (isCell(child)) row.append(emptyCell(child))
        }
        copy = row
      }
      // The line break before the row, or (for the first row of an implicit <tbody>) the one after it.
      const next = element.nextSibling
      const nextRecord = isText(next) ? ctx.recordOf(next) : undefined
      const rowBreak =
        lineBreak ?? (nextRecord ? lineBreakBefore(ctx.source, nextRecord) : undefined)
      const line =
        rowBreak === undefined
          ? undefined
          : old?.line?.data === rowBreak.value
            ? old.line
            : doc.createTextNode(rowBreak.value)
      return { kind: 'block', action: 'insertRow', op, element, copy, line, time }
    }
    if (op.kind === 'insertColumn') {
      const column = columnCells(element)
      if (!column) return undefined
      const old =
        reuse?.action === 'insertColumn' && reuse.cells.length === column.length ? reuse : undefined
      const cells = column.map((cell, i): CellInsertion<Text, Element> => {
        // The whitespace between this cell and the next one (or the previous one, for the last cell).
        const after = cell.nextSibling
        const before = cell.previousSibling
        const gapNode =
          isText(after) && after.nextSibling?.nodeType === Node.ELEMENT_NODE
            ? after
            : isText(before)
              ? before
              : undefined
        const gapText = gapNode?.data ?? ''
        const was = old?.cells[i]
        const gap =
          gapText === ''
            ? undefined
            : was?.gap?.data === gapText
              ? was.gap
              : doc.createTextNode(gapText)
        return { after: cell, gap, cell: was?.cell ?? emptyCell(cell) }
      })
      return { kind: 'block', action: 'insertColumn', op, element, cells, time }
    }
    if (op.kind === 'deleteColumn') {
      const cells = columnCells(element)?.map((cell) => removalOf(cell, ctx))
      if (!cells || !cells.every((c) => c !== undefined)) return undefined
      return { kind: 'block', action: 'deleteColumn', op, element, cells, time }
    }
    if (op.kind === 'moveColumn') {
      const cells = columnCells(element)
      return cells ? { kind: 'block', action: 'moveColumn', op, element, cells, time } : undefined
    }
    return { kind: 'block', action: 'move', op, element, time }
  }

  /**
   * Applies a block entry forwards or backwards: the DOM, the operations and the view. Changes nothing and returns
   * false when core refuses the operations or the DOM does not match the new view.
   */
  const applyBlock = (e: BlockEntry<Text, Element>, forward: boolean): boolean => {
    if (!forward && ops[ops.length - 1] !== e.op) return false
    const nextOps = forward ? [...ops, e.op] : ops.slice(0, -1)
    const next = blockView(base, nextOps)
    if (!next.ok) {
      console.warn(`Mend: block operation refused: ${next.message}`)
      return false
    }
    const oldRemoved = removedElements
    if (e.op.kind === 'duplicate') {
      const opId = e.op.id
      const target = view.elementOf(e.op.target)
      removedElements = forward
        ? new Map([...removedElements, ...(target ? copiedRemovals(target, opId) : [])])
        : new Map([...removedElements].filter(([, r]) => r.ref.copies?.[0] !== opId))
    }
    const inverse: DomStep[] = []
    try {
      runDomSteps([[e, forward]], inverse)
    } catch (error: unknown) {
      console.warn(`Mend: block operation could not be applied: ${String(error)}`)
      rollbackDom(inverse)
      removedElements = oldRemoved
      return false
    }
    const affected = forward ? addedBy(e) : removedBy(e)
    if (switchView(nextOps, next.view, affected)) return true
    rollbackDom(inverse)
    removedElements = oldRemoved
    return false
  }

  /** The current history entry of each applied block operation (entries made again by unblock entries win). */
  const blockEntries = (): Map<BlockOp, BlockEntry<Text, Element>> => {
    const out = new Map<BlockOp, BlockEntry<Text, Element>>()
    for (const e of history.undo) {
      if (e.kind === 'block') out.set(e.op, e)
      else if (e.kind === 'unblock') e.after.forEach((a) => out.set(a.op, a))
    }
    return out
  }

  const sameOps = (a: readonly BlockOp[], b: readonly BlockOp[]): boolean =>
    a.length === b.length && a.every((op, i) => op === b[i])

  /**
   * Applies an unblock entry forwards (takes the operation back) or backwards (does it again). Changes nothing and
   * returns false when the operations are not as the entry expects, core refuses them or the DOM does not match.
   */
  const applyUnblock = (u: UnblockEntry<Text, Element>, forward: boolean): boolean => {
    const later = (forward ? u.before : u.after).map((e) => e.op)
    const expected = forward ? [u.entry.op, ...later] : later
    if (!sameOps(ops.slice(u.index), expected)) return false
    const nextOps = forward
      ? [...ops.slice(0, u.index), ...later]
      : [...ops.slice(0, u.index), u.entry.op, ...u.before.map((e) => e.op)]
    const next = blockView(base, nextOps)
    if (!next.ok) {
      console.warn(`Mend: block operation refused: ${next.message}`)
      return false
    }
    const steps: DomStep[] = forward
      ? [
          ...[...u.before].reverse().map((e): DomStep => [e, false]),
          [u.entry, false],
          ...u.after.map((e): DomStep => [e, true]),
        ]
      : [
          ...[...u.after].reverse().map((e): DomStep => [e, false]),
          [u.entry, true],
          ...u.before.map((e): DomStep => [e, true]),
        ]
    const oldRemoved = removedElements
    const keys = new Set(u.removals.map(([key]) => key))
    removedElements = forward
      ? new Map([...removedElements].filter(([key]) => !keys.has(key)))
      : new Map([
          ...removedElements,
          ...u.removals.map(([key, ref, element]): Removal => [key, { ref, element }]),
        ])
    const inverse: DomStep[] = []
    try {
      runDomSteps(steps, inverse)
    } catch (error: unknown) {
      console.warn(`Mend: a block operation could not be taken back: ${String(error)}`)
      rollbackDom(inverse)
      removedElements = oldRemoved
      return false
    }
    const affected = [...entryElements(u.entry), ...u.after.flatMap(entryElements)]
    if (switchView(nextOps, next.view, affected)) return true
    rollbackDom(inverse)
    removedElements = oldRemoved
    return false
  }

  /**
   * Takes back block operation `index` on its own (E-06, P3-3): the later operations are undone, it is undone, and
   * the later operations are made again against the DOM without it. Changes nothing and returns false when core
   * refuses the remaining operations (a later one depends on it) or the DOM does not match them.
   */
  const revertBlock = (index: number): boolean => {
    const op = ops[index]
    const entries = blockEntries()
    const entry = op ? entries.get(op) : undefined
    const before = ops.slice(index + 1).map((o) => entries.get(o))
    if (!op || !entry || !before.every((e) => e !== undefined)) {
      console.warn('Mend: a block operation cannot be taken back: its history is gone')
      return false
    }
    const later = before.map((e) => e.op)
    const nextOps = [...ops.slice(0, index), ...later]
    const next = blockView(base, nextOps)
    if (!next.ok) {
      console.warn(`Mend: a block operation cannot be taken back: ${next.message}`)
      return false
    }
    const oldRemoved = removedElements
    const removals =
      op.kind === 'duplicate'
        ? [...removedElements]
            .filter(([, r]) => r.ref.copies?.[0] === op.id)
            .map(([key, r]) => [key, r.ref, r.element] as const)
        : []
    const inverse: DomStep[] = []
    try {
      runDomSteps(
        [...[...before].reverse().map((e): DomStep => [e, false]), [entry, false]],
        inverse,
      )
      const keys = new Set(removals.map(([key]) => key))
      removedElements = new Map([...removedElements].filter(([key]) => !keys.has(key)))
      const after: BlockEntry<Text, Element>[] = []
      for (const e of before) {
        // The later operation is made again in the view of the operations before it (without the one taken back).
        const prefix = blockView(base, [...ops.slice(0, index), ...after.map((a) => a.op)])
        if (!prefix.ok) throw new Error(prefix.message)
        const prefixMap = mapNodes(doc, prefix.view.doc, false, newKind, removedIn(prefix.view))
        if (!prefixMap.ok) {
          throw new Error(`${prefixMap.mismatch.reason} at ${prefixMap.mismatch.path}`)
        }
        const records = prefix.view.doc.records
        const made = makeEntry(
          e.op,
          e.element,
          {
            source: prefix.view.doc.source,
            recordOf: (n) => {
              const id = isText(n) ? prefixMap.map.recordOf.get(n) : undefined
              return id === undefined ? undefined : records[id]
            },
          },
          e.time,
          e,
        )
        if (!made)
          throw new Error(`the ${e.action} of a <${e.element.localName}> cannot be made again`)
        runDomSteps([[made, true]], inverse)
        after.push(made)
      }
      const affected = [...entryElements(entry), ...after.flatMap(entryElements)]
      if (!switchView(nextOps, next.view, affected)) throw new Error('the DOM does not match')
      commit({ kind: 'unblock', entry, index, before, after, removals, time: Date.now() })
      return true
    } catch (error: unknown) {
      console.warn(`Mend: a block operation could not be taken back: ${String(error)}`)
      rollbackDom(inverse)
      removedElements = oldRemoved
      return false
    }
  }

  /** Puts the caret at the start of the first editable text of a block after a block operation. */
  const caretInto = (
    el: Element | null | undefined,
    block: ScrollLogicalPosition = 'nearest',
  ): void => {
    const t = el?.isConnected ? firstEditableText(el) : undefined
    if (t) setCaret(t, 0)
    el?.scrollIntoView({ block, inline: 'nearest' })
  }

  interface BlockTarget {
    readonly element: Element
    readonly target: DocElement
    readonly options: BlockOptions
  }

  interface SelectionTarget {
    readonly element: Element
    /** The element of the source (undefined for new <br>s and inline elements). */
    readonly target: DocElement | undefined
    /** Undefined when it is not a block. */
    readonly options: BlockOptions | undefined
  }

  /** Where the chosen element is looked for: an element selected as a whole (an image), or the focus. */
  const selectionStart = (): Element | null => {
    const sel = selection()
    const focus = sel?.focusNode
    if (!sel || !focus) return null
    if (sel.rangeCount > 0) {
      const r = sel.getRangeAt(0)
      const only =
        r.startContainer === r.endContainer && r.endOffset === r.startOffset + 1
          ? r.startContainer.childNodes[r.startOffset]
          : undefined
      if (only?.nodeType === Node.ELEMENT_NODE) return only as Element
    }
    return focus.nodeType === Node.ELEMENT_NODE ? (focus as Element) : focus.parentElement
  }

  /** The elements around the selection, innermost first, up to <body>. */
  const elementsAround = (): SelectionTarget[] => {
    if (readOnly !== null || composing) return []
    const out: SelectionTarget[] = []
    for (let el = selectionStart(); el && el !== doc.documentElement; el = el.parentElement) {
      const d = newInlines.has(el) || newBreaks.has(el) ? undefined : map.elementOf.get(el)
      const options = d?.startTag ? blockOptions(mend, d.startTag.start) : undefined
      out.push({ element: el, target: d, options })
    }
    return out
  }

  /** The chosen element (EditorState.selection.level), if any. */
  const chosenElement = (
    around: readonly SelectionTarget[] = elementsAround(),
  ): SelectionTarget | undefined => {
    const innermost = around[0]?.element
    if (innermost !== selectionInnermost) {
      selectionInnermost = innermost
      selectionLevel = Math.max(
        0,
        around.findIndex((t) => t.options !== undefined),
      )
    }
    return around[Math.min(selectionLevel, around.length - 1)]
  }

  /** The chosen element when block operations can act on it. */
  const chosenBlock = (
    around: readonly SelectionTarget[] = elementsAround(),
  ): BlockTarget | undefined => {
    const chosen = chosenElement(around)
    return chosen?.target && chosen.options
      ? { element: chosen.element, target: chosen.target, options: chosen.options }
      : undefined
  }

  const selectionInfo = (around: readonly SelectionTarget[]): SelectionState => {
    const chosen = chosenElement(around)
    return {
      path: around.map((t) => elementLabel(t.element)),
      level: chosen ? around.indexOf(chosen) : -1,
    }
  }

  const blockInfo = (around: readonly SelectionTarget[] = elementsAround()): BlockState => {
    const chosen = chosenBlock(around)
    const can = (allowed: boolean | undefined): boolean => !blockLocked && (allowed ?? false)
    return {
      canDuplicate: can(chosen?.options.duplicate),
      canDelete: can(chosen?.options.delete),
      canMoveUp: can(chosen?.options.moveUp),
      canMoveDown: can(chosen?.options.moveDown),
    }
  }

  // --- Attributes (Phase 4) ---
  /** Whether the attributes of an element of the DOM (the element `d` of the source) can be edited. */
  const attributesEditable = (el: Element, d: DocElement): boolean => {
    const ancestors: DocElement[] = []
    for (let p = el.parentElement; p; p = p.parentElement) {
      const pd = map.elementOf.get(p)
      if (!pd) return false
      ancestors.unshift(pd)
    }
    return hasEditableAttributes(d, ancestors)
  }

  const attributesInfo = (around: readonly SelectionTarget[]): AttributeState => {
    const chosen = chosenElement(around)
    if (!chosen) return NO_ATTRIBUTES
    const el = chosen.element
    const reason = !chosen.target
      ? 'new-element'
      : !attributesEditable(el, chosen.target)
        ? 'not-editable'
        : null
    return {
      element: elementLabel(el),
      items: Array.from(el.attributes, (a) => ({
        name: a.name,
        value: a.value,
        editable: reason === null && isEditableAttributeName(a.name),
      })),
      canEdit: reason === null,
      reason,
    }
  }

  const markAttr = (el: Element, name: string): void => {
    attrTouched = new Map([...attrTouched, [el, new Set([...(attrTouched.get(el) ?? []), name])]])
  }

  /** Change id of an attribute: "attr:<offset>[:<copies>]:<name>". */
  const attrChangeId = (ref: ElementRef, name: string): string =>
    `attr:${ref.offset}${ref.copies?.length ? `:${ref.copies.join('.')}` : ''}:${name}`

  interface AttrChange {
    readonly id: string
    readonly element: Element
    readonly target: DocElement
    readonly ref: ElementRef
    readonly name: string
    /** In the source (of the view). */
    readonly before: string | null
    /** In the DOM. */
    readonly after: string | null
  }

  /**
   * The attributes whose value in the DOM differs from the source, in elements shown in the DOM (an element out of the
   * DOM, e.g. in a deleted block, keeps its changes for when it comes back but they are not saved).
   */
  const attributeChanges = (): AttrChange[] => {
    const out: AttrChange[] = []
    const still = new Map<Element, ReadonlySet<string>>()
    for (const [el, names] of attrTouched) {
      if (!el.isConnected) {
        still.set(el, names)
        continue
      }
      const d = map.elementOf.get(el)
      const ref = d ? view.refOf(d) : undefined
      if (!d || !ref) continue
      const keep = new Set<string>()
      for (const name of names) {
        const before =
          d.attrs.find((a) => a.name === name && a.namespace === undefined)?.value ?? null
        const after = el.getAttribute(name)
        if (before === after) continue
        keep.add(name)
        out.push({ id: attrChangeId(ref, name), element: el, target: d, ref, name, before, after })
      }
      if (keep.size > 0) still.set(el, keep)
    }
    attrTouched = still
    return out
  }

  const applyAttr = (e: AttrEntry<Element>, forward: boolean): void => {
    const value = forward ? e.after : e.before
    if (value === null) e.element.removeAttribute(e.name)
    else e.element.setAttribute(e.name, value)
    discardOwnRecords()
    markAttr(e.element, e.name)
  }

  /** Makes `el` the chosen element: puts the caret in its first text, or selects it (an image). */
  const selectElement = (el: Element, block: ScrollLogicalPosition = 'nearest'): void => {
    if (!el.isConnected) return
    el.scrollIntoView({ block, inline: 'nearest' })
    if (chosenElement()?.element === el) return
    const t = firstEditableText(el)
    if (t) setCaret(t, 0)
    else {
      const range = doc.createRange()
      range.selectNode(el)
      selection()?.removeAllRanges()
      selection()?.addRange(range)
    }
    const around = elementsAround()
    selectionInnermost = around[0]?.element
    selectionLevel = Math.max(
      0,
      around.findIndex((t) => t.element === el),
    )
  }

  const setAttribute = (rawName: string, value: string | null): boolean => {
    if (readOnly !== null || composing) return false
    flush()
    const chosen = chosenElement()
    if (!chosen?.target || !attributesEditable(chosen.element, chosen.target)) return false
    const name = rawName.trim().toLowerCase()
    if (checkAttributeChange({ name, value }) !== undefined) return false
    const before = chosen.element.getAttribute(name)
    if (before === value) return false
    const entry: AttrEntry<Element> = {
      kind: 'attr',
      element: chosen.element,
      name,
      before,
      after: value,
      time: Date.now(),
    }
    applyAttr(entry, true)
    commit(entry)
    return true
  }

  /** Draws the frame around the chosen element (or hides it; not around <body>). */
  const updateBlockFrame = (): void => {
    const chosen =
      readOnly === null && frame.contentDocument === doc ? chosenElement()?.element : undefined
    const el = chosen === doc.body ? undefined : chosen
    framedBlock = chosen
    if (el?.isConnected) blockFrame.show(el.getBoundingClientRect(), elementLabel(el))
    else blockFrame.hide()
  }

  /** "<li>一つ目の項目</li>": the tag and the start of the text of a block, for the change list. */
  const summarize = (el: Element): string => {
    const text = (el.textContent ?? '').replaceAll(ZWSP, '').replace(/\s+/g, ' ').trim()
    const short = text.length > SUMMARY_LENGTH ? `${text.slice(0, SUMMARY_LENGTH)}…` : text
    return `<${el.localName}>${short}</${el.localName}>`
  }

  const blockAction = (action: BlockAction): boolean => {
    if (readOnly !== null || composing || blockLocked) return false
    flush()
    const chosen = chosenBlock()
    if (!chosen) return false
    const { element, target, options } = chosen
    const ref = view.refOf(target)
    if (!ref) return false
    const allowed =
      action === 'duplicate'
        ? options.duplicate
        : action === 'delete'
          ? options.delete
          : action === 'moveUp'
            ? options.moveUp
            : options.moveDown
    if (!allowed) return false
    const op: BlockOp =
      action === 'duplicate'
        ? { kind: 'duplicate', id: nextOpId, target: ref }
        : action === 'delete'
          ? { kind: 'delete', target: ref }
          : { kind: 'move', target: ref, direction: action === 'moveUp' ? 'up' : 'down' }
    const entry = makeEntry(op, element, currentContext(), Date.now())
    if (!entry) return false
    const sel = selection()
    const kept =
      sel && sel.anchorNode && sel.focusNode
        ? ([sel.anchorNode, sel.anchorOffset, sel.focusNode, sel.focusOffset] as const)
        : undefined
    const nextBlock = element.nextElementSibling ?? element.previousElementSibling
    const label = mend.records[firstRecord(target.children)]?.label ?? elementLabel(element)
    if (!applyBlock(entry, true)) return false
    if (op.kind === 'duplicate') nextOpId += 1
    blockInfos.set(op, { seq: nextBlockSeq, action, summary: summarize(element), label })
    nextBlockSeq += 1
    if (entry.action === 'duplicate') caretInto(entry.copy)
    else if (entry.action === 'delete') caretInto(nextBlock)
    else {
      if (kept && kept[0].isConnected && kept[2].isConnected) sel?.setBaseAndExtent(...kept)
      element.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
    selectionInnermost = undefined
    commit(entry)
    return true
  }

  // --- Table operations (Phase 4) ---
  interface TableTarget {
    readonly cell: Element
    readonly row: Element
    readonly table: Element
    readonly cellOptions: ReturnType<typeof tableOptions>
    readonly rowOptions: ReturnType<typeof tableOptions>
  }

  /** The innermost cell around the selection and its row, when its table can be edited. */
  const tableTarget = (): TableTarget | undefined => {
    if (readOnly !== null || composing) return undefined
    let cell: Element | null = selectionStart()
    while (cell && cell.localName !== 'td' && cell.localName !== 'th') cell = cell.parentElement
    const row = cell?.parentElement
    const table = row?.closest('table')
    if (!cell || !row || !table) return undefined
    const start = (el: Element): number | undefined => map.elementOf.get(el)?.startTag?.start
    const cellAt = start(cell)
    const rowAt = start(row)
    if (cellAt === undefined || rowAt === undefined) return undefined
    const cellOptions = tableOptions(mend, cellAt)
    const rowOptions = tableOptions(mend, rowAt)
    return cellOptions && rowOptions ? { cell, row, table, cellOptions, rowOptions } : undefined
  }

  const tableInfo = (): TableState => {
    const t = tableTarget()
    if (!t || t.cellOptions?.kind !== 'cell' || t.rowOptions?.kind !== 'row') return NO_TABLE
    const c = t.cellOptions
    const r = t.rowOptions
    const can = (allowed: boolean): boolean => !blockLocked && allowed
    return {
      can: {
        insertRow: can(r.insert),
        deleteRow: can(r.delete),
        moveRowUp: can(r.moveUp),
        moveRowDown: can(r.moveDown),
        insertColumn: can(c.insert),
        deleteColumn: can(c.delete),
        moveColumnLeft: can(c.moveLeft),
        moveColumnRight: can(c.moveRight),
      },
      row: rowsOfTable(t.table).indexOf(t.row),
      column: cellsOfRow(t.row).indexOf(t.cell),
    }
  }

  const tableAction = (action: TableAction): boolean => {
    if (readOnly !== null || composing || blockLocked) return false
    flush()
    const t = tableTarget()
    if (!t || !tableInfo().can[action]) return false
    const onRow = action.endsWith('Row') || action.startsWith('moveRow')
    const element = onRow ? t.row : t.cell
    const target = map.elementOf.get(element)
    const ref = target ? view.refOf(target) : undefined
    if (!target || !ref) return false
    const op: BlockOp =
      action === 'insertRow'
        ? { kind: 'insertRow', id: nextOpId, target: ref }
        : action === 'deleteRow'
          ? { kind: 'delete', target: ref }
          : action === 'moveRowUp' || action === 'moveRowDown'
            ? { kind: 'move', target: ref, direction: action === 'moveRowUp' ? 'up' : 'down' }
            : action === 'insertColumn'
              ? { kind: 'insertColumn', id: nextOpId, target: ref }
              : action === 'deleteColumn'
                ? { kind: 'deleteColumn', target: ref }
                : {
                    kind: 'moveColumn',
                    target: ref,
                    direction: action === 'moveColumnLeft' ? 'left' : 'right',
                  }
    const entry = makeEntry(op, element, currentContext(), Date.now())
    if (!entry) return false
    const sel = selection()
    const kept =
      sel && sel.anchorNode && sel.focusNode
        ? ([sel.anchorNode, sel.anchorOffset, sel.focusNode, sel.focusOffset] as const)
        : undefined
    const neighbour = element.nextElementSibling ?? element.previousElementSibling
    // A column is summed up by its first cell (the heading, usually).
    const column = onRow ? undefined : columnCells(t.cell)
    const shown = column?.[0] ?? element
    const label = mend.records[firstRecord(target.children)]?.label ?? elementLabel(element)
    const summary = summarize(shown)
    if (!applyBlock(entry, true)) return false
    if (op.kind === 'insertRow' || op.kind === 'insertColumn') nextOpId += 1
    blockInfos.set(op, { seq: nextBlockSeq, action, summary, label })
    nextBlockSeq += 1
    if (entry.action === 'insertRow') caretInto(entry.copy)
    else if (entry.action === 'insertColumn') {
      caretInto(entry.cells.find((c) => c.after === element)?.cell)
    } else if (entry.action === 'delete' || entry.action === 'deleteColumn') caretInto(neighbour)
    else {
      if (kept && kept[0].isConnected && kept[2].isConnected) sel?.setBaseAndExtent(...kept)
      element.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
    selectionInnermost = undefined
    commit(entry)
    return true
  }

  const applyText = (e: TextEntry<Text>, forward: boolean): void => {
    const [from, to] = forward ? [e.before, e.after] : [e.after, e.before]
    writeText(e.node, to)
    discardOwnRecords()
    markTouched(e.node)
    setCaret(e.node, changedRange(from, to).endAfter)
  }

  /** Applies an entry forwards (redo) or backwards (undo). */
  const applyEntry = (e: Entry, forward: boolean): void => {
    if (e.kind === 'group') {
      const parts = forward ? e.entries : [...e.entries].reverse()
      parts.forEach((part) => applyEntry(part, forward))
      return
    }
    if (isTextEntry(e)) applyText(e, forward)
    else if (e.kind === 'attr') {
      applyAttr(e, forward)
      selectElement(e.element)
    } else if (e.kind === 'wrap') applyWrap(e, forward === e.inserted)
    else if (e.kind === 'unwrap') applyUnwrap(e, forward === e.removed)
    else if (e.kind === 'block') {
      if (!applyBlock(e, forward)) {
        setReadOnly({
          code: 'guard-failed',
          detail: `the ${forward ? 'redo' : 'undo'} of a block operation (${e.action}) failed`,
        })
        return
      }
      caretInto(
        forward && (e.action === 'duplicate' || e.action === 'insertRow')
          ? e.copy
          : forward && e.action === 'insertColumn'
            ? e.cells.find((c) => c.after === e.element)?.cell
            : e.element,
      )
    } else if (e.kind === 'unblock') {
      if (!applyUnblock(e, forward)) {
        setReadOnly({
          code: 'guard-failed',
          detail: `the ${forward ? 'redo' : 'undo'} of taking back a block operation (${e.entry.action}) failed`,
        })
        return
      }
      const shown = e.entry.action === 'duplicate' && !forward ? e.entry.copy : e.entry.element
      caretInto(
        shown.isConnected ? shown : e.entry.action === 'duplicate' ? e.entry.element : undefined,
      )
    } else applyBreak(e, forward === e.inserted)
    const focus = selection()?.focusNode
    const el = focus?.nodeType === Node.ELEMENT_NODE ? (focus as Element) : focus?.parentElement
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }

  /** Records an entry (already applied by the caller) and updates the state. */
  const commit = (e: Entry): void => {
    history = recordEntry(history, e)
    emit()
  }

  /** Block entries change the block operations, which must not change while a save is being written. */
  const lockedEntry = (e: Entry | undefined): boolean =>
    blockLocked && (e?.kind === 'block' || e?.kind === 'unblock')

  const undo = (): void => {
    if (composing || lockedEntry(history.undo[history.undo.length - 1])) return
    flush()
    const step = undoStep(history)
    if (!step) return
    history = step.history
    applyEntry(step.entry, false)
    emit()
  }

  const redo = (): void => {
    if (composing || lockedEntry(history.redo[history.redo.length - 1])) return
    flush()
    const step = redoStep(history)
    if (!step) return
    history = step.history
    applyEntry(step.entry, true)
    emit()
  }

  // --- New <br> line breaks (Shift+Enter outside preformatted text) ---
  /** Splits the selected text node at the caret with a new <br> (the selection is deleted first). */
  const insertBreak = (): void => {
    flush()
    const sel = selection()
    if (!sel || sel.rangeCount === 0) return
    const range = sel.getRangeAt(0)
    const node = range.startContainer
    if (node !== range.endContainer || !isEditableText(node)) return
    const offset = placeholders.has(node) ? 0 : range.startOffset
    if (!range.collapsed) change(node, splice(node, offset, range.endOffset, ''), 'typing', offset)
    const text = textValue(node)
    const entry: BreakEntry<Text, Element> = {
      kind: 'break',
      inserted: true,
      left: node,
      br: doc.createElement('br'),
      right: doc.createTextNode(''),
      leftText: text.slice(0, offset),
      rightText: text.slice(offset),
      time: Date.now(),
    }
    applyBreak(entry, true)
    commit(entry)
  }

  /** The caret as a text position, also when Chrome reports it as a position between nodes. */
  const caretInText = (backward: boolean): { node: Text; offset: number } | undefined => {
    const sel = selection()
    if (!sel || !sel.isCollapsed || !sel.focusNode) return undefined
    const { focusNode, focusOffset } = sel
    if (isText(focusNode)) {
      return { node: focusNode, offset: placeholders.has(focusNode) ? 0 : focusOffset }
    }
    const after = focusNode.childNodes[focusOffset]
    const before = focusNode.childNodes[focusOffset - 1]
    if (backward && isText(after)) return { node: after, offset: 0 }
    if (!backward && isText(before)) return { node: before, offset: textValue(before).length }
    return undefined
  }

  /** Backspace at the start of a line / Delete at its end removes the new <br> between the lines. */
  const joinLines = (backward: boolean): boolean => {
    const caret = caretInText(backward)
    if (!caret || !isEditableText(caret.node)) return false
    const id = map.recordOf.get(caret.node)
    const lines = id === undefined ? undefined : map.linesOf.get(id)
    if (!lines) return false
    const i = lines.indexOf(caret.node)
    const pair: readonly [Text | undefined, Text | undefined] | undefined =
      backward && caret.offset === 0 && i > 0
        ? [lines[i - 1], caret.node]
        : !backward && caret.offset === textValue(caret.node).length && i < lines.length - 1
          ? [caret.node, lines[i + 1]]
          : undefined
    const [left, right] = pair ?? []
    const br = right?.previousSibling
    if (!left || !right || !br || !isNewBreak(br)) return false
    flush()
    const entry: BreakEntry<Text, Element> = {
      kind: 'break',
      inserted: false,
      left,
      br: br as Element,
      right,
      leftText: textValue(left),
      rightText: textValue(right),
      time: Date.now(),
    }
    applyBreak(entry, false)
    commit(entry)
    return true
  }

  // --- Inline formatting (Phase 2) ---
  /** Removes a new inline element that holds one text node (its text joins the texts around it). */
  const unwrap = (element: Element): boolean => {
    const left = element.previousSibling
    const right = element.nextSibling
    const inner = element.firstChild
    if (!isText(left) || !isText(right) || !isText(inner) || element.childNodes.length !== 1) {
      return false
    }
    const entry: WrapEntry<Text, Element> = {
      kind: 'wrap',
      inserted: false,
      left,
      element,
      inner,
      right,
      leftText: textValue(left),
      innerText: textValue(inner),
      rightText: textValue(right),
      time: Date.now(),
    }
    applyWrap(entry, false)
    commit(entry)
    return true
  }

  /** Removes the tags of an element of the source (P2-3); its children take its place. */
  const removeSourceElement = (element: Element): boolean => {
    const d = map.elementOf.get(element)
    const target = d ? view.refOf(d) : undefined
    if (!d || !target || !isRemovableElement(d) || element.childNodes.length === 0) return false
    if (!childNodesOf(target)) return false
    const entry: UnwrapEntry<Element> = {
      kind: 'unwrap',
      removed: true,
      element,
      target,
      time: Date.now(),
    }
    applyUnwrap(entry, true)
    commit(entry)
    return true
  }

  const toggleFormat = (tag: InlineTag, href?: string): boolean => {
    if (readOnly !== null || composing) return false
    flush()
    const sel = selection()
    const focus = sel?.focusNode
    if (!sel || !isEditableText(focus)) return false
    const around = focus.parentElement?.closest(tag)
    if (around) {
      // A new <a> inside an <a> is never made.
      return newInlines.has(around) ? unwrap(around) : removeSourceElement(around)
    }
    const node = selectedText()
    if (!node || node !== focus || sel.isCollapsed || placeholders.has(node)) return false
    if (tag === 'a' && (href === undefined || href === '')) return false
    const range = sel.getRangeAt(0)
    const value = textValue(node)
    const element = doc.createElement(tag)
    if (tag === 'a' && href !== undefined) element.setAttribute('href', href)
    const entry: WrapEntry<Text, Element> = {
      kind: 'wrap',
      inserted: true,
      left: node,
      element,
      inner: doc.createTextNode(''),
      right: doc.createTextNode(''),
      leftText: value.slice(0, range.startOffset),
      innerText: value.slice(range.startOffset, range.endOffset),
      rightText: value.slice(range.endOffset),
      time: Date.now(),
    }
    applyWrap(entry, true)
    commit(entry)
    return true
  }

  // --- Pre-input guard (requirements 5.4, step 1) ---
  const onBeforeInput = (e: InputEvent): void => {
    const type = e.inputType
    if (type === 'historyUndo' || type === 'historyRedo') {
      e.preventDefault()
      if (type === 'historyUndo') undo()
      else redo()
      return
    }
    if (type === 'insertParagraph' || type === 'insertLineBreak') {
      // A line break is plain text where line breaks are rendered; elsewhere it would split the element.
      e.preventDefault()
      const node = readOnly === null ? selectedText() : undefined
      if (!node) return
      if (keepsLineBreaks(node)) insertPlainText('\n', 'typing')
      // Elsewhere only Shift+Enter, as a new <br>; Enter (a new paragraph) stays blocked (E-02).
      else if (type === 'insertLineBreak') insertBreak()
      return
    }
    if (readOnly !== null || BLOCKED_INPUT_TYPES.has(type) || type.startsWith('format')) {
      e.preventDefault()
      return
    }
    if (type === 'insertFromPaste' || type === 'insertFromPasteAsQuotation') {
      e.preventDefault()
      const text = e.dataTransfer?.getData('text/plain') ?? ''
      const node = selectedText()
      insertPlainText(
        node && keepsLineBreaks(node) ? text.replace(/\r\n?/g, '\n') : flattenLineBreaks(text),
        'paste',
      )
      return
    }
    const ranges = e.getTargetRanges()
    const range = ranges.length === 1 ? ranges[0] : undefined
    const inOneEditableNode =
      range !== undefined &&
      range.startContainer === range.endContainer &&
      isEditableText(range.startContainer)

    if (type.startsWith('delete')) {
      if (JOINING_DELETES.has(type) && joinLines(type.endsWith('Backward'))) {
        e.preventDefault()
        return
      }
      if (!range || !inOneEditableNode) {
        e.preventDefault()
        return
      }
      const node = range.startContainer as Text
      // An empty line: nothing to delete (only the placeholder is there).
      if (placeholders.has(node)) {
        e.preventDefault()
        return
      }
      // Chrome would remove an emptied text node and insert <br>; empty it ourselves instead (AC-06).
      if (range.startOffset === 0 && range.endOffset >= node.data.length && node.data !== '') {
        e.preventDefault()
        change(node, '', 'typing', 0)
      }
      return
    }

    // insertText, insertReplacementText, insertCompositionText, ...
    if (range && !range.collapsed) {
      if (!inOneEditableNode) {
        // Composition cannot be cancelled; the mutation guard reverts it afterwards.
        if (e.cancelable) e.preventDefault()
        return
      }
      if (e.cancelable && e.data !== null) {
        // Replacing a selection: do it ourselves so Chrome never removes the node.
        e.preventDefault()
        const node = range.startContainer as Text
        const start = placeholders.has(node) ? 0 : range.startOffset
        const value = splice(node, range.startOffset, range.endOffset, e.data)
        change(node, value, 'typing', start + e.data.length)
      }
    }
  }

  const insertPlainText = (text: string, kind: EntryKind): void => {
    const sel = selection()
    if (!sel || sel.rangeCount === 0) return
    const range = sel.getRangeAt(0)
    const node = range.startContainer
    if (node !== range.endContainer || !isEditableText(node)) return
    const value = splice(node, range.startOffset, range.endOffset, text)
    const start = placeholders.has(node) ? 0 : range.startOffset
    change(node, value, kind, start + text.length)
  }

  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.isComposing) return
    // Phase 3: Alt+Up / Alt+Down move the chosen block, Alt+Shift+Down duplicates it.
    if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      const down = e.key === 'ArrowDown'
      if (e.shiftKey && !down) return
      e.preventDefault()
      blockAction(e.shiftKey ? 'duplicate' : down ? 'moveDown' : 'moveUp')
      return
    }
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return
    const key = e.key.toLowerCase()
    if (key === 'k' && e.shiftKey) {
      // Ctrl+Shift+K deletes the chosen block (Ctrl+K is the link).
      e.preventDefault()
      blockAction('delete')
      return
    }
    if (key === 'z' || key === 'y') {
      e.preventDefault()
      if (key === 'z' && !e.shiftKey) undo()
      else redo()
    } else if (key === 's') {
      e.preventDefault()
      onShortcut?.(e.shiftKey ? 'saveAs' : 'save')
    } else if (key === 'f') {
      e.preventDefault()
      onShortcut?.('find')
    } else if (key === 'b' || key === 'i' || key === 'e') {
      e.preventDefault()
      toggleFormat(key === 'b' ? 'strong' : key === 'i' ? 'em' : 'code')
    } else if (key === 'k') {
      // Inside a link: remove it. On a selection: the host page asks for the URL, then calls toggleFormat('a', url).
      e.preventDefault()
      const formatting = formattingInfo()
      const link = formatting.active.a
      if (link === 'new' || link === 'source') toggleFormat('a')
      else if (formatting.canWrap && link === undefined) onShortcut?.('link')
    } else if (key === 'u') {
      // No underline.
      e.preventDefault()
    }
  }

  const onCompositionStart = (): void => {
    flush()
    composing = true
  }
  const onCompositionEnd = (): void => {
    composing = false
    const records = [...compositionBuffer, ...observer.takeRecords()]
    compositionBuffer = []
    processRecords(records, 'ime')
  }

  const onSelectionChange = (): void => {
    const sel = selection()
    const focus = sel?.focusNode
    const editable = isEditableText(focus) ? focus : undefined
    if (sel && editable) lastCaret = { node: editable, offset: sel.focusOffset }
    if (
      editable !== caretNode ||
      !sameFormatting(formattingInfo(), state.formatting) ||
      !sameSelection(selectionInfo(elementsAround()), state.selection) ||
      !sameBlock(blockInfo(), state.block) ||
      !sameTable(tableInfo(), state.table) ||
      chosenElement()?.element !== framedBlock
    ) {
      caretNode = editable
      emit(false)
    }
  }

  const preventDefault = (e: Event): void => e.preventDefault()

  // --- Hover frame (V-03) ---
  const hoverTarget = (x: number, y: number): Element | undefined => {
    const hit = doc.elementFromPoint(x, y)
    if (hit?.localName === 'img') return hit
    const pos = doc.caretPositionFromPoint(x, y)
    const node = pos?.offsetNode
    if (!isEditableText(node) || node.data === '') return undefined
    const range = doc.createRange()
    range.selectNodeContents(node)
    const inside = Array.from(range.getClientRects()).some(
      (r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom,
    )
    return inside ? (node.parentElement ?? undefined) : undefined
  }
  const elementLabel = (el: Element): string => {
    const cls = el.classList[0]
    return cls ? `${el.localName}.${cls}` : el.localName
  }
  /** An image is chosen by clicking it (Phase 4): it is selected as a whole, and not dragged. */
  const onMouseDown = (e: MouseEvent): void => {
    const target = e.target
    if (readOnly !== null || composing || !(target instanceof win.Element)) return
    if (target.localName !== 'img' || e.button !== 0) return
    e.preventDefault()
    win.focus()
    selectElement(target)
    emit(false)
  }

  // The host shows and hides the table bar by EditorState.table, which resizes the view. While the mouse button is
  // down that would move the page under the pointer and turn a click into a selection, so the table waits for mouseup.
  let heldTable: TableState | null = null
  const onPressStart = (e: MouseEvent): void => {
    if (e.button === 0) heldTable = state.table
  }
  const onPressEnd = (): void => {
    if (heldTable === null) return
    heldTable = null
    emit(false)
  }

  const onMouseMove = (e: MouseEvent): void => {
    if ((e.buttons & 1) === 0) onPressEnd()
    const el = hoverTarget(e.clientX, e.clientY)
    if (el) overlay.show(el.getBoundingClientRect(), elementLabel(el), HOVER_LABEL_DELAY_MS)
    else overlay.hide()
  }

  // --- Highlights (V-04): Highlight API + adoptedStyleSheets (attachDocument), no DOM nodes added ---
  /** Change id of a removed element: "remove:<offset>", or "remove:<offset>:<copies>" for one in a copy. */
  const removeChangeId = (ref: ElementRef): string =>
    `remove:${ref.offset}${ref.copies?.length ? `:${ref.copies.join('.')}` : ''}`
  /** The removed element of a change id, when it is in the view. */
  const removedTarget = (id: string): ElementRef | undefined => {
    if (!id.startsWith('remove:')) return undefined
    const found = [...removedElements.values()].find((r) => removeChangeId(r.ref) === id)
    return found && view.elementOf(found.ref) ? found.ref : undefined
  }

  /** The block operation of a change id ("block:<seq>") and its index in ops. */
  const blockOpOf = (id: string): { readonly op: BlockOp; readonly index: number } | undefined => {
    if (!id.startsWith('block:')) return undefined
    const seq = Number(id.slice('block:'.length))
    const index = ops.findIndex((op) => blockInfos.get(op)?.seq === seq)
    const op = ops[index]
    return op ? { op, index } : undefined
  }

  /** The DOM element a block operation shows: the copy, or the moved block (undefined for a deletion). */
  const blockElementOf = (op: BlockOp): Element | undefined => {
    if (op.kind === 'delete' || op.kind === 'deleteColumn') return undefined
    const ref: ElementRef =
      op.kind === 'duplicate' || op.kind === 'insertRow' || op.kind === 'insertColumn'
        ? { offset: op.target.offset, copies: [op.id, ...(op.target.copies ?? [])] }
        : op.target
    const d = view.elementOf(ref)
    return d ? map.domOf.get(d) : undefined
  }

  /** Where the source of the view has a DOM node, or the first one after it in its parent (for sorting changes). */
  const positionAt = (parent: Node, index: number): number | undefined => {
    for (
      let n: ChildNode | null | undefined = parent.childNodes[Math.max(index, 0)];
      n;
      n = n.nextSibling
    ) {
      if (n.nodeType === Node.ELEMENT_NODE) {
        const start = map.elementOf.get(n as Element)?.startTag?.start
        if (start !== undefined) return start
      } else if (isText(n)) {
        const id = map.recordOf.get(n)
        const rec = id === undefined ? undefined : mend.records[id]
        if (rec) return rec.start
      }
    }
    return parent.nodeType === Node.ELEMENT_NODE
      ? map.elementOf.get(parent as Element)?.endTag?.start
      : undefined
  }

  /** Where a deleted block was: the parent and the index of the node that follows it now. */
  const deletedPlace = (
    op: BlockOp,
  ): { readonly parent: Element; readonly index: number } | undefined => {
    const e = blockEntries().get(op)
    const r =
      e?.action === 'delete'
        ? e
        : e?.action === 'deleteColumn'
          ? e.cells.find((c) => c.element === e.element)
          : undefined
    if (!r) return undefined
    return { parent: r.parent, index: r.index - (r.prev && r.prevAfter === '' ? 1 : 0) }
  }

  const updateHighlights = (changes: readonly ChangeEntry[]): void => {
    // While the document is being loaded again, the old one is no longer displayed.
    if (frame.contentDocument !== doc) return
    const ranges = changes.flatMap((c) => {
      // Attribute changes have no text to mark (the change list shows them).
      if (c.kind === 'attr') return []
      if (c.kind === 'block') {
        const found = blockOpOf(c.id)
        const el = found ? blockElementOf(found.op) : undefined
        if (!el || el.ownerDocument !== doc) return []
        const range = doc.createRange()
        range.selectNodeContents(el)
        return [range]
      }
      if (c.kind === 'remove') {
        const target = removedTarget(c.id)
        const nodes = target ? childNodesOf(target) : undefined
        const first = nodes?.[0]
        const last = nodes?.[nodes.length - 1]
        if (!first || !last || first.ownerDocument !== doc) return []
        const range = doc.createRange()
        range.setStartBefore(first)
        range.setEndAfter(last)
        return [range]
      }
      const lines = map.linesOf.get(c.recordId)
      if (lines) {
        // Split by new <br>s: every line is part of the change.
        return lines.flatMap((line) => {
          if (textValue(line) === '' || line.ownerDocument !== doc) return []
          const range = doc.createRange()
          range.selectNodeContents(line)
          return [range]
        })
      }
      const node = map.nodeOf[c.recordId]
      if (!node || textValue(node) === '' || node.ownerDocument !== doc) return []
      const r = changedRange(c.before, c.after)
      const range = doc.createRange()
      if (r.endAfter > r.start) {
        range.setStart(node, r.start)
        range.setEnd(node, r.endAfter)
      } else {
        range.selectNodeContents(node)
      }
      return [range]
    })
    win.CSS.highlights.set(HIGHLIGHT_CHANGED, new win.Highlight(...ranges))
    const current = searchRanges[searchCurrent]
    win.CSS.highlights.set(
      HIGHLIGHT_SEARCH,
      new win.Highlight(...searchRanges.filter((r) => r !== current)),
    )
    win.CSS.highlights.set(
      HIGHLIGHT_SEARCH_CURRENT,
      new win.Highlight(...(current ? [current] : [])),
    )
  }

  // --- Search (E-05) ---
  const searchableTexts = (): Text[] => {
    const root = doc.body ?? doc.documentElement
    if (!root) return []
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode: (n) =>
        n.nodeType === Node.ELEMENT_NODE
          ? UNSEARCHED.has((n as Element).localName)
            ? NodeFilter.FILTER_REJECT
            : NodeFilter.FILTER_SKIP
          : NodeFilter.FILTER_ACCEPT,
    })
    const texts: Text[] = []
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (isText(n)) texts.push(n)
    }
    return texts
  }

  const runSearch = (): void => {
    if (searchQuery === '') {
      searchRanges = []
      searchCurrent = -1
      return
    }
    const texts = searchableTexts()
    searchRanges = findMatches(texts.map(textValue), searchQuery).flatMap((m) => {
      const start = texts[m.startNode]
      const end = texts[m.endNode]
      if (!start || !end) return []
      const range = doc.createRange()
      range.setStart(start, m.startOffset)
      range.setEnd(end, m.endOffset)
      return [range]
    })
    searchCurrent =
      searchRanges.length === 0 ? -1 : Math.min(Math.max(searchCurrent, 0), searchRanges.length - 1)
  }

  const scrollToRange = (range: Range): void => {
    const el =
      range.startContainer.nodeType === Node.ELEMENT_NODE
        ? (range.startContainer as Element)
        : range.startContainer.parentElement
    el?.scrollIntoView({ block: 'center', inline: 'nearest' })
  }

  const moveSearch = (delta: number): void => {
    if (searchRanges.length === 0) return
    searchCurrent = (searchCurrent + delta + searchRanges.length) % searchRanges.length
    const range = searchRanges[searchCurrent]
    if (range) scrollToRange(range)
    emit(false)
  }

  // --- State ---
  const computeChanges = (): ChangeEntry[] => {
    const changes: ChangeEntry[] = []
    const stillTouched = new Set<number>()
    for (const id of [...touched].sort((a, b) => a - b)) {
      const content = contentOf(id)
      const rec = mend.records[id]
      if (content.length === 0 || !rec || !isChanged(content, rec)) continue
      stillTouched.add(id)
      changes.push({
        id: `text:${id}`,
        kind: 'text',
        recordId: id,
        label: rec.label,
        before: rec.value,
        after: describeContent(content),
      })
    }
    touched = stillTouched
    const positions = new Map<string, number>()
    const removals = [...removedElements.values()].flatMap(({ ref }): ChangeEntry[] => {
      const target = view.elementOf(ref)
      if (!target) return []
      const recordId = firstRecord(target.children)
      const text = docText(target.children)
      const id = removeChangeId(ref)
      positions.set(id, target.startTag?.start ?? 0)
      return [
        {
          id,
          kind: 'remove',
          recordId,
          label: mend.records[recordId]?.label ?? '',
          before: `<${target.tagName}>${text}</${target.tagName}>`,
          after: text,
        },
      ]
    })
    const blocks = ops.flatMap((op): ChangeEntry[] => {
      const info = blockInfos.get(op)
      if (!info) return []
      const id = `block:${info.seq}`
      const el = blockElementOf(op)
      const d = el ? map.elementOf.get(el) : undefined
      const place =
        op.kind === 'delete' || op.kind === 'deleteColumn' ? deletedPlace(op) : undefined
      positions.set(
        id,
        d?.startTag?.start ??
          (place ? positionAt(place.parent, place.index) : undefined) ??
          // A copy deleted later: where the block it was made from is.
          (op.kind === 'duplicate' ? view.elementOf(op.target)?.startTag?.start : undefined) ??
          Number.MAX_SAFE_INTEGER,
      )
      const recordId = d ? firstRecord(d.children) : -1
      const summary = el ? summarize(el) : info.summary
      return [
        {
          id,
          kind: 'block',
          action: info.action,
          recordId,
          label: mend.records[recordId]?.label ?? info.label,
          before:
            info.action === 'duplicate' || info.action.startsWith('insert') ? '' : info.summary,
          after: info.action.startsWith('delete') ? '' : summary,
        },
      ]
    })
    const attrs = attributeChanges().map((c): ChangeEntry => {
      positions.set(c.id, c.target.startTag?.start ?? 0)
      const recordId = firstRecord(c.target.children)
      return {
        id: c.id,
        kind: 'attr',
        attribute: { name: c.name, before: c.before, after: c.after },
        recordId,
        label: mend.records[recordId]?.label ?? elementLabel(c.element),
        before: c.before ?? '',
        after: c.after ?? '',
      }
    })
    // Document order: by position in what the view shows (stable: a copy after the change it was made from).
    const position = (c: ChangeEntry): number =>
      positions.get(c.id) ?? mend.records[c.recordId]?.start ?? 0
    return [...changes, ...removals, ...blocks, ...attrs].sort((a, b) => position(a) - position(b))
  }

  const formattingInfo = (): FormattingState => {
    const sel = selection()
    const focus = sel?.focusNode
    if (!sel || readOnly !== null || !isEditableText(focus)) return NO_FORMATTING
    const active: Partial<Record<InlineTag, 'new' | 'source' | 'fixed'>> = {}
    for (let el = focus.parentElement; el; el = el.parentElement) {
      const tag = el.localName
      if (isInlineTag(tag) && active[tag] === undefined) {
        const target = map.elementOf.get(el)
        active[tag] = newInlines.has(el)
          ? 'new'
          : target && isRemovableElement(target)
            ? 'source'
            : 'fixed'
      }
    }
    const node = selectedText()
    const canWrap = node === focus && !sel.isCollapsed && !placeholders.has(focus) && !composing
    return { canWrap, active }
  }

  const caretInfo = (): EditorState['caret'] => {
    const rec = recordOfNode(caretNode)
    const el = caretNode?.parentElement
    return rec && el ? { element: elementLabel(el), label: rec.label } : null
  }

  /** Recomputes the state and notifies listeners. `research` re-runs the search (text may have moved). */
  function emit(research = true): void {
    if (research) runSearch()
    const changes = computeChanges()
    const around = elementsAround()
    state = {
      readOnly,
      changes,
      canUndo: history.undo.length > 0,
      canRedo: history.redo.length > 0,
      search: { query: searchQuery, count: searchRanges.length, current: searchCurrent },
      caret: caretInfo(),
      formatting: formattingInfo(),
      selection: selectionInfo(around),
      block: blockInfo(around),
      table: heldTable ?? tableInfo(),
      attributes: attributesInfo(around),
    }
    updateHighlights(changes)
    updateBlockFrame()
    listeners.forEach((l) => l(state))
  }

  function setReadOnly(reason: ReadOnlyReason): void {
    readOnly = reason
    doc.designMode = 'off'
    overlay.hide()
    blockFrame.hide()
    console.warn(`Mend: editing disabled (${reason.code}): ${reason.detail}`)
  }

  /** Scrolls the caret back into view when the view got shorter and its bottom edge passed the caret. */
  const keepCaretInView = (before: number, after: number): void => {
    const sel = selection()
    const focus = sel?.focusNode
    if (!sel || !focus || after >= before) return
    const range = doc.createRange()
    range.setStart(focus, sel.focusOffset)
    // A caret in an empty element has no rectangle of its own.
    const element = focus.nodeType === Node.ELEMENT_NODE ? (focus as Element) : focus.parentElement
    const rect = range.getClientRects()[0] ?? element?.getBoundingClientRect()
    if (!rect || rect.bottom > before || rect.bottom <= after) return
    win.scrollBy({ top: rect.bottom - after + CARET_MARGIN_PX, behavior: 'instant' })
  }

  /** Observer, event listeners and the highlight style sheet for the current document. */
  function attachDocument(): void {
    const target = doc
    const targetWin = win
    observer = new targetWin.MutationObserver(onMutations)
    const current = observer
    current.observe(target, OBSERVE_OPTIONS)
    docCleanups.push(() => current.disconnect())
    on('beforeinput', onBeforeInput)
    on('keydown', onKeyDown)
    on('compositionstart', onCompositionStart)
    on('compositionend', onCompositionEnd)
    on('selectionchange', onSelectionChange)
    on('dragstart', preventDefault)
    on('dragover', preventDefault)
    on('drop', preventDefault)
    on('mousedown', onMouseDown)
    heldTable = null
    on('mousedown', onPressStart, false)
    on('mouseup', onPressEnd, false)
    on('mousemove', onMouseMove, false)
    on('keydown', () => overlay.hideLabel(), false)
    on('mouseleave', () => overlay.hide(), false)
    targetWin.addEventListener('scroll', overlay.hide)
    docCleanups.push(() => targetWin.removeEventListener('scroll', overlay.hide))
    // The block frame follows the block (passive: drawn in the parent page, nothing in the iframe changes).
    const follow = (): void => updateBlockFrame()
    let viewHeight = targetWin.innerHeight
    const onResize = (): void => {
      // 0 while another tab of the app hides the view.
      if (targetWin.innerHeight > 0) {
        keepCaretInView(viewHeight, targetWin.innerHeight)
        viewHeight = targetWin.innerHeight
      }
      follow()
    }
    targetWin.addEventListener('scroll', follow, { passive: true })
    targetWin.addEventListener('resize', onResize)
    docCleanups.push(() => {
      targetWin.removeEventListener('scroll', follow)
      targetWin.removeEventListener('resize', onResize)
    })
    const sheet = new targetWin.CSSStyleSheet()
    sheet.replaceSync(HIGHLIGHT_CSS)
    target.adoptedStyleSheets = [...target.adoptedStyleSheets, sheet]
  }

  const detachDocument = (): void => {
    docCleanups.splice(0).forEach((c) => c())
  }

  /** Stops editing after a navigation that could not be undone by loading the document again. */
  const stopAfterNavigation = (detail: string): void => {
    reloading = false
    readOnly = { code: 'navigated', detail }
    console.warn(`Mend: editing disabled (navigated): ${detail}`)
    overlay.hide()
    emit()
  }

  // --- Unexpected navigation (requirements 5.1): load the document again and carry the edits over ---
  // Chrome does not follow <meta http-equiv="refresh"> in a sandbox without allow-scripts, so this is a safety net.
  // Until the new document is ready, the old (navigated-away) document stays the editor's document: its text nodes
  // still hold the edits, so saving and undo keep working in the meantime.
  async function reload(): Promise<void> {
    const now = Date.now()
    recentReloads = [...recentReloads.filter((t) => now - t < RELOAD_WINDOW_MS), now]
    if (recentReloads.length > MAX_RELOADS) {
      stopAfterNavigation(
        `the editing iframe navigated ${recentReloads.length} times within ${RELOAD_WINDOW_MS} ms`,
      )
      return
    }
    console.warn('Mend: the editing iframe navigated; loading the document again')
    reloading = true
    overlay.hide()
    emit(false)
    // A save may finish while loading; then load its source instead.
    let source: string
    do {
      source = mend.source
      const url = htmlBlobUrl(source)
      URL.revokeObjectURL(frameUrl)
      frameUrl = url
      await loadFrame(frame, url)
      if (destroyed) return
    } while (source !== mend.source)
    finishReload()
  }

  function finishReload(): void {
    const nextDoc = frame.contentDocument
    const nextWin = frame.contentWindow as FrameWindow | null
    if (!nextDoc || !nextWin) {
      stopAfterNavigation('the document loaded again is not accessible')
      return
    }
    // Settle pending input on the old document before leaving it.
    if (composing) {
      composing = false
      const records = [...compositionBuffer, ...observer.takeRecords()]
      compositionBuffer = []
      processRecords(records, 'ime')
    } else {
      flush()
    }
    const oldMap = map
    const wasReadOnly = readOnly !== null
    detachDocument()
    doc = nextDoc
    win = nextWin
    reloading = false
    lastCaret = undefined
    caretNode = undefined
    if (wasReadOnly) {
      // Show the document again but keep editing off; the old nodes still hold the values for saving.
      attachDocument()
      emit()
      return
    }

    restoreVirtualTexts(doc, mend)
    const fresh = mapNodes(doc, mend, true)
    if (!fresh.ok) {
      attachDocument()
      stopAfterNavigation(
        `the document loaded again does not match: ${fresh.mismatch.reason} at ${fresh.mismatch.path}`,
      )
      return
    }
    // Carry the unsaved values, new <br>s and new inline elements over (written before the observer is attached, so
    // no records are made).
    const textMap = new Map<Text, Text>()
    const elementMap = new Map<Element, Element>()
    const oldBreaks = newBreaks
    const oldInlines = newInlines
    newBreaks = new Set()
    newInlines = new Set()
    const oldKind = (n: Node): NewNodeKind =>
      oldBreaks.has(n as Element) ? 'br' : oldInlines.has(n as Element) ? 'inline' : undefined
    const carried: [Text, Text][] = []
    const carry = (n: Node): ChildNode => {
      if (isText(n)) {
        const t = doc.createTextNode('')
        textMap.set(n, t)
        carried.push([n, t])
        return t
      }
      const el = n as Element
      const copy = doc.createElement(el.localName)
      Array.from(el.attributes).forEach((a) => copy.setAttribute(a.name, a.value))
      elementMap.set(el, copy)
      if (oldKind(el) === 'br') newBreaks.add(copy)
      else newInlines.add(copy)
      copy.append(...Array.from(el.childNodes, carry))
      return copy
    }
    for (let id = 0; id < mend.records.length; id++) {
      const first = oldMap.nodeOf[id]
      const anchor = fresh.map.nodeOf[id]
      if (touched.has(id) && (!first || !anchor)) {
        attachDocument()
        stopAfterNavigation(`record ${id} has no text node after loading the document again`)
        return
      }
      if (!first || !anchor) continue
      textMap.set(first, anchor)
      if (touched.has(id)) writeText(anchor, textValue(first))
      let last: ChildNode = anchor
      let cur: Node = first
      for (let m = cur.nextSibling; m && oldKind(m); m = cur.nextSibling) {
        const t = m.nextSibling
        if (!isText(t)) break
        const copies = [carry(m), carry(t)]
        last.after(...copies)
        last = copies[1] ?? last
        cur = t
      }
    }
    // After inserting: an empty line after a <br> gets its placeholder from its position.
    carried.forEach(([from, to]) => writeText(to, textValue(from)))
    // Elements of the source: the loaded ones take the place of the old ones; unsaved removals are done again.
    const sourceMap = new Map<Element, Element>()
    oldMap.elementOf.forEach((d, el) => {
      const loaded = fresh.map.domOf.get(d)
      if (loaded) sourceMap.set(el, loaded)
    })
    const oldRemoved = removedElements
    removedElements = new Map()
    for (const [key, { ref, element: el }] of oldRemoved) {
      const d = view.elementOf(ref)
      if (!d) {
        // Deleted by a block operation: kept detached (it comes back with the undo of the deletion).
        removedElements.set(key, { ref, element: el })
        continue
      }
      const loaded = fresh.map.domOf.get(d)
      if (!loaded) {
        attachDocument()
        stopAfterNavigation(
          `a removed <${d.tagName}> was not found after loading the document again`,
        )
        return
      }
      sourceMap.set(el, loaded)
      loaded.replaceWith(...Array.from(loaded.childNodes))
      removedElements.set(key, { ref, element: loaded })
    }
    // Changed attributes are set again on the loaded elements (those out of the DOM stay as they are).
    attrTouched = new Map(
      [...attrTouched].map(([el, names]): [Element, ReadonlySet<string>] => {
        const loaded = sourceMap.get(el)
        if (!loaded) return [el, names]
        names.forEach((name) => {
          const value = el.getAttribute(name)
          if (value === null) loaded.removeAttribute(name)
          else loaded.setAttribute(name, value)
        })
        return [loaded, names]
      }),
    )
    const next = mapNodes(doc, mend, false, newKind, isRemoved)
    if (!next.ok) {
      attachDocument()
      stopAfterNavigation(
        `the edits could not be carried over: ${next.mismatch.reason} at ${next.mismatch.path}`,
      )
      return
    }
    const moved = mapHistoryNodes(
      history,
      (node) => textMap.get(node),
      (el) => elementMap.get(el) ?? sourceMap.get(el),
    )
    if (!moved) console.warn('Mend: cleared the undo history: a node was not found after reloading')
    history = moved ?? emptyHistory()
    map = next.map
    attachDocument()
    doc.designMode = 'on'
    emit()
  }

  // --- Start ---
  const initial = mapNodes(doc, mend, true)
  if (initial.ok) {
    map = initial.map
    doc.designMode = 'on'
  } else {
    readOnly = {
      code: 'mapping-mismatch',
      detail: `${initial.mismatch.reason} at ${initial.mismatch.path}`,
    }
    console.warn(`Mend: opened read-only: ${readOnly.detail}`)
  }
  attachDocument()
  const onLoad = (): void => {
    if (reloading || destroyed || frame.contentDocument === doc) return
    if (readOnly?.code === 'navigated') return
    reload().catch((error: unknown) => {
      console.error('Mend: could not load the document again', error)
      stopAfterNavigation(`loading the document again failed: ${String(error)}`)
    })
  }
  frame.addEventListener('load', onLoad)
  cleanups.push(() => frame.removeEventListener('load', onLoad))
  emit()

  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    getDocument: () => base,
    undo,
    redo,
    toggleFormat,
    setSelectionLevel: (level) => {
      chosenElement()
      selectionLevel = Math.max(0, level)
      emit(false)
    },
    setAttribute,
    blockAction,
    tableAction,
    setBlockLocked: (locked) => {
      if (blockLocked === locked) return
      blockLocked = locked
      emit(false)
    },
    revertChange: (changeId) => {
      if (readOnly !== null || composing) return false
      const block = blockOpOf(changeId)
      if (block) {
        if (blockLocked) return false
        flush()
        const ok = revertBlock(block.index)
        const entry = history.undo[history.undo.length - 1]
        // The block it was made from, the block that came back, or the block moved back.
        if (ok && entry?.kind === 'unblock') caretInto(entry.entry.element)
        emit()
        return ok
      }
      if (changeId.startsWith('attr:')) {
        flush()
        const found = attributeChanges().find((c) => c.id === changeId)
        if (!found) return false
        const entry: AttrEntry<Element> = {
          kind: 'attr',
          element: found.element,
          name: found.name,
          before: found.after,
          after: found.before,
          time: Date.now(),
        }
        applyEntry(entry, true)
        commit(entry)
        return true
      }
      const target = removedTarget(changeId)
      const element = target ? removedElements.get(refKey(target))?.element : undefined
      if (target && element) {
        flush()
        const entry: UnwrapEntry<Element> = {
          kind: 'unwrap',
          removed: false,
          element,
          target,
          time: Date.now(),
        }
        applyEntry(entry, true)
        commit(entry)
        return true
      }
      if (!changeId.startsWith('text:')) return false
      const recordId = Number(changeId.slice('text:'.length))
      const node = map.nodeOf[recordId]
      const rec = mend.records[recordId]
      if (!node || !rec || readOnly !== null) return false
      const lines = map.linesOf.get(recordId)
      if (!lines) {
        const r = changedRange(textValue(node), rec.value)
        change(node, rec.value, 'revert', r.endAfter)
        return true
      }
      // Remove the new elements (inner and later ones first), then put the text back: one undo step.
      flush()
      const parts: Part<Text, Element>[] = []
      const apply = (part: Part<Text, Element>): void => {
        applyEntry(part, true)
        parts.push(part)
      }
      for (const el of newElementsOf(recordId).reverse()) {
        const left = el.previousSibling
        const right = el.nextSibling
        const inner = el.firstChild
        if (!isText(left) || !isText(right)) break
        const time = Date.now()
        if (isNewBreak(el)) {
          const leftText = textValue(left)
          const rightText = textValue(right)
          apply({ kind: 'break', inserted: false, left, br: el, right, leftText, rightText, time })
          continue
        }
        if (!isText(inner) || el.childNodes.length !== 1) break
        apply({
          kind: 'wrap',
          inserted: false,
          left,
          element: el,
          inner,
          right,
          leftText: textValue(left),
          innerText: textValue(inner),
          rightText: textValue(right),
          time,
        })
      }
      // Only when every new element is gone: the text node holds the whole text again.
      if (!map.linesOf.has(recordId)) {
        apply({ node, before: textValue(node), after: rec.value, kind: 'revert', time: Date.now() })
      }
      if (parts.length > 0) commit({ kind: 'group', entries: parts, time: Date.now() })
      return parts.length > 0
    },
    revealPath: (path) => {
      const steps = path.split(' › ')
      if (steps.length === 0 || steps.some((s) => !/^[a-z][\w-]*(:nth-of-type\(\d+\))?$/.test(s))) {
        return false
      }
      // Verification paths omit <html> and <body> (packages/core/src/verify.ts).
      const prefix = steps[0] === 'head' ? ':root > ' : 'body > '
      const el = doc.querySelector(prefix + steps.join(' > '))
      if (!el) return false
      el.scrollIntoView({ block: 'center', inline: 'nearest' })
      // After the scroll event (which hides the frame) has been dispatched.
      host.defaultView?.requestAnimationFrame(() =>
        overlay.show(el.getBoundingClientRect(), elementLabel(el)),
      )
      return true
    },
    revealChange: (changeId) => {
      const attr = changeId.startsWith('attr:')
        ? attributeChanges().find((c) => c.id === changeId)
        : undefined
      if (attr) {
        win.focus()
        selectElement(attr.element, 'center')
        emit(false)
        return
      }
      const block = blockOpOf(changeId)
      if (block) {
        const el = blockElementOf(block.op)
        if (el) {
          win.focus()
          caretInto(el, 'center')
          return
        }
        const place = deletedPlace(block.op)
        const at = place?.parent.childNodes[place.index]
        const shown = at?.nodeType === Node.ELEMENT_NODE ? (at as Element) : place?.parent
        shown?.scrollIntoView({ block: 'center', inline: 'nearest' })
        return
      }
      const target = removedTarget(changeId)
      if (target) {
        const nodes = childNodesOf(target)
        const first = nodes?.[0]
        const last = nodes?.[nodes.length - 1]
        const parent = first?.parentNode
        if (!first || !last || !parent) return
        first.parentElement?.scrollIntoView({ block: 'center', inline: 'nearest' })
        win.focus()
        const index = (n: ChildNode): number =>
          Array.prototype.indexOf.call(parent.childNodes, n) as number
        selection()?.setBaseAndExtent(parent, index(first), parent, index(last) + 1)
        return
      }
      if (!changeId.startsWith('text:')) return
      const recordId = Number(changeId.slice('text:'.length))
      const node = map.nodeOf[recordId]
      const rec = mend.records[recordId]
      if (!node || !rec) return
      node.parentElement?.scrollIntoView({ block: 'center', inline: 'nearest' })
      win.focus()
      if (map.linesOf.has(recordId)) setCaret(node, textValue(node).length)
      else setCaret(node, changedRange(rec.value, textValue(node)).endAfter)
    },
    find: (query) => {
      searchQuery = query
      searchCurrent = 0
      runSearch()
      const range = searchRanges[searchCurrent]
      if (range) scrollToRange(range)
      emit(false)
    },
    findNext: () => moveSearch(1),
    findPrevious: () => moveSearch(-1),
    clearFind: () => {
      searchQuery = ''
      emit()
    },
    prepareSave: (saveOptions = {}) => {
      flush()
      const ids = new Set(touched)
      // During IME composition the buffered records are not processed yet; include their nodes too.
      for (const r of compositionBuffer) {
        const id = isEditableText(r.target) ? map.recordOf.get(r.target) : undefined
        if (id !== undefined) ids.add(id)
      }
      const edits: TextEdit[] = []
      const values = new Map<number, readonly string[]>()
      const elements = new Set<Element>()
      const texts = new Set<Text>()
      for (const id of ids) {
        const node = map.nodeOf[id]
        const rec = mend.records[id]
        const content = contentOf(id)
        const key = view.keyOf(id)
        if (!node || !rec || !key || !isChanged(content, rec)) continue
        edits.push({
          recordId: key.recordId,
          ...(key.copies.length > 0 ? { copies: key.copies } : {}),
          value: { nodes: content },
          preformatted: isPreformatted(node),
        })
        values.set(id, linesOfRecord(id).map(textValue))
        if (map.linesOf.has(id)) {
          linesOfRecord(id).forEach((line) => texts.add(line))
          newElementsOf(id).forEach((el) => elements.add(el))
        }
      }
      // Removed elements inside deleted blocks are not saved (they come back with the undo of the deletion).
      const live = [...removedElements].filter(([, r]) => view.elementOf(r.ref) !== undefined)
      const attributes = attributeChanges().map((c): AttributeEdit => ({
        element: c.ref,
        name: c.name,
        value: c.after,
      }))
      return {
        result: coreSave(
          base,
          edits,
          saveOptions,
          live.map(([, r]) => r.ref),
          ops,
          attributes,
        ),
        document: mend,
        values,
        structure: { elements, texts },
        removed: new Set(live.map(([key]) => key)),
        ops,
        attributes,
      }
    },
    commitSave: (prepared) => {
      if (!prepared.result.ok) throw new Error('Mend: commitSave got a failed save')
      const result: SaveSuccess = prepared.result
      if (prepared.ops !== ops) {
        // Block operations changed while the file was being written: the DOM no longer shows what the file holds.
        base = result.document
        ops = []
        view = baseView(base)
        mend = view.doc
        map = emptyNodeMap()
        history = emptyHistory()
        setReadOnly({
          code: 'resync-failed',
          detail: 'block operations changed while the file was being written',
        })
        emit()
        return
      }
      if (prepared.document !== mend) {
        throw new Error('Mend: commitSave got a save prepared from an older document')
      }
      flush()
      const old = mend
      // 1. The DOM takes the values the new source decodes to (U+00A0 rule), unless the user typed meanwhile.
      const expectedById = new Map<number, InlineNodes>()
      result.expectedValues.forEach((content, recordId) => {
        const id = view.idOf(instanceKey([], recordId))
        if (id !== undefined) expectedById.set(id, content)
      })
      result.copyExpectedValues.forEach((content, key) => {
        const id = view.idOf(key)
        if (id !== undefined) expectedById.set(id, content)
      })
      for (const [id, content] of expectedById) {
        const expected = contentTexts(content)
        const lines = linesOfRecord(id)
        const current = lines.map(textValue)
        if (!sameLines(prepared.values.get(id), current) || sameLines(expected, current)) continue
        if (lines.length !== expected.length) continue
        lines.forEach((line, i) => {
          const value = expected[i] ?? ''
          if (textValue(line) !== value) setDataKeepingSelection(line, value)
        })
      }
      discardOwnRecords()
      // 2. The history takes the same rule, so undo/redo stays consistent with the DOM (decision Q6).
      history = mapValues(history, (node, value) => {
        if (!value.includes(NBSP)) return value
        const rec = recordOfNode(node)
        if (!rec || rec.status !== 'editable') return value
        // A line of a split text is not the record's whole value; such entries are dropped below if saved.
        if (map.linesOf.has(rec.id)) return value
        try {
          return normalizeEditedValue(old.source, rec, value, isPreformatted(node))
        } catch (error: unknown) {
          // Such a value cannot be encoded at all; prepareSave rejects it again if it is ever restored and saved.
          console.warn(`Mend: kept an undo value that cannot be encoded (${rec.label})`, error)
          return value
        }
      })
      // 2b. Saved <br>s and inline elements are part of the source now: history that would remove them is dropped
      // (decided with the user: line breaks and formatting cannot be undone across a save; plain text edits still can).
      const { elements: saved, texts: savedTexts } = prepared.structure
      // Saved block operations are part of the source as well; so are deletions, and with them the history of the
      // texts inside deleted blocks. An undone block operation cannot be redone after the save.
      // Blocks out of the DOM after the block operations: deleted ones and copies whose duplicate was taken back.
      const blockRoots = entryElements
      const deleted = history.undo
        .flatMap((e) =>
          e.kind === 'block'
            ? blockRoots(e)
            : e.kind === 'unblock'
              ? [e.entry, ...e.before, ...e.after].flatMap(blockRoots)
              : [],
        )
        .filter((el) => !el.isConnected)
      const inDeleted = (n: Node): boolean => deleted.some((el) => el.contains(n))
      if (history.redo.some((e) => e.kind === 'block' || e.kind === 'unblock')) {
        history = { ...history, redo: [] }
      }
      history = filterEntries(history, (part) => {
        if (part.kind === 'block' || part.kind === 'unblock') return false
        if (isTextEntry(part)) return !savedTexts.has(part.node) && !inDeleted(part.node)
        // Unwrap entries are handled with the elements of the source below.
        if (part.kind === 'unwrap') return true
        // Attribute changes inside deleted blocks went away with them.
        if (part.kind === 'attr') return !inDeleted(part.element)
        if (part.kind === 'wrap') {
          return (
            ![part.left, part.inner, part.right].some((t) => savedTexts.has(t)) &&
            !saved.has(part.element) &&
            !inDeleted(part.left)
          )
        }
        return (
          !savedTexts.has(part.left) &&
          !savedTexts.has(part.right) &&
          !saved.has(part.br) &&
          !inDeleted(part.left)
        )
      })
      attrTouched = new Map([...attrTouched].filter(([el]) => !inDeleted(el)))
      newBreaks = new Set([...newBreaks].filter((br) => !saved.has(br)))
      newInlines = new Set([...newInlines].filter((el) => !saved.has(el)))
      // 2c. Saved removals are part of the source too. Elements of the old tree are found again in the new one by the
      // position of their start tag (an element removed while the file was being written stays removed).
      // Copies made by the saved block operations are elements of the source now.
      const translate = (ref: ElementRef): ElementRef | undefined => {
        const d = view.elementOf(ref)
        if (prepared.removed.has(refKey(ref)) || !d) return undefined
        const offset = result.mapElement(ref)
        if (offset === undefined) return undefined
        const found = elementsAt(result.document.tree.children, offset)
        const [only] = found
        return found.length === 1 && only?.tagName === d.tagName ? { offset } : undefined
      }
      history = mapTargets(history, translate)
      removedElements = new Map(
        [...removedElements].flatMap(
          ([, r]): [string, { readonly ref: ElementRef; readonly element: Element }][] => {
            const next = translate(r.ref)
            return next ? [[refKey(next), { ref: next, element: r.element }]] : []
          },
        ),
      )
      // 3. Rebuild the node map against the new source of truth (S-05).
      const nodes = [...touched].flatMap((id) => linesOfRecord(id))
      base = result.document
      ops = []
      view = baseView(base)
      mend = view.doc
      const next = mapNodes(doc, mend, false, newKind, isRemoved)
      if (!next.ok) {
        map = emptyNodeMap()
        setReadOnly({
          code: 'resync-failed',
          detail: `${next.mismatch.reason} at ${next.mismatch.path}`,
        })
      } else {
        map = next.map
      }
      touched = new Set(
        nodes.flatMap((n) => {
          const id = map.recordOf.get(n)
          return id === undefined ? [] : [id]
        }),
      )
      emit()
    },
    focus: () => {
      frame.focus()
      win.focus()
    },
    destroy: () => {
      destroyed = true
      detachDocument()
      cleanups.forEach((c) => c())
      listeners.clear()
      wrapper.remove()
      URL.revokeObjectURL(frameUrl)
    },
  }
}
