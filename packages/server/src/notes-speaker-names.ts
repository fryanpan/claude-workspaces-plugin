/**
 * Who each voice is, read off the conversation.
 *
 * The engine tells voices apart and cannot name them. The people usually do:
 * somebody says their own name, or is called by it and answers. So while a
 * voice has no settled name, each tick asks the note-taker, in the call it is
 * already making, whether the speech shows who that voice is. The answer
 * comes back as `name_speaker` entries beside the note edits.
 *
 * What the model says is a claim, and the checks here decide what becomes of
 * it. A name nobody said is dropped. A name is settled when the voice says it
 * of itself, or when the conversation supports the same name a second time;
 * until then it is a guess, stored and shown as "Alice?". A name a person
 * gave, or one already settled, is never changed here.
 */
import {
  normalizeSpeakerName,
  speakerGuess,
  speakerIsGuess,
  speakerSureName,
} from '@claude-workspaces/core';
import { trackedNested } from './held-sizes.ts';

/** A voice the note-taker is asked about. */
export interface VoiceToName {
  label: string;
  /** The name it goes by for now, without the "?". */
  guess?: string;
  /** Its first words: where people say who they are. */
  opening: string;
}

/** What the note-taker answered about one voice. */
export interface SpeakerClaim {
  speaker: string;
  name: string;
  sure: boolean;
}

interface SpokenTurn {
  text: string;
  /** The engine's label for the voice. */
  speaker?: string | undefined;
}

const OPENING_TURNS = 2;
const OPENING_CHARS = 160;
const MAX_NAME_WORDS = 4;

/** Not names: what a bot calls somebody with none, and words for a stranger. */
const NO_NAME = /^(?:guest(?: \d+)?|unknown|unnamed|someone|somebody|nobody|participant|host|me)$/i;

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const firstWord = (name: string): string => name.split(/\s+/)[0] ?? name;

/** Is `name`'s first word said in `text`, as a word of its own? */
function says(text: string, name: string): boolean {
  return new RegExp(`(?<![\\p{L}\\p{N}])${escape(firstWord(name))}(?![\\p{L}\\p{N}])`, 'iu').test(
    text,
  );
}

/**
 * `name` as far as it was said: a surname nobody spoke is the model's own.
 * Whole, though, when it is on the board's key terms or the meeting's invite
 * and no other name there starts the same.
 */
function saidPart(name: string, texts: readonly string[], known: readonly string[]): string {
  const listed = known.find((k) => sameName(k, name));
  const alike = new Set(
    known.map((k) => k.toLowerCase()).filter((k) => sameName(firstWord(k), firstWord(name))),
  );
  // "Alice" listed beside "Alice Riverbend" is the same person written short.
  alike.delete(firstWord(name).toLowerCase());
  if (listed && alike.size <= 1 && texts.some((text) => says(text, name))) return listed;
  const parts = name.split(/\s+/);
  const unsaid = parts.findIndex((word) => !texts.some((text) => says(text, word)));
  return (unsaid < 0 ? parts : parts.slice(0, unsaid)).join(' ');
}

const sameName = (a: string | undefined, b: string): boolean =>
  a?.toLowerCase() === b.toLowerCase();

/** "Alice" and "Alice Riverbend" may be one person. */
function mayBeSame(a: string | undefined, b: string): boolean {
  if (a === undefined) return false;
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  const [short, long] = x.length < y.length ? [x, y] : [y, x];
  return long === short || long.startsWith(`${short} `);
}

/** The other voices guessed to be whoever `name` now settles `speaker` as:
 *  the guess was about this voice, so each goes back to having no name. */
export function staleGuesses(
  names: Readonly<Record<string, string>>,
  speaker: string,
  name: string,
): string[] {
  if (speakerIsGuess(name)) return [];
  return Object.entries(names).flatMap(([label, held]) =>
    label !== speaker && speakerIsGuess(held) && mayBeSame(speakerSureName(held), name)
      ? [label]
      : [],
  );
}

/** Does the speaker of `text` give this name as their own? */
function introduces(text: string, name: string): boolean {
  const n = escape(firstWord(name));
  return (
    new RegExp(
      `\\b(?:i['’]?m|i am|this is|my name is|my name['’]s|name['’]s|call me)\\s+${n}(?![\\p{L}\\p{N}'’])`,
      'iu',
    ).test(text) ||
    // "Alice here." and "Alice, from Riverbend", opening the turn.
    new RegExp(`^\\W*${n}(?:\\s+[\\p{L}'’-]+)?,?\\s+(?:here|speaking|from)\\b`, 'iu').test(text)
  );
}

export interface VoiceNaming {
  /** Every settled turn of a tick, with the engine's own labels. */
  heard(turns: readonly SpokenTurn[]): void;
  /** The voices that still need a name. Empty once everybody has one. */
  voices(): VoiceToName[];
  /** The names to apply for this tick's claims, a guess ending in "?". */
  judge(
    claims: readonly SpeakerClaim[],
    tick: { turns: readonly SpokenTurn[]; recent: readonly SpokenTurn[] },
  ): Array<{ speaker: string; name: string }>;
}

/** `names` is the session's live map, read again at every call: a person may
 *  name a voice while a compose is out. */
export function createVoiceNaming(
  names: Readonly<Record<string, string>>,
  known: () => readonly string[] = () => [],
): VoiceNaming {
  const openings = trackedNested('notes-speaker-names.openings', new Map<string, string[]>());
  const settled = (label: string): string | undefined => {
    const name = names[label];
    return name === undefined || speakerIsGuess(name) || NO_NAME.test(name) ? undefined : name;
  };
  const guessOf = (label: string): string | undefined => {
    const name = names[label];
    return name !== undefined && speakerIsGuess(name) ? speakerSureName(name) : undefined;
  };

  return {
    heard(turns) {
      for (const t of turns) {
        if (t.speaker === undefined || t.text.trim() === '') continue;
        const said = openings.get(t.speaker) ?? [];
        const words = t.text.trim().slice(0, OPENING_CHARS);
        // A tick that failed brings its turns back in the next one.
        if (said.length < OPENING_TURNS && !said.includes(words)) said.push(words);
        openings.set(t.speaker, said);
      }
    },
    voices() {
      return [...openings]
        .filter(([label]) => settled(label) === undefined)
        .map(([label, said]) => {
          const guess = guessOf(label);
          return { label, opening: said.join(' … '), ...(guess ? { guess } : {}) };
        });
    },
    judge(claims, tick) {
      const out = new Map<string, string>();
      const said = [...[...openings.values()].flat(), ...tick.recent.map((t) => t.text)];
      const now = tick.turns.map((t) => t.text);
      for (const claim of claims) {
        const claimed = normalizeSpeakerName(speakerSureName(claim.name));
        if (claimed === undefined || NO_NAME.test(claimed)) continue;
        if (claimed.split(/\s+/).length > MAX_NAME_WORDS) continue;
        const name = saidPart(claimed, [...said, ...now], known());
        if (name === '') continue;
        const { speaker } = claim;
        if (!openings.has(speaker) || settled(speaker) !== undefined || out.has(speaker)) continue;
        // One person, one voice: somebody else already settled as this name.
        const others = [...openings.keys()].filter((l) => l !== speaker);
        if (others.some((l) => sameName(settled(l), name) || sameName(out.get(l), name))) continue;
        const own = [
          ...(openings.get(speaker) ?? []),
          ...tick.turns.filter((t) => t.speaker === speaker).map((t) => t.text),
        ];
        const again = sameName(guessOf(speaker), name) && now.some((text) => says(text, name));
        if (claim.sure && (again || own.some((text) => introduces(text, name)))) {
          out.set(speaker, name);
          continue;
        }
        const guess = speakerGuess(name);
        if (sameName(names[speaker], guess)) continue;
        const taken = (l: string) => [names[l], out.get(l)].map((n) => n && speakerSureName(n));
        if (others.some((l) => taken(l).some((n) => mayBeSame(n, name)))) continue;
        out.set(speaker, guess);
      }
      return [...out].map(([speaker, name]) => ({ speaker, name }));
    },
  };
}

/** The question put to the note-taker, or null when every voice has a name. */
export function voiceNamesDirective(voices: readonly VoiceToName[] | undefined): string | null {
  if (!voices || voices.length === 0) return null;
  return [
    'WHO IS SPEAKING. These voices have no settled name yet. Their first words:',
    ...voices.map((v) => `- ${v.label}${v.guess ? `, perhaps ${v.guess}` : ''}: "${v.opening}"`),
    'When the speech shows who one of them is, add one entry to your list of edits:',
    '{"op":"name_speaker","speaker":"B","name":"Alice","sure":true}',
    'The speech shows it when the voice says its own name, or when somebody calls a',
    'person by name and this voice answers. Being talked about is not evidence.',
    'Use a name only as it was said. "sure" is true when the words leave no doubt,',
    'and false for a likely guess. When nothing shows it, add no entry. Write the',
    'notes as usual: this changes none of their tags.',
  ].join('\n');
}
