/**
 * What a page that started from the copy on this device does with each answer
 * the server can give: stay, go where the server says, or change build, and
 * never in a circle.
 */
import { appFilesIn, entryIn, keptPageScript } from '@claude-workspaces/core/kept-shell';
import { describe, expect, it } from 'vitest';
import {
  type KeptPageEnv,
  MOVE_WITHIN_MS,
  followServer,
  holdKeptPage,
  partOfPage,
} from '../src/kept-shell.ts';

const OLD = '/app/app-11111111.js';
const NEW = '/app/app-22222222.js';
const NEW_CSS = '/app/doc-22222222.css';
const SHELL = '/__cw/doc-shell';
const ASK = '/__cw/ask-server';

const page = (entry: string, css = ''): string =>
  `<html><head>${css && `<link rel="stylesheet" href="${css}" />`}</head>` +
  `<body><script type="module" src="${entry}"></script></body></html>`;

function answer(
  body: string,
  o: { status?: number; kind?: string | null; type?: string } = {},
): Response {
  const { status = 200, kind = 'doc', type = 'basic' } = o;
  const res = new Response(body, { status, headers: kind ? { 'x-cw-shell': kind } : {} });
  Object.defineProperty(res, 'type', { value: type });
  return res;
}
/** What `redirect: manual` gives for a redirect to a sign-in page. */
function redirected(): Response {
  const res = answer('', { kind: null, type: 'opaqueredirect' });
  Object.defineProperty(res, 'status', { value: 0 });
  return res;
}

/** Caches as key to body text, one map each. */
function rig(res: Response | null, over: Partial<KeptPageEnv> = {}) {
  const stores: Record<string, Map<string, string>> = {};
  const failing = new Set<string>();
  const caches = {
    open: async (name: string) => {
      stores[name] ??= new Map();
      const m = stores[name] as Map<string, string>;
      return {
        match: async (k: string) => (m.has(k) ? new Response(m.get(k)) : undefined),
        put: async (k: string, r: Response) => {
          if (failing.has(k)) throw new Error('storage is full');
          m.set(k, await r.text());
        },
        delete: async (k: string) => m.delete(k),
        addAll: async (files: string[]) => {
          if (files.some((f) => failing.has(f))) throw new TypeError('404');
          for (const f of files) m.set(f, 'bytes');
        },
      };
    },
    delete: async (name: string) => {
      const had = name in stores;
      delete stores[name];
      return had;
    },
  } as unknown as CacheStorage;
  const start = { answer: Promise.resolve(res), touched: false };
  const did: string[] = [];
  const tab = new Map<string, string>();
  const kept = (): Map<string, string> => stores['cw-shell-v2'] ?? new Map();
  const env: KeptPageEnv = {
    win: { __cwKept: start },
    kind: 'doc',
    entry: OLD,
    caches,
    tab: { getItem: (k) => tab.get(k) ?? null, setItem: (k, v) => void tab.set(k, v) },
    age: () => 1_500,
    now: () => 1_000_000,
    reload: () => void did.push('reload'),
    onNewer: () => void did.push('notice'),
    ...over,
  };
  return { env, start, did, kept, failing, go: () => followServer(env) };
}

describe('followServer', () => {
  it('a page that did not start from the copy does nothing', async () => {
    const r = rig(null, { win: {} });
    expect(await r.go()).toBe('not-kept');
    expect(r.did).toEqual([]);
  });

  it('no answer and a 5xx leave the page as it is', async () => {
    for (const res of [null, answer('bad gateway', { status: 502, kind: null })]) {
      const r = rig(res);
      expect(await r.go()).toBe('stays');
      expect(r.did).toEqual([]);
    }
  });

  it('the same build stays, and its fresh HTML is kept', async () => {
    const r = rig(answer(page(OLD)));
    expect(await r.go()).toBe('stays');
    expect(r.did).toEqual([]);
    expect(r.kept().get(SHELL)).toBe(page(OLD));
  });

  const refusals: [string, () => Response][] = [
    ['a sign-in redirect', redirected],
    ['a 401', () => answer('', { status: 401, kind: null })],
    ['a 403', () => answer('', { status: 403, kind: null })],
    ['a 404', () => answer('', { status: 404, kind: null })],
  ];
  for (const [what, res] of refusals) {
    it(`${what} loads the page from the server, touched or not`, async () => {
      for (const touched of [false, true]) {
        const r = rig(res());
        r.start.touched = touched;
        await (await r.env.caches.open('cw-shell-v2')).put(SHELL, new Response('kept'));
        expect(await r.go()).toBe('leaving');
        expect(r.did).toEqual(['reload']);
        expect(r.kept().has(ASK)).toBe(true);
        // One reader's refusal is not every page's: the copy still serves the
        // docs they may open.
        expect(r.kept().has(SHELL)).toBe(true);
      }
    });
  }

  it('a 200 that is some other page goes there, and drops the copy', async () => {
    for (const kind of [null, 'board']) {
      const r = rig(answer('<html></html>', { kind }));
      await (await r.env.caches.open('cw-shell-v2')).put(SHELL, new Response('kept'));
      expect(await r.go()).toBe('leaving');
      expect(r.kept().has(SHELL)).toBe(false);
      expect(r.kept().has(ASK)).toBe(true);
    }
  });

  it('when the worker cannot be told to stand aside, the copy goes instead', async () => {
    const r = rig(answer('', { status: 403, kind: null }));
    await (await r.env.caches.open('cw-shell-v2')).put(SHELL, new Response('kept'));
    r.failing.add(ASK);
    expect(await r.go()).toBe('leaving');
    expect(r.kept().has(SHELL)).toBe(false);
  });

  it('a new build nobody has touched is kept whole, then moved to with no notice', async () => {
    const r = rig(answer(page(NEW, NEW_CSS)));
    expect(await r.go()).toBe('leaving');
    expect(r.did).toEqual(['reload']);
    expect(r.kept().get(SHELL)).toBe(page(NEW, NEW_CSS));
    // This load comes from the new copy, so the worker is not told to ask.
    expect(r.kept().has(ASK)).toBe(false);
    const assets = await r.env.caches.open('cw-assets-v1');
    expect(await assets.match(NEW)).toBeDefined();
    expect(await assets.match(NEW_CSS)).toBeDefined();
  });

  it('a new build is announced, not moved to, once the reader has touched the page', async () => {
    const r = rig(answer(page(NEW)));
    r.start.touched = true;
    expect(await r.go()).toBe('newer');
    expect(r.did).toEqual(['notice']);
    expect(r.kept().get(SHELL)).toBe(page(NEW));
  });

  it('a touch while the new files are on their way counts', async () => {
    const r = rig(answer(page(NEW)));
    const open = r.env.caches.open.bind(r.env.caches);
    r.env.caches.open = async (name) => {
      r.start.touched = true;
      return open(name);
    };
    expect(await r.go()).toBe('newer');
    expect(r.did).toEqual(['notice']);
  });

  it('a page that has been up a while is not moved under its reader', async () => {
    const r = rig(answer(page(NEW)), { age: () => MOVE_WITHIN_MS + 1 });
    expect(await r.go()).toBe('newer');
    expect(r.did).toEqual(['notice']);
  });

  it('two servers on different builds move a page once, not back and forth', async () => {
    const r = rig(answer(page(NEW)));
    expect(await r.go()).toBe('leaving');
    const back = await followServer({
      ...r.env,
      win: { __cwKept: { answer: Promise.resolve(answer(page(OLD))), touched: false } },
      entry: NEW,
    });
    expect(back).toBe('newer');
    expect(r.did).toEqual(['reload', 'notice']);
  });

  it('a board that moved does not stop a doc in the same tab from moving', async () => {
    const r = rig(answer(page(NEW), { kind: 'board' }), { kind: 'board' });
    expect(await r.go()).toBe('leaving');
    const doc = await followServer({
      ...r.env,
      kind: 'doc',
      win: { __cwKept: { answer: Promise.resolve(answer(page(NEW))), touched: false } },
    });
    expect(doc).toBe('leaving');
    expect(r.did).toEqual(['reload', 'reload']);
  });

  it('a page that used up a one-time arrival is not reloaded from under it', async () => {
    const r = rig(answer(page(NEW)));
    holdKeptPage(r.env.win);
    expect(await r.go()).toBe('newer');
    expect(r.did).toEqual(['notice']);
  });

  it('a new build with a file that will not come leaves the old copy whole', async () => {
    const r = rig(answer(page(NEW, NEW_CSS)));
    await (await r.env.caches.open('cw-shell-v2')).put(SHELL, new Response(page(OLD)));
    r.failing.add(NEW_CSS);
    expect(await r.go()).toBe('newer');
    expect(r.did).toEqual(['notice']);
    expect(r.kept().get(SHELL)).toBe(page(OLD));
  });
});

describe('partOfPage', () => {
  const gone = () => Promise.reject(new TypeError('Failed to fetch the module'));
  async function run(win: object, part: Promise<string>, caches = rig(null).env.caches) {
    let reloads = 0;
    const reload = () => {
      reloads++;
    };
    const got = await partOfPage(part, { win, caches, reload }).catch(() => 'failed');
    return { got, reloads };
  }
  const kept = (res: Response | null) => ({
    __cwKept: { answer: Promise.resolve(res), touched: true },
  });

  it('hands over a part that loads', async () => {
    const win = kept(answer(page(NEW)));
    expect(await run(win, Promise.resolve('code'))).toEqual({ got: 'code', reloads: 0 });
  });

  it('loads a kept page again from the server when a part of it is gone', async () => {
    expect(await run(kept(answer(page(NEW))), gone())).toEqual({ got: 'failed', reloads: 1 });
  });

  it('does not go round while the server gives no answer', async () => {
    for (const res of [null, answer('bad gateway', { status: 502, kind: null })]) {
      expect(await run(kept(res), gone())).toEqual({ got: 'failed', reloads: 0 });
    }
  });

  it('does not go round when the worker cannot be told to stand aside', async () => {
    const refuses = () => Promise.reject(new Error('storage is broken'));
    const caches = { open: refuses, delete: refuses } as unknown as CacheStorage;
    const win = kept(answer(page(NEW)));
    expect(await run(win, gone(), caches)).toEqual({ got: 'failed', reloads: 0 });
  });

  it("leaves a page the server sent as it is: it is the server's own build", async () => {
    expect(await run({}, gone())).toEqual({ got: 'failed', reloads: 0 });
  });
});

describe('the script a kept page starts with', () => {
  /** Runs it against a window of the test's own. */
  function start(kind: 'doc' | 'board') {
    const code = /^<script>([\s\S]*)<\/script>$/.exec(keptPageScript(kind))?.[1] ?? '';
    const win = new EventTarget() as EventTarget & { __cwKept?: { touched: boolean } };
    const asked: [string, RequestInit][] = [];
    const fetch = async (url: string, init: RequestInit) => {
      asked.push([url, init]);
      return new Response('');
    };
    const location = { pathname: '/workspaces/w-1/docs/d-1', search: '?thread=c-1' };
    new Function('window', 'location', 'fetch', code)(win, location, fetch);
    return { win, asked };
  }

  it('asks the server for this very page, and sees a redirect as one', () => {
    const { asked } = start('doc');
    expect(asked).toEqual([
      [
        '/workspaces/w-1/docs/d-1?thread=c-1',
        expect.objectContaining({ redirect: 'manual', cache: 'no-store' }),
      ],
    ]);
    expect(start('board').asked[0]?.[0]).toBe('/workspaces/w-1/docs/d-1?shell=copy');
  });

  it('notes the first touch, key or scroll', () => {
    for (const type of ['pointerdown', 'keydown', 'wheel', 'touchstart', 'input']) {
      const { win } = start('doc');
      expect(win.__cwKept?.touched).toBe(false);
      win.dispatchEvent(new Event(type));
      expect(win.__cwKept?.touched).toBe(true);
    }
  });
});

describe("reading a page's HTML", () => {
  it('names its files, and its own bundle last whatever else is in its head', () => {
    const html =
      '<script type="module" async src="/app/sentry-33333333.js"></script>' +
      `<link rel="stylesheet" href="${NEW_CSS}" /><a href="/">x</a>` +
      `<script type="module" src="${NEW}"></script>`;
    expect(appFilesIn(html)).toEqual(['/app/sentry-33333333.js', NEW_CSS, NEW]);
    expect(entryIn(html)).toBe(NEW);
  });
});
