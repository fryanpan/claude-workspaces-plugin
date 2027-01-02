/**
 * The check loop behind an app's open page (`app-page-live/page-watch.ts` and
 * `app-file.ts`), on a clock and a dev server the test holds.
 */
import { describe, expect, it } from 'bun:test';
import { READ_MAX_BYTES } from '../src/app-page-live/page-stamp.ts';
import {
  type AppPageFrame,
  PAGES_MAX,
  PAGES_PER_APP_MAX,
  PAGES_PER_VISITOR_MAX,
  type WatchedPage,
  createPageWatches,
} from '../src/app-page-live/page-watch.ts';
import { waitFor } from './wait-for.ts';

const HTML = { 'content-type': 'text/html' };
const ORIGIN = 'http://127.0.0.1:4000';

/** A server the test answers for, and a clock that moves one wait at a time. */
function bench(answer: (method: string, path: string) => Response | Promise<Response>) {
  const asked: string[] = [];
  const sent: AppPageFrame[] = [];
  const waits: number[] = [];
  let clock = Date.parse('2026-10-05T10:00:00Z');
  let release: (() => void) | null = null;
  const watches = createPageWatches({
    tickMs: 400,
    holdMs: 1200,
    now: () => clock,
    fetch: async (url, init) => {
      asked.push(`${init.method} ${url.pathname}`);
      return answer(String(init.method), url.pathname);
    },
    send: (_channel, frame) => void sent.push(frame),
    wait: (ms, signal) =>
      new Promise((resolve) => {
        waits.push(ms);
        release = () => {
          release = null;
          clock += ms;
          resolve();
        };
        signal.addEventListener('abort', () => resolve());
      }),
  });
  return {
    watches,
    asked,
    sent,
    waits,
    pass: (ms: number) => {
      clock += ms;
    },
    /** End the wait the loop is in, if it is in one. */
    step: () => release?.(),
    /** Let the loop make `n` checks. */
    async ticks(n: number) {
      for (let i = 0; i < n; i++) {
        await waitFor(() => release !== null, { describe: 'the loop to be waiting' });
        release?.();
      }
      await waitFor(() => release !== null, { describe: 'the last check to end' });
    },
  };
}

const pageAt = (
  channel: string,
  docId = 'harborlight',
  visitor: string | null = null,
): WatchedPage => ({
  channel,
  docId,
  visitor,
  target: new URL('/', ORIGIN),
  headers: {},
  resolve: (href) => (href.startsWith('/') ? null : new URL(href, `${ORIGIN}/`)),
});

describe('one page and its readers', () => {
  it('is one loop for any number of readers, and a later one is told by the next check', async () => {
    const b = bench(() => new Response('<p>one</p>', { headers: HTML }));
    b.watches.open(pageAt('c'));
    b.watches.sync('c', 1);
    b.watches.sync('c', 2);
    await b.ticks(3);
    expect(b.asked).toHaveLength(4);
    const said = b.sent.length;
    b.watches.sync('c', 3);
    expect(b.sent).toHaveLength(said);
    await b.ticks(1);
    expect(b.sent).toHaveLength(said + 1);
    expect(b.sent.at(-1)?.stamp).toBeString();
    b.watches.sync('c', 2);
    await b.ticks(1);
    expect(b.sent).toHaveLength(said + 1);
    b.watches.dispose();
  });

  it('asks nothing more once the last reader leaves, and holds what it says until it has looked again', async () => {
    let words = 'one';
    const b = bench(() => new Response(`<p>${words}</p>`, { headers: HTML }));
    b.watches.open(pageAt('c'));
    b.watches.sync('c', 1);
    await b.ticks(3);
    const one = b.sent.at(-1)?.stamp;
    b.watches.sync('c', 0);
    expect(b.watches.active()).toBe(0);
    const before = b.asked.length;
    words = 'two';
    const said = b.sent.length;
    b.watches.open(pageAt('c'));
    b.watches.sync('c', 1);
    await waitFor(() => b.sent.length > said, { describe: 'the version after coming back' });
    // The old version was never repeated, and two readings settled the new one.
    expect(b.sent[said]?.stamp).not.toBe(one);
    expect(b.asked.length - before).toBe(2);
    b.watches.dispose();
  });
});

describe('a reader who joins just after a save', () => {
  it('never hears the version before it', async () => {
    let words = 'one';
    const b = bench(() => new Response(`<p>${words}</p>`, { headers: HTML }));
    b.watches.open(pageAt('c'));
    b.watches.sync('c', 1);
    await b.ticks(3);
    const one = b.sent.at(-1)?.stamp as string;
    const said = b.sent.length;
    words = 'two';
    b.watches.sync('c', 2);
    await b.ticks(1);
    expect(b.sent.length).toBeGreaterThan(said);
    expect(b.sent.slice(said).map((f) => f.stamp)).not.toContain(one);
    b.watches.dispose();
  });
});

describe('how a page is read', () => {
  const modified = { ...HTML, 'last-modified': 'Mon, 05 Oct 2026 09:00:00 GMT' };

  it('is a HEAD while the headers say nothing changed', async () => {
    const b = bench((m) => new Response(m === 'HEAD' ? null : '<p>one</p>', { headers: modified }));
    b.watches.open(pageAt('c'));
    b.watches.sync('c', 1);
    await b.ticks(3);
    expect(b.asked).toEqual(['GET /', 'HEAD /', 'HEAD /', 'HEAD /']);
    b.watches.dispose();
  });

  it('is a GET again for a file saved this very second', async () => {
    const fresh = { ...HTML, 'last-modified': 'Mon, 05 Oct 2026 10:00:00 GMT' };
    const b = bench((m) => new Response(m === 'HEAD' ? null : '<p>one</p>', { headers: fresh }));
    b.watches.open(pageAt('c'));
    b.watches.sync('c', 1);
    await b.ticks(1);
    expect(b.asked).toEqual(['GET /', 'GET /']);
    b.watches.dispose();
  });

  it('is a GET from then on for a server that refuses HEAD', async () => {
    const b = bench((m) =>
      m === 'HEAD'
        ? new Response(null, { status: 405 })
        : new Response('<p>one</p>', { headers: modified }),
    );
    b.watches.open(pageAt('c'));
    b.watches.sync('c', 1);
    await b.ticks(2);
    expect(b.asked).toEqual(['GET /', 'HEAD /', 'GET /', 'GET /']);
    b.watches.dispose();
  });

  it('stops at the byte cap, and a page with no headers to go by has no version', async () => {
    let pulled = 0;
    const b = bench(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(c) {
              pulled += 1;
              c.enqueue(new Uint8Array(READ_MAX_BYTES / 2));
            },
          }),
          { headers: HTML },
        ),
    );
    b.watches.open(pageAt('c'));
    b.watches.sync('c', 1);
    await b.ticks(0);
    expect(pulled).toBeLessThan(8);
    expect(b.sent).toEqual([]);
    b.watches.dispose();
  });
});

describe('an app in trouble', () => {
  it('is asked less and less often, five seconds apart at most, and nothing is sent', async () => {
    const b = bench(() => Promise.reject(new Error('refused')));
    b.watches.open(pageAt('c'));
    b.watches.sync('c', 1);
    await b.ticks(6);
    expect(b.waits).toEqual([800, 1600, 3200, 5000, 5000, 5000, 5000]);
    expect(b.sent).toEqual([]);
    b.watches.dispose();
  });

  it('gets four times as long as it took to answer', async () => {
    const b = bench(() => {
      b.pass(300);
      return new Response('<p>one</p>', { headers: HTML });
    });
    b.watches.open(pageAt('c'));
    b.watches.sync('c', 1);
    await b.ticks(0);
    expect(b.waits).toEqual([1200]);
    b.watches.dispose();
  });

  it('sends nothing for an error page or an empty file', async () => {
    let answer = () => new Response('<p>one</p>', { headers: HTML });
    const b = bench(() => answer());
    b.watches.open(pageAt('c'));
    b.watches.sync('c', 1);
    await b.ticks(3);
    const said = b.sent.length;
    answer = () => new Response('<p>broken</p>', { status: 500, headers: HTML });
    await b.ticks(2);
    answer = () => new Response('', { headers: HTML });
    await b.ticks(2);
    expect(b.sent).toHaveLength(said);
    b.watches.dispose();
  });
});

describe('a page that differs every time', () => {
  it('is read seven times and then left alone', async () => {
    let n = 0;
    const b = bench(() => new Response(`<p>${++n}</p>`, { headers: HTML }));
    b.watches.open(pageAt('c'));
    b.watches.sync('c', 1);
    await waitFor(
      () => {
        b.step();
        return b.asked.length >= 7;
      },
      { describe: 'the page to be given up on' },
    );
    expect(b.asked).toHaveLength(7);
    expect(b.sent.filter((f) => f.stamp)).toEqual([]);
    b.watches.dispose();
  });
});

describe('the files a page names', () => {
  it('are told at the first look, again once believed, and a missing one as absent', async () => {
    const files: Record<string, string | undefined> = { '/a.css': 'a{}', '/gone.js': undefined };
    const html =
      '<link rel="stylesheet" href="a.css"><script src="gone.js"></script><script src="/else.js"></script>';
    const b = bench((_m, path) => {
      if (path === '/') return new Response(html, { headers: HTML });
      const text = files[path];
      return text === undefined ? new Response('no', { status: 404 }) : new Response(text);
    });
    b.watches.open(pageAt('c'));
    b.watches.sync('c', 1);
    await waitFor(() => b.sent.length > 0, { describe: 'the first look' });
    const [name, seen] = Object.entries(b.sent[0]?.now ?? {})[0] as [string, string];
    expect(b.sent[0]?.files).toEqual({});
    await b.ticks(3);
    const first = b.sent.at(-1);
    expect(Object.values(first?.files ?? {}).sort()).toEqual(['', seen]);
    files['/a.css'] = 'a{color:red}';
    await b.ticks(1);
    expect(b.sent.at(-1)?.files[name]).not.toBe(seen);
    expect(b.sent.at(-1)?.stamp).toBe(first?.stamp as string);
    expect(b.asked).not.toContain('GET /else.js');
    b.watches.dispose();
  });

  it('saved between the first look and the first believed version differ from that look', async () => {
    let text = 'one()';
    const b = bench((_m, path) =>
      path === '/'
        ? new Response('<script src="a.js"></script>', { headers: HTML })
        : new Response(text),
    );
    b.watches.open(pageAt('c'));
    b.watches.sync('c', 1);
    await waitFor(() => b.sent.length > 0, { describe: 'the first look' });
    const [name, seen] = Object.entries(b.sent[0]?.now ?? {})[0] as [string, string];
    text = 'two()';
    await b.ticks(5);
    expect(b.sent.at(-1)?.files[name]).toBeString();
    expect(b.sent.at(-1)?.files[name]).not.toBe(seen);
    b.watches.dispose();
  });
});

describe('the caps', () => {
  it('leave room in an app that one visitor asks for many pages of', () => {
    const b = bench(() => new Promise<Response>(() => {}));
    const join = (channel: string, visitor: string | null, docId = 'd-a'): boolean => {
      const ok = b.watches.open(pageAt(channel, docId, visitor));
      if (ok) b.watches.sync(channel, 1);
      return ok;
    };
    for (let i = 0; i < PAGES_PER_VISITOR_MAX; i++) expect(join(`a${i}`, 'bob')).toBe(true);
    expect(join('a-more', 'bob')).toBe(false);
    expect(join('a-alice', 'alice')).toBe(true);
    expect(join('a-own', null)).toBe(true);
    expect(join('b', 'bob', 'd-b')).toBe(true);
    b.watches.dispose();
  });

  it('hold per app and in all, and room comes back when a reader leaves', () => {
    const b = bench(() => new Promise<Response>(() => {}));
    const join = (channel: string, docId: string): boolean => {
      const ok = b.watches.open(pageAt(channel, docId));
      if (ok) b.watches.sync(channel, 1);
      return ok;
    };
    for (let i = 0; i < PAGES_PER_APP_MAX; i++) expect(join(`a${i}`, 'd-a')).toBe(true);
    expect(join('a-more', 'd-a')).toBe(false);
    // A page already watched takes another reader.
    expect(b.watches.open(pageAt('a0', 'd-a'))).toBe(true);
    for (let i = PAGES_PER_APP_MAX; i < PAGES_MAX; i++) {
      expect(join(`b${i}`, `d-${Math.floor(i / PAGES_PER_APP_MAX)}`)).toBe(true);
    }
    expect(join('c', 'd-c')).toBe(false);
    b.watches.sync('a0', 0);
    expect(join('c', 'd-c')).toBe(true);
    expect(b.watches.active()).toBe(PAGES_MAX);
    b.watches.dispose();
    expect(b.watches.active()).toBe(0);
  });
});
