import * as Y from 'yjs';
// Import from the leaf modules, never from the './prose.ts' barrel: prose.ts
// re-exports prose-batch.ts, which imports this module. Going through the
// barrel closes that loop, and the bundled client then evaluates this module
// while prose.ts's own bindings are still in their temporal dead zone.
import { resolveSingleFind } from './prose-blocks.ts';
import { type TextSlice, coveringInlineMarks, insertTextWithMarks } from './prose-edit.ts';
import { getProseFragment, resolveRelativePositionRaw, walkProse } from './prose-fragment.ts';
import { BLOCK_ID_ATTR } from './prose-identity.ts';
import { inlineMarkdownFromDelta, serializeBlockToMarkdown } from './prose-markdown.ts';
import { MDX_FLOW_LANGUAGE } from './prose-mdx.ts';
import {
  SUGGEST_DELETE_MARK,
  SUGGEST_INSERT_MARK,
  type SuggestionAttrs,
  readSuggestionAttrs,
} from './suggest.ts';

/**
 * Suggestion operations (redline-suggestions phase 2): the Yjs-level
 * registry + mutations behind list/accept/reject/resolve-all and the
 * suggestion-creation primitive.
 *
 * There is deliberately NO stored registry: suggestions ARE the marks. Every
 * operation re-scans the prose fragment for suggestion marks at execution
 * time, so ranges survive concurrent edits for free (marks travel with the
 * text — that's the point of mark-based storage; no RelativePositions to
 * re-resolve) and a sid that no longer exists — accepted by someone else a
 * moment ago, or dropped by an external rewrite — honestly reports
 * `not-found` instead of mutating stale offsets.
 *
 * All mutations transact under the same 'agent' origin the existing agent
 * edit tools use (findAndReplace, rewriteRange, block deletion): NOT
 * 'file-seed'/'file-watch', so the doc store's write-back observer flushes the
 * result to disk; not a browser-local origin, so a client Y.UndoManager with
 * default trackedOrigins never puts these transactions on a human's undo
 * stack (pinned by test).
 *
 * A PROPOSAL'S OFFERED TEXT IS MARKDOWN, and that is why the two creation
 * primitives below parse it by default while `findAndReplace` does not. A
 * proposal exists to be READ: it sits in the doc and in a margin card until
 * somebody answers it, so `[@Devi](speaker:B)` showing as brackets is the
 * reader's whole view of the change. The block-proposal path
 * (`suggest-blocks.ts`, via `applyBlockEdits`) already parses, so the same
 * change proposed by the other verb rendered as a tag — one product, two
 * answers, decided by which tool the agent reached for.
 *
 * And the literal characters were never durable anyway: the markdown
 * serializer does not escape them, so accepting a literal `[label](url)`
 * wrote real link syntax to the file and the next parse-from-disk turned it
 * into a link. The doc showed brackets, the file held a link, and a restart
 * settled it — which is the corruption family `prose-integrity.ts` exists to
 * report. Parsing at write time makes the live doc agree with the file it
 * will become.
 *
 * `parseInlineMarks: false` is still there for text that is somebody's words
 * rather than an agent's markup: a spoken correction carries whatever the
 * room said, and an asterisk in a transcript must not italicise half a note.
 */

export interface SuggestionAuthor {
  id: string;
  name: string;
  color: string;
}

export type SuggestionKind = 'insert' | 'delete' | 'replace';

/** One contiguous marked range of a suggestion, located at scan time. */
export interface SuggestionRange {
  node: Y.XmlText;
  /** Offset inside `node` — valid only until the next mutation. */
  offset: number;
  length: number;
  kind: 'insert' | 'delete';
  text: string;
  /** Innermost block the range lives inside (walkProse's notion). */
  block: Y.XmlElement | null;
  /** The range's own inline marks (link, bold, italic, code, strike), with
   *  the suggestion bookkeeping stripped out. Load-bearing for the preview:
   *  a proposal that only wraps words in a link has the SAME characters on
   *  both sides, and this is the only place the difference exists. */
  attributes: Record<string, unknown>;
  /** Start offset in the flattened doc text — stable ordering key. */
  docOffset: number;
}

export interface SuggestionScanEntry {
  attrs: SuggestionAttrs;
  ranges: SuggestionRange[];
}

/** Agent/UI-facing summary of one pending proposal. */
export interface SuggestionSummary {
  sid: string;
  author: SuggestionAuthor;
  kind: SuggestionKind;
  /** Human-readable preview: inserted text, deleted text, or `old → new`
   *  (truncated, single joined string — agent/MCP-facing). */
  snippet: string;
  /** Full (untruncated) inserted CHARACTERS — '' for a pure delete. The
   *  plain text of the offered run and nothing else: a proposal whose
   *  markdown parsed into marks reads `@Speaker A` here, one that did not
   *  reads `[@Speaker A](speaker:A)`, and that difference is what pins the
   *  parse. Render a card from `insertedPreview` instead. */
  insertedText: string;
  /** Full (untruncated) deleted characters — '' for a pure insert. */
  deletedText: string;
  /** The inserted side as a card should SHOW it — `insertedText`, except
   *  when a mark rather than a character is what changed. See
   *  {@link previewSides}. UI chrome rendering struck-old / underlined-new
   *  as separate spans reads this and `deletedPreview`. */
  insertedPreview: string;
  /** The deleted side as a card should show it. */
  deletedPreview: string;
  /** Accepted-state preview of the containing block. */
  blockContext: string;
  /** Creation time, epoch ms. */
  ts: number;
}

export type SuggestionOpResult = { ok: true } | { ok: false; error: 'not-found' };

export type SuggestReplaceResult =
  | { ok: true; sid: string }
  | {
      ok: false;
      error: 'no-match' | 'ambiguous' | 'match-in-pending-suggestion';
      candidates?: Array<{ docOffset: number; preview: string }>;
    }
  | InsideComponent;

export type SuggestRewriteRangeResult =
  | { ok: true; sid: string }
  | { ok: false; error: 'anchor-orphaned' | 'cross-block' }
  | InsideComponent;

/** A proposal refused because its words are an `.mdx` component's source. */
export interface InsideComponent {
  ok: false;
  error: 'inside-component';
  message: string;
}

/**
 * A pending proposal keeps the old words and the new ones in one text. The
 * component is built and drawn from that text, so `<Ferry stop="North" />`
 * would become `stop="NorthSouth"`, and words between two tags would be drawn
 * twice. Neither version is what anybody wrote, so a proposal inside a
 * component, an expression or an import is refused; a whole block still can
 * be proposed, since each of its two blocks holds one version.
 */
const INSIDE_COMPONENT: InsideComponent = {
  ok: false,
  error: 'inside-component',
  message:
    "These words are inside an .mdx component's source, which is built from its text, so a pending suggestion there would draw the old and new words together. Make the same edit without `suggest`, or say what you propose in a comment.",
};

/** Whether `block` holds the source of an `.mdx` construct. */
function isMdxSource(block: unknown): boolean {
  return (
    block instanceof Y.XmlElement &&
    block.nodeName === 'codeBlock' &&
    block.getAttribute('language') === MDX_FLOW_LANGUAGE
  );
}

/**
 * An op's attributes with the two suggestion marks (and any null-valued
 * leftovers) removed — what is left is the text's REAL inline marks.
 */
function withoutSuggestionMarks(
  attrs: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (k === SUGGEST_INSERT_MARK || k === SUGGEST_DELETE_MARK) continue;
    if (v == null) continue;
    out[k] = v;
  }
  return out;
}

/**
 * Scan the fragment for suggestion marks, grouped by sid. Ranges come back
 * in doc order. Attrs are taken from the first range seen for a sid (all
 * ranges of one proposal are written with identical attrs).
 */
export function scanSuggestions(fragment: Y.XmlFragment): Map<string, SuggestionScanEntry> {
  const out = new Map<string, SuggestionScanEntry>();
  const { segments } = walkProse(fragment);
  for (const seg of segments) {
    let offset = 0;
    const delta = seg.node.toDelta() as Array<{
      insert?: string;
      attributes?: Record<string, unknown>;
    }>;
    for (const op of delta) {
      if (typeof op.insert !== 'string') continue;
      const length = op.insert.length;
      // An op carrying BOTH marks is nonsensical (text can't be both
      // proposed-new and proposed-removed); treat insert as authoritative.
      const insAttrs = readSuggestionAttrs(op.attributes?.[SUGGEST_INSERT_MARK]);
      const delAttrs = insAttrs ? null : readSuggestionAttrs(op.attributes?.[SUGGEST_DELETE_MARK]);
      const attrs = insAttrs ?? delAttrs;
      if (attrs) {
        let entry = out.get(attrs.sid);
        if (!entry) {
          entry = { attrs, ranges: [] };
          out.set(attrs.sid, entry);
        }
        entry.ranges.push({
          node: seg.node,
          offset,
          length,
          kind: insAttrs ? 'insert' : 'delete',
          text: op.insert,
          attributes: withoutSuggestionMarks(op.attributes),
          block: seg.block,
          docOffset: seg.docOffset + offset,
        });
      }
      offset += length;
    }
  }
  return out;
}

function truncate(text: string, max = 80): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** Accepted-state preview of a range's containing block. */
function blockContextOf(range: SuggestionRange | undefined): string {
  const block = range?.block;
  if (!block) return '';
  try {
    return truncate(serializeBlockToMarkdown(block), 100);
  } catch {
    return '';
  }
}

function kindOf(entry: SuggestionScanEntry): SuggestionKind {
  const hasInsert = entry.ranges.some((r) => r.kind === 'insert');
  const hasDelete = entry.ranges.some((r) => r.kind === 'delete');
  if (hasInsert && hasDelete) return 'replace';
  return hasInsert ? 'insert' : 'delete';
}

/** Full (untruncated) text of one kind's ranges, joined in doc order. */
function joinedText(entry: SuggestionScanEntry, kind: 'insert' | 'delete'): string {
  return entry.ranges
    .filter((r) => r.kind === kind)
    .map((r) => r.text)
    .join('');
}

/** One kind's ranges re-emitted as markdown — the spelling the .md file will
 *  hold once the proposal is answered. */
function markedText(entry: SuggestionScanEntry, kind: 'insert' | 'delete'): string {
  return inlineMarkdownFromDelta(
    entry.ranges
      .filter((r) => r.kind === kind)
      .map((r) => ({ insert: r.text, attributes: r.attributes })),
  );
}

/**
 * One side's mark STRUCTURE: the sequence of mark sets its runs carry, each
 * set flattened to a sorted `key=value` string, with consecutive equal ones
 * collapsed and empty runs skipped.
 *
 * A sequence rather than a set, because where a mark sits is part of the
 * proposal. `[alpha](/x) beta → alpha [beta](/x)` moves a link without
 * adding or dropping one: the two sides hold the same single mark, and a set
 * comparison calls that unchanged and shows neither side's syntax. The
 * sequence reads `[link, plain]` against `[plain, link]` and does not.
 *
 * Lengths are deliberately absent: the words are free to change under a mark
 * that stays put, which is exactly the case that should keep reading as
 * words. Consecutive runs are collapsed so that a side split into two ops by
 * a node boundary compares equal to the same text in one.
 */
function markShape(entry: SuggestionScanEntry, kind: 'insert' | 'delete'): string[] {
  const shape: string[] = [];
  for (const range of entry.ranges) {
    if (range.kind !== kind || range.text === '') continue;
    const key = Object.entries(range.attributes)
      .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
      .sort()
      .join(' ');
    if (shape[shape.length - 1] !== key) shape.push(key);
  }
  return shape;
}

/** Do the two sides carry different inline marks, or the same ones in
 *  different places? */
function marksDiffer(entry: SuggestionScanEntry): boolean {
  const deleted = markShape(entry, 'delete');
  const inserted = markShape(entry, 'insert');
  return deleted.length !== inserted.length || deleted.some((m, i) => m !== inserted[i]);
}

/**
 * The two sides as a card should SHOW them.
 *
 * Plain text, except where plain text would hide part of the proposal. An
 * agent that wraps words in a link — or tags them with a speaker, or bolds
 * them — changes a MARK, and `insertedText` is the CHARACTERS: accept that
 * proposal and the .md file gains a link the card never showed. So when the
 * two sides' marks differ, both sides are spelled in the doc's own markdown
 * instead: `the Riverbend office → [the Harborlight office](/docs/harborlight)`.
 *
 * The MARKS decide it, not the characters. The first rule here fired only
 * when the two sides' characters were equal, which covered the pure
 * link-wrap and missed the commoner shape — a proposal that changes the
 * words AND links them, whose card read "the Riverbend office → the
 * Harborlight office" with the link nowhere on it. Equal characters are one
 * case of differing marks, not the test for them.
 *
 * Markdown rather than a caption, and that is the deliberate half. It needs
 * no word like "link:" to say what it is, it is exactly the text the .md file
 * will carry once the proposal is accepted (so a reader can check the file),
 * and one rule covers every mark — a link, a speaker tag, `**bold**` — where
 * a caption would need a vocabulary.
 *
 * The same marks in the same places keep the raw text, so an ordinary word
 * change reads exactly as it did, and so does one made inside a span that
 * was already linked: nothing about the link is being proposed, so nothing
 * about it belongs on the card.
 *
 * With one floor under that, which is where this rule started: if the
 * CHARACTERS are equal, the raw text is two identical sides and a card built
 * from it shows no proposal at all — so any difference in markdown is spelled
 * out, including a mark boundary that moved inside an unchanged phrase
 * (`[alpha beta](/x) gamma → [alpha](/x) beta gamma`). The known gap is that
 * same shift WITH a word change alongside it, which the shape test reads as
 * marks unmoved; narrowing it costs the case above, where a mark sits inside
 * the range and only the words are being proposed.
 */
function previewSides(entry: SuggestionScanEntry): { deleted: string; inserted: string } {
  const deleted = joinedText(entry, 'delete');
  const inserted = joinedText(entry, 'insert');
  const mdDeleted = markedText(entry, 'delete');
  const mdInserted = markedText(entry, 'insert');
  const hidden = deleted === inserted && mdDeleted !== mdInserted;
  if (!marksDiffer(entry) && !hidden) return { deleted, inserted };
  return { deleted: mdDeleted, inserted: mdInserted };
}

function snippetOf(entry: SuggestionScanEntry): string {
  const { deleted, inserted } = previewSides(entry);
  switch (kindOf(entry)) {
    case 'insert':
      return truncate(inserted);
    case 'delete':
      return truncate(deleted);
    case 'replace':
      return `${truncate(deleted, 40)} → ${truncate(inserted, 40)}`;
  }
}

/** All pending proposals in the doc, in doc order. */
export function listSuggestions(doc: Y.Doc): SuggestionSummary[] {
  const scan = scanSuggestions(getProseFragment(doc));
  const summaries: Array<SuggestionSummary & { order: number }> = [];
  for (const [sid, entry] of scan) {
    const first = entry.ranges[0];
    const preview = previewSides(entry);
    summaries.push({
      sid,
      author: {
        id: entry.attrs.authorId,
        name: entry.attrs.authorName,
        color: entry.attrs.authorColor,
      },
      kind: kindOf(entry),
      snippet: snippetOf(entry),
      insertedText: joinedText(entry, 'insert'),
      deletedText: joinedText(entry, 'delete'),
      insertedPreview: preview.inserted,
      deletedPreview: preview.deleted,
      blockContext: blockContextOf(first),
      ts: entry.attrs.ts,
      order: first?.docOffset ?? 0,
    });
  }
  summaries.sort((a, b) => a.order - b.order);
  return summaries.map(({ order: _order, ...rest }) => rest);
}

/** Total character count of every Y.XmlText descendant of `el`. */
function totalTextLength(el: Y.XmlElement): number {
  let n = 0;
  for (const child of el.toArray()) {
    if (child instanceof Y.XmlText) n += child.length;
    else if (child instanceof Y.XmlElement) n += totalTextLength(child);
  }
  return n;
}

/**
 * Remove blocks that a suggestion resolution emptied, so accepting a
 * whole-block deletion (or rejecting a whole-block insertion) leaves no
 * empty shell — same policy as the block-deletion API, applied at the point
 * the emptiness is created. Cascades upward: an emptied paragraph inside a
 * listItem takes the now-empty listItem (and a now-empty list) with it.
 * Must run inside the caller's transact.
 */
function removeEmptiedBlocks(blocks: Set<Y.XmlElement>): void {
  for (const block of blocks) {
    let node: Y.XmlElement = block;
    while (true) {
      if (totalTextLength(node) > 0) break;
      const parent = node.parent;
      if (!(parent instanceof Y.XmlFragment) && !(parent instanceof Y.XmlElement)) break;
      const idx = parent.toArray().indexOf(node);
      if (idx < 0) break; // already removed via an earlier cascade
      parent.delete(idx, 1);
      if (!(parent instanceof Y.XmlElement)) break; // reached the fragment
      node = parent;
    }
  }
}

/** Is `el` this block, or an ancestor of it? */
function holds(el: Y.XmlElement, block: Y.XmlElement): boolean {
  for (let node: unknown = block; node instanceof Y.XmlElement; node = node.parent) {
    if (node === el) return true;
  }
  return false;
}

/**
 * A BLOCK'S IDENTITY SURVIVES ITS REPLACEMENT BEING ACCEPTED.
 *
 * A whole-block proposal strikes the old block's text and puts the offered
 * block right after it, so accepting empties the old one and `removeEmptiedBlocks`
 * takes it away — leaving the replacement under an id nothing else in the
 * product has ever seen. Everything that addresses a block by id is keyed on
 * the OLD one: a meeting's claim on the heading it is writing under, the
 * heading memory that decides whether to open a topic, a comment anchored to
 * the block. Accepting a heading rename mid-meeting used to orphan all three,
 * and the meeting opened a second topic beside the heading it had just
 * renamed (caught by the independent review of the rename PR, then measured).
 *
 * So the emptied block hands its id to the replacement standing in its place.
 * Only on ACCEPT, and only when the very next sibling is a block this same
 * suggestion inserted — a plain whole-block deletion leaves nothing to carry
 * the id, and a reject empties the offered blocks instead, where the original
 * is still there holding its own.
 *
 * The duplicate id this creates lives inside the caller's transaction and is
 * gone before it commits, because the block it came from is deleted next.
 */
function handOverBlockIds(emptied: Set<Y.XmlElement>, inserted: Set<Y.XmlElement>): void {
  for (const block of emptied) {
    if (totalTextLength(block) > 0) continue;
    const id = block.getAttribute(BLOCK_ID_ATTR);
    if (typeof id !== 'string' || id.length === 0) continue;
    const parent = block.parent;
    if (!(parent instanceof Y.XmlFragment) && !(parent instanceof Y.XmlElement)) continue;
    const siblings = parent.toArray();
    const next = siblings[siblings.indexOf(block) + 1];
    if (!(next instanceof Y.XmlElement)) continue;
    let carries = false;
    for (const ins of inserted) if (holds(next, ins)) carries = true;
    if (carries) next.setAttribute(BLOCK_ID_ATTR, id);
  }
}

function resolveOne(
  doc: Y.Doc,
  sid: string,
  action: 'accept' | 'reject',
  transactionOrigin: unknown,
): SuggestionOpResult {
  const fragment = getProseFragment(doc);
  const entry = scanSuggestions(fragment).get(sid);
  if (!entry) return { ok: false, error: 'not-found' };

  // Group ranges per node and apply in DESCENDING offset order so text
  // deletions don't shift the offsets of ranges we haven't touched yet.
  const byNode = new Map<Y.XmlText, SuggestionRange[]>();
  for (const r of entry.ranges) {
    const list = byNode.get(r.node) ?? [];
    list.push(r);
    byNode.set(r.node, list);
  }
  const affectedBlocks = new Set<Y.XmlElement>();
  const insertedBlocks = new Set<Y.XmlElement>();
  for (const r of entry.ranges) {
    if (r.block) affectedBlocks.add(r.block);
    if (r.block && r.kind === 'insert') insertedBlocks.add(r.block);
  }

  doc.transact(() => {
    for (const ranges of byNode.values()) {
      ranges.sort((a, b) => b.offset - a.offset);
      for (const r of ranges) {
        const keep = action === 'accept' ? r.kind === 'insert' : r.kind === 'delete';
        if (keep) {
          const mark = r.kind === 'insert' ? SUGGEST_INSERT_MARK : SUGGEST_DELETE_MARK;
          r.node.format(r.offset, r.length, { [mark]: null });
        } else {
          r.node.delete(r.offset, r.length);
        }
      }
    }
    if (action === 'accept') handOverBlockIds(affectedBlocks, insertedBlocks);
    removeEmptiedBlocks(affectedBlocks);
  }, transactionOrigin);
  return { ok: true };
}

/**
 * Accept a proposal: suggestInsert marks are stripped (the text becomes
 * real), suggestDelete text is deleted. A block fully emptied by the
 * deletion is removed — no empty shell. Missing sid → not-found (also the
 * correct answer to the double-accept race).
 */
export function acceptSuggestion(
  doc: Y.Doc,
  sid: string,
  opts?: { transactionOrigin?: unknown },
): SuggestionOpResult {
  return resolveOne(doc, sid, 'accept', opts?.transactionOrigin ?? 'agent');
}

/**
 * Reject a proposal: suggestInsert text is deleted, suggestDelete marks are
 * stripped — restoring exactly the pre-suggestion text. A block that was
 * entirely a proposed insertion is removed.
 */
export function rejectSuggestion(
  doc: Y.Doc,
  sid: string,
  opts?: { transactionOrigin?: unknown },
): SuggestionOpResult {
  return resolveOne(doc, sid, 'reject', opts?.transactionOrigin ?? 'agent');
}

/**
 * The sids a resolve-all would act on, in the order it would act on them.
 *
 * Split out so a caller that must YIELD between resolutions — the server's
 * `DocEditOps.resolveAllSuggestions`, which cannot hold the event loop for the
 * length of a whole doc — selects exactly what this function's own loop below
 * selects, in exactly the same order. Two copies of this filter would be two
 * chances for a resolve-all to mean different things depending on which entry
 * point asked, and ordering is load-bearing: `handOverBlockIds` reads the
 * sibling that follows an emptied block, so the sequence decides which block
 * keeps which id.
 */
export function suggestionsToResolve(doc: Y.Doc, opts: { authorId?: string }): string[] {
  const scan = scanSuggestions(getProseFragment(doc));
  const sids: string[] = [];
  for (const [sid, entry] of scan) {
    if (opts.authorId != null && entry.attrs.authorId !== opts.authorId) continue;
    sids.push(sid);
  }
  return sids;
}

/**
 * Accept or reject every pending proposal (optionally one author's).
 *
 * Synchronous, and stays that way: the client runs this against a local doc
 * where there is no event loop to protect. The SERVER goes through
 * `suggestionsToResolve` plus one `resolveOne` per sid instead, so it can hand
 * the loop back between them — see `packages/server/src/event-loop.ts` for why
 * an unyielded pass here took prod down for ten minutes.
 */
export function resolveAllSuggestions(
  doc: Y.Doc,
  opts: { action: 'accept' | 'reject'; authorId?: string; transactionOrigin?: unknown },
): { ok: true; resolved: number; sids: string[] } {
  const sids = suggestionsToResolve(doc, opts);
  const resolvedSids: string[] = [];
  for (const sid of sids) {
    // Each resolution rescans, so earlier mutations can't stale-out later
    // sids' offsets; a sid another actor raced away just skips.
    const res = resolveOne(doc, sid, opts.action, opts.transactionOrigin ?? 'agent');
    if (res.ok) resolvedSids.push(sid);
  }
  return { ok: true, resolved: resolvedSids.length, sids: resolvedSids };
}

/**
 * The marks a proposed replacement must carry, so that accepting it produces
 * exactly what the direct edit path would have produced.
 *
 * Both paths now read the marks off the text being REPLACED
 * (`coveringInlineMarks`) rather than relying on Yjs' left-inheritance, which
 * answers with whatever precedes the match and therefore dropped the marks of
 * any span the match started at. Call this BEFORE mutating: `format(…,
 * {suggestDelete})` rewrites the delta.
 *
 * A zero-length range (a pure insertion at a point) has no replaced text to
 * read, so it keeps the old positional answer.
 */
function markedAttrsForSlices(
  slices: TextSlice[],
  fallback: { node: Y.XmlText; offset: number },
): Record<string, unknown> {
  const total = slices.reduce((n, s) => n + Math.max(0, s.length), 0);
  if (total === 0) return inlineAttrsAt(fallback.node, fallback.offset);
  return coveringInlineMarks(slices).attributes;
}

/**
 * Inline-mark attributes carried by the character at `offset`, with the
 * suggestion marks stripped out.
 *
 * An offset past the end falls back to the last op's marks, matching the
 * left-inheritance Yjs would have applied to an unattributed insert.
 */
function inlineAttrsAt(node: Y.XmlText, offset: number): Record<string, unknown> {
  const strip = withoutSuggestionMarks;
  const delta = node.toDelta() as Array<{
    insert?: string;
    attributes?: Record<string, unknown>;
  }>;
  let cursor = 0;
  let last: Record<string, unknown> | undefined;
  for (const op of delta) {
    if (typeof op.insert !== 'string' || op.insert.length === 0) continue;
    last = op.attributes;
    if (offset < cursor + op.insert.length) return strip(op.attributes);
    cursor += op.insert.length;
  }
  return strip(last);
}

let sidCounter = 0;

export function newSid(): string {
  sidCounter = (sidCounter + 1) % 36 ** 4;
  return `s-${Date.now().toString(36)}-${sidCounter.toString(36)}${Math.random()
    .toString(36)
    .slice(2, 6)}`;
}

/**
 * The suggestion-creation primitive: resolve a find-range with the SAME
 * matching machinery findAndReplace uses (resolveSingleFind — extracted, not
 * duplicated), then apply the replacement AS a proposal — matched text marked
 * suggestDelete, replacement inserted with suggestInsert, one shared sid,
 * author from the caller. The accepted state (serialization) is unchanged
 * until someone accepts. An empty `replace` yields a pure deletion proposal.
 *
 * The find deliberately refuses to match inside another proposal's pending
 * `suggestInsert` text: anchoring proposal B onto text proposal A only
 * proposes means rejecting A silently takes B's target with it. Text marked
 * `suggestDelete` is still accepted state and remains a legal target.
 */
export function suggestReplace(
  doc: Y.Doc,
  opts: {
    find: string;
    replace: string;
    contextBefore?: string;
    contextAfter?: string;
    /** 1-indexed. When omitted, requires a unique match. */
    occurrence?: number;
    /**
     * Read markdown syntax in `replace` as marks (a link, bold, italic,
     * code, strike) rather than as characters. DEFAULTS TO TRUE here, unlike
     * `findAndReplace`, and see the module header for why. Pass `false` for
     * text that is somebody's words rather than an agent's markdown — the
     * spoken-correction path does.
     */
    parseInlineMarks?: boolean;
    author: SuggestionAuthor;
    /** Creation timestamp override (epoch ms). Defaults to Date.now(). */
    ts?: number;
    transactionOrigin?: unknown;
  },
): SuggestReplaceResult {
  const fragment = getProseFragment(doc);
  const resolved = resolveSingleFind(fragment, { ...opts, excludePendingSuggestions: true });
  if (!resolved.ok) {
    if (resolved.error === 'ambiguous') {
      return { ok: false, error: 'ambiguous', candidates: resolved.candidates };
    }
    return { ok: false, error: resolved.error };
  }
  const { segment, offsetInNode, length } = resolved.match;
  if (isMdxSource(segment.block)) return INSIDE_COMPONENT;
  // Read the replaced text's marks BEFORE the suggestDelete format rewrites
  // the delta, so the proposal carries the same bold/italic/code/link the
  // direct edit path would have inherited.
  const inherited = markedAttrsForSlices([{ node: segment.node, offset: offsetInNode, length }], {
    node: segment.node,
    offset: offsetInNode,
  });
  const sid = newSid();
  // Attribute types are load-bearing (the Yjs heading-level learnings):
  // four strings + a NUMBER ts, exactly what readers expect.
  const attrs: SuggestionAttrs = {
    sid,
    authorId: opts.author.id,
    authorName: opts.author.name,
    authorColor: opts.author.color,
    ts: opts.ts ?? Date.now(),
  };
  doc.transact(() => {
    segment.node.format(offsetInNode, length, { [SUGGEST_DELETE_MARK]: attrs });
    insertTextWithMarks(segment.node, offsetInNode + length, opts.replace, {
      parseInlineMarks: opts.parseInlineMarks !== false,
      attributes: { ...inherited, [SUGGEST_INSERT_MARK]: attrs },
    });
  }, opts.transactionOrigin ?? 'agent');
  return { ok: true, sid };
}

/**
 * The anchor-based suggestion-creation primitive — the `rewrite_thread_region`
 * twin of `suggestReplace`. Resolves the SAME pair of Y.RelativePositions
 * `rewriteRange` uses (immune to concurrent edits, no offset re-derivation),
 * then applies the rewrite AS a proposal instead of a direct edit: the
 * anchored range is marked `suggestDelete` (not deleted), the replacement is
 * inserted marked `suggestInsert`, one shared sid, author from the caller.
 * Mirrors `rewriteRange`'s three cases:
 *   1. same Y.XmlText → format in place, insert the replacement right after.
 *   2. multiple Y.XmlTexts inside the SAME block (a mark boundary) → format
 *      every touched segment, insert the replacement into the FIRST touched
 *      node at the start offset — matching where `rewriteRange` inserts, so
 *      accepting the proposal reproduces exactly what an immediate
 *      `rewriteRange` call would have produced.
 *   3. spans multiple blocks → rejected (`cross-block`), same as `rewriteRange`.
 * An empty `replacement` yields a pure deletion proposal.
 */
export function suggestRewriteRange(
  doc: Y.Doc,
  opts: {
    startRel: Uint8Array;
    endRel: Uint8Array;
    replacement: string;
    /**
     * Read markdown syntax in `replacement` as marks (a link, bold, italic,
     * code, strike) rather than as characters. DEFAULTS TO TRUE here, unlike
     * `findAndReplace`, and see the module header for why. Pass `false` for
     * text that is somebody's words rather than an agent's markdown — the
     * spoken-correction path does.
     */
    parseInlineMarks?: boolean;
    author: SuggestionAuthor;
    /** Creation timestamp override (epoch ms). Defaults to Date.now(). */
    ts?: number;
    transactionOrigin?: unknown;
  },
): SuggestRewriteRangeResult {
  const start = resolveRelativePositionRaw(doc, opts.startRel);
  const end = resolveRelativePositionRaw(doc, opts.endRel);
  if (!start || !end) return { ok: false, error: 'anchor-orphaned' };
  if (isMdxSource(start.node.parent) || isMdxSource(end.node.parent)) return INSIDE_COMPONENT;
  const parseInlineMarks = opts.parseInlineMarks !== false;

  const sid = newSid();
  const attrs: SuggestionAttrs = {
    sid,
    authorId: opts.author.id,
    authorName: opts.author.name,
    authorColor: opts.author.color,
    ts: opts.ts ?? Date.now(),
  };

  if (start.node === end.node) {
    const from = Math.min(start.offset, end.offset);
    const to = Math.max(start.offset, end.offset);
    const inherited = markedAttrsForSlices(
      [{ node: start.node, offset: from, length: to - from }],
      {
        node: start.node,
        offset: from,
      },
    );
    doc.transact(() => {
      if (to > from) {
        start.node.format(from, to - from, { [SUGGEST_DELETE_MARK]: attrs });
      }
      insertTextWithMarks(start.node, to, opts.replacement, {
        parseInlineMarks,
        attributes: { ...inherited, [SUGGEST_INSERT_MARK]: attrs },
      });
    }, opts.transactionOrigin ?? 'agent');
    return { ok: true, sid };
  }

  // Cross-node. Walk the flattened fragment, locate the block each anchor is
  // in, and bail if they're in different blocks (same restriction rewriteRange
  // applies — joining blocks is out of scope for a text-range tool).
  const fragment = getProseFragment(doc);
  const { segments } = walkProse(fragment);
  const startSeg = segments.find((s) => s.node === start.node);
  const endSeg = segments.find((s) => s.node === end.node);
  if (!startSeg || !endSeg) return { ok: false, error: 'anchor-orphaned' };
  if (!startSeg.block || startSeg.block !== endSeg.block) {
    return { ok: false, error: 'cross-block' };
  }

  const firstSeg = startSeg.docOffset <= endSeg.docOffset ? startSeg : endSeg;
  const lastSeg = firstSeg === startSeg ? endSeg : startSeg;
  const firstOffset = firstSeg === startSeg ? start.offset : end.offset;
  const lastOffset = lastSeg === endSeg ? end.offset : start.offset;
  const blockSegments = segments.filter((s) => s.block === startSeg.block);
  const firstIdx = blockSegments.indexOf(firstSeg);
  const lastIdx = blockSegments.indexOf(lastSeg);
  const touched = blockSegments.slice(firstIdx, lastIdx + 1);

  const inherited = markedAttrsForSlices(
    touched.map((seg, i) => ({
      node: seg.node,
      offset: i === 0 ? firstOffset : 0,
      length: (i === touched.length - 1 ? lastOffset : seg.length) - (i === 0 ? firstOffset : 0),
    })),
    { node: touched[0]!.node, offset: firstOffset },
  );
  doc.transact(() => {
    for (let i = 0; i < touched.length; i++) {
      const seg = touched[i]!;
      const from = i === 0 ? firstOffset : 0;
      const to = i === touched.length - 1 ? lastOffset : seg.length;
      if (to > from) seg.node.format(from, to - from, { [SUGGEST_DELETE_MARK]: attrs });
    }
    insertTextWithMarks(touched[0]!.node, firstOffset, opts.replacement, {
      parseInlineMarks,
      attributes: { ...inherited, [SUGGEST_INSERT_MARK]: attrs },
    });
  }, opts.transactionOrigin ?? 'agent');
  return { ok: true, sid };
}
