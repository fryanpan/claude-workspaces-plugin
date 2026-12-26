/**
 * Following a component's tag when a change to the doc's file replaces it.
 *
 * The server replaces a changed block whole: it deletes the tag's block and
 * inserts another, in one transaction. For a component somebody is editing,
 * this says which block came in its place, and where in the new source each
 * live range now is. Both answer only when there is one possible answer.
 */
import type { SourceRange } from '@claude-workspaces/core/mdx-component-runtime';
import { MDX_FLOW_LANGUAGE } from '@claude-workspaces/core/prose';
import * as Y from 'yjs';

/** The text a Y.XmlText holds, without the tags `toString` writes for marks. */
export function sourceText(text: Y.XmlText): string {
  let s = '';
  for (const op of text.toDelta() as Array<{ insert?: unknown }>) {
    if (typeof op.insert === 'string') s += op.insert;
  }
  return s;
}

export const isGone = (text: Y.XmlText) => text._item === null || text._item.deleted;

const nameOf = (source: string) => /^\s*<([A-Za-z][\w.]*)/.exec(source)?.[1] ?? null;

/** The words `block` lost as `tr` deleted it. They stay in its items until the
 *  transaction ends. */
function wordsLost(block: Y.XmlElement, tr: Y.Transaction): string {
  let s = '';
  for (let child = block._start; child !== null; child = child.right) {
    if (!(child.content instanceof Y.ContentType)) continue;
    for (let item = child.content.type._start; item !== null; item = item.right)
      if (item.content instanceof Y.ContentString && Y.isDeleted(tr.deleteSet, item.id))
        s += item.content.str;
  }
  return s;
}

/**
 * The text of the block that `tr` put in the place of the one holding `old`,
 * or null. Among the blocks beside it, exactly one component of its name went
 * and one came, and no block that stayed is between the two.
 */
export function successorOf(tr: Y.Transaction, old: Y.XmlText): Y.XmlText | null {
  const block = old.parent;
  const list = block?.parent;
  if (!(block instanceof Y.XmlElement) || !(list instanceof Y.XmlFragment)) return null;
  const name = nameOf(wordsLost(block, tr));
  if (name === null) return null;
  let went = 0;
  const came: Y.XmlText[] = [];
  let [passedOld, passedNew, apart] = [false, false, false];
  for (let item = list._start; item !== null; item = item.right) {
    const wasThere = item.id.clock < (tr.beforeState.get(item.id.client) ?? 0);
    if (wasThere && !item.deleted) {
      if (passedOld !== passedNew) apart = true;
      continue;
    }
    // Neither a block that went before this change nor one that came and went in it.
    if (wasThere !== Y.isDeleted(tr.deleteSet, item.id)) continue;
    const el = item.content instanceof Y.ContentType ? item.content.type : null;
    if (!(el instanceof Y.XmlElement)) continue;
    if (el._map.get('language')?.content.getContent()[0] !== MDX_FLOW_LANGUAGE) continue;
    if (wasThere) {
      if (el === block) passedOld = true;
      if (nameOf(wordsLost(el, tr)) === name) went++;
    } else {
      const text = el.length === 1 ? el.get(0) : null;
      if (!(text instanceof Y.XmlText) || nameOf(sourceText(text)) !== name) continue;
      passedNew = true;
      came.push(text);
    }
  }
  return went === 1 && came.length === 1 && !apart ? (came[0] ?? null) : null;
}

const once = (text: string, words: string) => {
  const at = text.indexOf(words);
  return at >= 0 && text.indexOf(words, at + 1) < 0;
};

/**
 * Where the words `from`..`to` of `was` begin in `now`, or null when that is
 * not certain. It is when all the text before them is unchanged, or all the
 * text after them, or they are in each text once; and when no two of these
 * give different places. The words, and the character on either side, have to
 * be the same there: words put right beside them may belong to them.
 */
export function placeIn(was: string, now: string, from: number, to: number): number | null {
  const words = was.slice(from, to);
  const places = new Set<number>();
  const at = (place: number) => {
    const end = place + words.length;
    if (
      place >= 0 &&
      now.slice(place, end) === words &&
      now[place - 1] === was[from - 1] &&
      now[end] === was[to]
    )
      places.add(place);
  };
  if (now.startsWith(was.slice(0, from))) at(from);
  if (now.endsWith(was.slice(to))) at(now.length - (was.length - from));
  if (words !== '' && once(was, words) && once(now, words)) at(now.indexOf(words));
  const [place] = places;
  return places.size === 1 && place !== undefined ? place : null;
}

/** A range of a tag's source whose ends are held by the characters just
 *  outside it. */
export class LiveRange implements SourceRange {
  private start: Y.RelativePosition;
  private end: Y.RelativePosition;
  private lost = false;

  constructor(
    private readonly doc: Y.Doc,
    private source: Y.XmlText,
    private a: number,
    private b: number,
  ) {
    [this.start, this.end] = this.hold();
  }

  private hold(): [Y.RelativePosition, Y.RelativePosition] {
    return [
      Y.createRelativePositionFromTypeIndex(this.source, this.a, -1),
      Y.createRelativePositionFromTypeIndex(this.source, this.b, 0),
    ];
  }

  /** Take the ends' places from the text. Once it is deleted they stay as
   *  last read, which `follow` goes by. */
  read(): void {
    if (this.gone) return;
    const s = Y.createAbsolutePositionFromRelativePosition(this.start, this.doc);
    const e = Y.createAbsolutePositionFromRelativePosition(this.end, this.doc);
    if (s?.type !== this.source || e?.type !== this.source) return;
    this.a = s.index;
    this.b = Math.max(s.index, e.index);
  }

  /** The tag's text went from `was`, now deleted, to `now`, held by `next`. */
  follow(was: string, next: Y.XmlText, now: string): void {
    if (this.lost) return;
    const place = placeIn(was, now, this.a, this.b);
    this.source = next;
    if (place === null) {
      this.lost = true;
      return;
    }
    this.b += place - this.a;
    this.a = place;
    [this.start, this.end] = this.hold();
  }

  get gone(): boolean {
    return this.lost || isGone(this.source);
  }

  get from(): number {
    this.read();
    return this.a;
  }

  get to(): number {
    this.read();
    return this.gone ? this.a : this.b;
  }

  text(): string {
    this.read();
    return this.gone ? '' : sourceText(this.source).slice(this.a, this.b);
  }
}
