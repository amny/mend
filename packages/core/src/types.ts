// Shared types for @mend/core. Everything here is immutable data.

/** A replacement of source[start, end) with text. Generic on purpose (Phase 2/3 reuse it for tags/elements). */
export interface Patch {
  readonly start: number
  readonly end: number
  readonly text: string
}

/**
 * One token of a text node: DOM (UTF-16) range -> source range.
 * `atomic` tokens (character references, CR/CRLF) cannot be split; identity runs map 1:1 per code unit.
 */
export interface Segment {
  readonly domStart: number
  readonly domEnd: number
  readonly srcStart: number
  readonly srcEnd: number
  readonly atomic: boolean
}

export type TextRecordStatus =
  | 'editable'
  /** ASCII whitespace only. */
  | 'whitespace'
  /** Inside head, script, style, textarea, svg, option, button, etc. */
  | 'excluded-context'
  /** The source slice could not be mapped back to the parsed value (merged across markup, NUL, ...). */
  | 'mapping-mismatch'

export interface TextRecord {
  readonly id: number
  /** Decoded value as parsed (what the DOM text node holds before editing). */
  readonly value: string
  /** Source range of the text node. start === end for a virtual (emptied) node. */
  readonly start: number
  readonly end: number
  /** Empty for virtual nodes and for non-mappable nodes. */
  readonly segments: readonly Segment[]
  readonly status: TextRecordStatus
  /** Inside pre/listing/textarea/plaintext. The editor may also treat CSS white-space: pre* as preformatted. */
  readonly preformatted: boolean
  /** Human-readable location, e.g. "1. 背景と目的 › .card › p". */
  readonly label: string
  /** true when the node exists in the DOM but not in the source (emptied and saved). */
  readonly virtual: boolean
  /**
   * First child of pre/listing/textarea starting right after the start tag: a leading "\n"
   * written there would be dropped by the parser, so it must be written as a reference.
   */
  readonly leadingNewlineDropped: boolean
}

export interface DocAttribute {
  readonly name: string
  readonly value: string
  readonly namespace?: string
  readonly prefix?: string
}

export type DocumentMode = 'no-quirks' | 'quirks' | 'limited-quirks'

export interface DocDocument {
  readonly kind: 'document'
  readonly mode: DocumentMode
  readonly children: readonly DocNode[]
}

export interface DocDoctype {
  readonly kind: 'doctype'
  readonly name: string
  readonly publicId: string
  readonly systemId: string
}

/** A range of the source, [start, end). */
export interface SourceRange {
  readonly start: number
  readonly end: number
}

export interface DocElement {
  readonly kind: 'element'
  readonly tagName: string
  readonly namespace: string
  readonly attrs: readonly DocAttribute[]
  readonly children: readonly DocNode[]
  /** Children of a <template> live here (the DOM keeps them in template.content). */
  readonly templateContent?: readonly DocNode[]
  /** Source range of the start tag; absent when the tag is implied (or inside template content). */
  readonly startTag?: SourceRange
  /** Source range of the end tag; absent when the tag is implied or omitted. */
  readonly endTag?: SourceRange
  /** Source range of each attribute (parallel to attrs); absent without a start tag in the source. */
  readonly attrRanges?: readonly (SourceRange | undefined)[]
}

export interface DocText {
  readonly kind: 'text'
  readonly value: string
  /** Index into MendDocument.records; -1 for text inside template content. */
  readonly recordId: number
}

export interface DocComment {
  readonly kind: 'comment'
  readonly data: string
}

export type DocNode = DocDoctype | DocElement | DocText | DocComment

/** The single source of truth plus everything derived from it. */
export interface MendDocument {
  /** Source without BOM. All offsets refer to this string. */
  readonly source: string
  readonly tree: DocDocument
  /** Indexed by record id. */
  readonly records: readonly TextRecord[]
}

/** Inline elements the editor may add around text (Phase 2). */
export type InlineTag = 'strong' | 'em' | 'a' | 'code'

/**
 * What one source text node became: text, new <br>s and new inline elements. A text node that was split this way is
 * still one record; the nodes are written into its source range.
 */
export type InlineNode =
  | { readonly kind: 'text'; readonly value: string }
  | { readonly kind: 'br' }
  | {
      readonly kind: 'element'
      readonly tagName: InlineTag
      /** Written in this order. Only for new elements (e.g. href of a new <a>). */
      readonly attrs: readonly DocAttribute[]
      readonly children: readonly InlineNode[]
    }

export type InlineNodes = readonly InlineNode[]

/** The current value of an edited text node. */
export interface TextEdit {
  readonly recordId: number
  /**
   * The new text. Two or more lines mean the text node is split by new <br> elements between the lines
   * (Shift+Enter); a single line is the same as a string. `{ nodes }` may also contain new inline elements.
   */
  readonly value: string | readonly string[] | { readonly nodes: InlineNodes }
  /** Set by the editor when computed white-space is pre/pre-wrap/break-spaces. OR-ed with record.preformatted. */
  readonly preformatted?: boolean
  /**
   * For a text in a copy made by block operations (Phase 3): the ids of the duplicate operations, newest first.
   * `recordId` is then the record of the source the copied text came from.
   */
  readonly copies?: readonly number[]
}

/**
 * An element of the source, or its copy made by block operations (Phase 3). A copy of a copy has two ids: copying an
 * element whose instance has `copies` c with operation k gives `[k, ...c]`.
 */
/** A change of one attribute of an element (Phase 4): `value` null removes the attribute. */
export interface AttributeEdit {
  readonly element: ElementRef
  readonly name: string
  readonly value: string | null
}

export interface ElementRef {
  /** Start tag offset of the element in the source (of the element that was copied, for copies). */
  readonly offset: number
  /** Ids of the duplicate operations that made this copy, newest first. Empty or absent for the source element. */
  readonly copies?: readonly number[]
}

/**
 * A block operation (Phase 3), applied in order. `duplicate` inserts a copy right after the target (without id
 * attributes), `delete` removes it with the line break and indentation before it, and `move` swaps it with its
 * previous or next element sibling.
 */
export type BlockOp =
  | { readonly kind: 'duplicate'; readonly id: number; readonly target: ElementRef }
  | { readonly kind: 'delete'; readonly target: ElementRef }
  | { readonly kind: 'move'; readonly target: ElementRef; readonly direction: 'up' | 'down' }
  /**
   * Phase 4, tables: `insertRow` puts an empty row after the target row (same tags and attributes without id, cells
   * empty); `insertColumn` puts an empty cell after the target cell's column in every row; `deleteColumn` and
   * `moveColumn` delete or move that cell in every row. Rows are deleted and moved with `delete` and `move`. New
   * rows and cells are named like copies (`copies: [id]`); the empty text of a new cell is record -(n + 1), n being
   * the index of the cell in the new row, or of the row in the table for a new column.
   */
  | { readonly kind: 'insertRow'; readonly id: number; readonly target: ElementRef }
  | { readonly kind: 'insertColumn'; readonly id: number; readonly target: ElementRef }
  | { readonly kind: 'deleteColumn'; readonly target: ElementRef }
  | {
      readonly kind: 'moveColumn'
      readonly target: ElementRef
      readonly direction: 'left' | 'right'
    }
