/**
 * Speaker links the note-taker could not write at the time, added once it can.
 *
 * WHY. A meeting sends its note-taker no names until a second voice has been
 * heard (`meeting-notes.ts`: a solo huddle stamped with its one speaker's
 * name on every note is noise). So in a two-person meeting the notes written
 * before the second person first speaks carry no tag at all — on 4 November
 * the first bullet of one was the only untagged line in the doc. Those notes
 * all came from ONE voice: the only one heard when they were written. That is
 * a fact the session holds, so the tag is added here rather than asked of a
 * model, the moment the meeting turns out to have two people in it.
 *
 * And the same writer, for a second job: a point said twice across a tick
 * boundary is written once (`notes-boundary-repeat.ts`), and the second
 * voice that said it is added to the note that already carries it, so who
 * agreed is not lost with the repeat.
 *
 * Only the note-taker's own blocks are touched: a block a person has typed in
 * has lost its author mark, and a name added to their line would be a claim
 * about words this pass did not write.
 */

import { MAX_SPEAKER_TAG_TURNS, prose, speakerTagHref } from '@claude-workspaces/core';
import * as Y from 'yjs';
import type { UntaggedVoice } from './meeting-notes.ts';
import { tagSitesIn } from './notes-speaker-tags.ts';

function isList(el: Y.XmlElement): boolean {
  return el.nodeName === 'bulletList' || el.nodeName === 'orderedList';
}

/** The text nodes of an item's own line, not of the items nested under it. */
function ownLine(item: Y.XmlElement): Y.XmlText[] {
  const out: Y.XmlText[] = [];
  const collect = (el: Y.XmlElement): void => {
    for (const child of el.toArray()) {
      if (child instanceof Y.XmlText) out.push(child);
      else if (child instanceof Y.XmlElement) collect(child);
    }
  };
  for (const child of item.toArray()) {
    if (child instanceof Y.XmlText) out.push(child);
    else if (child instanceof Y.XmlElement && !isList(child)) collect(child);
  }
  return out;
}

/** Every list item in the doc, outermost first. */
function listItems(ydoc: Y.Doc): Y.XmlElement[] {
  const out: Y.XmlElement[] = [];
  const walk = (el: Y.XmlElement | Y.XmlFragment): void => {
    for (const child of el.toArray()) {
      if (!(child instanceof Y.XmlElement)) continue;
      if (child.nodeName === 'listItem') out.push(child);
      walk(child);
    }
  };
  walk(prose.getProseFragment(ydoc));
  return out;
}

/** Put `@Name` with its speaker link at the start of a line. */
function prepend(ydoc: Y.Doc, head: Y.XmlText, name: string, href: string, sep: string): void {
  ydoc.transact(() => {
    head.insert(0, sep);
    prose.insertTextWithMarks(head, 0, `@${name}`, { attributes: { link: { href } } });
  }, 'agent');
}

/**
 * Tag every note of `author`'s in `only` (the blocks this meeting wrote)
 * that carries no speaker link with the voice the meeting heard alone.
 * Returns how many notes were tagged. Another meeting's notes in the same
 * doc carry the same author, which is why `only` is not optional.
 *
 * A note with any tag already is left as it is, and so is a line with no
 * words. Sub-bullets are tagged too: `notes-group-tags.ts` folds a column of
 * one name up onto its lead bullet afterwards.
 */
export function tagUntaggedNotes(
  ydoc: Y.Doc,
  voice: UntaggedVoice,
  author: string,
  only: ReadonlySet<string>,
): number {
  // Past the cap a mention carries an empty handle, the rule every tag holds.
  const href =
    voice.turns.length > MAX_SPEAKER_TAG_TURNS
      ? speakerTagHref(voice.label, { turns: [], claimsTurns: true })
      : speakerTagHref(voice.label, { turns: voice.turns });
  let tagged = 0;
  for (const item of listItems(ydoc)) {
    if (prose.readBlockAuthor(item) !== author) continue;
    if (!only.has(prose.readBlockId(item) ?? '')) continue;
    const line = ownLine(item);
    const head = line[0];
    if (head === undefined || line.every((t) => t.toString().trim() === '')) continue;
    if (line.some((t) => tagSitesIn(t).length > 0)) continue;
    prepend(ydoc, head, voice.name, href, ': ');
    tagged++;
  }
  return tagged;
}

/**
 * Add a voice to one note of `author`'s, unless the note already names it.
 * Returns whether a tag was added.
 */
export function addVoiceToNote(
  ydoc: Y.Doc,
  blockId: string,
  tag: { name: string; href: string },
  author: string,
): boolean {
  const label = tag.href.replace(/^speaker:/, '').split('?')[0];
  if (!label) return false;
  const item = listItems(ydoc).find((el) => prose.readBlockId(el) === blockId);
  if (!item || prose.readBlockAuthor(item) !== author) return false;
  const line = ownLine(item);
  const head = line[0];
  if (head === undefined) return false;
  if (line.some((t) => tagSitesIn(t).some((site) => site.ref.label === label))) return false;
  prepend(ydoc, head, tag.name, tag.href, ' ');
  return true;
}
