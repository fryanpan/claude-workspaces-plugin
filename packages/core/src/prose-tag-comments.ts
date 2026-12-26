/**
 * Comments on words in an MDX tag that a file changes.
 *
 * `prose-patch-tag.ts` writes into the tag's own text, so an anchor on words
 * the file took out still resolves, to whatever stands there now. An anchor
 * whose words changed under it is marked here, and `autoReanchorDoc` then
 * finds its words again or reports the thread, as it does for an anchor in a
 * block that was replaced. Words that were in the doc more than once cannot be
 * found that way: what is left may be the other ones. That holds for a tag that
 * is replaced whole too, so those of its anchors are marked as well.
 */
import * as Y from 'yjs';
import { resolveRelativePositionRaw, walkProse } from './prose-fragment.ts';

interface Ends {
  startRel: Uint8Array;
  endRel: Uint8Array;
}

/** Whether the words of a thread were in the doc once, so that they are the
 *  same words wherever they are now. */
type Once = boolean;

/** The threads of each doc whose words a file changed. */
const lost = new WeakMap<Y.Doc, Map<string, Once>>();

/** The threads marked since the last call. */
export function takeLostThreads(doc: Y.Doc): ReadonlyMap<string, Once> {
  const ids = lost.get(doc);
  lost.delete(doc);
  return ids ?? new Map();
}

/** Look at every anchor in `texts`, which are about to change, and in
 *  `replaced`, which are about to go. The answer is
 *  called once they have: it marks each thread whose words are not the ones it
 *  was on, and drops each such anchor an agent made for itself, which has no
 *  words to be found by. */
export function watchAnchors(
  fragment: Y.XmlFragment,
  texts: ReadonlySet<Y.XmlText>,
  replaced: ReadonlySet<Y.XmlText>,
): () => void {
  const doc = fragment.doc;
  if (!doc) return () => {};
  /** What `ends` cover in each of `within`, or null for one in none of them. */
  const covered = (ends: Ends, within = texts): string | null => {
    const [start, end] = [ends.startRel, ends.endRel].map((rel) =>
      rel instanceof Uint8Array ? resolveRelativePositionRaw(doc, rel) : null,
    );
    if (!start || !end) return null;
    const nodes = [...new Set([start.node, end.node])].filter((n) => within.has(n));
    if (nodes.length === 0) return null;
    return JSON.stringify(
      nodes.map((n) =>
        n
          .toString()
          .slice(n === start.node ? start.offset : 0, n === end.node ? end.offset : undefined),
      ),
    );
  };
  const seen: Array<{ ends: Ends; was: string; changed: () => void }> = [];
  const see = (ends: Ends | undefined, changed: () => void) => {
    const was = ends && covered(ends);
    if (was) seen.push({ ends, was, changed });
  };
  const gone: Array<{ words: string; mark: (once: Once) => void }> = [];
  const inDocOnce = (words: string) => before.indexOf(words) === before.lastIndexOf(words);
  (doc.getMap('threads') as Y.Map<Y.Map<unknown>>).forEach((thread, id) => {
    const anchor = thread.get('anchor') as
      | (Ends & { kind: string; snippet?: { text?: string } })
      | undefined;
    if (anchor?.kind !== 'text-range') return;
    const words = anchor.snippet?.text ?? '';
    const mark = (once: Once) => lost.set(doc, (lost.get(doc) ?? new Map()).set(id, once));
    if (covered(anchor, replaced)) gone.push({ words, mark });
    else see(anchor, () => mark(inDocOnce(words)));
  });
  const before = seen.length + gone.length > 0 ? walkProse(fragment).plainText : '';
  const own = doc.getMap('agent_anchors') as Y.Map<Y.Map<unknown>>;
  own.forEach((entry, id) => {
    const ends = { startRel: entry.get('startRel'), endRel: entry.get('endRel') } as Ends;
    see(ends, () => own.delete(id));
  });
  return () => {
    for (const { ends, was, changed } of seen) if (covered(ends) !== was) changed();
    for (const { words, mark } of gone) if (!inDocOnce(words)) mark(false);
  };
}
