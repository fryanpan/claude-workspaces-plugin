/**
 * The Mac's side of an answer to another server: what each reply, and each
 * missing reply, is taken to mean, and what Home's rows do about it.
 */
import { afterAll, describe, expect, it, spyOn } from 'bun:test';
import { createPrivateKey } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  HomeAnswerNonces,
  generateAnswerKeys,
  parseAnswerPublicKey,
  verifyHomeAnswer,
} from '../src/auth/home-answer-signature.ts';
import { createRemoteAnswers, loadAnswerKeys } from '../src/home-remote-answers.ts';
import { type FetchLike, createHomeRemotes, parseHomeRemotesConfig } from '../src/home-remotes.ts';
import { waitFor } from './wait-for.ts';

const BOARD = 'w-riverbend';
const KEY = `${BOARD}:task-review:t-1:r-1`;
const ORIGIN = 'https://riverbend.harborlight.test';
const made = generateAnswerKeys();
const ANSWER = { key: KEY, since: 1_790_000_000_000, text: 'Friday', optionId: 'fri' };

function setup(post: (body: string) => Promise<Response>, withKey = true) {
  const log: string[] = [];
  const answers = createRemoteAnswers({
    keyFor: () => (withKey ? createPrivateKey(made.privateKey) : undefined),
    originFor: () => ORIGIN,
    post: (_board, body) => {
      log.push('sent');
      return post(body);
    },
    remove: (board, key) => log.push(`removed ${board} ${key}`),
    refresh: (board) => log.push(`refresh ${board}`),
    onChange: () => log.push('changed'),
  });
  return { answers, log };
}
const replying = (status: number, body: unknown) => async () => Response.json(body, { status });

describe('what a reply means', () => {
  it('sends the owner’s answer signed for that server, board and item', async () => {
    let sent: unknown;
    const { answers } = setup(async (body) => {
      sent = JSON.parse(body);
      return Response.json({ recorded: 'answered', open: false });
    });
    expect(await answers.answer(BOARD, ANSWER)).toEqual({
      ok: true,
      recorded: 'answered',
      open: false,
    });
    const pub = parseAnswerPublicKey(made.publicKey);
    if (!pub) throw new Error('no public key');
    const nonces = new HomeAnswerNonces(0);
    expect(verifyHomeAnswer(sent, { key: pub, origin: ORIGIN, boardId: BOARD, nonces })).toEqual({
      ok: true,
      claims: expect.objectContaining({ ...ANSWER, aud: ORIGIN, boardId: BOARD }),
    });
  });

  it('takes the row off before it says the answer was recorded', async () => {
    const { answers, log } = setup(replying(200, { recorded: 'answered', open: false }));
    await answers.answer(BOARD, ANSWER).then(() => log.push('answered'));
    expect(log).toEqual(['sent', `removed ${BOARD} ${KEY}`, `refresh ${BOARD}`, 'answered']);
  });

  it('keeps the row when the item is still open there', async () => {
    const { answers, log } = setup(replying(200, { recorded: 'asked', open: true }));
    expect(await answers.answer(BOARD, ANSWER)).toEqual({
      ok: true,
      recorded: 'asked',
      open: true,
    });
    expect(log).toEqual(['sent', `refresh ${BOARD}`]);
  });

  it.each([
    ['answered', 409, { error: 'answered' }, true],
    ['closed', 409, { error: 'closed' }, true],
    ['changed', 409, { error: 'changed' }, false],
    ['not-sent', 403, { error: 'forbidden' }, false],
    ['not-sent', 404, { error: 'not_found' }, false],
    ['not-sent', 422, { error: 'not-recorded' }, false],
    ['not-sent', 409, { error: '<script>' }, false],
  ] as const)('reads %s from %i %o', async (reason, status, body, removed) => {
    const { answers, log } = setup(replying(status, body));
    expect(await answers.answer(BOARD, ANSWER)).toEqual({ ok: false, reason });
    expect(log.some((l) => l.startsWith('removed'))).toBe(removed);
    expect(answers.unconfirmed(KEY)).toBe(false);
  });

  it('sends nothing with no key for that server', async () => {
    const { answers, log } = setup(replying(200, {}), false);
    expect(answers.canAnswer(BOARD)).toBe(false);
    expect(await answers.answer(BOARD, ANSWER)).toEqual({ ok: false, reason: 'no-key' });
    expect(log).toEqual([]);
  });

  it('says not sent only when no connection was ever made', async () => {
    const refused = Object.assign(new Error('x'), { code: 'ConnectionRefused' });
    const a = setup(() => Promise.reject(refused));
    expect(await a.answers.answer(BOARD, ANSWER)).toEqual({ ok: false, reason: 'not-sent' });
    const dropped = Object.assign(new Error('x'), { code: 'ECONNRESET' });
    const b = setup(() => Promise.reject(dropped));
    expect(await b.answers.answer(BOARD, ANSWER)).toEqual({ ok: false, reason: 'unconfirmed' });
  });

  it('sends one answer to an item at a time', async () => {
    let reply: (r: Response) => void = () => {};
    const { answers, log } = setup(() => new Promise((resolve) => (reply = resolve)));
    const first = answers.answer(BOARD, ANSWER);
    expect(await answers.answer(BOARD, ANSWER)).toEqual({ ok: false, reason: 'busy' });
    reply(Response.json({ recorded: 'answered', open: false }));
    expect((await first).ok).toBe(true);
    expect(log.filter((l) => l === 'sent')).toHaveLength(1);
  });
});

describe('an answer that may have landed', () => {
  it.each([
    ['a timeout', () => Promise.reject(new DOMException('late', 'TimeoutError'))],
    ['a 502 from the edge', replying(502, {})],
    ['a 200 that says nothing', async () => new Response('<html>')],
    [
      'a reply too long to read',
      replying(200, { recorded: 'answered', open: false, pad: 'x'.repeat(5_000) }),
    ],
    ['a 200 that names no outcome', replying(200, { recorded: 'yes', open: false })],
  ])('is not tried again after %s until the feed has been read since', async (_why, post) => {
    const { answers, log } = setup(post);
    const before = answers.reading(BOARD);
    expect(await answers.answer(BOARD, ANSWER)).toEqual({ ok: false, reason: 'unconfirmed' });
    expect(log).toEqual(['sent', `refresh ${BOARD}`]);
    expect(answers.unconfirmed(KEY)).toBe(true);
    expect(await answers.answer(BOARD, ANSWER)).toEqual({ ok: false, reason: 'unconfirmed' });
    expect(log.filter((l) => l === 'sent')).toHaveLength(1);
    // A read that began before the answer says nothing about it, and neither
    // does a read of another board.
    before([{ key: KEY }]);
    answers.reading('w-saltmarsh')([]);
    expect(answers.unconfirmed(KEY)).toBe(true);
    answers.reading(BOARD)([{ key: KEY }]);
    expect(answers.unconfirmed(KEY)).toBe(false);
    expect(log.at(-1)).toBe('changed');
  });
});

describe('a feed read that began before the answer', () => {
  it('does not bring the answered row back, and a later read may', async () => {
    const { answers } = setup(replying(200, { recorded: 'answered', open: false }));
    const old = answers.reading(BOARD);
    await answers.answer(BOARD, ANSWER);
    const rows = [{ key: KEY }, { key: `${BOARD}:other` }];
    expect(old(rows)).toEqual([{ key: `${BOARD}:other` }]);
    expect(answers.reading(BOARD)(rows)).toEqual(rows);
  });
});

describe('the keys the config names', () => {
  const dir = mkdtempSync(join(tmpdir(), 'home-remote-answers-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const CLOUD = 'riverbend-origin.harborlight.test';
  const config = (answerKeys?: unknown) =>
    parseHomeRemotesConfig(
      JSON.stringify({
        address: 'https://workspaces.harborlight.test',
        self: 'mac-origin.harborlight.test',
        boardOrigins: { 'mac-origin.harborlight.test': ['w-harbor'], [CLOUD]: [BOARD] },
        serviceTokens: { [CLOUD]: { clientId: 'test.access', clientSecret: 'test-secret' } },
        ...(answerKeys !== undefined ? { answerKeys } : {}),
      }),
    );

  it('are optional, and refused when they name no other server or no absolute path', () => {
    const none = config();
    expect('error' in none ? none.error : none.answerKeys.size).toBe(0);
    const one = config({ [CLOUD]: '/keys/riverbend.pem' });
    expect('error' in one ? one.error : [...one.answerKeys]).toEqual([
      [CLOUD, '/keys/riverbend.pem'],
    ]);
    for (const bad of [
      [],
      'x',
      { [CLOUD]: 'keys/riverbend.pem' },
      { [CLOUD]: 7 },
      { 'saltmarsh-origin.harborlight.test': '/keys/a.pem' },
      { 'mac-origin.harborlight.test': '/keys/a.pem' },
    ]) {
      expect(config(bad)).toHaveProperty('error');
    }
  });

  it('are left out one by one when unusable, with nothing of the file logged', () => {
    const good = join(dir, 'good.pem');
    const open = join(dir, 'open.pem');
    writeFileSync(good, made.privateKey, { mode: 0o600 });
    writeFileSync(open, made.privateKey);
    chmodSync(open, 0o644);
    const said = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const keys = loadAnswerKeys(
        new Map([
          ['a', good],
          ['b', open],
          ['c', join(dir, 'missing.pem')],
        ]),
      );
      expect([...keys.keys()]).toEqual(['a']);
      const logged = said.mock.calls.flat().join('\n');
      expect(said).toHaveBeenCalledTimes(2);
      expect(logged).not.toContain('PRIVATE KEY');
      expect(logged).not.toContain(made.privateKey.split('\n')[1] ?? 'PRIVATE KEY');
    } finally {
      said.mockRestore();
    }
  });

  it('take a confirmed answer’s row off Home while a slow read is still out', async () => {
    const path = join(dir, 'wired.pem');
    writeFileSync(path, made.privateKey, { mode: 0o600 });
    const c = config({ [CLOUD]: path });
    if ('error' in c) throw new Error(c.error);
    const row = {
      key: KEY,
      kind: 'task-review',
      title: 'Riverbend notes',
      ask: 'Friday?',
      askedBy: 'Riverbend lead',
      since: ANSWER.since,
    };
    const held: Array<(r: Response) => void> = [];
    let reads = 0;
    let frames: ReadableStreamDefaultController<Uint8Array> | undefined;
    const feed = () => Response.json({ v: 1, boardId: BOARD, boardName: 'Riverbend', rows: [row] });
    const fetch: FetchLike = async (url, init) => {
      if (init?.method === 'POST') return Response.json({ recorded: 'answered', open: false });
      if (url.endsWith('/events:stream')) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start: (ctl) => {
              frames = ctl;
            },
          }),
        );
      }
      reads += 1;
      return reads === 1 ? feed() : new Promise<Response>((resolve) => held.push(resolve));
    };
    const home = createHomeRemotes({ config: c, fetch, onChange: () => {} });
    const keys = () => home.boards()[0]?.rows.map((r) => r.key);
    try {
      home.start();
      await waitFor(() => keys()?.length === 1, { describe: 'the first read' });
      frames?.enqueue(new TextEncoder().encode('event: landing.changed\ndata: {}\n\n'));
      await waitFor(() => held.length === 1, { describe: 'a read that has not come back' });
      expect((await home.answer(BOARD, ANSWER)).ok).toBe(true);
      expect(keys()).toEqual([]);
      // It comes back with the row it saw before the answer.
      held[0]?.(feed());
      await waitFor(() => held.length === 2, { describe: 'the read the answer asked for' });
      expect(keys()).toEqual([]);
    } finally {
      for (const reply of held) reply(new Response('', { status: 503 }));
      home.dispose();
    }
  });
});
