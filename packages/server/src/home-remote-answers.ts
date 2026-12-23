/**
 * The owner's answer on Home to an item another server holds: signed here,
 * sent to that server, and believed only when that server confirms it.
 *
 * `routes/home-remote-items.ts` has already proved the owner made the
 * request and found the item in the feed Home holds. This file signs the
 * answer with that server's own key (`auth/home-answer-signature.ts`), sends
 * it, and sorts what came back into four cases:
 *
 *  - **confirmed**: the other server recorded it. The row leaves Home at once
 *    when the item is no longer open there, and a feed read that began before
 *    the answer cannot bring it back (`rowsFor`).
 *  - **gone**: the item was already answered or closed there.
 *  - **changed**: another question stands in its place there now.
 *  - **not sent**: the connection was refused, or the other server turned the
 *    answer away. Nothing was recorded.
 *  - **unconfirmed**: no answer came back, so it may have been recorded. The
 *    feed is read again, and another try is refused until a read that began
 *    afterwards succeeds.
 */
import type { KeyObject } from 'node:crypto';
import { signHomeAnswer } from './auth/home-answer-signature.ts';
import { tracked } from './held-sizes.ts';
import { readAnswerKey } from './home-remotes-config.ts';

/** The other server may ask a model which questions an answer covers before
 *  it records it (`answer-coverage.ts`), so this is longer than a feed read. */
const ANSWER_TIMEOUT_MS = 20_000;

/** The most bytes of the other server's reply that are read. */
const MAX_REPLY_BYTES = 4_000;

/** The reply as an object, or null when it is too long or not one. Throws
 *  when the connection broke while it was being read. */
async function readReply(res: Response): Promise<Record<string, unknown> | null> {
  const reader = res.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_REPLY_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return parsed !== null && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export interface RemoteAnswer {
  key: string;
  /** The row's `since`, as the owner was shown it. */
  since: number;
  text: string;
  optionId?: string;
}

/** What the other server did with the words: closed the item, posted them as
 *  a question to its asker, or answered part of it. */
export const RECORDED = ['answered', 'asked', 'partial'] as const;
export type Recorded = (typeof RECORDED)[number];

export type RemoteAnswerResult =
  | { ok: true; recorded: Recorded; open: boolean }
  | {
      ok: false;
      reason: 'no-key' | 'busy' | 'answered' | 'closed' | 'changed' | 'not-sent' | 'unconfirmed';
    };

export interface RemoteAnswers {
  canAnswer(boardId: string): boolean;
  /** An answer to this item may have been recorded and has not been checked. */
  unconfirmed(key: string): boolean;
  answer(boardId: string, answer: RemoteAnswer): Promise<RemoteAnswerResult>;
  /** A feed read of `boardId` is starting. The returned function takes the
   *  rows it brought back, drops any the owner answered since it started,
   *  and lets an unconfirmed item be tried again. Not called for a failed
   *  read. */
  reading(boardId: string): <T extends { key: string }>(rows: T[]) => T[];
}

/** Codes that mean no connection was made, so nothing can have been sent. */
const NEVER_CONNECTED = new Set([
  'ConnectionRefused',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'DNSException',
]);

/** Each origin's private key. One that cannot be used is logged, without
 *  its contents, and left out: that server's items are then answered on
 *  their own board. */
export function loadAnswerKeys(paths: ReadonlyMap<string, string>): Map<string, KeyObject> {
  const keys = new Map<string, KeyObject>();
  for (const [origin, path] of paths) {
    const key = readAnswerKey(path);
    if ('error' in key) {
      console.error(`[home-remotes] no answers to ${origin} from Home: ${path}: ${key.error}.`);
    } else {
      keys.set(origin, key);
    }
  }
  return keys;
}

export function createRemoteAnswers(opts: {
  /** A board's key, or undefined when none is configured for its server. */
  keyFor: (boardId: string) => KeyObject | undefined;
  /** The origin of the server that holds the board, which the signature names. */
  originFor: (boardId: string) => string;
  post: (boardId: string, body: string, signal: AbortSignal) => Promise<Response>;
  /** Take an answered row off Home now. */
  remove: (boardId: string, key: string) => void;
  /** Read the board's feed again. */
  refresh: (boardId: string) => void;
  /** An item's answering state changed with no change to the feed. */
  onChange: () => void;
  now?: () => number;
}): RemoteAnswers {
  // Reads and answers are numbered from one counter, so "this read began
  // before that answer" is a comparison of two numbers, not of two clocks.
  let seq = 0;
  const busy = tracked('home-remote-answers.busy', new Set<string>());
  const settled = tracked('home-remote-answers.settled', new Map<string, number>());
  const doubtful = tracked(
    'home-remote-answers.doubtful',
    new Map<string, { boardId: string; at: number }>(),
  );

  const outcomeOf = async (res: Response): Promise<RemoteAnswerResult> => {
    if (res.status >= 500 || res.status === 408) return { ok: false, reason: 'unconfirmed' };
    const body = await readReply(res);
    if (res.status === 200) {
      const recorded = RECORDED.find((r) => r === body?.recorded);
      // A 200 that does not say what was recorded confirms nothing.
      if (!recorded || typeof body?.open !== 'boolean') return { ok: false, reason: 'unconfirmed' };
      return { ok: true, recorded, open: body.open };
    }
    if (res.status === 409) {
      const reason = (['answered', 'closed', 'changed'] as const).find((r) => r === body?.error);
      if (reason) return { ok: false, reason };
    }
    return { ok: false, reason: 'not-sent' };
  };

  const send = async (
    boardId: string,
    key: KeyObject,
    a: RemoteAnswer,
  ): Promise<RemoteAnswerResult> => {
    const signed = signHomeAnswer(
      key,
      {
        aud: opts.originFor(boardId),
        boardId,
        key: a.key,
        since: a.since,
        text: a.text,
        ...(a.optionId !== undefined ? { optionId: a.optionId } : {}),
      },
      opts.now?.() ?? Date.now(),
    );
    try {
      const signal = AbortSignal.timeout(ANSWER_TIMEOUT_MS);
      return await outcomeOf(await opts.post(boardId, JSON.stringify(signed), signal));
    } catch (err) {
      const { code } = (err ?? {}) as { code?: unknown };
      const never = typeof code === 'string' && NEVER_CONNECTED.has(code);
      return { ok: false, reason: never ? 'not-sent' : 'unconfirmed' };
    }
  };

  return {
    canAnswer: (boardId) => opts.keyFor(boardId) !== undefined,
    unconfirmed: (key) => doubtful.has(key),
    async answer(boardId, a) {
      const key = opts.keyFor(boardId);
      if (!key) return { ok: false, reason: 'no-key' };
      if (doubtful.has(a.key)) return { ok: false, reason: 'unconfirmed' };
      if (busy.has(a.key)) return { ok: false, reason: 'busy' };
      busy.add(a.key);
      try {
        const result = await send(boardId, key, a);
        const gone = result.ok
          ? !result.open
          : result.reason === 'answered' || result.reason === 'closed';
        if (gone) {
          settled.set(a.key, ++seq);
          opts.remove(boardId, a.key);
        } else if (!result.ok && result.reason === 'unconfirmed') {
          doubtful.set(a.key, { boardId, at: ++seq });
        }
        // Every case but a plain refusal means the feed held here is old.
        if (result.ok || result.reason !== 'not-sent') opts.refresh(boardId);
        return result;
      } finally {
        busy.delete(a.key);
      }
    },
    reading(boardId) {
      const began = ++seq;
      return (rows) => {
        const kept = rows.filter((r) => (settled.get(r.key) ?? 0) < began);
        for (const [key, at] of settled) {
          if (at < began && key.startsWith(`${boardId}:`)) settled.delete(key);
        }
        let cleared = false;
        for (const [key, d] of doubtful) {
          if (d.boardId !== boardId || d.at > began) continue;
          doubtful.delete(key);
          cleared = true;
        }
        if (cleared) opts.onChange();
        return kept;
      };
    },
  };
}
