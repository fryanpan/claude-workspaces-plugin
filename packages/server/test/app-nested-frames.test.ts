/**
 * A page of an app framed inside another page of the same app: what the
 * server answers, under what framing policy, and to whom.
 *
 * Three halves. The token alone; then a real server, on the board's hostname
 * and on the frame hostname, for a reader on this machine; then a share
 * visitor. That a browser shows such a frame, and refuses another app's, is
 * `packages/widget/test/app-nested-browser.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nestedLocation } from '../src/app-frame.ts';
import { FRAME_HOST_SANDBOX, MOCK_FRAME_SANDBOX } from '../src/mockup-frame.ts';
import { checkNestedToken, mintNestedToken, nestedReader } from '../src/nested-frame-token.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { loadCookieKey } from '../src/share/link-session.ts';
import {
  type AccessHarness,
  type MintedShare,
  accessHarness,
  mintAccessShare,
} from './access-share.ts';

const HOUR = 60 * 60_000;
const IFRAME = { 'sec-fetch-dest': 'iframe' };

/** The token a served page carries for its own frames. */
const tokenIn = (html: string): string => /data-cw-nest="([^"]+)"/.exec(html)?.[1] ?? '';

/** A widget build holding the bridge alone, whose tag carries the token. */
function widgetDist(dataDir: string): string {
  const dist = join(dataDir, 'widget');
  mkdirSync(dist);
  writeFileSync(join(dist, 'mock-bridge.js'), '/* bridge */');
  return dist;
}

/** A dev server whose page names the widget and the voice client itself. */
function devServer() {
  const asked: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const u = new URL(req.url);
      asked.push(u.pathname + u.search);
      if (u.pathname === '/old') {
        // With a page in it, as most frameworks' redirects have.
        return new Response('<p>Moved</p>', {
          status: 302,
          headers: { location: '/fig/?moved#top', 'content-type': 'text/html' },
        });
      }
      if (u.pathname === '/away') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://elsewhere.example/' },
        });
      }
      return new Response(
        '<!doctype html><html><head><script src="/widget/app-voice.js"></script></head>' +
          '<body><h1>Harborlight figure</h1></body></html>',
        { headers: { 'content-type': 'text/html' } },
      );
    },
  });
  return { asked, origin: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

/** A board, and the apps named attached to it: the app's doc id by name. */
async function boardWith(base: string, host: string, origin: string, names: string[]) {
  const post = async (path: string, body: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', host },
      body: JSON.stringify(body),
    });
    expect(res.ok, `${path} ${res.status}`).toBe(true);
    return res.json() as Promise<Record<string, unknown>>;
  };
  const made = await post('/workspaces', { name: names[0] });
  const ws = (made as { workspace: { id: string } }).workspace.id;
  const apps: string[] = [];
  for (const docId of names) {
    apps.push(String((await post(`/workspaces/${ws}/apps`, { docId, origin })).docId));
  }
  return { ws, apps };
}

describe('the nested token', () => {
  const scope = { workspaceId: 'w-harbor', docId: 'd-streets', reader: '' };
  const NOW = 1_900_000_000_000;
  const token = mintNestedToken('key', scope, NOW);

  it('opens its own app for its own reader, for twelve hours', () => {
    expect(checkNestedToken('key', token, scope, NOW + 11 * HOUR)).toEqual({ ok: true });
    expect(checkNestedToken('key', token, scope, NOW + 13 * HOUR)).toEqual({
      ok: false,
      reason: 'expired',
    });
  });

  it('opens no other app, board, reader or server', () => {
    const check = (over: Partial<typeof scope>, key = 'key') =>
      checkNestedToken(key, token, { ...scope, ...over }, NOW);
    expect(check({ docId: 'd-riverbend' })).toEqual({ ok: false, reason: 'other_app' });
    expect(check({ workspaceId: 'w-saltmarsh' })).toEqual({ ok: false, reason: 'other_app' });
    expect(check({ reader: 'visitor:alice' })).toEqual({ ok: false, reason: 'bad_signature' });
    expect(check({}, 'another key')).toEqual({ ok: false, reason: 'bad_signature' });
    expect(checkNestedToken('key', `${token.slice(0, -2)}xx`, scope, NOW).ok).toBe(false);
    expect(checkNestedToken('key', '', scope, NOW).ok).toBe(false);
  });

  it('tells the owner, a member and an unnamed visitor apart, and names none of them', () => {
    const readers = [
      nestedReader(false, null),
      nestedReader(true, 'alice'),
      nestedReader(true, null),
    ];
    expect(new Set(readers).size).toBe(3);
    const payloads = readers.map((reader) =>
      mintNestedToken('key', { ...scope, reader }, NOW)
        .split('.')
        .slice(0, 4)
        .join('.'),
    );
    expect(new Set(payloads).size).toBe(1);
  });
});

describe("a nested request's redirect", () => {
  const url = new URL('http://b.test/workspaces/w/apps/d/old?cw-frame=1&cw-nest=tok');
  const to = (location: string) => nestedLocation(location, url, '/workspaces/w/apps/d/');

  it('stays nested inside the app, and carries nothing out of it', () => {
    expect(to('/workspaces/w/apps/d/fig/')).toBe(
      '/workspaces/w/apps/d/fig/?cw-frame=1&cw-nest=tok',
    );
    expect(to('/workspaces/w/apps/d/fig/?a#top')).toBe(
      '/workspaces/w/apps/d/fig/?a&cw-frame=1&cw-nest=tok#top',
    );
    for (const away of [
      'https://elsewhere.example/',
      '//elsewhere.example/workspaces/w/apps/d/',
      '/workspaces/w/apps/other/',
      '/workspaces/w/apps/d/../other/',
      'http://[bad',
    ]) {
      expect(to(away)).toBe(away);
    }
  });
});

describe('an app framing its own pages', () => {
  let handle: ServerHandle;
  let dataDir: string;
  let dev: ReturnType<typeof devServer>;
  let base = '';
  let ws = '';
  let streets = '';
  let riverbend = '';
  let elsewhere = { ws: '', app: '' };

  const BOARD = () => ({ host: `127.0.0.1:${handle.port}` });
  const FRAMES = () => ({ host: `frames.localhost:${handle.port}` });
  const get = (path: string, headers: Record<string, string>) =>
    fetch(`${base}${path}`, { headers, redirect: 'manual' });
  const door = (app = streets, board = ws) => `/workspaces/${board}/apps/${app}/`;
  /** The frame hostname's cookie, as a browser's frame trades a ticket for it. */
  const cookie = async () => {
    const page = await (await get(door(), { ...BOARD(), 'sec-fetch-dest': 'document' })).text();
    const src = new URL(/data-src="([^"]+)"/.exec(page)?.[1]?.replace(/&amp;/g, '&') ?? '');
    const traded = await get(`${src.pathname}${src.search}`, { ...FRAMES(), ...IFRAME });
    return (traded.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  };
  /** Each hostname's frames: the headers a browser's frame sends there, and
   *  the policy a nested page gets. */
  const MODES: [string, () => Promise<Record<string, string>>, () => string][] = [
    [
      'the opaque frame',
      async () => ({ ...BOARD(), ...IFRAME }),
      () => `sandbox ${MOCK_FRAME_SANDBOX}`,
    ],
    [
      'the frame hostname',
      async () => ({ ...FRAMES(), ...IFRAME, cookie: await cookie() }),
      () =>
        `sandbox ${FRAME_HOST_SANDBOX}; frame-ancestors http://frames.localhost:${handle.port} https://127.0.0.1 http://127.0.0.1:*`,
    ],
  ];

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'app-nested-'));
    dev = devServer();
    // The frame origin names the port, so learn a free one first.
    const probe = createServer({ port: 0, dataDir });
    const port = probe.port;
    await probe.stop();
    handle = createServer({
      port,
      dataDir,
      widgetDistDir: widgetDist(dataDir),
      frameOrigin: `http://frames.localhost:${port}`,
      frameBoardHosts: ['127.0.0.1'],
      requireSignInToWrite: false,
    });
    base = `http://127.0.0.1:${port}`;
    const made = await boardWith(base, BOARD().host, dev.origin, ['streets', 'riverbend']);
    ws = made.ws;
    [streets = '', riverbend = ''] = made.apps;
    const other = await boardWith(base, BOARD().host, dev.origin, ['saltmarsh']);
    elsewhere = { ws: other.ws, app: other.apps[0] ?? '' };
  });
  afterAll(async () => {
    await handle.stop();
    dev.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  describe.each(MODES)('in %s', (_name, frame, policy) => {
    let sent: Record<string, string> = {};
    beforeAll(async () => {
      sent = await frame();
    });
    const ask = (path: string, token: string) =>
      get(`${path}${path.includes('?') ? '&' : '?'}cw-frame=1&cw-nest=${token}`, sent);
    /** A token off a page served now. */
    const token = async () => {
      const outer = await get(`${door()}?cw-frame=1`, sent);
      expect(outer.status).toBe(200);
      return tokenIn(await outer.text());
    };

    it('serves a page of the app to a page of the app, under a policy its parent meets', async () => {
      const r = await ask(`${door()}fig/?story`, await token());
      expect(r.status).toBe(200);
      expect(r.headers.get('content-security-policy')).toBe(policy());
      // A stored copy would hold a token where another app's script may read it.
      expect(r.headers.get('cache-control')).toBe('no-store');
      expect(await r.text()).toContain('Harborlight figure');
    });

    it("gives it the bridge's token, and no widget or voice token", async () => {
      const outer = await (await get(`${door()}?cw-frame=1`, sent)).text();
      const inner = await (await ask(`${door()}fig/`, tokenIn(outer))).text();
      expect(tokenIn(inner)).not.toBe('');
      for (const top of ['<claude-feedback-widget', 'data-cw-app-voice']) {
        expect(outer.includes(top)).toBe(true);
        expect(inner.includes(top)).toBe(false);
      }
    });

    it('asks the dev server for the page as the app wrote it', async () => {
      const t = await token();
      dev.asked.length = 0;
      await ask(`${door()}fig/?story&a=b`, t);
      expect(dev.asked).toEqual(['/fig/?story&a=b']);
    });

    it('keeps a redirect inside the app nested', async () => {
      const t = await token();
      const r = await ask(`${door()}old`, t);
      expect(r.status).toBe(302);
      expect(r.headers.get('location')).toBe(`${door()}fig/?moved&cw-frame=1&cw-nest=${t}#top`);
      const away = await ask(`${door()}away`, t);
      expect(away.headers.get('location')).toBe('https://elsewhere.example/');
    });

    it("keeps the redirect of the app's outer page, which carries no token", async () => {
      const r = await get(`${door()}old?cw-frame=1`, sent);
      expect(r.status).toBe(302);
      expect(r.headers.get('location')).toBe(`${door()}fig/?moved#top`);
    });

    it("refuses another app, on this board or another, with this app's token", async () => {
      const t = await token();
      const before = dev.asked.length;
      for (const path of [door(riverbend), door(elsewhere.app, elsewhere.ws)]) {
        const r = await ask(path, t);
        expect(r.status).toBe(403);
        expect(await r.text()).not.toContain('Harborlight figure');
      }
      expect(dev.asked).toHaveLength(before);
    });

    it('refuses a tampered, expired or empty token, and a page that may not hold it', async () => {
      const t = await token();
      const key = loadCookieKey(dataDir);
      const scope = { workspaceId: ws, docId: streets, reader: '' };
      // CONTROL: the same mint, now, is good, so the refusal below is the clock.
      expect((await ask(door(), mintNestedToken(key, scope))).status).toBe(200);
      for (const bad of [
        `${t.slice(0, -2)}xx`,
        mintNestedToken(key, scope, Date.now() - 13 * HOUR),
        '',
      ]) {
        const r = await ask(door(), bad);
        expect(r.status).toBe(403);
        expect(r.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
      }
    });

    it('leaves a frame with no token to the board alone', async () => {
      const r = await get(`${door()}?cw-frame=1`, sent);
      const csp = r.headers.get('content-security-policy') ?? '';
      expect(csp).not.toBe(policy());
      expect(csp).toContain('frame-ancestors');
      expect(csp.split('frame-ancestors')[1]).not.toContain('frames.localhost');
    });
  });

  it('serves nothing on the frame hostname to a browser with no frame cookie', async () => {
    const outer = await (await get(`${door()}?cw-frame=1`, { ...BOARD(), ...IFRAME })).text();
    const r = await get(`${door()}?cw-frame=1&cw-nest=${tokenIn(outer)}`, {
      ...FRAMES(),
      ...IFRAME,
    });
    expect(r.status).toBe(403);
    expect(await r.text()).not.toContain('Harborlight figure');
  });

  it("drops the token from the host page's frame when it is on the page's address", async () => {
    const page = await (
      await get(`${door()}fig/?story&cw-nest=borrowed`, {
        ...BOARD(),
        'sec-fetch-dest': 'document',
      })
    ).text();
    expect(page).toContain('story');
    expect(page).not.toContain('borrowed');
  });
});

describe('a share visitor and a nested page', () => {
  let handle: ServerHandle;
  let dataDir: string;
  let dev: ReturnType<typeof devServer>;
  let base = '';
  let access: AccessHarness;
  let share: MintedShare;
  let mine = { ws: '', apps: [''] };
  let theirs = { ws: '', apps: [''] };
  let key = '';

  const at = (board: typeof mine, token: string) =>
    `${base}/workspaces/${board.ws}/apps/${board.apps[0]}/?cw-frame=1&cw-nest=${token}`;
  const mint = (board: typeof mine, reader: string) =>
    mintNestedToken(key, { workspaceId: board.ws, docId: board.apps[0] ?? '', reader });

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'app-nested-share-'));
    dev = devServer();
    access = await accessHarness('reviewer@partner.example');
    handle = createServer({
      port: 0,
      dataDir,
      widgetDistDir: widgetDist(dataDir),
      ...access.serverOptions,
    });
    base = `http://127.0.0.1:${handle.port}`;
    key = loadCookieKey(dataDir);
    const host = `localhost:${handle.port}`;
    mine = await boardWith(base, host, dev.origin, ['harborlight']);
    theirs = await boardWith(base, host, dev.origin, ['riverbend']);
    share = await mintAccessShare(base, { ...access, shareLinks: handle.shareLinks }, mine.ws);
  });
  afterAll(async () => {
    await handle.stop();
    dev.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("frames its own board's app with the token its page was given", async () => {
    const outer = await fetch(at(mine, '').replace('&cw-nest=', ''), { headers: share.headers });
    const r = await fetch(at(mine, tokenIn(await outer.text())), { headers: share.headers });
    expect(r.status).toBe(200);
    expect(await r.text()).toContain('Harborlight figure');
  });

  it("is refused another board's app, and any app with no sign-in, whatever token it has", async () => {
    for (const reader of ['', 'visitor:', 'visitor:reviewer@partner.example']) {
      const other = await fetch(at(theirs, mint(theirs, reader)), { headers: share.headers });
      expect(other.status).toBeGreaterThanOrEqual(400);
      expect(await other.text()).not.toContain('Harborlight figure');
      const bare = await fetch(at(mine, mint(mine, reader)), { headers: { host: share.host } });
      expect(bare.status).toBe(401);
    }
  });

  it("is refused its own board's app with the owner's token", async () => {
    const r = await fetch(at(mine, mint(mine, '')), { headers: share.headers });
    expect(r.status).toBe(403);
  });
});
