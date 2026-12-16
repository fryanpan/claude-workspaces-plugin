/**
 * A name the engine misheard, written the way the doc title spells it.
 *
 * WHY. A solo huddle's notes kept a misheard name although the doc title,
 * which the note-taker is sent, had the right spelling. The prompt already
 * said "if a word is garbled, use the reading that agrees with the project
 * context", and the model did not. Measured on an invented huddle titled
 * "Saltmarsh permit renewal" whose transcript says "Salt Marsh" and "Saul
 * Marsh": the shipped note-taker kept a misheard spelling on 2 of 3 runs.
 *
 * WHICH HALF IS CODE. Whether a transcript word is a near miss of a title
 * word is decidable, so it is decided here and not asked of the model:
 * `respellings` finds the pairs, the prompt names them on the tick that
 * carries them (`respellDirective`), and `respellEdits` writes the title's
 * spelling into whatever the model answered, so a note that kept the heard
 * form is corrected anyway.
 *
 * WHAT COUNTS AS A NAME. A capitalised word of five letters or more in the
 * doc title. WHAT COUNTS AS A MISHEARING of one: two
 * capitalised words in a row that run together to within an edit or two of
 * it ("Salt Marsh", "Saul Marsh"), or one capitalised word within an edit or
 * two of it that does not open a sentence and that the speech never says in
 * lower case ("Riverbed" for "Riverbend"). The first letter must agree. A
 * sentence-opening word is left alone, because a capital there says nothing
 * about whether the word is a name.
 */

import type { NotesComposeInput } from './meeting-notes.ts';

/** A transcript spelling and the title spelling it stands for. */
export interface Respelling {
  heard: string;
  spelled: string;
}

const NAME = /^[A-Z][A-Za-z]{4,}$/;
const CAP = /^[A-Z][a-z]+$/;

/** Edit distance, bounded: anything past `max` returns `max + 1`. */
function distance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const v = Math.min((prev[j] ?? 0) + 1, (row[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost);
      row.push(v);
      if (v < best) best = v;
    }
    if (best > max) return max + 1;
    prev = row;
  }
  return prev[b.length] ?? max + 1;
}

/** How far a heard form may be from a name of this length. */
const allowed = (name: string): number => (name.length >= 7 ? 2 : 1);

function near(heard: string, name: string): boolean {
  const h = heard.toLowerCase();
  const n = name.toLowerCase();
  if (h === n || h[0] !== n[0]) return false;
  return distance(h, n, allowed(n)) <= allowed(n);
}

/** The names the sources carry. */
export function namesIn(sources: readonly string[]): string[] {
  const out = new Set<string>();
  for (const s of sources) {
    for (const w of s.split(/[^A-Za-z]+/)) if (NAME.test(w)) out.add(w);
  }
  return [...out];
}

/**
 * Every near miss of a title name that `speech` contains, once each.
 * `sources` are where the right spellings are: the doc title.
 */
export function respellings(speech: readonly string[], sources: readonly string[]): Respelling[] {
  const names = namesIn(sources);
  if (names.length === 0) return [];
  const lower = new Set(
    speech.flatMap((s) => s.split(/[^A-Za-z]+/).filter((w) => /^[a-z]+$/.test(w))),
  );
  const found = new Map<string, string>();
  for (const text of speech) {
    for (const sentence of text.split(/(?<=[.!?])\s+/)) {
      // A possessive is the name it belongs to: "Riverbend's" is no mishearing.
      const words = sentence
        .split(/\s+/)
        .map((w) => w.replace(/['’]s\b.*$/, '').replace(/[^A-Za-z]/g, ''));
      for (let i = 0; i < words.length; i++) {
        const w = words[i] ?? '';
        const next = words[i + 1] ?? '';
        if (CAP.test(w) && CAP.test(next)) {
          const name = names.find(
            (n) => n.toLowerCase() === `${w}${next}`.toLowerCase() || near(`${w}${next}`, n),
          );
          if (name) {
            found.set(`${w} ${next}`, name);
            i++;
            continue;
          }
        }
        if (i === 0 || !CAP.test(w) || lower.has(w.toLowerCase())) continue;
        if (names.includes(w)) continue;
        const name = names.find((n) => near(w, n));
        if (name) found.set(w, name);
      }
    }
  }
  return [...found].map(([heard, spelled]) => ({ heard, spelled }));
}

/** The per-tick line naming each pair, or null when there is none. */
export function respellDirective(pairs: readonly Respelling[]): string | null {
  if (pairs.length === 0) return null;
  return [
    'This speech spells a name another way than the doc title. Write the title spelling:',
    ...pairs.map((p) => `- "${p.heard}" is "${p.spelled}"`),
  ].join('\n');
}

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// A link or tag, or a bare URL: its text is a person's name or an address,
// never prose the engine misheard.
const LINKED = /\[[^\]]*\]\([^)]*\)|\bhttps?:\/\/\S+/g;

/**
 * Write the title spelling over every heard form in the edits' markdown, in
 * the prose only: a speaker tag `[@Alice](speaker:B)` and a URL keep their text.
 */
export function respellText(markdown: string, pairs: readonly Respelling[]): string {
  if (pairs.length === 0) return markdown;
  const fix = (prose: string): string => {
    let out = prose;
    for (const p of pairs) {
      out = out.replace(
        new RegExp(`\\b${escape(p.heard).replace(/ /g, '\\s+')}\\b`, 'g'),
        p.spelled,
      );
    }
    return out;
  };
  let out = '';
  let at = 0;
  for (const m of markdown.matchAll(LINKED)) {
    out += fix(markdown.slice(at, m.index)) + m[0];
    at = (m.index ?? 0) + m[0].length;
  }
  return out + fix(markdown.slice(at));
}

/**
 * The doc title: where a name's right spelling is. Not the board's task
 * titles: they carry people's first names, and a first name said in the
 * meeting is not a mishearing of a similar one some task names.
 */
function nameSources(input: Pick<NotesComposeInput, 'context'>): string[] {
  const title = input.context?.docTitle;
  return title ? [title] : [];
}

/** The pairs one tick's words carry, with the words just before them. */
export function respellingsFor(
  input: Pick<NotesComposeInput, 'context' | 'recent' | 'tick'>,
): Respelling[] {
  const speech = [...(input.recent ?? []), ...input.tick.turns].map((t) => t.text);
  return respellings(speech, nameSources(input));
}

/** The prompt block for one tick, or null. */
export function respellBlock(input: NotesComposeInput): string | null {
  return respellDirective(respellingsFor(input));
}
