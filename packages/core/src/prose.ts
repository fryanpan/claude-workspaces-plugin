/**
 * Helpers for reading and editing the prosemirror content stored as a
 * `Y.XmlFragment` under the `prose` key in every markdown doc. Kept in
 * @claude-workspaces/core so the server, the MCP, and future headless tooling
 * can share one implementation.
 *
 * The implementation is four files and this is the surface over them, in
 * dependency order — each one may import the ones above it and none may
 * import one below:
 *
 *   `prose-fragment.ts`  reach the fragment, walk it, resolve an anchor to
 *                        a place inside it.
 *   `prose-markdown.ts`  markdown in, markdown out, and the LCS reparse.
 *   `prose-edit.ts`      find-and-replace and anchored range rewrites.
 *   `prose-blocks.ts`    whole-block inserts and deletes, and the agent
 *                        anchors that name where.
 *   `prose-integrity.ts` the post-write read that asks whether a doc now
 *                        holds markdown syntax as literal characters.
 *   `prose-keep-source.ts` the write-back's serializer: the file's own bytes
 *                        for every block an edit did not touch.
 *   `prose-mdx.ts`       where an `.mdx` component, expression or import run
 *                        ends, so the parser holds each as one block.
 *   `prose-mdx-retype.ts` re-types an `.mdx` doc's paragraphs that the MDX
 *                        grammar reads as blocks, keeping their bytes.
 *   `prose-image-line.ts` a standalone `![alt](src)` line, and promoting a
 *                        paragraph that holds one as text into an image node.
 *   `prose-math.ts`      where a remark-math `$…$` or `$$` … `$$` equation
 *                        starts and ends, so its TeX is held as one run.
 *   `prose-choice.ts`    a ```` ```choice ```` block's options and pick.
 *
 * This file exports exactly what it exported when it was one 2,847-line
 * module, which is why the re-exports below are written out by name rather
 * than as `export *`: the private helpers the four files now share across
 * their boundaries — `preview`, `textContent`, `insertDeltaInto`,
 * `splitTableRow` — are exported from their own modules and stay out of the
 * `prose` namespace, where they have never been. Import a symbol from the
 * file that defines it when you are inside `core`; everywhere else,
 * `prose.<name>` is the address.
 */

export {
  locateMatches,
  coveringInlineMarks,
  insertTextWithMarks,
  findAndReplace,
  rewriteRange,
  insertAfterRange,
} from './prose-edit.ts';
export type {
  LocatedMatch,
  ReplaceResult,
  NoMatchHint,
  TextSlice,
  AnchoredEditResult,
} from './prose-edit.ts';
export {
  PROSE_FRAGMENT_KEY,
  getProseFragment,
  walkProse,
  isUnclaimedBlankParagraph,
  precedingBlock,
  resolveRelativePosition,
  resolveRelativePositionRaw,
  headingLevelOf,
} from './prose-fragment.ts';
export type { TextSegment } from './prose-fragment.ts';
export { detectLiteralMarkdown, literalMarkdownMessage } from './prose-integrity.ts';
export type { LiteralMarkdownFinding, LiteralMarkdownKind } from './prose-integrity.ts';
export { serializeKeepingSource, serializeKeepingSourceLayout } from './prose-keep-source.ts';
export type { SourceLayout } from './prose-keep-source.ts';
export { isMdxPath, MDX_FLOW_LANGUAGE, mdxFlowEnd, mdxInlineEnd } from './prose-mdx.ts';
export type { MarkdownParseOptions } from './prose-mdx.ts';
export { retypeMdxParagraphs } from './prose-mdx-retype.ts';
export {
  imageFromLine,
  imageLineOf,
  imageNotesOf,
  imageWidthOf,
  isImageLine,
  promoteImageParagraphs,
} from './prose-image-line.ts';
export {
  MATH_DISPLAY_LANGUAGE,
  mathDisplayTex,
  mathDollars,
  mathFenceCloses,
  mathFenceOpen,
  mathTextAt,
} from './prose-math.ts';
export type { MathTextRun } from './prose-math.ts';
export { CHOICE_LANGUAGE, parseChoice, setChoicePick } from './prose-choice.ts';
export type { ChoiceBlock } from './prose-choice.ts';
export { nestBlocksOutcome, nestBlocksUnderLead } from './prose-nest.ts';
export type { NestBlocksError, NestBlocksOptions, NestBlocksResult } from './prose-nest.ts';
export {
  inlineMarksToDelta,
  normalizeHeadingLevels,
  applyMarkdownToFragment,
  type ReadableMarkdown,
  applyReadMarkdown,
  readMarkdown,
  parseMarkdownBlocks,
  normalizeMarkdown,
  serializeFragmentToMarkdown,
  serializeFragmentDroppingHardBreaks,
  serializeBlockToMarkdown,
} from './prose-markdown.ts';
export {
  insertBlocksAfterAnchor,
  autoReanchorDoc,
  autoReanchorCodeDoc,
  AGENT_ANCHORS_KEY,
  getAgentAnchorsMap,
  resolveTextRangeFromFind,
  createAgentAnchor,
  readAgentAnchor,
  deleteAgentAnchor,
  deleteBlockAtAnchor,
  deleteBlocksInRange,
  deleteImageBlock,
  deleteSection,
  resolveSingleFind,
} from './prose-blocks.ts';
export type {
  BlockPlacement,
  CreateAnchorResult,
  ResolveTextRangeResult,
  DeleteBlockResult,
  DeleteBlocksInRangeResult,
  DeleteSectionResult,
} from './prose-blocks.ts';
export {
  BLOCK_ID_ATTR,
  BLOCK_AUTHOR_ATTR,
  BLOCK_IDENTITY_ATTRS,
  AUTHOR_CLEAR_ORIGIN,
  readBlockId,
  readBlockAuthor,
  setBlockAuthor,
  blockAddressOf,
  derivedBlockId,
  addressableBlocks,
  blockAddresses,
  storeBlockAddresses,
  storeBlockIdsOnWrite,
  BLOCK_IDS_ORIGIN,
  ensureBlockIds,
  duplicateIdBlocks,
  remintDuplicateIds,
  newBlockId,
  claimSubtree,
  parentOf,
  findBlockById,
  outlineTextOf,
  readOutline,
  isPersonOrigin,
  clearAuthorshipOnPersonEdit,
  plainTextOf,
} from './prose-outline.ts';
export type { OutlineEntry, OutlineKind, OutlineOptions } from './prose-outline.ts';
export { reads as tagReads } from './prose-tag-parts.ts';
export { applyBlockEdits, blocksAuthoredBy, releaseAuthorship } from './prose-batch.ts';
export { splitLeadingListItems } from './prose-batch-write.ts';
export type {
  BlockEdit,
  BlockEditOp,
  BlockEditError,
  BlockEditOutcome,
  ApplyBlockEditsResult,
  ApplyBlockEditsOptions,
} from './prose-batch.ts';
