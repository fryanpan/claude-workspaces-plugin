/**
 * An edit to an MDX tag made on a page that had not yet seen the file change,
 * and merged after it.
 *
 * `prose-patch-tag.ts` writes into the tag's own text, so such an edit is not
 * lost with the old tag. One in words the file left alone belongs there. One
 * in words the file took out has no place: what was typed would stand loose
 * between the steps, or half of a pair of tags would stay. There the file
 * wins: the tag is replaced with one that reads as it did before the merge.
 *
 * What the file took out is remembered in memory only, so an edit that comes
 * back after the server was started again is merged as it is.
 */
import * as Y from 'yjs';
import { BLOCK_IDENTITY_ATTRS } from './prose-identity.ts';
import { type Cut, cutText, partsAt, reads, repeatsAttribute } from './prose-tag-parts.ts';

/** Characters one client wrote, from `clock`. */
interface Run {
  client: number;
  clock: number;
  len: number;
}

/** A place a file changed, by the characters around it. */
interface Place {
  left: Y.ID | null;
  right: Y.ID | null;
  /** The first character put in that no later file took out, and how many
   *  were put in from it on. */
  put: Y.ID | null;
  size: number;
}

interface Guard {
  /** The characters files took out. */
  out: Run[];
  places: Place[];
  /** The text before the change being seen now. */
  text: string;
}

/** The most of either that is remembered for one tag; the oldest go first. */
const MOST = 2_000;

const guards = new WeakMap<Y.XmlText, Guard>();

const holds = (runs: readonly Run[], id: Y.ID | null) =>
  id !== null &&
  runs.some((r) => r.client === id.client && id.clock >= r.clock && id.clock < r.clock + r.len);

function* itemsOf(text: Y.XmlText): Generator<Y.Item> {
  for (let item = text._start; item !== null; item = item.right) yield item;
}

/** The characters now at `from`..`to`. */
function runsIn(text: Y.XmlText, from: number, to: number): Run[] {
  const out: Run[] = [];
  let at = 0;
  for (const item of itemsOf(text)) {
    if (at >= to) break;
    if (item.deleted || !item.countable) continue;
    const [a, b] = [Math.max(from - at, 0), Math.min(to - at, item.length)];
    if (b > a) out.push({ client: item.id.client, clock: item.id.clock + a, len: b - a });
    at += item.length;
  }
  return out;
}

/** Take `from`..`to` of a tag's text out and put `insert` there, as a file
 *  does. */
export function writeFromFile(text: Y.XmlText, from: number, to: number, insert: string): void {
  let guard = guards.get(text);
  if (!guard) {
    guard = { out: [], places: [], text: '' };
    guards.set(text, guard);
    watch(text, guard);
  }
  const taken = runsIn(text, from, to);
  if (to > from) {
    guard.out.push(...taken);
    text.delete(from, to - from);
    // One whose words are gone again says nothing of what is there.
    guard.places = guard.places.filter((p) => {
      if (!holds(taken, p.put)) return true;
      while (p.put && p.size > 0 && holds(guard.out, p.put)) {
        p.put = Y.createID(p.put.client, p.put.clock + 1);
        p.size--;
      }
      return p.size > 0;
    });
  }
  const at = (k: number) => {
    const [run] = k < 0 ? [] : runsIn(text, k, k + 1);
    return run ? Y.createID(run.client, run.clock) : null;
  };
  // One that lost a side is between what stands there now.
  for (const p of guard.places) {
    if (holds(taken, p.left)) p.left = at(from - 1);
    if (holds(taken, p.right)) p.right = at(from);
  }
  const place: Place = { left: at(from - 1), right: at(from), put: null, size: 0 };
  if (insert !== '') {
    text.insert(from, insert);
    place.put = at(from);
    place.size = insert.length;
  }
  guard.places.push(place);
  if (guard.out.length > MOST) guard.out.splice(0, guard.out.length - MOST);
  if (guard.places.length > MOST) guard.places.splice(0, guard.places.length - MOST);
}

function watch(text: Y.XmlText, guard: Guard): void {
  text.observe((event, tr) => {
    const before = guard.text;
    guard.text = text.toString();
    if (tr.local || !isLate(text, guard, event, before)) return;
    const tag = text.parent as Y.XmlElement | null;
    const blocks = tag?.parent;
    if (!tag || !(blocks instanceof Y.XmlFragment)) return;
    const at = blocks.toArray().indexOf(tag);
    if (at < 0) return;
    const next = new Y.XmlElement(tag.nodeName);
    for (const [name, value] of Object.entries(tag.getAttributes())) {
      if (value !== undefined && !BLOCK_IDENTITY_ATTRS.includes(name)) {
        next.setAttribute(name, value as string);
      }
    }
    const words = new Y.XmlText();
    words.insert(0, before);
    next.insert(0, [words]);
    text.doc?.transact(() => {
      blocks.delete(at, 1);
      blocks.insert(at, [next]);
    }, 'late-component-edit');
  });
}

/** Whether what a file put in stands between the characters `typed` was put
 *  between. */
function putBetween(text: Y.XmlText, { places }: Guard, typed: Y.Item): boolean {
  const has = (item: Y.Item, id: Y.ID | null) =>
    id !== null && holds([{ ...item.id, len: item.length }], id);
  let within = false;
  for (const item of itemsOf(text)) {
    if (has(item, typed.rightOrigin)) return false;
    if (within && !item.deleted && places.some(({ put, size }) => put && meets(item, put, size)))
      return true;
    if (has(item, typed.origin)) within = true;
  }
  return false;
}

const meets = ({ id, length }: { id: Y.ID; length: number }, put: Y.ID, size: number) =>
  id.client === put.client && id.clock < put.clock + size && id.clock + length > put.clock;

/** The last of `places` where `event` took out some of what the file had put
 *  in, which nobody does who has not seen it; -1 when there is none. */
function lastSeen(places: readonly Place[], { transaction }: Y.YTextEvent): number {
  const taken = (put: Y.ID, size: number) =>
    transaction.deleteSet.clients
      .get(put.client)
      ?.some((d) => meets({ id: Y.createID(put.client, d.clock), length: d.len }, put, size));
  return places.map(({ put, size }) => put !== null && taken(put, size) === true).lastIndexOf(true);
}

/** The text `event` put in. */
const putIn = (event: Y.YTextEvent) =>
  event.delta.map((d) => (typeof d.insert === 'string' ? d.insert : '')).join('');

/** Whether what `event` merged was made on words the file had taken out. */
function isLate(text: Y.XmlText, guard: Guard, event: Y.YTextEvent, before: string): boolean {
  const gone = (id: Y.ID | null) => id !== null && Y.isDeleted(event.transaction.deleteSet, id);
  for (const item of itemsOf(text)) {
    if (!event.adds(item) || item.deleted) continue;
    // Somebody who has seen the change types before a character that is there.
    if (holds(guard.out, item.rightOrigin)) return true;
    // At the end of what was taken out, with something of the file's between
    // there and the character it was typed before.
    if (holds(guard.out, item.origin) && putBetween(text, guard, item)) return true;
  }
  // The same attribute put on one tag by a file and by somebody who had not
  // seen it.
  const twice =
    putIn(event).includes('=') && !repeatsAttribute(before) && repeatsAttribute(guard.text);
  if (twice) return true;
  // The places beside which something was deleted, of the changes made since the
  // last one that whoever deleted it had seen.
  const beside = guard.places
    .slice(lastSeen(guard.places, event) + 1)
    .filter(({ left, right }) => gone(left) || gone(right));
  if (beside.length === 0) return false;
  // Something deleted up to an edge of what the file wrote: its other half may
  // be the half the file wrote again, or took out.
  if (reads(before) && !reads(guard.text)) return true;
  return !allStand(text, event, before, guard.text, beside);
}

/** Whether what the file put in at each of `places` is still a piece of its
 *  own, where it was: not run into the words before it, without the mark of its
 *  list, or outside the tag that held it. */
function allStand(
  text: Y.XmlText,
  event: Y.YTextEvent,
  before: string,
  after: string,
  places: readonly Place[],
): boolean {
  const puts = places.filter((p) => p.put);
  if (puts.length === 0) return true;
  let cuts: [Cut, Cut];
  try {
    cuts = [cutText(before), cutText(after)];
  } catch {
    return false;
  }
  /** Where the character stands: what holds it, its piece, and the mark or the
   *  words a mark is for. */
  const stand = (s: string, cut: Cut, at: number) => {
    const held = partsAt(cut, at);
    const { cut: k, index } = held.at(-1) ?? { cut, index: 0 };
    const part = k.parts[index];
    const isMark = (i: number) => k.parts[i]?.name === 'mark';
    const names = held.map((h) => [h.cut.as, h.cut.parts[h.index]?.name]);
    const piece = part && s.slice(part.from, part.end);
    return JSON.stringify([names, piece, isMark(index - 1), isMark(index) && isMark(index + 1)]);
  };
  // Of each, its first character that is not whitespace and its last, as places
  // in the text before and after.
  const ends = new Map<Place, Array<[number, number]>>();
  let [was, now] = [0, 0];
  for (const item of itemsOf(text)) {
    if (!item.countable) continue;
    const old = !event.adds(item) && (!item.deleted || event.deletes(item));
    for (const p of item.deleted ? [] : puts) {
      if (p.put?.client !== item.id.client) continue;
      const from = Math.max(p.put.clock - item.id.clock, 0);
      const to = Math.min(p.put.clock + p.size - item.id.clock, item.length);
      const words = after.slice(now + from, now + to);
      if (words.trim() === '') continue;
      const first = from + words.search(/\S/);
      const last = from + words.trimEnd().length - 1;
      const start: [number, number] = ends.get(p)?.[0] ?? [was + first, now + first];
      ends.set(p, [start, [was + last, now + last]]);
    }
    if (!item.deleted) now += item.length;
    if (old) was += item.length;
  }
  return [...ends.values()]
    .flat()
    .every(([a, b]) => stand(before, cuts[0], a) === stand(after, cuts[1], b));
}
