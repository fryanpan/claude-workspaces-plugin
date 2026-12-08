/**
 * Whether speech the microphone heard was said to the assistant, or by
 * people near the speaker talking to each other.
 *
 * The owner keeps the voice panel open while other people in the room talk.
 * On 10 Nov eight pieces of family talk ("Can I go?") became requests, each
 * woke the lead, and each reply played into the room; on 4 Nov background
 * speech in three other languages did the same. Nothing before this asked
 * whether the words were meant for the agent.
 *
 * A turn that names the assistant passes with no call. Every other heard
 * turn is read by Haiku once, with the last few turns of the conversation so
 * a short reply to the agent's own question reads as addressed, and with the
 * language the listener tagged so foreign background speech reads as noise.
 * A failed, slow or unreadable call counts as addressed: a request lost to an
 * outage costs the owner more than one stray request.
 *
 * Typed and tapped turns never come here (`SpokenAnswerer.answer`): only the
 * microphone hears the room.
 */
import type { VoiceComplete } from '../voice-classifier.ts';
import type { ConversationTurn } from './agent-conversation.ts';

/** The question, as the judge is asked it. */
export const ADDRESSED_SYSTEM = [
  'A microphone stays open beside a person who works with an AI assistant by voice. Other',
  'people may be in the room: family, children, colleagues, a call on speaker, a TV. You get',
  'one stretch of speech the microphone caught, as speech-to-text. Decide whether it was said',
  'TO THE ASSISTANT.',
  'ADDRESSED: a request or question about work the assistant can do (tasks, docs, code,',
  'reviews, the board, a page on screen, looking something up); an instruction ("look at',
  'this", "go ahead", "stop"); an answer or follow-up to what the assistant last said;',
  'anything that names the assistant.',
  'NOT: talk between people in the room, such as household talk, asking another person for',
  'permission or about themselves ("Can I go?", "Did you just snort?", "Where are your',
  'shoes?"), words to a child or a pet, one side of a phone call, TV or video audio, singing;',
  'speech in a language other than the one the person uses with the assistant; a fragment',
  'with no request in it.',
  'If the conversation shows the assistant just asked something, a short reply ("yes", "the',
  'second one") is ADDRESSED.',
  'If unsure, answer ADDRESSED: a missed request costs more than a stray one.',
  'Answer with one word: ADDRESSED or NOT.',
].join('\n');

/** Turns of the conversation the judge reads, newest last. */
export const ADDRESSED_HISTORY = 4;
/** How old a lead chat turn the judge may read (`judgedHistory`): a question
 *  the lead asked yesterday must not make "yes" said to the room an answer. */
export const ADDRESSED_HISTORY_MS = 10 * 60_000;
/** The longest a judged turn may hold up a request; past it, it goes. */
export const ADDRESSED_TIMEOUT_MS = 1500;
/** Characters of each earlier turn the judge reads. */
const HISTORY_CHARS = 300;

export interface HeardTurn {
  /** The words, as heard (the wake word not yet taken off). */
  heard: string;
  /** The language most of its words were tagged, when the listener tags. */
  language?: string;
  /** The language the speaker uses with the assistant. */
  expected: string;
  /** The conversation so far with the addressed agent, oldest first. */
  recent: readonly ConversationTurn[];
  /** The addressed agent's display name, which counts as naming it. */
  agentName?: string;
}

/** Asks the judge: true for addressed, false for not, null for no verdict. */
export type AddressJudge = (system: string, user: string) => Promise<string>;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** "Claude, …", "hey Claude …", or the agent's own name said first or last
 *  ("Riverbend lead, look at this"): a name inside a sentence ("lead the
 *  way") is not someone being called. */
export function namesAssistant(heard: string, agentName?: string): boolean {
  if (/^\s*(?:(?:hey|hi|ok|okay|so)[\s,]+)?claude(?![\w'])/i.test(heard)) return true;
  const name = agentName?.trim();
  if (!name) return false;
  const n = escapeRe(name);
  return new RegExp(
    `^\\s*(?:(?:hey|hi|ok|okay|so)[\\s,]+)?${n}(?![\\w'])|(?<![\\w'])${n}[\\s.!?,]*$`,
    'i',
  ).test(heard);
}

export function addressedPrompt(t: HeardTurn): string {
  const lines: string[] = [];
  const recent = t.recent.slice(-ADDRESSED_HISTORY);
  if (recent.length > 0) {
    lines.push('Earlier conversation with the assistant, oldest first:');
    for (const r of recent)
      lines.push(
        `${r.from === 'agent' ? 'Assistant' : 'Person'}: ${r.text.slice(0, HISTORY_CHARS)}`,
      );
    lines.push('');
  }
  if (t.language && t.language !== t.expected) {
    lines.push(
      `The listener tagged this speech as language "${t.language}"; the person speaks "${t.expected}" to the assistant.`,
      '',
    );
  }
  lines.push('Speech just heard:', t.heard.trim(), '', 'Was it said to the assistant?');
  return lines.join('\n');
}

/** The judge's answer, or null when it said neither word. */
export function readAddressed(answer: string): boolean | null {
  const a = answer.trim().toUpperCase();
  if (a.startsWith('NOT')) return false;
  if (a.startsWith('ADDRESSED')) return true;
  return null;
}

/**
 * Whether `t` was said to the assistant. `judge` absent (a server with no
 * model key, every test server): only the free rule runs, and anything it
 * does not settle counts as addressed, as before this existed.
 */
export async function saidToAssistant(
  t: HeardTurn,
  judge: AddressJudge | undefined,
  timeoutMs = ADDRESSED_TIMEOUT_MS,
): Promise<boolean> {
  if (!t.heard.trim()) return true;
  if (namesAssistant(t.heard, t.agentName)) return true;
  if (!judge) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  try {
    const answer = await Promise.race([
      judge(ADDRESSED_SYSTEM, addressedPrompt(t)).then(readAddressed, () => null),
      late,
    ]);
    return answer !== false;
  } finally {
    clearTimeout(timer);
  }
}

/** Words heard per tagged language across one turn's final pieces. */
export class TurnLanguage {
  private words = new Map<string, number>();

  add(text: string, language: string | undefined): void {
    if (!language) return;
    const n = text.trim().split(/\s+/).filter(Boolean).length;
    this.words.set(language, (this.words.get(language) ?? 0) + n);
  }

  /** The language most words were tagged; the first on a tie. */
  top(): string | undefined {
    let best: string | undefined;
    let most = 0;
    for (const [lang, n] of this.words)
      if (n > most) {
        best = lang;
        most = n;
      }
    return best;
  }

  clear(): void {
    this.words.clear();
  }
}

/** The judge over a completer (`haikuVoiceComplete`). */
export function voiceAddressJudge(complete: VoiceComplete): AddressJudge {
  return (system, user) => complete({ system, user });
}
