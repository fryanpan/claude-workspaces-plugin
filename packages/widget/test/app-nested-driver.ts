#!/usr/bin/env bun
/**
 * An attached app whose page frames its own pages and two other apps' pages,
 * in headless Chromium against a real board server.
 *
 * The outer page's frames, each named in its address's query:
 *
 * - `static`, in the HTML; `story`, made by a script; `one` then `two`, one
 *   frame whose `src` a script changes; `moved`, reached by the app's own
 *   redirect; `hop`, which follows a link to `landed`; `again`, which reloads
 *   itself once (the opaque frame cannot: see `mock-nest.ts`).
 * - `deep`, inside `story`.
 * - Riverbend's page (another app on the board) and Saltmarsh's (an app on
 *   another board): as they are, and with the outer page's own token on them.
 *
 * Every page reports itself to its own dev server: once by an image, which
 * says its inline script ran, and once by a `fetch` the bridge has to carry,
 * which says what it looks like. Each foreign frame's `load` event, which a
 * refused frame fires too, is what says the browser has finished with it.
 *
 * The frame is the opaque one, or with `frame-host` as the first argument the
 * one on the frame-only hostname.
 *
 * Spawned by `app-nested-browser.test.ts`, which reads the JSON it prints.
 *
 * audit: no-text — nothing here reads a source file, a bundle or a
 * stylesheet; every value it returns came from the running page and server.
 */
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Cdp, launchChrome, pageSocketUrl, stopBrowser } from '../../../scripts/headless-chrome.ts';
import {
  STARTUP_TIMEOUT_MS,
  chromeLaunchArgs,
  resolveChromeBin,
} from '../../../scripts/ui-shot-lib.ts';
import { type ServerHandle, createServer } from '../../server/src/server.ts';
import { navigate, poll, step } from './draft-reload-page.ts';
import { buildWidget } from './frame-driver-kit.ts';

/** What a framed page said of itself, through a call its bridge carried. */
export interface Figure {
  origin: string;
  /** Its own address, as its script reads it. */
  href: string;
  /** Its own script ran, and its own stylesheet applies. */
  script: boolean;
  color: string;
  width: number;
  /** A comment widget, or a voice token, on the page. */
  widget: boolean;
  voice: boolean;
}

export interface NestedReading {
  figures: Record<string, Figure>;
  /** How many times the page that reloads itself loaded. */
  loads: number;
  /** What the outer page reads back off a frame it wrote `src` on. */
  srcReadBack: string;
  /** The foreign frames the browser has finished with. */
  foreignDone: string[];
  /** The pages of other apps that ran, by app; and once each is opened
   *  by itself, which is the control. */
  foreignRan: string[];
  foreignRanAlone: string[];
  /** Every address every dev server was asked for. */
  upstream: string[];
}

const BOARD_HOST = 'harborlight.board.localhost';
const FRAME_HOST = 'harborlight.frames.localhost';
const APP = 'harborlight-streets';
const FOREIGN = ['riverbend', 'saltmarsh'];

const html = (body: string) =>
  new Response(`<!doctype html><html><head><meta charset="utf-8">${body}`, {
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  });

/** The outer page. `p` is its own prefix, `others` the foreign apps'. */
const outer = (p: string, others: string[]) => `<title>Harborlight</title></head>
<body><h1 id="title">Harborlight streets</h1>
<iframe src="${p}fig/?static"></iframe>
<script>
const add = (src) => {
  const f = document.createElement('iframe');
  f.src = src;
  document.body.append(f);
  return f;
};
const story = add('${p}fig/?story');
fetch('${p}said?src=' + encodeURIComponent(story.src));
const turn = add('${p}fig/?one');
turn.addEventListener('load', () => { turn.src = '${p}fig/?two'; }, { once: true });
add('${p}old');
add('${p}fig/?hop');
add('${p}fig/?again');
const token = document.querySelector('[data-cw-nest]').dataset.cwNest;
for (const o of ${JSON.stringify(others)}) {
  for (const q of ['?plain&cw-frame=1', '?borrowed&cw-frame=1&cw-nest=' + token]) {
    const f = document.createElement('iframe');
    f.addEventListener('load', () => fetch('${p}said?done=' + encodeURIComponent(o + q.split('&')[0])));
    f.src = o + q;
    document.body.append(f);
  }
}
</script></body></html>`;

/** A page framed in it. */
const figure = (p: string, search: string) => `<title>Figure</title>
<link rel="stylesheet" href="${p}fig.css"><script src="${p}fig.js"></script>
<script src="/widget.iife.js"></script></head>
<body><h2 id="name">Saltmarsh figure</h2>
<script>
new Image().src = '${p}ran' + location.search;
addEventListener('load', async () => {
  const said = {
    origin: location.origin,
    href: location.href,
    script: window.__fig === 1,
    color: getComputedStyle(document.getElementById('name')).color,
    width: innerWidth,
    widget: !!window.FeedbackWidget || !!customElements.get('claude-feedback-widget'),
    voice: !!document.querySelector('[data-cw-app-voice]'),
  };
  const r = await fetch('${p}said?of=' + encodeURIComponent(location.search) + '&is=' + encodeURIComponent(JSON.stringify(said)));
  if ((await r.text()) === 'again') location.reload();
  document.querySelector('a')?.click();
});
</script>${search === '?hop' ? `<a href="${p}fig/?landed">next</a>` : ''}${search === '?story' ? `<iframe src="${p}fig/?deep"></iframe>` : ''}</body></html>`;

let browser: { proc: ChildProcess; profile: string } | undefined;

async function main(): Promise<void> {
  const onFrameHost = process.argv[2] === 'frame-host';
  const dir = mkdtempSync(join(tmpdir(), 'app-nested-'));
  let handle: ServerHandle | undefined;
  const devs: ReturnType<typeof Bun.serve>[] = [];
  try {
    const dist = join(dir, 'widget');
    await buildWidget(dist);
    const probe = createServer({ port: 0, dataDir: join(dir, 'probe') });
    const port = probe.port;
    await probe.stop();
    handle = createServer({
      port,
      dataDir: join(dir, 'data'),
      widgetDistDir: dist,
      requireSignInToWrite: false,
      ...(onFrameHost
        ? {
            accessOnlyBrowserHosts: false,
            trustedHosts: [BOARD_HOST],
            frameOrigin: `http://${FRAME_HOST}:${port}`,
            frameBoardHosts: [BOARD_HOST],
          }
        : {}),
    });
    const api = `http://127.0.0.1:${port}`;
    const base = `http://${onFrameHost ? BOARD_HOST : '127.0.0.1'}:${port}`;
    const post = async (path: string, body: unknown) => {
      const res = await fetch(`${api}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
      return (await res.json()) as Record<string, unknown>;
    };
    const board = async (name: string) =>
      (
        (await post('/workspaces', {
          name,
          author: { id: 'agent-cartographer', name: 'Cartographer', kind: 'agent' },
        })) as { workspace: { id: string } }
      ).workspace.id;
    const attach = async (ws: string, docId: string, dev: ReturnType<typeof Bun.serve>) =>
      String(
        (await post(`/workspaces/${ws}/apps`, { docId, origin: `http://127.0.0.1:${dev.port}` }))
          .prefix,
      );
    const upstream: string[] = [];
    const serve = (fetch: (u: URL) => Response) => {
      const dev = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        fetch(req) {
          const u = new URL(req.url);
          upstream.push(u.pathname + u.search);
          return fetch(u);
        },
      });
      devs.push(dev);
      return dev;
    };

    const ran = new Set<string>();
    const foreign = (name: string) =>
      serve((u) => {
        if (u.pathname === '/ran') {
          ran.add(name);
          return new Response('');
        }
        return html(
          `<title>${name}</title></head><body><script>new Image().src = 'ran';</script></body></html>`,
        );
      });

    const figures: Record<string, Figure> = {};
    const foreignDone = new Set<string>();
    let loads = 0;
    let srcReadBack = '';
    let prefix = '';
    const others: string[] = [];
    const streets = serve((u) => {
      const q = u.searchParams;
      switch (u.pathname) {
        case '/':
          return html(outer(prefix, others));
        case '/fig/':
          return html(figure(prefix, u.search));
        case '/old':
          // With a page in it, as most frameworks' redirects have.
          return new Response('<p>Moved</p>', {
            status: 302,
            headers: { location: '/fig/?moved', 'content-type': 'text/html' },
          });
        case '/fig.css':
          return new Response('h2{color:rgb(4, 5, 6)}', {
            headers: { 'content-type': 'text/css' },
          });
        case '/fig.js':
          return new Response('window.__fig = 1;', {
            headers: { 'content-type': 'text/javascript' },
          });
        case '/said': {
          if (q.has('src')) srcReadBack = q.get('src') ?? '';
          if (q.has('done')) foreignDone.add(q.get('done') ?? '');
          const of = q.get('of')?.slice(1);
          if (of) figures[of] = JSON.parse(q.get('is') ?? '{}') as Figure;
          if (of === 'again') loads++;
          return new Response(of === 'again' && loads === 1 ? 'again' : 'ok');
        }
      }
      return new Response('');
    });

    const harbor = await board('Harborlight');
    prefix = await attach(harbor, APP, streets);
    others.push(await attach(harbor, 'riverbend', foreign('riverbend')));
    others.push(await attach(await board('Saltmarsh'), 'saltmarsh', foreign('saltmarsh')));

    const b = await launchChrome(
      resolveChromeBin(undefined),
      (profile) => chromeLaunchArgs({ width: 1180, height: 820 }, profile),
      STARTUP_TIMEOUT_MS,
      `app-nested-${process.pid}`,
      (started) => {
        browser = started;
      },
    );
    const cdp = await Cdp.connect(await pageSocketUrl(b.port, STARTUP_TIMEOUT_MS));
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');

    step('open the app');
    await navigate(cdp, `${base}${prefix}`);
    const want = ['static', 'story', 'deep', 'two', 'moved', 'landed', 'again'];
    await poll('every figure reported, and every foreign frame finished', () =>
      want.every((w) => figures[w]) &&
      loads >= (onFrameHost ? 2 : 1) &&
      foreignDone.size === 2 * FOREIGN.length
        ? true
        : null,
    ).catch(() => null);
    const foreignRan = [...ran];

    for (const [i, name] of FOREIGN.entries()) {
      step(`open ${name} by itself`);
      await navigate(cdp, `${base}${others[i]}`);
      await poll(`${name} ran`, () => (ran.has(name) ? true : null)).catch(() => null);
    }

    const reading: NestedReading = {
      figures,
      loads,
      srcReadBack,
      foreignDone: [...foreignDone],
      foreignRan,
      foreignRanAlone: [...ran],
      upstream,
    };
    cdp.close();
    process.stdout.write(`\n${JSON.stringify(reading)}\n`);
  } finally {
    if (browser) await stopBrowser(browser.proc, browser.profile);
    for (const dev of devs) dev.stop(true);
    await handle?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

await main();
process.exit(0);
