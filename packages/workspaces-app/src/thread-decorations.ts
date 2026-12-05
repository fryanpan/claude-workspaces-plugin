import { BLOCK_IDENTITY_ATTRS } from '@claude-workspaces/core/prose';
import { Extension } from '@tiptap/core';
import { Fragment, type Node as ProseNode } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import type { EditorState, Transaction } from '@tiptap/pm/state';
import { type Mappable, ReplaceStep, StepMap } from '@tiptap/pm/transform';
import type { EditorView } from '@tiptap/pm/view';
import { Decoration, DecorationSet } from '@tiptap/pm/view';

/**
 * Thread highlight decorations.
 *
 * Renders inline background highlights for every resolved text-range anchor
 * in the doc, plus a brighter pulse when the user clicks a specific thread
 * in the side panel. Updates are driven by a `setThreadRanges` tr meta.
 */

export interface ThreadRange {
  id: string;
  from: number;
  to: number;
  status: 'open' | 'resolved';
  /**
   * What the thread is (`thread-kind.ts`), so the highlight can carry the
   * same glyph as the card: `question` for an open review item, `answered`
   * once it has been, `resolved` for a closed thread. Absent means a plain
   * comment.
   */
  kind?: 'comment' | 'question' | 'answered' | 'resolved';
  /** Changed since the reader last looked — a red dot on the glyph. */
  isNew?: boolean;
}

/**
 * A comment card to render IN THE FLOW, under the block its thread is
 * anchored in — the mobile inline comment surface.
 *
 * Only the id and the node travel: the position comes from the thread's own
 * `ThreadRange`, which this plugin already maps through every transaction. A
 * second set of positions would drift from the highlight it is supposed to
 * sit under.
 */
export interface InlineCardSpec {
  id: string;
  el: HTMLElement;
}

const META_KEY = 'threadDecorations';
interface Meta {
  ranges?: ThreadRange[];
  activeId?: string | null;
  pulseId?: string | null;
  inlineCards?: InlineCardSpec[];
  pending?: PendingRange | null;
}

/**
 * The text a comment is being written about, before it is a thread.
 *
 * The editor's own selection is what showed it, and that selection is gone the
 * moment the composer takes the caret — on iOS at once, so the words scrolled
 * back into view with nothing on them (owner, 2026-09-11: "it's no longer
 * highlighted, so I can't tell what I had selected for commenting"). A
 * decoration does not belong to focus, so it stays until the composer posts or
 * closes.
 */
export interface PendingRange {
  from: number;
  to: number;
}

export const threadDecorationsKey = new PluginKey<State>('thread-decorations');

interface State {
  ranges: ThreadRange[];
  activeId: string | null;
  pulseId: string | null;
  inlineCards: InlineCardSpec[];
  pending: PendingRange | null;
  deco: DecorationSet;
}

/**
 * ONE shared spec object, deliberately hoisted.
 *
 * `WidgetType.eq` is `toDOM == other.toDOM && compareObjs(spec, other.spec)`,
 * and `compareObjs` compares own properties with `===`. A spec built inline
 * would carry a FRESH `stopEvent` closure on every rebuild, so every
 * transaction would declare the widget changed and rebuild the widget view
 * around the card. (Under happy-dom the card's DOM survives that either way,
 * so this is churn avoided by construction rather than a bug with a
 * regression test behind it — see the inline-card suite, where the
 * detach-detector could not be made non-vacuous.)
 *
 * `stopEvent`: everything inside the card (the reply box, Resolve, the fold
 * tap) is the card's business; ProseMirror must not treat any of it as
 * editing the document.
 */
const INLINE_CARD_SPEC = { side: 1, stopEvent: () => true, ignoreSelection: true };

/**
 * One widget type per card element, kept for as long as the element lives.
 *
 * `eq` is not enough for ProseMirror to leave a card where it is: a widget
 * whose `toDOM` is a node is reused only when it is the very same
 * decoration, or when that node is out of the page — and a live card never
 * is. So every rebuild here, which is every keystroke, made a new view for
 * all 40 inline cards and put each one back, and typing on a phone took
 * seconds a letter. A function `toDOM` with a `key` is reused by key; the key
 * changes when the card is rebuilt, so a new card still replaces the old one.
 */
let nextCardKey = 0;
const cardWidgets = new WeakMap<HTMLElement, { toDOM: () => HTMLElement; spec: object }>();
function cardWidget(card: HTMLElement): { toDOM: () => HTMLElement; spec: object } {
  let w = cardWidgets.get(card);
  if (!w) {
    w = { toDOM: () => card, spec: { ...INLINE_CARD_SPEC, key: `inline-card-${nextCardKey++}` } };
    cardWidgets.set(card, w);
  }
  return w;
}

/**
 * The position just after the top-level block containing `pos` — where an
 * in-flow card belongs, the way a GitHub PR comment sits under its hunk.
 * Inside the block would put the card in the middle of a paragraph's text.
 */
function afterBlockAt(doc: ProseNode, pos: number): number {
  const clamped = Math.max(0, Math.min(pos, doc.content.size));
  const $p = doc.resolve(clamped);
  return $p.depth >= 1 ? $p.after(1) : clamped;
}

/**
 * How positions move through `tr`, read off what the change DID rather than
 * how it was written.
 *
 * A remote update reaches the editor as one step that replaces the whole
 * document (`y-prosemirror`'s `_typeChanged`), and that step's own map sends
 * every position to one end of the doc or the other. Mapped through it, every
 * highlight collapses to zero width and is dropped, and each in-flow card goes
 * with its highlight — for the one view update between the remote step and the
 * re-read of the anchors that follows it. That one update is enough to take a
 * card out of the document: the reply box inside it loses the caret, the iPad
 * keyboard goes down, and the reader's next words land in the doc (an agent
 * editing while Bryan typed a reply, 2026-11-01).
 *
 * So a whole-document replace is mapped through the span that actually
 * differs between the two documents, which is exactly what a step written for
 * the change would have said. Every other transaction keeps its own mapping:
 * a local keystroke's map is precise about which side of an edge it landed,
 * and a diff of two documents cannot be.
 *
 * The diff ignores the block-identity attributes (`cwId`, `cwAuthor`). The
 * first read of a doc's outline mints an id on every block at once, so the
 * page gets a whole-document replace in which every block differs only by an
 * attribute that is never drawn; diffed as it stands, that span is the whole
 * document and the cards went with it (a lead reading the outline while
 * Bryan typed a reply, 2026-11-04).
 */
export function effectiveMapping(tr: Transaction): Mappable {
  const step = tr.steps.length === 1 ? tr.steps[0] : undefined;
  if (!(step instanceof ReplaceStep)) return tr.mapping;
  if (step.from !== 0 || step.to !== tr.before.content.size) return tr.mapping;
  const before = withoutIdentity(tr.before.content);
  const after = withoutIdentity(tr.doc.content);
  const start = before.findDiffStart(after);
  if (start === null) return StepMap.empty;
  const end = before.findDiffEnd(after) ?? { a: before.size, b: after.size };
  // Repeated content lets the two scans cross (`aa` → `aaa`): push both ends
  // out by the overlap so the span is never negative.
  const overlap = Math.max(0, start - Math.min(end.a, end.b));
  return new StepMap([start, end.a + overlap - start, end.b + overlap - start]);
}

/** `frag` with every block's identity attributes cleared. Sizes are
 *  unchanged, so a position in it is the same position in `frag`. */
function withoutIdentity(frag: Fragment): Fragment {
  let changed = false;
  const out: ProseNode[] = [];
  frag.forEach((node) => {
    const next = nodeWithoutIdentity(node);
    if (next !== node) changed = true;
    out.push(next);
  });
  return changed ? Fragment.from(out) : frag;
}

function nodeWithoutIdentity(node: ProseNode): ProseNode {
  if (node.isText || node.isLeaf) return node;
  const content = withoutIdentity(node.content);
  const held = BLOCK_IDENTITY_ATTRS.some((k) => node.attrs[k] != null);
  if (!held && content === node.content) return node;
  if (!held) return node.type.create(node.attrs, content, node.marks);
  const attrs: Record<string, unknown> = { ...node.attrs };
  for (const k of BLOCK_IDENTITY_ATTRS) if (k in attrs) attrs[k] = null;
  return node.type.create(attrs, content, node.marks);
}

function buildDecos(
  doc: ProseNode,
  ranges: ThreadRange[],
  activeId: string | null,
  pulseId: string | null,
  inlineCards: InlineCardSpec[],
  pending: PendingRange | null,
): DecorationSet {
  const decos: Decoration[] = [];
  const docSize = doc.content.size;
  if (pending) {
    const from = Math.max(0, Math.min(pending.from, docSize));
    const to = Math.max(0, Math.min(pending.to, docSize));
    if (from < to) decos.push(Decoration.inline(from, to, { class: 'comment-pending' }));
  }
  const cardFor = new Map(inlineCards.map((c) => [c.id, c.el]));
  for (const r of ranges) {
    const from = Math.max(0, Math.min(r.from, docSize));
    const to = Math.max(0, Math.min(r.to, docSize));
    if (from >= to) continue;
    const classes = ['thread-range'];
    // A resolved thread stays on the page as a faint green tick rather than
    // vanishing (approved: comments mock 3) — the reader can see a question
    // WAS asked here and settled, without the highlight competing for
    // attention the way an open one does.
    const kind = r.kind ?? (r.status === 'resolved' ? 'resolved' : 'comment');
    if (kind !== 'comment') classes.push(kind);
    if (r.isNew) classes.push('is-new');
    if (activeId === r.id) classes.push('active');
    if (pulseId === r.id) classes.push('pulse');
    decos.push(Decoration.inline(from, to, { class: classes.join(' '), 'data-thread-id': r.id }));

    const card = cardFor.get(r.id);
    if (!card) continue;
    // The same card keeps the same widget (`cardWidget`), so ProseMirror
    // leaves the live card in place — which is what lets an expanded card keep
    // animating through an unrelated transaction instead of being rebuilt
    // mid-morph.
    const w = cardWidget(card);
    decos.push(Decoration.widget(afterBlockAt(doc, to), w.toDOM, w.spec));
  }
  return DecorationSet.create(doc, decos);
}

export const ThreadDecorations = Extension.create({
  name: 'threadDecorations',
  addProseMirrorPlugins() {
    return [
      new Plugin<State>({
        key: threadDecorationsKey,
        state: {
          init: (_cfg, pmState) => ({
            ranges: [],
            activeId: null,
            pulseId: null,
            inlineCards: [],
            pending: null,
            deco: buildDecos(pmState.doc, [], null, null, [], null),
          }),
          apply: (tr, prev) => {
            const meta = tr.getMeta(META_KEY) as Meta | undefined;
            let ranges = prev.ranges;
            let activeId = prev.activeId;
            let pulseId = prev.pulseId;
            let inlineCards = prev.inlineCards;
            let pending = prev.pending;
            // Map stored positions through the change BEFORE rebuilding.
            // `ranges` are absolute positions captured when they were last
            // computed from thread anchors; the anchors themselves are Yjs
            // RelativePositions and stay correct, but these cached numbers do
            // not. Without mapping, every character typed at or before a
            // range left its highlight rendered N positions off — drifting
            // further with each keystroke, and only re-syncing on the next
            // full refresh. Same contract live-markup.ts already keeps for
            // the redline marks.
            //
            // assoc: `from` +1 and `to` -1 so text typed exactly at either
            // edge falls OUTSIDE the highlight (it keeps covering the words
            // the comment was left on), while typing INSIDE grows it.
            const mapping = tr.docChanged ? effectiveMapping(tr) : tr.mapping;
            if (tr.docChanged && ranges.length > 0) {
              ranges = ranges.map((r) => ({
                ...r,
                from: mapping.map(r.from, 1),
                to: mapping.map(r.to, -1),
              }));
            }
            if (tr.docChanged && pending) {
              pending = {
                from: mapping.map(pending.from, 1),
                to: mapping.map(pending.to, -1),
              };
            }
            if (meta) {
              if (meta.ranges) ranges = meta.ranges;
              if ('activeId' in meta) activeId = meta.activeId ?? null;
              if ('pulseId' in meta) pulseId = meta.pulseId ?? null;
              if (meta.inlineCards) inlineCards = meta.inlineCards;
              if ('pending' in meta) pending = meta.pending ?? null;
            }
            // rebuild when doc changed or state changed
            if (meta || tr.docChanged) {
              return {
                ranges,
                activeId,
                pulseId,
                inlineCards,
                pending,
                deco: buildDecos(tr.doc, ranges, activeId, pulseId, inlineCards, pending),
              };
            }
            return prev;
          },
        },
        props: {
          decorations(state) {
            return threadDecorationsKey.getState(state)?.deco;
          },
        },
      }),
    ];
  },
});

export function setThreadDecorations(
  view: EditorView | { state: EditorState; dispatch: (tr: Transaction) => void },
  meta: Meta,
): void {
  const tr = view.state.tr;
  tr.setMeta(META_KEY, meta);
  view.dispatch(tr);
}
