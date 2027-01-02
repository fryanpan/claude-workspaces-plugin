/**
 * An open page of an attached app hears that its file changed, on a stream at
 * the page's own address, through the real route table.
 *
 * The app is a plain file server that announces nothing
 * (`static-site-fixture.ts`). The stream is asked for as the app's page asks
 * for it, and what it carries is compared with the version the server wrote
 * into the page (`data-seen`).
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BOARD_TIMINGS } from '../src/board-timings.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import {
  ACCESS_SHARE_CONFIG,
  type AccessHarness,
  type MintedShare,
  accessHarness,
  mintAccessShare,
  mockCfApi,
} from './access-share.ts';
import { type StaticSite, startStaticSite } from './static-site-fixture.ts';
import { waitFor } from './wait-for.ts';

const MEMBER = 'reviewer@partner.example';
const COLLAB_AUD = 'aud-for-the-collab-app';
const TUNNEL_HOST = 'workspaces.example.com';

const page = (words: string) =>
  `<!doctype html><html><head><title>Harborlight</title><link rel="stylesheet" href="site.css"><script src="/outside.js"></script></head><body><h1>${words}</h1></body></html>`;

interface PageFrame {
  event: string;
  stamp?: string;
  now?: Record<string, string>;
  files?: Record<string, string>;
}

/** Open a page's change stream and keep what it says until `close`. */
async function listen(url: string, headers: Record<string, string>) {
  const ctl = new AbortController();
  const r = await fetch(url, {
    headers: { ...headers, accept: 'text/event-stream' },
    signal: ctl.signal,
    redirect: 'manual',
  });
  const frames: PageFrame[] = [];
  const isStream = (r.headers.get('content-type') ?? '').startsWith('text/event-stream');
  if (isStream) {
    void (async () => {
      const dec = new TextDecoder();
      let buf = '';
      for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
        buf += dec.decode(chunk, { stream: true });
        const parts = buf.split('\n\n');
        buf = parts.pop() ?? '';
        for (const part of parts) {
          const data = /^data: (.*)$/m.exec(part)?.[1];
          if (data) frames.push(JSON.parse(data) as PageFrame);
        }
      }
    })().catch(() => {});
  }
  return { status: r.status, isStream, frames, close: () => ctl.abort() };
}

/** The version the server wrote into the page, and the stream it named. */
function wiring(html: string): { seen: string; watch: string } {
  const attr = (name: string) =>
    (new RegExp(`\\s${name}="([^"]*)"`).exec(html)?.[1] ?? '').replace(/&amp;/g, '&');
  return { seen: attr('data-seen'), watch: attr('data-watch') };
}

/** A widget build holding just what an app's page is written from. */
function stubWidget(dir: string): string {
  const dist = join(dir, 'widget');
  mkdirSync(dist);
  for (const f of ['mock-bridge.js', 'widget.iife.js', 'app-live.js']) {
    writeFileSync(join(dist, f), '');
  }
  return dist;
}

async function attach(base: string, port: number, name: string, origin: string) {
  const headers = { 'content-type': 'application/json', host: `localhost:${port}` };
  const post = async (path: string, body: unknown) =>
    (await (
      await fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })
    ).json()) as { workspace: { id: string }; prefix: string };
  const ws = (await post('/workspaces', { name })).workspace.id;
  const { prefix } = await post(`/workspaces/${ws}/apps`, {
    docId: `${name.toLowerCase()}-site`,
    origin,
  });
  return { ws, prefix };
}

describe("an attached app's open page and its file", () => {
  let handle: ServerHandle;
  let dataDir: string;
  let base: string;
  let site: StaticSite;
  let access: AccessHarness;
  let share: MintedShare;
  let prefix: string;
  const local = () => ({ host: `localhost:${handle.port}` });
  let renders = 0;

  /** The page as its frame is served, and its stream once it has spoken. */
  const openPage = async (path: string, headers: Record<string, string>) => {
    const r = await fetch(`${base}${prefix}${path}?cw-frame=1`, { headers });
    const { seen, watch } = wiring(await r.text());
    const stream = await listen(`${base}${watch || `${prefix}${path}?cw-watch=1`}`, headers);
    return { seen, stream };
  };

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'app-page-live-'));
    site = startStaticSite({
      '/': page('Harborlight events'),
      '/share.html': page('Riverbend walks'),
      '/styled.html': page('Saltmarsh ferry'),
      '/left.html': page('Saltmarsh tides'),
      '/site.css': 'h1{color:#036}',
      '/restless.html': () => page(`visit ${++renders}`),
    });
    access = await accessHarness(MEMBER);
    handle = createServer({
      port: 0,
      dataDir,
      widgetDistDir: stubWidget(dataDir),
      ...access.serverOptions,
    });
    base = `http://127.0.0.1:${handle.port}`;
    const mine = await attach(base, handle.port, 'Harborlight', site.origin);
    prefix = mine.prefix;
    share = await mintAccessShare(base, { ...access, shareLinks: handle.shareLinks }, mine.ws);
  });
  afterAll(async () => {
    await handle.stop();
    await site.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('is told a new version when the file changes, and its own version before that', async () => {
    const { seen, stream } = await openPage('', local());
    expect(stream.isStream).toBe(true);
    const first = await waitFor(() => stream.frames.find((f) => f.stamp), {
      describe: 'the version the page is on',
    });
    expect(first.event).toBe('app.page');
    expect(first.stamp).toBe(seen);
    site.put('/', page('Harborlight events, moved'));
    const next = await waitFor(() => stream.frames.find((f) => f.stamp && f.stamp !== seen), {
      describe: 'the new version',
    });
    stream.close();
    const again = await openPage('', local());
    again.stream.close();
    expect(again.seen).toBe(next.stamp as string);
    // The app was never asked the board's own question.
    expect(site.targets().filter((t) => t.includes('cw-'))).toEqual([]);
  });

  it('is told when a stylesheet of its own changes, and asks for no script outside the app', async () => {
    const { seen, stream } = await openPage('styled.html', local());
    const first = await waitFor(
      () => stream.frames.find((f) => f.stamp && Object.keys(f.files ?? {}).length > 0),
      {
        describe: "the page's files",
      },
    );
    site.put('/site.css', 'h1{color:#630}');
    const next = await waitFor(
      () =>
        stream.frames.find((f) =>
          Object.entries(f.files ?? {}).some(([k, v]) => v !== first.files?.[k]),
        ),
      { describe: "the files' new version" },
    );
    stream.close();
    expect(next.stamp).toBe(seen);
    expect(site.asked('/outside.js')).toBe(0);
  });

  it('reaches a share-link visitor who may only look', async () => {
    const { seen, stream } = await openPage('share.html', share.headers);
    expect(stream.isStream).toBe(true);
    await waitFor(() => stream.frames.length > 0, { describe: 'the first frame' });
    site.put('/share.html', page('Riverbend walks, rerouted'));
    await waitFor(() => stream.frames.some((f) => f.stamp && f.stamp !== seen), {
      describe: 'the new version for a visitor',
    });
    stream.close();
  });

  it('stops asking the app once the last reader leaves', async () => {
    const one = await openPage('left.html', local());
    const two = await openPage('left.html', local());
    await waitFor(() => two.stream.frames.length > 0, { describe: 'the first frame' });
    one.stream.close();
    const withOne = site.asked('/left.html');
    await waitFor(() => site.asked('/left.html') > withOne + 2, {
      describe: 'checks going on for the reader who stayed',
    });
    two.stream.close();
    // timed: four checks' worth of quiet, which a running loop would fill.
    const quiet = async () => {
      const was = site.asked('/left.html');
      await Bun.sleep(BOARD_TIMINGS.appPageMs * 4); // timed: as above
      return site.asked('/left.html') === was;
    };
    expect(await waitFor(quiet, { describe: 'the checks to stop' })).toBe(true);
  });

  it('never names a version for a page that differs on every request', async () => {
    const { stream } = await openPage('restless.html', local());
    const quiet = async () => {
      const was = renders;
      await Bun.sleep(BOARD_TIMINGS.appPageMs * 4); // timed: a running loop would read again
      return renders === was;
    };
    await waitFor(quiet, { describe: 'the page to be given up on' });
    expect(stream.isStream).toBe(true);
    expect(stream.frames.filter((f) => f.stamp)).toEqual([]);
    stream.close();
  });

  it('refuses a path outside the app, and asks the app nothing', async () => {
    // The earlier cases' checks have stopped, so a new request is this one's.
    const quiet = async () => {
      const was = site.targets().length;
      await Bun.sleep(BOARD_TIMINGS.appPageMs * 4); // timed: a running loop would ask again
      return site.targets().length === was;
    };
    await waitFor(quiet, { describe: 'the earlier checks to stop' });
    const before = site.targets().length;
    for (const path of ['%2e%2e/%2e%2e/api/share', '%2F%2F127.0.0.1/api', 'a%5C..%5Cb']) {
      const out = await listen(`${base}${prefix}${path}?cw-watch=1`, local());
      expect(out.status).toBeGreaterThanOrEqual(400);
      expect(out.isStream).toBe(false);
    }
    expect(site.targets().slice(before)).toEqual([]);
  });
});

describe('an app that stops answering while a page of it is open', () => {
  it('tells nobody: a failed check is not an outage', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'app-page-down-'));
    const site = startStaticSite({ '/': page('Harborlight events') });
    const handle = createServer({ port: 0, dataDir, widgetDistDir: stubWidget(dataDir) });
    try {
      const base = `http://127.0.0.1:${handle.port}`;
      const local = { host: `localhost:${handle.port}` };
      const { prefix } = await attach(base, handle.port, 'Harborlight', site.origin);
      const stream = await listen(`${base}${prefix}?cw-watch=1`, local);
      await waitFor(() => stream.frames.length > 0, { describe: 'the first frame' });
      await site.stop();
      // timed: several checks find nothing there.
      await Bun.sleep(BOARD_TIMINGS.appPageMs * 6);
      const ask = await fetch(`${base}${prefix.replace(/\/$/, '')}`, {
        method: 'POST',
        headers: local,
      });
      // The answer when no outage is on record (`AppOutages.askAgain`).
      expect(ask.status).toBe(409);
      expect(((await ask.json()) as { error: string }).error).toBe('app_answering');
      stream.close();
    } finally {
      await handle.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('a member who may only view the board', () => {
  it('hears the change on their own board, and is refused it on another', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'app-page-view-'));
    const site = startStaticSite({ '/': page('Harborlight events') });
    const access = await accessHarness(MEMBER);
    const handle = createServer({
      port: 0,
      dataDir,
      widgetDistDir: stubWidget(dataDir),
      cfAccess: { ...access.serverOptions.cfAccess, audience: COLLAB_AUD },
      share: {
        config: { ...ACCESS_SHARE_CONFIG, publicHostname: 'links.example.com' },
        cfApi: mockCfApi(),
      },
      proxiedTrustedEmails: ['owner@example.com'],
      accessTunnelHosts: [TUNNEL_HOST],
    });
    try {
      const base = `http://127.0.0.1:${handle.port}`;
      const mine = await attach(base, handle.port, 'Harborlight', site.origin);
      const theirs = await attach(base, handle.port, 'Riverbend', site.origin);
      handle.shareLinks.addToAudience(mine.ws, ['@partner.example'], 'Alice');
      await fetch(`${base}/api/share/link`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', host: `localhost:${handle.port}` },
        body: JSON.stringify({ workspaceId: mine.ws, allowDomains: ['@partner.example'] }),
      });
      const headers = {
        host: TUNNEL_HOST,
        'cf-ray': '8a1b2c3d4e5f-SJC',
        'cf-access-jwt-assertion': await access.signJwt(COLLAB_AUD, MEMBER),
      };
      // The first read admits them; then they are held to viewing.
      expect((await fetch(`${base}${mine.prefix}?cw-frame=1`, { headers })).status).toBe(200);
      expect(handle.shareLinks.setMemberRole(mine.ws, MEMBER, 'member', 'view')).toBe(true);

      const stream = await listen(`${base}${mine.prefix}?cw-watch=1`, headers);
      expect(stream.isStream).toBe(true);
      const first = await waitFor(() => stream.frames.find((f) => f.stamp), {
        describe: 'the first version',
      });
      site.put('/', page('Harborlight events, moved'));
      await waitFor(() => stream.frames.some((f) => f.stamp && f.stamp !== first.stamp), {
        describe: 'the new version for a viewer',
      });
      stream.close();

      const refused = await listen(`${base}${theirs.prefix}?cw-watch=1`, headers);
      expect(refused.status).toBeGreaterThanOrEqual(400);
      expect(refused.isStream).toBe(false);
    } finally {
      await handle.stop();
      await site.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
