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
import { holdersOf, reads } from './prose-tag-parts.ts';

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
  /** Whether something was put in place of something. */
  instead: boolean;
  /** The first character put in. */
  put: Y.ID | null;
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
  if (to > from) {
    guard.out.push(...runsIn(text, from, to));
    text.delete(from, to - from);
    // A change made on one that is gone again says nothing of what is there.
    guard.places = guard.places.filter((p) => !holds(guard.out, p.put));
  }
  const at = (k: number) => {
    const [run] = k < 0 ? [] : runsIn(text, k, k + 1);
    return run ? Y.createID(run.client, run.clock) : null;
  };
  const place: Place = { left: at(from - 1), right: at(from), instead: false, put: null };
  if (insert !== '') {
    text.insert(from, insert);
    place.instead = to > from;
    place.put = at(from);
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

/** Whether what `event` merged was made on words the file had taken out. */
function isLate(text: Y.XmlText, guard: Guard, event: Y.YTextEvent, before: string): boolean {
  const gone = (id: Y.ID | null) => id !== null && Y.isDeleted(event.transaction.deleteSet, id);
  // What the file put in is left, and what was all around it is gone with the
  // tag that held it.
  if (guard.places.some((p) => gone(p.left) && gone(p.right) && stripped(text, event, before, p))) {
    return true;
  }
  for (const item of itemsOf(text)) {
    if (!event.adds(item) || item.deleted) continue;
    // Somebody who has seen the change types before a character that is there.
    if (holds(guard.out, item.rightOrigin)) return true;
    // At the end of what was taken out, before the character after it: where
    // something else stands now, they had not seen that.
    const next = item.rightOrigin;
    if (!holds(guard.out, item.origin)) continue;
    if (guard.places.some((p) => p.instead && same(p.right, next))) return true;
  }
  // A tag deleted up to an edge of what the file wrote: its other half may be
  // the half the file wrote again, or took out.
  const edge = guard.places.some(({ left, right }) => gone(left) || gone(right));
  return edge && before.length - guard.text.length > 1 && reads(before) && !reads(guard.text);
}

/** Whether what the file put in at `place` is there still, but no longer in the
 *  tags it was in. */
function stripped(text: Y.XmlText, event: Y.YTextEvent, before: string, { put }: Place): boolean {
  if (put === null) return false;
  let [was, now] = [0, 0];
  for (const item of itemsOf(text)) {
    const at = put.client === item.id.client ? put.clock - item.id.clock : -1;
    if (at >= 0 && at < item.length) {
      if (item.deleted) return false;
      return holdersOf(before, was + at) !== holdersOf(text.toString(), now + at);
    }
    if (!item.countable) continue;
    if (!item.deleted) now += item.length;
    if (!event.adds(item) && (!item.deleted || event.deletes(item))) was += item.length;
  }
  return false;
}

const same = (a: Y.ID | null, b: Y.ID | null) =>
  a === b || (a !== null && b !== null && Y.compareIDs(a, b));
