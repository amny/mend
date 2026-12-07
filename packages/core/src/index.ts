// @mend/core: parsing, text/source position mapping, patch generation/application, pre-save verification.
// DOM-independent by design (requirements 6.1).
export type * from './types'
export { decodeUtf8, encodeUtf8, type DecodeError, type DecodeResult } from './encoding'
export { parseDocument, PARSE_OPTIONS } from './document'
export { encodeEdit, lineBreakMarkup, normalizeEditedValue, type EncodeResult } from './encodeEdit'
export {
  contentLines,
  contentText,
  contentTexts,
  encodeInline,
  INLINE_TAGS,
  normalizeInline,
  toInlineNodes,
  type EncodeInlineResult,
} from './inline'
export { applyPatches, composePatches, mapOffset } from './patch'
export {
  applyBlocks,
  BLOCK_TAGS,
  blockOptions,
  instanceKey,
  isBlockCandidate,
  lineBreakBefore,
  type BlockOptions,
  type BlockResult,
  type BlockSuccess,
} from './blocks'
export {
  verifySave,
  type VerificationIssue,
  type VerificationIssueKind,
  type VerificationResult,
} from './verify'
export {
  isRemovableElement,
  prepareSave,
  type SaveError,
  type SaveErrorCode,
  type SaveOptions,
  type SaveResult,
  type SaveSuccess,
} from './save'
