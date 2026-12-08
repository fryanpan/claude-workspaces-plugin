/**
 * A point said again just after the tick that noted it is written once.
 *
 * WHY. On a 4 November two-person meeting one point reached the notes twice,
 * from turns 11 and 12: one person said it, the tick boundary fell, and the
 * other person said it back ("yes, decisions first and then the open
 * questions"). The second tick is shown the first one's words as context it
 * must not note (`notes-recent-speech.ts`), and wrote the point again in its
 * own words anyway. `notes-edit-dedupe.ts` catches a restatement that keeps
 * nearly every word; a restatement in other words gets past it, and its bar
 * cannot drop to catch one, because over the whole doc two notes sharing
 * half their words are usually two points on one topic.
 *
 * WHAT IS DIFFERENT HERE: THE SCOPE. Only the notes the PREVIOUS write put in
 * the doc are compared, which is where a restatement across the boundary
 * lands and where a looser bar is safe: a new note sharing at least three
 * content words, and most of the shorter note's, with one written a tick ago
 * is that note again. It is not written. Any speaker tag it carried for a
 * voice the earlier note does not name is handed back, so the caller can add
 * that voice to the note already there and who agreed is kept.
 *
 * Lexical, like every other repeat check, and it errs the same way: a
 * restatement that shares fewer words still lands twice.
 */

import { contentWords, negates, type prose } from '@claude-workspaces/core';

/** Shared content words below which two notes are never one. */
const MIN_SHARED = 3;
/** Share of the shorter note's words the other must hold. */
const MIN_OVERLAP = 0.6;
/** Words the new note may add before it is a new point, not a restatement. */
const MAX_ADDED = 2;

const BULLET = /^(\s*)(?:[-*+]|\d+[.)])\s+(.*\S)\s*$/;
const TAG = /\[@([^\]]+)\]\((speaker:[^)]*)\)/g;

/** A voice to add to a note that is already in the doc. */
export interface BoundaryVoice {
  blockId: string;
  name: string;
  href: string;
}

export interface BoundaryRepeatResult {
  edits: prose.BlockEdit[];
  /** Notes left out because the previous write already carries them. */
  dropped: number;
  voices: BoundaryVoice[];
}

/** A note's text with its bullet, tags, link syntax, emphasis and label taken off. */
function plain(line: string): string {
  return line
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '')
    .replace(TAG, ' ')
    .replace(/@[\p{L}][\p{L}'’-]*:?/gu, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`]/g, '')
    .replace(/^\s*(decision|question|action items?|next steps?)\s*:/i, '')
    .trim();
}

function wordsOf(line: string): string[] {
  return contentWords(plain(line));
}

const WHEN =
  /^(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|today|tomorrow|tonight|yesterday|january|february|march|april|may|june|july|august|september|october|november|december)$/i;
const OWNER_VERB = /^(?:will|to|can|should|must|owns|takes|is|has|'ll|’ll)$/i;

/**
 * The words that say WHO and WHEN: a day or month anywhere, a capitalised word
 * that does not open a sentence, and a sentence-opening name that a verb of
 * ownership follows ("Alice will …", "Bob to …"). Lower-cased.
 */
function marks(line: string): Set<string> {
  const out = new Set<string>();
  for (const sentence of plain(line).split(/(?<=[.!?:;])\s+/)) {
    const words = sentence
      .split(/\s+/)
      .map((w) => w.replace(/['’]s$/, '').replace(/[^\p{L}'’]/gu, ''));
    words.forEach((w, i) => {
      if (w === '') return;
      if (WHEN.test(w)) out.add(w.toLowerCase());
      else if (/^\p{Lu}\p{Ll}+$/u.test(w) && (i > 0 || OWNER_VERB.test(words[1] ?? ''))) {
        out.add(w.toLowerCase());
      }
    });
  }
  return out;
}

/**
 * Whether the new note `a` restates `b`: same polarity, enough words shared,
 * few words added, no number `b` does not carry ("consideration 5" after
 * "consideration 4" is the next point, not the same one), and no person or day
 * `b` does not name. "… on Friday" after "… on Monday" is a correction, and
 * "Alice will review the survey" after "Bob will draft the survey" is a new
 * owner; dropping either as a repeat loses it.
 */
export function restates(a: string, b: string): boolean {
  if (negates(a) !== negates(b)) return false;
  const mb = marks(b);
  for (const m of marks(a)) if (!mb.has(m)) return false;
  const wa = new Set(wordsOf(a));
  const wb = new Set(wordsOf(b));
  let shared = 0;
  for (const w of wa) if (wb.has(w)) shared++;
  const added = [...wa].filter((w) => !wb.has(w));
  if (added.length > MAX_ADDED || added.some((w) => /\d/.test(w))) return false;
  const smaller = Math.min(wa.size, wb.size);
  return shared >= MIN_SHARED && smaller > 0 && shared / smaller >= MIN_OVERLAP;
}

/**
 * Drop each inserted top-level bullet that restates a note the previous write
 * added. `recent` is those notes' block ids; empty means there is nothing to
 * compare against and the edits come back unchanged.
 */
export function dropBoundaryRepeats(
  edits: readonly prose.BlockEdit[],
  outline: readonly prose.OutlineEntry[],
  recent: ReadonlySet<string>,
): BoundaryRepeatResult {
  // A note this batch deletes or replaces is not one to compare against: the
  // dedupe MOVES a restated note by writing it anew and deleting the old one,
  // and dropping the new copy as a repeat would lose both.
  const leaving = new Set(
    edits.flatMap((e) => (e.op === 'delete_block' || e.op === 'replace_block' ? [e.blockId] : [])),
  );
  const earlier = outline.filter(
    (e) => e.kind === 'listItem' && recent.has(e.id) && !leaving.has(e.id),
  );
  if (earlier.length === 0) return { edits: [...edits], dropped: 0, voices: [] };
  let dropped = 0;
  const voices: BoundaryVoice[] = [];
  const out: prose.BlockEdit[] = [];
  for (const edit of edits) {
    if (edit.op !== 'insert_under_heading' && edit.op !== 'insert_at_end') {
      out.push(edit);
      continue;
    }
    const lines = edit.markdown.split('\n');
    const kept: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? '';
      const m = line.match(BULLET);
      const next = lines[i + 1]?.match(BULLET);
      // Top-level bullets with nothing nested under them: a lead with points
      // under it is a group being written, not a repeat.
      const leaf = m && (m[1] ?? '') === '' && !(next && (next[1] ?? '') !== '');
      const twin = leaf ? earlier.find((e) => restates(line, e.text)) : undefined;
      if (!twin) {
        kept.push(line);
        continue;
      }
      dropped++;
      for (const tag of line.matchAll(TAG)) {
        voices.push({ blockId: twin.id, name: tag[1] ?? '', href: tag[2] ?? '' });
      }
    }
    if (kept.some((l) => l.trim() !== '')) out.push({ ...edit, markdown: kept.join('\n') });
  }
  return { edits: out, dropped, voices };
}
