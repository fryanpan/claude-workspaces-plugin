/**
 * The board's key-terms file: the names its meetings are likely to say.
 *
 * One ordinary doc on the board, titled "Key terms", which the lead keeps
 * current and anybody who may edit the board can change. Every meeting on the
 * board hands its terms to the transcription engine, on the microphone path
 * and the bot path, unless a person typed terms for that recording.
 *
 * Read when a recording starts, so an edit counts from the next recording.
 */
import { MAX_KEY_TERMS, clipTerm } from '@claude-workspaces/core';
import { basenameOfSourceUrl } from './link-titles.ts';

export interface KeyTerms {
  /** What the engine is told to listen for, people first. */
  terms: readonly string[];
  /** The ones under a "People" heading: who may be in the room. */
  people: readonly string[];
}

export interface KeyTermSources {
  boardOf(docId: string): string | undefined;
  docIds(workspaceId: string): readonly string[] | undefined;
  docMeta(docId: string): { title?: string; relPath?: string; sourceUrl?: string } | undefined;
  /** The doc's markdown. May throw; a throw reads as no file. */
  readBody(docId: string): string | null;
}

const NONE: KeyTerms = { terms: [], people: [] };

/** "Key terms", "key-terms.md" and "Key Terms" are one file's name. */
function isKeyTerms(meta: ReturnType<KeyTermSources['docMeta']>): boolean {
  // A doc attached from a file may have no title of its own.
  const title = meta?.title ?? basenameOfSourceUrl(meta?.relPath ?? meta?.sourceUrl);
  const name = title
    ?.trim()
    .replace(/\.md$/i, '')
    .replace(/[-_\s]+/g, ' ')
    .toLowerCase();
  return name === 'key terms';
}

const HEADING = /^#{1,6}\s+(.*)$/;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/;
/** Where a term ends and the words about it begin: "Alice — runs the survey". */
const ASIDE = /\s+[—–-]\s+|:\s|\s*\(/;
/** A longer run of words than this is a sentence, not a name. */
const MAX_WORDS = 6;

function plain(markdown: string): string {
  return markdown
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(?<!\\)(?:\*\*|__|~~|[*`])/g, '')
    .replace(/\\([^a-zA-Z0-9\s])/g, '$1')
    .trim();
}

function termsOn(line: string): string[] {
  const item = LIST_ITEM.exec(line);
  const text = plain(item ? (item[1] ?? '') : line);
  // Outside a list, a line is names only when it does not read as a sentence.
  if (!item && /[.:!?]$|^[|>]/.test(text)) return [];
  const named = text.split(ASIDE)[0] ?? '';
  return named
    .split(/[,;]/)
    .map((t) => t.trim().replace(/^@/, ''))
    .filter((t) => t !== '' && t.split(/\s+/).length <= MAX_WORDS);
}

export function parseKeyTerms(markdown: string): KeyTerms {
  const body = markdown
    .replace(/^---\n[\s\S]*?\n---(?:\n|$)/, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/^(```|~~~)[\s\S]*?^\1.*$/gm, '');
  const people = new Map<string, string>();
  const rest = new Map<string, string>();
  let inPeople = false;
  for (const line of body.split('\n')) {
    const heading = HEADING.exec(line);
    if (heading) {
      inPeople = /^people\b/i.test(plain(heading[1] ?? ''));
      continue;
    }
    for (const raw of termsOn(line)) {
      const term = clipTerm(raw);
      const key = term.toLowerCase();
      const into = inPeople ? people : rest;
      if (!into.has(key)) into.set(key, term);
    }
  }
  for (const key of people.keys()) rest.delete(key);
  return {
    terms: [...people.values(), ...rest.values()].slice(0, MAX_KEY_TERMS),
    people: [...people.values()],
  };
}

/** The terms for a meeting recording into `docId`; empty when its board has
 *  no such file. Never throws: a recording must start without it. */
export function boardKeyTerms(sources: KeyTermSources, docId: string): KeyTerms {
  try {
    const board = sources.boardOf(docId);
    if (board === undefined) return NONE;
    const file = sources.docIds(board)?.find((id) => isKeyTerms(sources.docMeta(id)));
    const body = file === undefined ? null : sources.readBody(file);
    return body === null ? NONE : parseKeyTerms(body);
  } catch {
    return NONE;
  }
}
