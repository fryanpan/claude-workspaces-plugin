#!/usr/bin/env bun
/**
 * Which board events the lead's session has not had, so `lead.sh supervise`
 * types its wake line only for those. It runs this while an event is queued
 * or a typed line is still owed, and not otherwise.
 *
 *   bun lead-wake.ts <lead root> <conversation folder> <session start, s>
 *                    <line typed at, s; 0 for not typed> <0|1|force> <wake line>
 *
 * Folders under the lead root:
 *
 *   board-queue/       what the relay kept (pane-wake.ts), not yet decided
 *   board-events/      events the channel did not deliver; the typed line
 *                      asks the session to read these
 *   board-delivered/   whole batches that are settled; kept, never read here
 *   board-wake-owed    exists while the typed line is owed
 *
 * **Delivered** means the session's transcript holds the event as a channel
 * frame of its own, and the turn that took it ended in a reply. Claude Code
 * writes a frame that starts a turn as a `user` record, and one that reaches a
 * turn already running as a `queued_command` attachment. The whole text of the
 * record has to be that one frame, with the event's own ids and words, received
 * no earlier than the event was sent, and one record stands for one event. So
 * a comment, a file or a tool's result that quotes a channel tag is never a
 * delivery.
 *
 * An event whose turn died (the session was ended first, the turn was
 * interrupted or cut short, or the API call failed) counts as missing. One
 * whose turn is still running, or that Claude Code holds for the model's next
 * step (an `enqueue` record), is `taken`: nothing is typed yet, and it is
 * judged again later.
 *
 * Prints three words: `<events> <line> <state>`.
 *   events  none, taken, missing, or released (moved to board-events/)
 *   line    the typed line: seen once a turn that took it ended in a reply,
 *           taken while that turn runs, else unseen
 *   state   idle, busy or unknown (lead-idle.ts)
 *
 * Missing events are released only when asked: `1` releases them if the
 * session is idle, `force` also if its state is unknown. The marker is
 * written before any file moves, so a run cut short still owes the line.
 */
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Rec, type TurnState, atOf, endOf, parseRecord, turnOf } from './lead-idle.ts';
import { newestTranscript, tailLines } from './lead-stuck.ts';

/** The server name Claude Code gives the plugin's relay, inline or installed. */
const CHANNEL_OPEN = '<channel source="plugin:claude-workspaces:';
const CHANNEL_CLOSE = '</channel>';

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescape = (s: string): string =>
  s.replace(/&(?:#(x[0-9a-f]{1,4}|\d{1,5})|(amp|lt|gt|quot|apos));/gi, (_, code, name) =>
    name
      ? (NAMED[name.toLowerCase()] as string)
      : String.fromCharCode(Number(code.replace(/^x/i, '0x'))),
  );

/** One event's identity: its ids and its words, alike from the inbox and from a frame. */
const keyOf = (ids: string, words: string): string =>
  `${unescape(ids).replace(/\s+/g, ' ').trim()}\n${unescape(words).trim()}`;

export interface QueuedEvent {
  /** The block as the relay wrote it. */
  raw: string;
  /** Null for text that is not a whole block, which is never delivered. */
  key: string | null;
  sentAt: number;
}

/** A batch's events (`inboxEntry` in pane-wake.ts writes the blocks). */
export function parseBatch(text: string): QueuedEvent[] {
  const events: QueuedEvent[] = [];
  let rest = text;
  while (rest.trim() !== '') {
    const head = /^### (\S*)(?: ([^\n]*))?\n\n(`{3,})text\n/.exec(rest);
    const close = head ? `\n${head[3]}\n\n` : '';
    const end = head ? rest.indexOf(close, head[0].length) : -1;
    if (!head || end < 0) {
      events.push({ raw: rest, key: null, sentAt: Number.NaN });
      break;
    }
    const raw = rest.slice(0, end + close.length);
    events.push({
      raw,
      key: keyOf(head[2] ?? '', rest.slice(head[0].length, end)),
      sentAt: Date.parse(head[1] ?? ''),
    });
    rest = rest.slice(raw.length);
  }
  return events;
}

/** The key of a text that is one whole channel frame from the board, else null. */
export function frameKey(record: string): string | null {
  const text = record.trim();
  if (!text.startsWith(CHANNEL_OPEN) || !text.endsWith(CHANNEL_CLOSE)) return null;
  const attr = / ([A-Za-z_][\w-]*)="([^"]*)"/y;
  attr.lastIndex = '<channel'.length;
  const ids: string[] = [];
  let at = attr.lastIndex;
  for (let m = attr.exec(text); m; m = attr.exec(text)) {
    if (m[1] !== 'source') ids.push(`${m[1]}=${m[2]}`);
    at = attr.lastIndex;
  }
  if (text[at] !== '>') return null;
  return keyOf(ids.join(' '), text.slice(at + 1, -CHANNEL_CLOSE.length));
}

/** What a record handed the model as a prompt: typed, or a channel frame. Never a tool's result. */
function promptsOf(o: Rec): string[] {
  if (o.type === 'attachment') {
    const a = o.attachment;
    return a?.type === 'queued_command' && typeof a.prompt === 'string' ? [a.prompt] : [];
  }
  if (o.type !== 'user') return [];
  const content = o.message?.content;
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((b) => (b?.type === 'text' && typeof b.text === 'string' ? [b.text] : []));
}

interface Prompt {
  at: number;
  /** open: its turn is running; ended: it ended in a reply; died: it ended without one. */
  turn: 'open' | 'ended' | 'died';
}

interface Frame extends Prompt {
  key: string;
}

export interface Transcript {
  frames: Frame[];
  /** Frames Claude Code holds for the model's next step. */
  held: { key: string; at: number }[];
  line: 'seen' | 'taken' | 'unseen';
  state: TurnState;
}

/** Everything the decision needs from the transcript's lines; times in ms. */
export function readTranscript(
  lines: readonly string[],
  startMs: number,
  typedMs: number,
  wakeLine: string,
): Transcript {
  const frames: Frame[] = [];
  const typed: Prompt[] = [];
  const held: Transcript['held'] = [];
  let open: Prompt[] = [];
  const close = (turn: 'ended' | 'died') => {
    for (const f of open) f.turn = turn;
    open = [];
  };
  let inSession = false;
  // As stateIn in lead-idle.ts, in the same pass over the lines.
  let state: TurnState = 'unknown';
  for (const line of lines) {
    const o = parseRecord(line);
    if (o === null || o.isSidechain === true) continue;
    const at = atOf(o);
    if (o.type === 'queue-operation') {
      const key = typeof o.content === 'string' ? frameKey(o.content) : null;
      if (o.operation === 'enqueue' && key !== null && at >= startMs) held.push({ key, at });
      continue;
    }
    const turn = turnOf(o);
    if (turn === null) continue;
    state = at < startMs ? 'idle' : turn;
    if (!inSession && at >= startMs) {
      // The turn an earlier session was in when it ended is not resumed.
      inSession = true;
      close('died');
    }
    for (const text of promptsOf(o)) {
      const key = frameKey(text);
      if (key !== null) {
        const frame: Frame = { key, at, turn: 'open' };
        frames.push(frame);
        open.push(frame);
      } else if (
        typedMs > 0 &&
        at >= typedMs &&
        o.origin?.kind !== 'channel' &&
        !text.trimStart().startsWith('<channel ') &&
        text.includes(wakeLine)
      ) {
        const prompt: Prompt = { at, turn: 'open' };
        typed.push(prompt);
        open.push(prompt);
      }
    }
    const end = endOf(o);
    if (end !== null) close(end);
  }
  if (!inSession) close('died');
  const line = typed.some((p) => p.turn === 'ended')
    ? 'seen'
    : typed.some((p) => p.turn === 'open')
      ? 'taken'
      : 'unseen';
  return { frames, held, line, state };
}

export type Fate = 'delivered' | 'taken' | 'missing';

/** Each event's fate, in the order given. */
export function fates(events: readonly QueuedEvent[], t: Transcript): Fate[] {
  const spent = new Set<object>();
  const take = <T extends { key: string; at: number }>(e: QueuedEvent, from: readonly T[]) => {
    const hit = from.find((f) => !spent.has(f) && f.key === e.key && f.at >= e.sentAt);
    if (hit) spent.add(hit);
    return hit;
  };
  const live = t.frames.filter((f) => f.turn !== 'died');
  const out = new Map<QueuedEvent, Fate>();
  for (const e of [...events].sort((a, b) => a.sentAt - b.sentAt)) {
    const frame = take(e, live);
    if (frame) out.set(e, frame.turn === 'ended' ? 'delivered' : 'taken');
    // Held frames reach the model at its next step. Once the session is idle
    // there is none, so a frame still held is missing.
    else out.set(e, t.state === 'busy' && take(e, t.held) ? 'taken' : 'missing');
  }
  return events.map((e) => out.get(e) as Fate);
}

const NOTHING_READ: Transcript = { frames: [], held: [], line: 'unseen', state: 'unknown' };

function look(dir: string, startMs: number, typedMs: number, wakeLine: string): Transcript {
  const file = newestTranscript(dir);
  if (file === null) return { ...NOTHING_READ, state: 'idle' };
  try {
    return readTranscript(tailLines(file), startMs, typedMs, wakeLine);
  } catch {
    return NOTHING_READ;
  }
}

export function run(
  root: string,
  dir: string,
  startS: number,
  typedS: number,
  release: string,
  wakeLine: string,
): string {
  const queue = join(root, 'board-queue');
  const events = join(root, 'board-events');
  const delivered = join(root, 'board-delivered');
  for (const d of [queue, events, delivered]) mkdirSync(d, { recursive: true, mode: 0o700 });
  // The batches first: an event in one is already on its way to the session.
  const batches = readdirSync(queue)
    .filter((n) => n.endsWith('.md'))
    .sort()
    .map((name) => ({ name, events: parseBatch(readFileSync(join(queue, name), 'utf8')) }));
  const t = look(dir, startS * 1000, typedS * 1000, wakeLine);
  const fate = fates(
    batches.flatMap((b) => b.events),
    t,
  );
  const releasing =
    (release === '1' && t.state === 'idle') || (release === 'force' && t.state !== 'busy');
  let word = 'none';
  for (const b of batches) {
    const own = fate.splice(0, b.events.length);
    const missing = b.events.filter((_, i) => own[i] !== 'delivered');
    if (missing.length === 0) {
      renameSync(join(queue, b.name), join(delivered, b.name));
    } else if (releasing) {
      writeFileSync(join(root, 'board-wake-owed'), '');
      const part = join(events, `.${b.name}.part`);
      writeFileSync(part, missing.map((e) => e.raw).join(''), { mode: 0o600 });
      renameSync(part, join(events, b.name));
      renameSync(join(queue, b.name), join(delivered, b.name));
      word = 'released';
    } else if (own.includes('missing')) {
      word = 'missing';
    } else if (word === 'none') {
      word = 'taken';
    }
  }
  return `${word} ${t.line} ${t.state}`;
}

if (import.meta.main) {
  const [root, dir, start, typed, release, wakeLine] = process.argv.slice(2);
  const [startS, typedS] = [Number(start), Number(typed)];
  if (!root || !dir || !release || !wakeLine || !(startS > 0) || !(typedS >= 0)) {
    console.error(
      'usage: lead-wake.ts <lead root> <conversation folder> <start s> <typed s> <0|1|force> <wake line>',
    );
    process.exit(64);
  }
  console.log(run(root, dir, startS, typedS, release, wakeLine));
}
