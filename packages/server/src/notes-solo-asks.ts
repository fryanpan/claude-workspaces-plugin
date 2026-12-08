/**
 * What a solo speaker asks the note-taker to do, named on the tick it is said.
 *
 * WHY. Alone, a speaker talks to the notes as much as about the work: "add a
 * heading called Risks", "write the survey point as a decision", "for the
 * notes, keep the action items in their own list". One solo huddle's notes
 * wrote such requests down as meeting content, and filled a heading the
 * speaker had only asked for with points nobody made. On an invented huddle
 * with three such requests, the shipped note-taker recorded one as a note on
 * 2 of 3 runs and carried out none of the three on any run.
 *
 * The prompt's `### One speaker` section says what to do with a request. The
 * rule alone is a rule the model has to recognise a request against, so this
 * file does the recognising, the house pattern for a rule that held on too
 * few ticks (`notes-reason-ask.ts`, `notes-dictation.ts`): the sentence is
 * quoted back on its own tick, with what to do about it.
 *
 * WHAT COUNTS AS A REQUEST. A sentence that opens "for the notes" or "in the
 * notes", and an imperative — "add", "put", "mark", "keep", "write", "move"
 * and their kin, opening the sentence after at most a "can you", "please",
 * "and" or "also" — whose object is the notes' own furniture: a named or
 * placed heading or section, a bullet, an own list, or "as a decision".
 * "Remove the plan buttons from the header" is not one: its object is the
 * product, not the notes. Nor is "add a section on permits to the onboarding
 * guide", nor "make a decision on the fence". Either may open by calling
 * Claude or the lead ("Claude, add a heading called Risks").
 *
 * WHO CARRIES OUT A NAMED ASK. A turn calling Claude or the lead by name goes
 * to the board's lead (`addressesLead`, `routes/workspace-lead-chat.ts`),
 * except in a solo meeting when it asks for the notes' furniture
 * (`asksNoteTaker`): that one the note-taker does, and the lead is not also
 * sent it. "Claude, file a task for the fence" is the lead's, and the
 * note-taker writes it down as a point like any other.
 *
 * SOLO ONLY. In a meeting of several people an imperative is usually one
 * person asking another, and every named ask goes to the lead.
 */

import { contentWords, type prose, sentencesOf } from '@claude-workspaces/core';
import type { NotesComposeInput } from './meeting-notes.ts';
import { restates } from './notes-boundary-repeat.ts';

/** A request to the note-taker, and the heading it asks for when it asks for one. */
export interface SoloAsk {
  sentence: string;
  heading?: string;
}

// "Claude, …", "Team Lead can you …", "Harborlight Lead, …": a name called
// before the request, taken off so the request itself is judged. Any name of
// up to three words counts when a comma or colon follows it, so a lead's own
// display name, which this file is not told, is read as the route reads it.
// "Claude Code crashes when the iPad sleeps" names a product and is a point.
const ADDRESS =
  /^(?:(?:ok(?:ay)?|hey|so|and|right)[,\s]+)*(?:(?:[\p{L}\p{N}'-]+\s+){0,2}[\p{L}\p{N}'-]+\s*[,:]\s*|(?:claude|(?:team\s+)?lead|lead[\s-]+agent)\s+(?=(?:can|could|would|will|please)\b))/iu;
const FOR_THE_NOTES = /^(?:(?:ok(?:ay)?|so|and|also)[,\s]+)*(?:for|in) the notes\b/i;
const IMPERATIVE =
  /^(?:(?:ok(?:ay)?|so|and|also|please|can you|could you|would you)[,\s]+)*(?:add|make|start|create|open|put|move|write|mark|keep|turn|rename|label)\b/i;
// "A decision" alone is work, not furniture: "make a decision on the fence"
// is a point to note. Only "AS a decision" asks for a label.
// A heading or section is the notes' own only when it is named or placed in
// them: "add a section on permits to the onboarding guide" is work on another
// doc. `NAMED` below covers "a heading called …".
const FURNITURE =
  /\b(?:bullet|bullets|sub-?bullet|own list|the notes|as an? (?:decision|action item|open question)|(?:heading|section)s?\s+(?:here|at the (?:end|top|bottom)))\b/i;
const NAMED =
  /\b(?:(?:heading|section)\s+(?:called|named|titled|for)|list\s+(?:called|named|titled))\s+["“']?(.+?)["”']?(?=\s+at the\b|\s+(?:first|last|here|now)\b|[,.;]|$)/i;

/**
 * A sentence's clauses: split at a comma or semicolon that opens "and", "but",
 * "so" or "also". "Claude, write the survey point as a decision, and the
 * inspector also wants photos" is one request and one point, and only the
 * request is the request.
 */
function clausesOf(sentence: string): string[] {
  return sentence
    .split(/[,;]\s*(?=(?:and|but|so|also)\b)/i)
    .map((c) => c.trim())
    .filter(Boolean);
}

/** Whether one clause asks the note-taker to change the notes. */
function isAsk(clause: string): boolean {
  const request = clause.replace(ADDRESS, '');
  return (
    FOR_THE_NOTES.test(request) ||
    (IMPERATIVE.test(request) && (FURNITURE.test(request) || NAMED.test(request)))
  );
}

/**
 * Whether a turn that calls Claude or the lead is the note-taker's to carry
 * out in a solo meeting, rather than the lead's: its opening clause asks for
 * the notes' own furniture. The meeting route asks this before it sends a
 * named turn to the lead, and `soloAsks` reads the same clause the same way,
 * so a request is carried out once and never dropped.
 */
export function asksNoteTaker(text: string): boolean {
  const first = sentencesOf(text).flatMap(clausesOf)[0];
  return first !== undefined && isAsk(first);
}

/** Every request to the note-taker in this speech, in order, one per clause. */
export function soloAsks(turns: readonly { text: string }[]): SoloAsk[] {
  const out: SoloAsk[] = [];
  for (const turn of turns) {
    for (const sentence of sentencesOf(turn.text).flatMap(clausesOf)) {
      if (!isAsk(sentence)) continue;
      const named = sentence.match(NAMED)?.[1]?.trim();
      out.push({ sentence, ...(named ? { heading: named } : {}) });
    }
  }
  return out;
}

/** The per-tick block naming each request, or null when the speech has none. */
export function soloAskDirective(turns: readonly { text: string }[]): string | null {
  const asks = soloAsks(turns);
  if (asks.length === 0) return null;
  return [
    'The speaker is asking you, the note-taker, to change the notes. Do each one with edits:',
    ...asks.map((a) =>
      a.heading
        ? `- "${a.sentence}" Add the heading "${a.heading}". Write nothing under it that the speaker has not said.`
        : `- "${a.sentence}"`,
    ),
    'Do not write a request as a note. Note every other point in this speech as usual.',
  ].join('\n');
}

/** The prompt block for one tick: solo meetings only, or null. */
export function soloAskBlock(input: NotesComposeInput): string | null {
  return input.multiSpeaker === false ? soloAskDirective(input.tick.turns) : null;
}

/**
 * Drop each inserted bullet that restates a request: the code half of "never
 * write the request as a note", because the rule alone left one in the notes
 * on 2 of 3 runs after the directive above was in place. `asks` is every
 * request this solo session has heard, so a request written a tick late is
 * caught too. Returns the edits and how many notes were dropped.
 */
export function dropAskNotes(
  edits: readonly prose.BlockEdit[],
  asks: readonly string[],
): { edits: prose.BlockEdit[]; dropped: number } {
  if (asks.length === 0) return { edits: [...edits], dropped: 0 };
  let dropped = 0;
  const out: prose.BlockEdit[] = [];
  for (const edit of edits) {
    if (!('markdown' in edit) || edit.op === 'replace_block') {
      out.push(edit);
      continue;
    }
    const lines = edit.markdown.split('\n');
    const kept = lines.filter((line, i) => {
      const m = line.match(/^(\s*)[-*+]\s+/);
      const next = lines[i + 1]?.match(/^(\s*)[-*+]\s+/);
      const leaf = m && !(next && (next[1] ?? '').length > (m[1] ?? '').length);
      if (!leaf || !asks.some((a) => restates(line, a))) return true;
      dropped++;
      return false;
    });
    if (kept.some((l) => l.trim() !== '')) out.push({ ...edit, markdown: kept.join('\n') });
  }
  return { edits: out, dropped };
}

/** A heading's words as a comparison sees them: no hashes, no case. */
function key(t: string): string {
  return t
    .replace(/^#+\s*/, '')
    .trim()
    .toLowerCase();
}

/** Whether two headings read as the same heading. */
export function sameHeading(a: string, b: string): boolean {
  return key(a) === key(b);
}

/**
 * The heading a solo speaker asked for this tick, added at the end of the
 * meeting's notes when the composer did not add it and the doc does not have it. "Add a
 * heading called Next steps" names its edit exactly, so code makes it; the
 * composer added it on some runs and not others. Only this tick's asks: a
 * heading the speaker later deletes is not put back.
 */
export function askedHeadingEdits(
  asks: readonly SoloAsk[],
  edits: readonly prose.BlockEdit[],
  outline: readonly prose.OutlineEntry[],
  notesHeadingId: string | undefined,
): prose.BlockEdit[] {
  const have = new Set(outline.filter((e) => e.kind === 'heading').map((e) => key(e.text)));
  for (const e of edits) {
    if (!('markdown' in e)) continue;
    for (const line of e.markdown.split('\n')) if (/^#{1,6}\s/.test(line)) have.add(key(line));
  }
  const level = outline.find((e) => e.id === notesHeadingId)?.level ?? 2;
  const out: prose.BlockEdit[] = [];
  for (const a of asks) {
    if (!a.heading || have.has(key(a.heading))) continue;
    have.add(key(a.heading));
    const markdown = `${'#'.repeat(level)} ${a.heading}`;
    // At the end of these notes: the end of the doc can be past a transcript.
    out.push(
      notesHeadingId === undefined
        ? { op: 'insert_at_end', markdown }
        : { op: 'insert_under_heading', headingId: notesHeadingId, markdown },
    );
  }
  return out;
}

const ASK_WORDS = new Set(
  contentWords('write mark make put label keep note notes point item decision'),
);

/**
 * A deciding clause's words, for whether it licenses a note's Decision label.
 * `one` marks "write the survey point as a decision": a request for the label,
 * so one shared word licenses it, and the request's own words ("write",
 * "point", "decision") are left out so that only its subject can.
 */
export function decisionClause(clause: string): { one: boolean; words: Set<string> } {
  const one = /\bas a decision\b/i.test(clause);
  const words = contentWords(clause).filter((w) => !one || !ASK_WORDS.has(w));
  return { one, words: new Set(words) };
}
