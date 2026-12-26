/**
 * Home's link to a board on another server recovers by itself.
 *
 * Two faults used to leave it showing old rows until that board next changed:
 * a feed read that failed while the stream stayed open, and a stream whose
 * other end had gone without closing it. Both are driven here against a fake
 * remote, on a clock the test steps, so nothing waits for real time.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import {
  type FetchLike,
  type HomeRemotes,
  SILENT_STREAM_MS,
  type Schedule,
  createHomeRemotes,
  parseHomeRemotesConfig,
} from '../src/home-remotes.ts';
import { SSE_KEEPALIVE_MS } from '../src/sse.ts';
import { waitFor } from './wait-for.ts';

const CLOUD = 'riverbend-origin.harborlight.test';
const BOARD = 'w-riverbend';
const SECRET = `test-secret-${crypto.randomUUID()}`;
const RETRY_MS = 1000;
const MAX_RETRY_MS = 30_000;

/** A clock the test moves. `waits` is every wait still pending, shortest
 *  first. */
function manualClock() {
  let now = 0;
  const pending = new Set<{ at: number; fn: () => void }>();
  const schedule: Schedule = (fn, ms) => {
    const entry = { at: now + ms, fn };
    pending.add(entry);
    return () => void pending.delete(entry);
  };
  return {
    schedule,
    waits: () => [...pending].map((p) => p.at - now).sort((a, b) => a - b),
    advance(ms: number) {
      now += ms;
      for (const p of [...pending].sort((a, b) => a.at - b.at)) {
        if (p.at > now || !pending.delete(p)) continue;
        p.fn();
      }
    },
  };
}

describe('Home’s link to a board on another server recovers by itself', () => {
  let clock: ReturnType<typeof manualClock>;
  let remotes: HomeRemotes;
  let streams: ReadableStreamDefaultController<Uint8Array>[];
  let reads: number;
  /** What the next feed read does. */
  let answer: () => Response;
  let logged: string[];
  let errors: ReturnType<typeof spyOn>;

  const feed = (name = 'Riverbend board') =>
    Response.json({ v: 1, boardId: BOARD, boardName: name, rows: [] });
  const view = () => remotes.boards()[0];
  const send = (text: string) => streams.at(-1)?.enqueue(new TextEncoder().encode(text));

  beforeEach(() => {
    clock = manualClock();
    streams = [];
    reads = 0;
    answer = () => feed();
    logged = [];
    errors = spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      const line = args.join(' ');
      // Another test file's late line can land here. Any line that names the
      // secret still counts, whoever wrote it.
      if (line.startsWith('[home-remotes]') || line.includes(SECRET)) logged.push(line);
    });
    const config = parseHomeRemotesConfig(
      JSON.stringify({
        address: 'https://workspaces.harborlight.test',
        self: '',
        boardOrigins: { [CLOUD]: [BOARD] },
        serviceTokens: { [CLOUD]: { clientId: 'test-client.access', clientSecret: SECRET } },
      }),
    );
    if ('error' in config) throw new Error(config.error);
    const remote: FetchLike = async (url) => {
      if (url.endsWith('/events:stream')) {
        return new Response(
          new ReadableStream<Uint8Array>({ start: (c) => void streams.push(c) }),
          { headers: { 'content-type': 'text/event-stream' } },
        );
      }
      reads += 1;
      return answer();
    };
    remotes = createHomeRemotes({
      config,
      fetch: remote,
      onChange: () => {},
      retryMs: RETRY_MS,
      maxRetryMs: MAX_RETRY_MS,
      schedule: clock.schedule,
    });
  });

  afterEach(() => {
    remotes.dispose();
    errors.mockRestore();
  });

  it('tries a failed read again, waiting longer each time, until one succeeds', async () => {
    answer = () => new Response('', { status: 502 });
    remotes.start();
    const waiting = (ms: number) =>
      waitFor(() => clock.waits().includes(ms), { describe: `a wait of ${ms}ms` });
    for (const delay of [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]) {
      await waiting(delay);
      expect(view()?.reached).toBe(false);
      // The stream itself is alive, so only the read is being repeated.
      send(':ka\n\n');
      await waiting(SILENT_STREAM_MS);
      clock.advance(delay);
    }
    await waiting(MAX_RETRY_MS);
    answer = () => feed('Riverbend, back');
    send(':ka\n\n');
    await waiting(SILENT_STREAM_MS);
    clock.advance(MAX_RETRY_MS);
    await waitFor(() => view()?.reached === true, { describe: 'the board reached again' });
    expect(view()?.boardName).toBe('Riverbend, back');
    // One stream throughout, no frame on it, and nothing left to retry.
    expect(streams).toHaveLength(1);
    expect(clock.waits()).toHaveLength(1);
    expect(reads).toBe(9);
  });

  it('reads at once on a frame that arrives while a retry waits, and drops the retry', async () => {
    answer = () => {
      throw new TypeError('fetch failed');
    };
    remotes.start();
    await waitFor(() => clock.waits()[0] === RETRY_MS, { describe: 'a retry' });
    answer = () => feed();
    send('event: landing.changed\ndata: {"parts":["boards"]}\n\n');
    await waitFor(() => view()?.reached === true, { describe: 'the read the frame asked for' });
    expect(clock.waits()).toEqual([SILENT_STREAM_MS]);
    expect(reads).toBe(2);
  });

  it('reopens a stream that has been silent for three keepalives, and reads', async () => {
    expect(SILENT_STREAM_MS).toBe(3 * SSE_KEEPALIVE_MS);
    remotes.start();
    await waitFor(() => view()?.reached === true, { describe: 'the first read' });
    answer = () => feed('Riverbend after a restart');
    clock.advance(SILENT_STREAM_MS);
    await waitFor(() => view()?.boardName === 'Riverbend after a restart', {
      describe: 'the read a silent stream causes',
    });
    await waitFor(() => clock.waits()[0] === RETRY_MS, { describe: 'the reopen' });
    clock.advance(RETRY_MS);
    await waitFor(() => streams.length === 2, { describe: 'a second stream' });
  });

  it('keeps a quiet stream that still sends keepalives', async () => {
    remotes.start();
    await waitFor(() => view()?.reached === true, { describe: 'the first read' });
    // Ten keepalives are more than three silences' worth of time.
    for (let i = 0; i < 10; i++) {
      clock.advance(SSE_KEEPALIVE_MS);
      expect(clock.waits()).toEqual([SILENT_STREAM_MS - SSE_KEEPALIVE_MS]);
      send(':ka\n\n');
      await waitFor(() => clock.waits()[0] === SILENT_STREAM_MS, { describe: 'it being heard' });
    }
    expect(streams).toHaveLength(1);
    expect(reads).toBe(1);
  });

  it('logs one line when a board stops answering and one when it is back', async () => {
    remotes.start();
    await waitFor(() => view()?.reached === true, { describe: 'the first read' });
    // A board read at the first try says nothing.
    expect(logged).toEqual([]);
    answer = () => new Response('', { status: 502 });
    send('event: landing.changed\ndata: {}\n\n');
    for (const delay of [1000, 2000, 4000]) {
      await waitFor(() => clock.waits()[0] === delay, { describe: `a retry after ${delay}ms` });
      clock.advance(delay);
    }
    await waitFor(() => clock.waits()[0] === 8000, { describe: 'the fourth retry' });
    expect(logged).toEqual([`[home-remotes] ${BOARD}: not reached (status 502); retrying.`]);
    answer = () => feed();
    clock.advance(8000);
    await waitFor(() => view()?.reached === true, { describe: 'the board reached again' });
    expect(logged.slice(1)).toEqual([`[home-remotes] ${BOARD}: reached again.`]);
  });

  it('logs the kind of a thrown error and never its message', async () => {
    answer = () => {
      throw Object.assign(new Error(`could not send ${SECRET}`), { code: 'ConnectionRefused' });
    };
    remotes.start();
    await waitFor(() => view()?.reached === false, { describe: 'marked not reached' });
    expect(logged).toEqual([`[home-remotes] ${BOARD}: not reached (ConnectionRefused); retrying.`]);
  });
});
