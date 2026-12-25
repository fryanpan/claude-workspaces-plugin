/**
 * A batch of block-addressed edits, applied in ONE Yjs transaction.
 *
 * One verb per call is right for an agent making one change and wrong for one
 * composing a handful at once — a note-taker adding two bullets and rewriting
 * a third. Each call is its own transaction, so a reader sees the batch in
 * pieces and a failure halfway leaves half of it applied.
 *
 * So this file takes edits addressed by BLOCK ID (`prose-outline.ts`) and
 * applies them together. Two rules make the result predictable:
 *
 * - **Authorship decides direct-vs-proposal**, unless the caller asks. An
 *   edit replacing or deleting a block still marked as the caller's own
 *   applies directly; anything else — a block a person wrote, or one of the
 *   caller's a person has since touched, the same thing after
 *   `clearAuthorshipOnPersonEdit` — becomes a block proposal
 *   (`suggest-blocks.ts`): the words struck, the replacement offered beside
 *   them. `propose` on a replace takes that path whoever owns the block.
 *   `directAuthors` names other authors whose still-marked blocks count as
 *   the caller's here; the route passes the note-taker's id for agents.
 *   Nothing here can destroy words the caller did not write.
 * - **A list is grown, never twinned.** Inserting bullets where the target
 *   already ends in a list of the same type puts the new items INTO that
 *   list. Splicing a second list in beside it made the browser's list-join
 *   plugin re-create the agent's own bullets, which the agent cannot find.
 *
 * How markdown becomes elements at a position is `prose-batch-write.ts`; this
 * file decides which edits apply, and whether directly or as a proposal.
 */
import * as Y from 'yjs';
import { mdxFlowSources, parseImports } from './mdx-components.ts';
import {
  holdsNoWords,
  isTextlessLeaf,
  restoreNestedNotes,
  takeNestedNotes,
} from './prose-batch-structure.ts';
import {
  insertBlocksMerging,
  insertParsed,
  isList,
  writeReplacement,
} from './prose-batch-write.ts';
import { getProseFragment, headingLevelOf } from './prose-fragment.ts';
import { BLOCK_AUTHOR_ATTR, readBlockAuthor, readBlockId } from './prose-identity.ts';
import { parseMarkdownBlocks } from './prose-markdown.ts';
import { MDX_FLOW_LANGUAGE, type MarkdownParseOptions } from './prose-mdx.ts';
import { type NestBlocksError, nestBlocksOutcome } from './prose-nest.ts';
import {
  addressableBlocks,
  claimSubtree,
  findBlockById,
  storeBlockAddresses,
} from './prose-outline.ts';
import { type SplitBeforeError, splitBeforeBlock } from './prose-split.ts';
import { blockText, markBlockProposal, splitOffer } from './suggest-blocks.ts';
import type { SuggestionAuthor } from './suggest-ops.ts';

/** One edit, addressed by block id. */
export type BlockEdit =
  | { op: 'insert_under_heading'; headingId: string; markdown: string }
  | { op: 'insert_at_end'; markdown: string }
  // The only insert that lands anywhere but an END, and so the only one that
  // can put a heading ABOVE the notes it names. See `prose-split.ts` for why
  // that re-parents them without moving one of them.
  | { op: 'insert_before_block'; blockId: string; markdown: string }
  // `propose` makes a replace a proposal whoever owns the block — for an edit
  // whose cost to a reader is not what ownership measures. The heading rename
  // is the one that asked for it (`notes-heading-rename.ts`).
  | { op: 'replace_block'; blockId: string; markdown: string; propose?: boolean }
  | { op: 'delete_block'; blockId: string }
  | { op: 'nest_blocks'; leadBlockId: string; blockIds: readonly string[] };

export type BlockEditOp = BlockEdit['op'];

/** Why one edit of a batch did nothing. */
export type BlockEditError =
  | 'unknown-block'
  | 'not-a-heading'
  | 'parse-failed'
  | 'empty'
  | 'no-range'
  | 'suggest-failed'
  | NestBlocksError
  | SplitBeforeError;

export interface BlockEditOutcome {
  op: BlockEditOp;
  /** `applied` = written directly; `suggested` = proposed via suggest mode. */
  status: 'applied' | 'suggested' | 'failed';
  error?: BlockEditError;
  /** The suggestion this edit became, when it became one. */
  suggestionId?: string;
  /** What to change before retrying, when the error code alone cannot say.
   *  On a suggested table, the verb that edits its rows directly. */
  reason?: string;
}

export interface ApplyBlockEditsResult {
  applied: number;
  suggested: number;
  failed: number;
  outcomes: BlockEditOutcome[];
}

export interface ApplyBlockEditsOptions {
  /** Agent id stamped on every block this batch inserts, and the id an
   *  existing block must carry for a replace or delete to apply directly. */
  author: string;
  /** Who a proposal is attributed to when an edit cannot apply directly. */
  suggestionAuthor: SuggestionAuthor;
  transactionOrigin?: unknown;
  /** How every edit's markdown parses: `{ mdx: true }` for an `.mdx` doc. */
  parse?: MarkdownParseOptions;
  /** Structure only — `NestBlocksOptions.moveOthers` is why, and who passes it. */
  moveOthers?: boolean;
  /** Other authors whose still-marked blocks this batch may replace or delete
   *  directly. A mark is cleared when a person types in the block, so a block
   *  still carrying one holds no words a person wrote. */
  directAuthors?: readonly string[];
}

const ALREADY_PROPOSED =
  'the block already carries a pending suggestion; accept or reject it first';
const TABLE_PROPOSED =
  'a table you do not own is replaced only as a suggestion, and accepting it would detach ' +
  'every thread in its cells; to add, edit or remove a row directly, use find_and_replace ' +
  'with the pipe rows (find one row, replace it with that row plus the new one, or with nothing)';
const TEXTLESS_BLOCK =
  'the replacement holds a block with no text (a rule), which a suggestion cannot carry';
const IMPORT_PROPOSED =
  'an import cannot be replaced or repeated by a suggestion: until somebody answers it the doc would ' +
  'import the same names twice and no component would build; use find_and_replace to change it';
const IMAGE_DIRECT =
  'the image was written directly, since a suggestion cannot carry one; the words it replaces ' +
  'are struck as a suggestion, and stay until a person accepts it';

/**
 * Turn a replace or delete of a block the caller does not own into a pending
 * proposal (`suggest-blocks.ts`): the block's words struck, the replacement
 * offered as blocks beside it. Writes nothing when it cannot propose — an
 * outcome of `failed` means the doc is exactly as it was. The offered blocks
 * are the caller's, as a direct replacement would be: accepting keeps them.
 */
function proposeEdit(
  fragment: Y.XmlFragment,
  el: Y.XmlElement,
  replacement: string | null,
  opts: Pick<ApplyBlockEditsOptions, 'author' | 'suggestionAuthor' | 'parse'>,
): { suggestionId: string; reason?: string } | { error: BlockEditError; reason?: string } {
  const struck = blockText(el);
  if (struck === null) return { error: 'suggest-failed', reason: ALREADY_PROPOSED };
  if (struck.length === 0) return { error: 'no-range' };
  if (replacement !== null && (isMdxImports(el) || repeatsImport(fragment, replacement, opts)))
    return { error: 'suggest-failed', reason: IMPORT_PROPOSED };
  let offered: Y.XmlElement[] = [];
  let direct: Y.XmlElement[] = [];
  if (replacement !== null) {
    const written = writeReplacement(fragment, el, replacement, 'after', opts.parse);
    if (typeof written === 'string') return { error: written };
    const split = splitOffer(written);
    if (split === null) return { error: 'suggest-failed', reason: TEXTLESS_BLOCK };
    offered = split.marked;
    direct = split.direct;
    for (const made of written) claimSubtree(made, opts.author);
  }
  const suggestionId = markBlockProposal(struck, offered, opts.suggestionAuthor);
  return direct.length > 0 ? { suggestionId, reason: IMAGE_DIRECT } : { suggestionId };
}

/** Whether `md` imports a name the doc already imports. */
function repeatsImport(
  fragment: Y.XmlFragment,
  md: string,
  opts: Pick<ApplyBlockEditsOptions, 'parse'>,
): boolean {
  if (opts.parse?.mdx !== true) return false;
  const names = (blocks: string[]) =>
    blocks
      .filter((b) => /^import\b/.test(b))
      .flatMap((b) => parseImports(b).flatMap((i) => i.names));
  const had = new Set(names(mdxFlowSources(fragment)));
  return names(md.split(/\n\s*\n/).map((b) => b.trim())).some((n) => had.has(n));
}

/** Whether `el` holds an `.mdx` doc's `import` / `export` run. */
function isMdxImports(el: Y.XmlElement): boolean {
  if (el.nodeName !== 'codeBlock' || el.getAttribute('language') !== MDX_FLOW_LANGUAGE)
    return false;
  const text = el.get(0);
  return text instanceof Y.XmlText && /^\s*(?:import|export)\b/.test(text.toString());
}

/** The end of a heading's section: the index of the next heading at the same
 *  level or higher, or the end of the fragment. */
function sectionEndIndex(fragment: Y.XmlFragment, heading: Y.XmlElement): number {
  const tops = fragment.toArray() as (Y.XmlElement | Y.XmlText)[];
  const start = tops.indexOf(heading);
  if (start < 0) return tops.length;
  const level = headingLevelOf(heading);
  for (let i = start + 1; i < tops.length; i++) {
    const el = tops[i];
    if (el instanceof Y.XmlElement && el.nodeName === 'heading' && headingLevelOf(el) <= level) {
      return i;
    }
  }
  return tops.length;
}

/** Remove `el` from whatever holds it. */
function deleteElement(fragment: Y.XmlFragment, el: Y.XmlElement): boolean {
  const parent = (el.parent as Y.XmlFragment | Y.XmlElement | null) ?? fragment;
  const idx = (parent.toArray() as unknown[]).indexOf(el);
  if (idx < 0) return false;
  parent.delete(idx, 1);
  // A list emptied by that delete is furniture nobody asked for.
  if (parent instanceof Y.XmlElement && isList(parent) && parent.length === 0) {
    deleteElement(fragment, parent);
  }
  return true;
}

/**
 * Apply a batch of block-addressed edits in one transaction.
 *
 * Edits are applied in order, and each is resolved against the doc as the
 * ones before it left it — so a batch may insert a heading and then insert
 * under it. Nothing throws: an edit naming a block that is gone reports
 * `unknown-block` and the rest of the batch still lands.
 */
export function applyBlockEdits(
  doc: Y.Doc,
  edits: readonly BlockEdit[],
  opts: ApplyBlockEditsOptions,
): ApplyBlockEditsResult {
  const outcomes: BlockEditOutcome[] = [];
  const fragment = getProseFragment(doc);

  doc.transact(() => {
    // Store the addresses the caller's outline read handed out BEFORE any
    // edit runs: that read wrote nothing, so a block it named by a derived
    // id has no `cwId` yet, and a replace keeps only a stored one.
    storeBlockAddresses(fragment);
    for (const edit of edits) {
      switch (edit.op) {
        case 'insert_at_end':
        case 'insert_under_heading': {
          if (edit.markdown.trim().length === 0) {
            outcomes.push({ op: edit.op, status: 'failed', error: 'empty' });
            break;
          }
          let at = fragment.length;
          if (edit.op === 'insert_under_heading') {
            const heading = findBlockById(fragment, edit.headingId);
            if (!heading) {
              outcomes.push({ op: edit.op, status: 'failed', error: 'unknown-block' });
              break;
            }
            if (heading.nodeName !== 'heading') {
              outcomes.push({ op: edit.op, status: 'failed', error: 'not-a-heading' });
              break;
            }
            at = sectionEndIndex(fragment, heading);
          }
          const created = insertBlocksMerging(fragment, at, edit.markdown, opts.parse);
          if (created.length === 0) {
            outcomes.push({ op: edit.op, status: 'failed', error: 'parse-failed' });
            break;
          }
          for (const el of created) claimSubtree(el, opts.author);
          outcomes.push({ op: edit.op, status: 'applied' });
          break;
        }
        case 'insert_before_block': {
          if (edit.markdown.trim().length === 0) {
            outcomes.push({ op: edit.op, status: 'failed', error: 'empty' });
            break;
          }
          const target = findBlockById(fragment, edit.blockId);
          if (!target) {
            outcomes.push({ op: edit.op, status: 'failed', error: 'unknown-block' });
            break;
          }
          const slot = splitBeforeBlock(fragment, target, opts.author, opts.moveOthers === true);
          if (slot.index === undefined) {
            outcomes.push({ op: edit.op, status: 'failed', error: slot.error ?? 'unknown-block' });
            break;
          }
          // NOT `insertBlocksMerging`: a slot opened in the middle of a run
          // has a list of ours on BOTH sides, and merging would grow the one
          // above rather than write between them — which is the end-placement
          // this op exists to escape, arrived at by a second route.
          const blocks = parseMarkdownBlocks(edit.markdown, opts.parse);
          if (blocks.length === 0) {
            outcomes.push({ op: edit.op, status: 'failed', error: 'parse-failed' });
            break;
          }
          for (const el of insertParsed(fragment, slot.index, blocks))
            claimSubtree(el, opts.author);
          outcomes.push({ op: edit.op, status: 'applied' });
          break;
        }
        case 'nest_blocks': {
          outcomes.push(nestBlocksOutcome(fragment, edit, opts.author, opts.moveOthers === true));
          break;
        }
        case 'replace_block':
        case 'delete_block': {
          const el = findBlockById(fragment, edit.blockId);
          if (!el) {
            outcomes.push({ op: edit.op, status: 'failed', error: 'unknown-block' });
            break;
          }
          const replacement = edit.op === 'replace_block' ? edit.markdown : null;
          // Emptying a block is `delete_block`, said out loud — for a proposal
          // as much as a direct edit. A model returning "" must not become a
          // redline striking a person's paragraph.
          if (replacement !== null && replacement.trim().length === 0) {
            outcomes.push({ op: edit.op, status: 'failed', error: 'empty' });
            break;
          }
          // A block with no words has nothing to protect and nothing a
          // proposal could strike, so it applies directly whoever owns it.
          // So does an image or a rule, unless a proposal was asked for.
          const asked = edit.op === 'replace_block' && edit.propose === true;
          const direct = holdsNoWords(el) || (isTextlessLeaf(el) && !asked);
          const owner = readBlockAuthor(el);
          const owned =
            owner === opts.author ||
            (owner !== undefined && opts.directAuthors?.includes(owner) === true);
          if ((asked || !owned) && !direct) {
            // Not ours (or no longer ours): propose it, in this transaction,
            // so a reader sees the batch land whole or not at all.
            const res = proposeEdit(fragment, el, replacement, opts);
            outcomes.push(
              'suggestionId' in res
                ? {
                    op: edit.op,
                    status: 'suggested',
                    suggestionId: res.suggestionId,
                    ...(el.nodeName === 'table'
                      ? { reason: TABLE_PROPOSED }
                      : res.reason
                        ? { reason: res.reason }
                        : {}),
                  }
                : { op: edit.op, status: 'failed', error: res.error, reason: res.reason },
            );
            break;
          }
          if (replacement === null) {
            const gone = deleteElement(fragment, el);
            outcomes.push(
              gone
                ? { op: edit.op, status: 'applied' }
                : { op: edit.op, status: 'failed', error: 'unknown-block' },
            );
            break;
          }
          const nested = takeNestedNotes(el);
          const written = writeReplacement(fragment, el, replacement, 'replace', opts.parse);
          if (typeof written === 'string') {
            outcomes.push({ op: edit.op, status: 'failed', error: written });
            break;
          }
          for (const made of written) claimSubtree(made, opts.author);
          restoreNestedNotes(fragment, written, nested);
          outcomes.push({ op: edit.op, status: 'applied' });
          break;
        }
      }
    }
    // Ids for everything just written, inside the same transaction: a reader
    // watching the doc must never see a block that has no address yet.
    storeBlockAddresses(fragment);
  }, opts.transactionOrigin ?? 'agent');

  return {
    applied: outcomes.filter((o) => o.status === 'applied').length,
    suggested: outcomes.filter((o) => o.status === 'suggested').length,
    failed: outcomes.filter((o) => o.status === 'failed').length,
    outcomes,
  };
}

/** Every block a given author still holds. The set an agent may edit
 *  directly, and the scope an in-place rewrite must stay inside. */
export function blocksAuthoredBy(doc: Y.Doc, author: string): Y.XmlElement[] {
  return addressableBlocks(getProseFragment(doc)).filter((el) => readBlockAuthor(el) === author);
}

/** Drop an author's claim on every block it holds, except the ids in `keep`.
 *  Used when a session ends and the agent should stop treating a doc's words
 *  as its own to rewrite. */
export function releaseAuthorship(
  doc: Y.Doc,
  author: string,
  origin: unknown = 'agent',
  keep: ReadonlySet<string> = new Set(),
): number {
  const held = blocksAuthoredBy(doc, author).filter((el) => {
    const id = readBlockId(el);
    return id === undefined || !keep.has(id);
  });
  if (held.length === 0) return 0;
  doc.transact(() => {
    for (const el of held) el.removeAttribute(BLOCK_AUTHOR_ATTR);
  }, origin);
  return held.length;
}
