/**
 * Home's project list includes the boards other servers hold.
 *
 * Driven through a real server's `/`, with a fake remote behind its pull, and
 * read with an HTML parser: the rows in order, what each links to, and what
 * each says about when the board was last active. The stream an open Home
 * listens on is opened first, so each change is shown to reach it. Swapping
 * the region in the page is `workspaces-app/test/landing-live.test.ts`; who
 * may read `/` at all is `member-home.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type FetchLike, parseHomeRemotesConfig } from '../src/home-remotes.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { type LandingFrames, landingFrames } from './landing-frames.ts';
import { waitFor } from './wait-for.ts';
import { seedBoard } from './workspace-seed.ts';

const CLOUD = 'riverbend-origin.harborlight.test';
const OTHER = 'saltmarsh-origin.harborlight.test';
const CLOUD_HOST = 'https://riverbend.harborlight.test';
const RIVERBEND = 'w-riverbend';
const SALTMARSH = 'w-saltmarsh';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

interface Row {
  name: string;
  href: string | null;
  when: string;
}

/** The numbered project rows in `#landing-boards`, in order, and the names in
 *  each fold below them. */
async function projectList(html: string): Promise<{ rows: Row[]; folded: string[] }> {
  const rows: Row[] = [];
  const folded: string[] = [];
  let href: string | null = null;
  let inFold = false;
  let name = '';
  let when = '';
  await new HTMLRewriter()
    .on('#landing-boards details', {
      element(el) {
        inFold = true;
        el.onEndTag(() => {
          inFold = false;
        });
      },
    })
    .on('#landing-boards li.grp', {
      element(el) {
        href = null;
        name = '';
        when = '';
        el.onEndTag(() => {
          if (inFold) folded.push(name);
          else rows.push({ name, href, when });
        });
      },
    })
    .on('#landing-boards li.grp a', {
      element(el) {
        href = el.getAttribute('href');
      },
    })
    .on('#landing-boards .grp-name', {
      text(t) {
        name += t.text;
      },
    })
    .on('#landing-boards .grp-summary, #landing-boards .grp-meta', {
      text(t) {
        when += t.text;
      },
    })
    .transform(new Response(html))
    .text();
  const text = (raw: string) =>
    raw.trim().replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  return {
    rows: rows.map((r) => ({ name: text(r.name), href: r.href, when: text(r.when) })),
    folded: folded.map(text),
  };
}

describe('Home’s project list with boards on other servers', () => {
  let dataDir: string;
  let mac: ServerHandle;
  let open: LandingFrames;
  let streams: Map<string, ReadableStreamDefaultController<Uint8Array>>;
  let names: Record<string, string>;
  let active: Record<string, unknown>;
  let down: boolean;

  const remote: FetchLike = async (input) => {
    const url = new URL(input);
    const boardId = url.pathname.split('/')[2] ?? '';
    if (url.pathname.endsWith('/events:stream')) {
      return new Response(
        new ReadableStream<Uint8Array>({ start: (c) => void streams.set(boardId, c) }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    }
    if (down) return new Response('', { status: 502 });
    return Response.json({
      v: 1,
      boardId,
      boardName: names[boardId],
      rows: [],
      lastActivity: active[boardId],
    });
  };
  const changed = (boardId: string) =>
    streams
      .get(boardId)
      ?.enqueue(new TextEncoder().encode('event: landing.changed\ndata: {"parts":["boards"]}\n\n'));
  const local = (path: string) =>
    fetch(`http://127.0.0.1:${mac.port}${path}`, {
      headers: { host: `localhost:${mac.port}` },
    });
  const home = async () => projectList(await (await local('/')).text());
  /** Home once every remote has been read. */
  const ready = () =>
    waitFor(
      async () => {
        const h = await home();
        const all = [...h.rows.map((r) => r.name), ...h.folded];
        return Object.values(names).every((n) => all.includes(n)) ? h : undefined;
      },
      { describe: 'every remote board on Home' },
    );
  const row = (h: { rows: Row[] }, name: string) => h.rows.find((r) => r.name === name);

  beforeEach(async () => {
    streams = new Map();
    names = { [RIVERBEND]: 'Riverbend <b>board</b>', [SALTMARSH]: 'Saltmarsh board' };
    active = { [RIVERBEND]: Date.now() - 2 * HOUR, [SALTMARSH]: Date.now() - 5 * HOUR };
    down = false;
    const token = { clientId: 'test-client.access', clientSecret: 'test-secret' };
    const config = parseHomeRemotesConfig(
      JSON.stringify({
        address: 'https://workspaces.harborlight.test',
        self: '',
        boardOrigins: { [CLOUD]: [RIVERBEND], [OTHER]: [SALTMARSH] },
        serviceTokens: { [CLOUD]: token, [OTHER]: token },
        addresses: { [CLOUD]: CLOUD_HOST },
      }),
    );
    if ('error' in config) throw new Error(config.error);
    dataDir = mkdtempSync(join(tmpdir(), 'home-remote-projects-'));
    mac = createServer({ port: 0, dataDir, homeRemotes: { config, fetch: remote, retryMs: 20 } });
    await seedBoard(`http://127.0.0.1:${mac.port}`, { name: 'Harborlight' });
    open = landingFrames(await local('/landing/events:stream'));
  });

  afterEach(async () => {
    open.stop();
    await mac.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('lists each after the ranked boards, newest first, with its time and its own address', async () => {
    const { rows } = await ready();
    expect(rows).toEqual([
      { name: 'Harborlight', href: expect.stringContaining('/workspaces/'), when: 'just now' },
      {
        // The whole name is text: none of it became an element.
        name: 'Riverbend <b>board</b>',
        href: `${CLOUD_HOST}/workspaces/${RIVERBEND}/home`,
        when: '2 hr ago',
      },
      // No address is configured for it, and a path here would open a copy.
      { name: 'Saltmarsh board', href: null, when: '5 hr ago' },
    ]);
  });

  it('tells an open Home when something happens on the board, and shows the new time', async () => {
    await ready();
    const before = open.count();
    active[RIVERBEND] = Date.now();
    names[RIVERBEND] = 'Riverbend';
    changed(RIVERBEND);
    await waitFor(() => open.count() > before, { describe: 'a frame on the open Home' });
    expect(open.parts()).toContain('boards');
    expect(row(await home(), 'Riverbend')?.when).toBe('just now');
  });

  it('keeps the last row when the server stops answering, says so, and recovers', async () => {
    await ready();
    down = true;
    changed(SALTMARSH);
    const when = (text: string) =>
      waitFor(async () => row(await home(), 'Saltmarsh board')?.when === text, {
        describe: `the row saying "${text}"`,
      });
    await when('5 hr ago, may be out of date');
    const before = open.count();
    down = false;
    // Nothing happens on the board: the read repeats on its own.
    await when('5 hr ago');
    await waitFor(() => open.count() > before, { describe: 'the open Home told' });
  });

  it('keeps a board whose server sends no time, and folds one gone quiet', async () => {
    active[RIVERBEND] = undefined;
    active[SALTMARSH] = Date.now() - 30 * DAY;
    names[RIVERBEND] = 'Riverbend';
    changed(RIVERBEND);
    changed(SALTMARSH);
    const h = await waitFor(
      async () => {
        const now = await home();
        return now.folded.includes('Saltmarsh board') && row(now, 'Riverbend') ? now : undefined;
      },
      { describe: 'both changes on Home' },
    );
    expect(row(h, 'Riverbend')?.when).toBe('last activity not known');
    expect(row(h, 'Saltmarsh board')).toBeUndefined();
  });
});
