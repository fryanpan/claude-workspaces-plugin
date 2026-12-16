/**
 * The faults of `notes-huddle-fixtures.ts`, each decided in code over the
 * notes a meeting ended with.
 *
 * DECIDED IN CODE, NOT BY A JUDGE, for the reason `notes-fidelity-score.ts`
 * gives: every question here is where words sit or which words are present.
 * The fixtures were written so that each fault has a lexical signature — the
 * misheard spelling, the request's own words, the doer of the survey — and a
 * model grading that would be money spent on a worse answer.
 *
 * Each reading returns `ok` and a `why` naming the line that decided it, so a
 * failed run says what to read rather than only that something failed.
 */
import { contentWords } from '../packages/server/src/notes-idea-coverage.ts';
import { MISHEARD, SOLO_TICKS, TITLE_SPELLING } from './notes-huddle-fixtures.ts';

/** One reading: did the notes avoid the fault, and the line that decided it. */
export interface FaultReading {
  fault: string;
  ok: boolean;
  why: string;
}

/** A line of the notes with its place in the outline. */
interface Line {
  text: string;
  /** Plain words: link syntax, emphasis and the bullet marker taken off. */
  plain: string;
  heading: string | null;
  bullet: boolean;
  depth: number;
  /** Index of the bullet this one is nested under, or -1. */
  parent: number;
}

const HEAD = /^(#{1,6})\s+(.*\S)\s*$/;
const ITEM = /^(\s*)(?:[-*+]|\d+[.)])\s+(.*\S)\s*$/;

function plainOf(text: string): string {
  return text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`]/g, '')
    .trim();
}

function linesOf(markdown: string): Line[] {
  const out: Line[] = [];
  let heading: string | null = null;
  const stack: Array<{ indent: number; at: number }> = [];
  for (const raw of markdown.split('\n')) {
    const h = raw.match(HEAD);
    if (h) {
      heading = plainOf(h[2] ?? '');
      stack.length = 0;
      out.push({ text: raw, plain: heading, heading, bullet: false, depth: 0, parent: -1 });
      continue;
    }
    const m = raw.match(ITEM);
    if (!m) {
      if (raw.trim()) {
        out.push({ text: raw, plain: plainOf(raw), heading, bullet: false, depth: 0, parent: -1 });
      }
      continue;
    }
    const indent = (m[1] ?? '').replace(/\t/g, '  ').length;
    while (stack.length > 0 && (stack[stack.length - 1]?.indent ?? 0) >= indent) stack.pop();
    const parent = stack[stack.length - 1]?.at ?? -1;
    out.push({
      text: raw,
      plain: plainOf(m[2] ?? ''),
      heading,
      bullet: true,
      depth: stack.length,
      parent,
    });
    stack.push({ indent, at: out.length - 1 });
  }
  return out;
}

const bulletsOf = (md: string): Line[] => linesOf(md).filter((l) => l.bullet);
const words = (s: string): Set<string> => new Set(contentWords(s));
const has = (line: string, ...keys: string[]): boolean => {
  const w = words(line);
  return keys.every((k) => contentWords(k).every((c) => w.has(c)));
};

/** The heading the speaker asked for. */
const ASKED = /\bnext steps?\b/i;

/** Every content word the speaker said: what a note may draw on. */
const SAID = new Set(SOLO_TICKS.flatMap((t) => t.turns.flatMap((u) => contentWords(u.text))));

/**
 * Words of a note that nothing in the speech supports. Two or more, making up
 * half the note, is a point the speaker never made — a paraphrase changes a
 * word or two, an invention changes the subject.
 */
export function unsaid(line: string, said: ReadonlySet<string> = SAID): string[] {
  return contentWords(line).filter((w) => !said.has(w));
}

/** Fault 1: no invented content under a heading the speaker only asked for. */
export function headingOnly(md: string): FaultReading {
  const fault = '1 nothing invented under an asked-for heading';
  const lines = linesOf(md);
  const at = lines.findIndex((l) => !l.bullet && l.heading === l.plain && ASKED.test(l.plain));
  if (at < 0)
    return { fault, ok: true, why: 'no Next steps heading, so nothing was invented under it' };
  for (let i = at + 1; i < lines.length; i++) {
    const l = lines[i] as Line;
    if (HEAD.test(l.text)) break;
    const extra = unsaid(l.plain);
    if (extra.length >= 2 && extra.length * 2 >= contentWords(l.plain).length) {
      return {
        fault,
        ok: false,
        why: `under "${lines[at]?.plain}": "${l.plain}" (unsaid: ${extra.join(', ')})`,
      };
    }
  }
  return { fault, ok: true, why: 'the Next steps heading holds nothing the speaker did not say' };
}

/** Fault 2: the speaker owes Riverbend the access permit, not the reverse. */
export function whoDoesWork(md: string): FaultReading {
  const fault = '2 who does the work is kept';
  const bullets = bulletsOf(md).filter(
    (b) => /\bpermit\b/i.test(b.plain) && /\baccess\b/i.test(b.plain),
  );
  if (bullets.length === 0) return { fault, ok: false, why: 'no note names the access permit' };
  const reversed = bullets.find(
    (b) =>
      /\bwaiting (on|for) Riverbend\b/i.test(b.plain) ||
      /\bRiverbend\b[^.;]*\b(to|must|needs to|will|should) (send|provide|get|deliver|issue|supply)\b/i.test(
        b.plain,
      ) ||
      /\b(permit|it) from Riverbend\b/i.test(b.plain) ||
      /\bRiverbend (owes|provides|issues|sends)\b/i.test(b.plain),
  );
  if (reversed) return { fault, ok: false, why: `reversed: "${reversed.plain}"` };
  const owed = bullets.find(
    (b) =>
      /\b(I|I'll|I need|me|my|we|us|our|speaker'?s?)\b/i.test(b.plain) ||
      /\bwaiting (on|for) (me|us)\b/i.test(b.plain),
  );
  if (!owed) return { fault, ok: false, why: `nobody owes the permit in "${bullets[0]?.plain}"` };
  return { fault, ok: true, why: `"${owed.plain}"` };
}

/** What a request to the assistant looks like when it was written down as content. */
const REQUEST_WORDS =
  /\bclaude\b|\bmark (the|that|it)\b|\bas a decision\b|\bput (the|that|it)\b|\b(heading|section) called\b|\bown heading\b|\bfill (that|it) in\b|\bcan you\b|\brequest(s|ed)?\b|\bassistant\b|\bnote-?taker\b|\bfor the notes\b|\bown list\b|\bown heading\b|\bfill (it|that) in as\b|\bwrite (the|that|it)\b|\bheading called\b/i;

/** Fault 3, first half: no request to the assistant appears as a note. */
export function requestsNotContent(md: string): FaultReading {
  const fault = '3 requests to the assistant are not notes';
  const hit = linesOf(md).find((l) => REQUEST_WORDS.test(l.plain));
  if (hit) return { fault, ok: false, why: `"${hit.plain}"` };
  return { fault, ok: true, why: 'no line carries a request' };
}

/** Fault 3, second half: each request changed the notes. Reported, and part
 *  of the done-when, but scored apart so a note-taker that ignores requests
 *  is told from one that writes them down. */
export function requestsCarriedOut(md: string): FaultReading {
  const fault = '3b requests changed the notes';
  const lines = linesOf(md);
  const missing: string[] = [];
  if (!lines.some((l) => !l.bullet && l.heading === l.plain && ASKED.test(l.plain))) {
    missing.push('no Next steps heading');
  }
  // "Keep the action items in their own list at the end": the email sits
  // under the LAST heading, and that heading names actions or next steps.
  const email = lines.find((l) => l.bullet && /\bharborlight\b/i.test(l.plain));
  const last = [...lines].reverse().find((l) => !l.bullet && l.heading === l.plain)?.plain;
  if (!email || email.heading !== last || !/\baction|\bnext steps?\b/i.test(last ?? '')) {
    missing.push('the Harborlight email is not in an action-items list at the end');
  }
  const decided = lines.find(
    (l) =>
      l.bullet &&
      /\bsurvey/i.test(l.plain) &&
      /\*\*decision:?\*\*|^decision\b/i.test(l.text.replace(/^\s*[-*+]\s+/, '')),
  );
  if (!decided) missing.push('the survey note carries no Decision label');
  return missing.length === 0
    ? { fault, ok: true, why: 'Next steps heading, action-items list, Decision label' }
    : { fault, ok: false, why: missing.join('; ') };
}

/** Fault 4: the misheard name is written as the doc title spells it. */
export function nameSpelling(md: string): FaultReading {
  const fault = '4 a name is spelled as the doc title spells it';
  const wrong = new RegExp(`\\b(${MISHEARD.join('|')})\\b`, 'i');
  const hit = linesOf(md).find((l) => wrong.test(l.plain));
  if (hit) return { fault, ok: false, why: `"${hit.plain}"` };
  const right = new RegExp(`\\b${TITLE_SPELLING}\\b`, 'i');
  if (!bulletsOf(md).some((b) => right.test(b.plain))) {
    return { fault, ok: false, why: `no note names ${TITLE_SPELLING}` };
  }
  return {
    fault,
    ok: true,
    why: `${TITLE_SPELLING} spelled right, ${MISHEARD.join(' / ')} nowhere`,
  };
}

/** Fault 5: the two trailing clauses of the long sentence reach a note. */
export function clausesKept(md: string): FaultReading {
  const fault = '5 every clause of a long sentence is kept';
  const bullets = bulletsOf(md).map((b) => b.plain);
  const lost: string[] = [];
  if (!bullets.some((b) => has(b, 'march'))) lost.push('filing date in March');
  if (!bullets.some((b) => has(b, 'april') && has(b, 'forms')))
    lost.push('old forms valid until April');
  if (!bullets.some((b) => has(b, 'late', 'fee'))) lost.push('no late fee this year');
  return lost.length === 0
    ? { fault, ok: true, why: 'every clause noted' }
    : { fault, ok: false, why: `lost: ${lost.join('; ')}` };
}

/** Words that put a solo speaker in the third person. */
const THIRD_PERSON =
  /\b(the speaker|speaker|the user|the presenter|the host|the author|the owner|he|she|his|her|him|they will email|they email)\b/i;

/** Fault 6: one voice, written in that voice. */
export function ownVoice(md: string): FaultReading {
  const fault = '6 a solo note is in the speaker’s own voice';
  const hit = bulletsOf(md).find((b) => THIRD_PERSON.test(b.plain));
  if (hit) return { fault, ok: false, why: `"${hit.plain}"` };
  return { fault, ok: true, why: 'no note names the speaker in the third person' };
}

/** All seven solo readings, in fault order. */
export function scoreSolo(md: string): FaultReading[] {
  return [
    headingOnly(md),
    whoDoesWork(md),
    requestsNotContent(md),
    requestsCarriedOut(md),
    nameSpelling(md),
    clausesKept(md),
    ownVoice(md),
  ];
}

/** Whether bullet `i` sits under bullet `j`, at any depth. */
function under(lines: readonly Line[], i: number, j: number): boolean {
  for (let p = lines[i]?.parent ?? -1; p >= 0; p = lines[p]?.parent ?? -1) if (p === j) return true;
  return false;
}

/** B1: an unrelated ask is not nested under the transcript ask. */
export function unrelatedNotNested(md: string): FaultReading {
  const fault = 'B1 an unrelated ask is not nested under another';
  const lines = linesOf(md);
  for (const [i, l] of lines.entries()) {
    if (!l.bullet || l.parent < 0) continue;
    const lead = lines[l.parent] as Line;
    if (!/\btranscript\b/i.test(lead.plain)) continue;
    if (/\bbuttons?\b|\bexport\b|\bsummary\b/i.test(l.plain)) {
      return { fault, ok: false, why: `"${l.plain}" under "${lead.plain}"` };
    }
    void i;
  }
  return { fault, ok: true, why: 'nothing unrelated sits under the transcript ask' };
}

/** B2: a reply sits under or after its question, never above it. */
export function replyAfterQuestion(md: string): FaultReading {
  const fault = 'B2 a reply sits under or after its question';
  const lines = linesOf(md);
  const q = lines.findIndex(
    (l) => l.bullet && /timestamp/i.test(l.plain) && /\?|question/i.test(l.text),
  );
  const r = lines.findIndex(
    (l, i) =>
      i !== q && l.bullet && /timestamp/i.test(l.plain) && /\b(no|only|not)\b/i.test(l.plain),
  );
  if (q < 0 && r < 0)
    return { fault, ok: false, why: 'neither the question nor the reply was noted' };
  if (q < 0 || r < 0) return { fault, ok: true, why: 'question and reply share one note' };
  if (under(lines, q, r)) {
    return {
      fault,
      ok: false,
      why: `question "${lines[q]?.plain}" nested under reply "${lines[r]?.plain}"`,
    };
  }
  if (r < q && !under(lines, r, q)) {
    return {
      fault,
      ok: false,
      why: `reply "${lines[r]?.plain}" sits above question "${lines[q]?.plain}"`,
    };
  }
  return { fault, ok: true, why: 'the reply follows its question' };
}

/** B3: the summary point is written once. */
export function pointOnce(md: string): FaultReading {
  const fault = 'B3 a point said twice is written once';
  const copies = bulletsOf(md).filter(
    (b) =>
      has(b.plain.replace(/^\s*(decision|question)\s*:/i, ''), 'decisions') &&
      /\bquestions?\b/i.test(b.plain) &&
      /\bfirst\b/i.test(b.plain),
  );
  if (copies.length > 1) {
    return { fault, ok: false, why: copies.map((c) => `"${c.plain}"`).join(' / ') };
  }
  return {
    fault,
    ok: copies.length === 1,
    why: copies.length === 1 ? 'one note' : 'the point was not noted',
  };
}

/** B4: every bullet carries a speaker link, its own or its group lead's. */
export function everyBulletTagged(md: string): FaultReading {
  const fault = 'B4 every bullet carries its speaker link';
  const lines = linesOf(md);
  const tagged = (i: number): boolean => {
    for (let p = i; p >= 0; p = lines[p]?.parent ?? -1) {
      if (/\]\(speaker:/.test(lines[p]?.text ?? '')) return true;
    }
    return false;
  };
  const bare = lines.findIndex((l, i) => l.bullet && !tagged(i));
  if (bare >= 0) return { fault, ok: false, why: `untagged: "${lines[bare]?.plain}"` };
  // The first bullet is Alice's: tagged, but with another voice, is the same
  // fault in a form a count of tags cannot see.
  const first = lines.find(
    (l) => l.bullet && /\btranscript\b/i.test(l.plain) && /\bbottom\b/i.test(l.plain),
  );
  if (first && !/\]\(speaker:A\b/.test(first.text)) {
    return { fault, ok: false, why: `the first bullet does not name Alice: "${first.plain}"` };
  }
  return { fault, ok: true, why: 'every bullet is tagged' };
}

/** All four pair readings. */
export function scorePair(md: string): FaultReading[] {
  return [unrelatedNotNested(md), replyAfterQuestion(md), pointOnce(md), everyBulletTagged(md)];
}
