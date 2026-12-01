/**
 * Where a remote board's row opens from Bryan's Home.
 *
 * A board another server holds may also sit on this server as an archived
 * copy (it moved), so a bare path would open the copy. When the config
 * names the board's origin in `addresses`, the row's link opens on that
 * address, path and query kept; without one the link stays a path here. The
 * feed's own link check still runs first, so a feed never picks the host.
 *
 * Driven through a real server's `/`, read with an HTML parser, and again
 * after a `landing.changed` redraw, since that is how an open Home updates.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type FetchLike, parseHomeRemotesConfig } from '../src/home-remotes.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { landingFrames } from './landing-frames.ts';
import { waitFor } from './wait-for.ts';

const ONE = 'https://workspaces.harborlight.example.test';
const MAC = 'mac-origin.harborlight.example.test';
const MOVED = 'riverbend-origin.harborlight.example.test';
const STAYED = 'saltmarsh-origin.harborlight.example.test';
const MOVED_HOST = 'https://riverbend-workspaces.example.test';
const MOVED_BOARD = 'w-riverbend';
const STAYED_BOARD = 'w-saltmarsh';

const row = (key: string, title: string, href: string) => ({
  key,
  kind: 'doc-thread',
  title,
  ask: 'Open it',
  askedBy: 'Alice',
  since: Date.UTC(2026, 10, 1),
  href,
});

/** Every `a.rr-title` in `#landing-review`, as title → href. */
async function remoteLinks(html: string): Promise<Map<string, string | null>> {
  const links = new Map<string, string | null>();
  let open: { href: string | null; text: string } | null = null;
  let inReview = false;
  const rewriter = new HTMLRewriter()
    .on('div#landing-review', {
      element(el) {
        inReview = true;
        el.onEndTag(() => {
          inReview = false;
        });
      },
    })
    .on('a.rr-title', {
      element(el) {
        if (!inReview) return;
        const cur = { href: el.getAttribute('href'), text: '' };
        open = cur;
        el.onEndTag(() => {
          links.set(cur.text, cur.href);
          open = null;
        });
      },
      text(t) {
        if (open) open.text += t.text;
      },
    });
  await rewriter.transform(new Response(html)).text();
  return links;
}

describe('Home opens a remote row on the server that holds the board', () => {
  const dirs: string[] = [];
  let mac: ServerHandle;
  let movedTitle = 'Riverbend plan';
  let movedDown = false;
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];

  const feedFor = (boardId: string) =>
    boardId === MOVED_BOARD
      ? {
          v: 1,
          boardId,
          boardName: 'Riverbend board',
          rows: [
            row('good', movedTitle, `/workspaces/${MOVED_BOARD}/docs/d-plan?thread=th-1`),
            row('other-board', 'Points at another board', `/workspaces/${STAYED_BOARD}/docs/d-x`),
            row('other-host', 'Names a host', `https://bob.example.test/workspaces/${MOVED_BOARD}`),
            row(
              'protocol-rel',
              'Protocol relative',
              `//bob.example.test/workspaces/${MOVED_BOARD}`,
            ),
          ],
        }
      : {
          v: 1,
          boardId,
          boardName: 'Saltmarsh board',
          rows: [row('stayed', 'Saltmarsh notes', `/workspaces/${STAYED_BOARD}?task=t-1`)],
        };

  const remote: FetchLike = async (input) => {
    const url = new URL(input);
    const boardId = decodeURIComponent(url.pathname.split('/')[2] ?? '');
    if (url.pathname.endsWith('/events:stream')) {
      return new Response(
        new ReadableStream<Uint8Array>({
          start: (c) => {
            if (boardId === MOVED_BOARD) streams.push(c);
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    }
    if (movedDown && boardId === MOVED_BOARD) throw new Error('unreachable');
    return Response.json(feedFor(boardId));
  };

  const page = async () => {
    const res = await fetch(`http://127.0.0.1:${mac.port}/`, {
      headers: { host: `localhost:${mac.port}` },
    });
    return res.text();
  };
  /** Home once both remote boards show, with the moved board's current title. */
  const ready = () =>
    waitFor(
      async () => {
        const html = await page();
        const l = await remoteLinks(html);
        return l.has(movedTitle) && l.has('Saltmarsh notes') ? { html, links: l } : undefined;
      },
      { describe: 'both remote boards on Home' },
    );
  const frame = () => {
    for (const s of streams) {
      s.enqueue(new TextEncoder().encode('event: landing.changed\ndata: {"parts":["boards"]}\n\n'));
    }
  };

  beforeAll(() => {
    const config = parseHomeRemotesConfig(
      JSON.stringify({
        address: ONE,
        self: MAC,
        boardOrigins: { [MAC]: ['w-harbor'], [MOVED]: [MOVED_BOARD], [STAYED]: [STAYED_BOARD] },
        serviceTokens: {
          [MOVED]: { clientId: 'test-moved.access', clientSecret: 'test-moved-secret' },
          [STAYED]: { clientId: 'test-stayed.access', clientSecret: 'test-stayed-secret' },
        },
        addresses: { [MOVED]: MOVED_HOST },
      }),
    );
    if ('error' in config) throw new Error(config.error);
    const dir = mkdtempSync(join(tmpdir(), 'home-remote-links-'));
    dirs.push(dir);
    mac = createServer({
      port: 0,
      dataDir: dir,
      homeRemotes: { config, fetch: remote, retryMs: 50 },
    });
  });

  afterAll(async () => {
    await mac.stop();
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  it('links a board with a project address on that address, and others relatively', async () => {
    const { links } = await ready();
    expect(links.get('Riverbend plan')).toBe(
      `${MOVED_HOST}/workspaces/${MOVED_BOARD}/docs/d-plan?thread=th-1`,
    );
    expect(links.get('Saltmarsh notes')).toBe(`/workspaces/${STAYED_BOARD}?task=t-1`);
  });

  it('still removes a feed link that names another board or a host', async () => {
    const { html, links } = await ready();
    for (const title of ['Points at another board', 'Names a host', 'Protocol relative']) {
      expect(html).toContain(title);
      expect(links.has(title)).toBe(false);
    }
    expect(html).not.toContain('bob.example.test');
    expect(html).toContain('3 links removed.');
  });

  it('keeps the absolute link through a live redraw', async () => {
    const frames = landingFrames(
      await fetch(`http://127.0.0.1:${mac.port}/landing/events:stream`, {
        headers: { host: `localhost:${mac.port}` },
      }),
    );
    try {
      await ready();
      const before = frames.count();
      movedTitle = 'Riverbend plan, revised';
      frame();
      await waitFor(() => frames.count() > before, { describe: 'an open Home told to redraw' });
      const links = await remoteLinks(await page());
      expect(links.get('Riverbend plan, revised')).toBe(
        `${MOVED_HOST}/workspaces/${MOVED_BOARD}/docs/d-plan?thread=th-1`,
      );
    } finally {
      frames.stop();
    }
  });

  it('keeps the absolute link on the last rows read when the server stops answering', async () => {
    await ready();
    movedDown = true;
    try {
      frame();
      const html = await waitFor(
        async () => {
          const h = await page();
          return h.includes('Not reached; these are the last items read.') ? h : undefined;
        },
        { describe: 'the moved board marked not reached' },
      );
      const links = await remoteLinks(html);
      expect(links.get(movedTitle)).toBe(
        `${MOVED_HOST}/workspaces/${MOVED_BOARD}/docs/d-plan?thread=th-1`,
      );
    } finally {
      movedDown = false;
    }
  });
});
