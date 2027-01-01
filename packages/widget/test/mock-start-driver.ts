#!/usr/bin/env bun
/**
 * A large mock on a slow link, in headless Chromium against a real board
 * server: what the reader can do while its picture is still on the way.
 *
 * A relay stands between the browser and the server and stops the frame's
 * answer at the picture's first bytes until the driver lets it go, so "slow"
 * is an order of events and not a length of time. While it is held the reader
 * types and posts a comment. Then the picture is let through, and the driver
 * reads the page, the load report the page filed, and the mock's next round.
 *
 * The mock has a script of its own, of a kind that cannot tell a stand-in
 * from its picture. Another mock of the same size waits for the page to be
 * parsed before it draws, and the driver reads what its page calls content.
 *
 * Spawned by `mock-start.test.ts`, which reads the JSON it prints.
 */
// audit: no-text
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { type Socket, connect, createServer as listen } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { Cdp, launchChrome, pageSocketUrl, stopBrowser } from '../../../scripts/headless-chrome.ts';
import {
  STARTUP_TIMEOUT_MS,
  chromeLaunchArgs,
  resolveChromeBin,
} from '../../../scripts/ui-shot-lib.ts';
import { type ServerHandle, createServer } from '../../server/src/server.ts';
import {
  Q,
  frameSessions,
  frameSurface,
  navigate,
  poll,
  ready,
  step,
  tapUntil,
  typeComment,
} from './draft-reload-page.ts';
import { buildWidget } from './frame-driver-kit.ts';

export const COMMENT = 'Saltmarsh ferry should be first';
/** The picture's own size. */
export const WIDTH = 400;
export const HEIGHT = 300;

export interface Picture {
  /** Whether its address is the one in the mock's file. */
  whole: boolean;
  width: number;
  height: number;
}

export interface Seen {
  picture: Picture | null;
  /** Where the line under the picture stands on the page. */
  below: number | null;
}

export interface Reading {
  held: {
    /** The comment controls came up while the picture was held. */
    controls: boolean;
    /** The comment posted then, on the heading it was typed on. */
    posted: { text: string; on: string | null } | null;
    /** The frame's `document.readyState` after that. */
    state: string | null;
    seen: Seen | null;
  };
  after: Seen;
  /** Names the page was left with that the mock did not write. */
  leftover: string[];
  nextRound: Seen;
  report: Record<string, unknown>;
  /** The mock that draws itself once it is parsed. */
  drawn: { report: Record<string, unknown>; heading: string | null };
}

/** Well over what the server starts moving pictures at. */
const LARGE = 200 * 1024;

/** A picture that does not compress, as a screenshot hardly does. */
function png(seed: number): string {
  const rows = Buffer.alloc(HEIGHT * (WIDTH * 3 + 1));
  let x = seed;
  for (let i = 0; i < rows.length; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    rows[i] = i % (WIDTH * 3 + 1) === 0 ? 0 : x & 0xff;
  }
  const chunk = (name: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(name, 'latin1'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(Bun.hash.crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(WIDTH, 0);
  head.writeUInt32BE(HEIGHT, 4);
  head.set([8, 2, 0, 0, 0], 8);
  const bytes = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', head),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  if (bytes.length < LARGE) throw new Error(`the picture is only ${bytes.length} bytes`);
  return `data:image/png;base64,${bytes.toString('base64')}`;
}

/** `id="title"` is what `frameSurface` looks for to find the mock's frame. It
 *  stands below the comment mode's banner. */
const mockPage = (round: number, picture: string) => `<!doctype html><html><head>
<meta charset="utf-8"><title>Riverbend ferries</title>
<style>body{margin:0;padding-top:120px;font:16px system-ui} .tall{height:3000px} img{display:block}</style></head>
<body><h1 id="title">Riverbend ferries</h1><p id="round">Round ${round}</p><div class="tall"></div>
<img id="picture" alt="The pier" src="${picture}"><p id="below">The pier at noon.</p>
<p id="tide"></p>
<script>document.getElementById('tide').innerHTML = '<b>High at noon</b>';</script></body></html>`;

const drawnPage = (picture: string) => `<!doctype html><html><head><title>Saltmarsh</title></head>
<body><div id="rows"></div><img alt="The marsh" src="${picture}"><script>
addEventListener('DOMContentLoaded', () => {
  document.getElementById('rows').innerHTML = '<h1 id="title">Saltmarsh tides</h1>';
});
</script></body></html>`;

const seenOf = (picture: string) => `(() => {
  const one = (id) => {
    const e = document.getElementById(id);
    return e && { whole: e.getAttribute('src') === ${JSON.stringify(picture)}, width: e.naturalWidth, height: e.naturalHeight };
  };
  const b = document.getElementById('below');
  return { picture: one('picture'), below: b ? Math.round(b.getBoundingClientRect().top + scrollY) : null };
})()`;

/** Relays to `port`, and holds the first answer that holds `marker` there
 *  until `release`. */
async function holdAt(marker: string, port: number) {
  let release: () => void = () => {};
  const released = new Promise<void>((r) => {
    release = r;
  });
  let held = false;
  const sockets = new Set<Socket>();
  const relay = listen((client) => {
    const server = connect(port, '127.0.0.1');
    sockets.add(client).add(server);
    for (const s of [client, server]) s.on('error', () => {});
    client.on('data', (b) => {
      // Asked for plain, so the marker can be seen going by.
      const text = b.toString('latin1');
      server.write(
        text.startsWith('GET ')
          ? Buffer.from(text.replace(/^accept-encoding:/im, 'x-was-encoding:'), 'latin1')
          : b,
      );
    });
    let last = '';
    server.on('data', (b) => {
      const from = last.length;
      const text = last + b.toString('latin1');
      const at = held ? -1 : text.indexOf(marker);
      last = text.slice(-(marker.length - 1));
      if (at < 0) {
        client.write(b);
        return;
      }
      held = true;
      const cut = Math.max(0, at - from);
      client.write(b.subarray(0, cut));
      server.pause();
      void released.then(() => {
        client.write(b.subarray(cut));
        server.resume();
      });
    });
    client.on('close', () => server.destroy());
    server.on('close', () => client.end());
  });
  await new Promise<void>((r) => relay.listen(0, '127.0.0.1', r));
  return {
    port: (relay.address() as { port: number }).port,
    isHeld: () => held,
    release,
    stop: () => {
      for (const s of sockets) s.destroy();
      relay.close();
    },
  };
}

let browser: { proc: ChildProcess; profile: string } | undefined;

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'mock-start-'));
  let handle: ServerHandle | undefined;
  let relay: Awaited<ReturnType<typeof holdAt>> | undefined;
  try {
    const dist = join(dir, 'widget');
    await buildWidget(dist);
    handle = createServer({
      port: 0,
      dataDir: join(dir, 'data'),
      widgetDistDir: dist,
      requireSignInToWrite: false,
    });
    const h = handle;
    const api = `http://127.0.0.1:${h.port}`;
    const post = async (path: string, payload: unknown) => {
      const res = await fetch(`${api}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
      return (await res.json()) as Record<string, unknown>;
    };
    const agent = { id: 'agent-riverbend', name: 'Riverbend ferries', kind: 'agent' };
    const ws = (
      (await post('/workspaces', { name: 'Riverbend', author: agent })) as {
        workspace: { id: string };
      }
    ).workspace.id;
    const first = png(7);
    const second = png(11);
    const file = join(dir, 'ferries.html');
    writeFileSync(file, mockPage(1, first));
    const id = String(
      (await post(`/workspaces/${ws}/docs`, { docId: 'ferries', type: 'mockup', sourceUrl: file }))
        .docId,
    );
    await post(`/workspaces/${ws}/docs:attach`, { docId: id });
    // Past the picture's header, which every picture of this size shares.
    relay = await holdAt(first.slice(200, 260), h.port);

    const b = await launchChrome(
      resolveChromeBin(undefined),
      (profile) => chromeLaunchArgs({ width: 1180, height: 820 }, profile),
      STARTUP_TIMEOUT_MS,
      `mock-start-${process.pid}`,
      (started) => {
        browser = started;
      },
    );
    const cdp = await Cdp.connect(await pageSocketUrl(b.port, STARTUP_TIMEOUT_MS));
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    const sessions = await frameSessions(cdp);
    const frame = frameSurface(cdp, sessions);

    step('open the mock');
    const loaded = navigate(cdp, `http://127.0.0.1:${relay.port}/workspaces/${ws}/mockups/${id}`);
    await poll('the picture is held', () => relay?.isHeld() || null);
    const controls = await ready(frame).then(
      () => true,
      () => false,
    );
    let posted: Reading['held']['posted'] = null;
    if (controls) {
      step('comment while the picture is held');
      await typeComment(cdp, frame, COMMENT);
      await tapUntil(cdp, frame, Q('.composer .submit'), `!${Q('.composer')}`, 'Post');
      const thread = await poll(
        'the comment reached the board',
        () => h.docStore.listThreads(id).find((t) => t.comments[0]?.text === COMMENT) ?? null,
      ).catch(() => null);
      const anchor = thread?.anchor as { text?: string; snippet?: string } | undefined;
      posted = thread ? { text: COMMENT, on: JSON.stringify(anchor ?? null) } : null;
    }
    const held: Reading['held'] = {
      controls,
      posted,
      state: (await frame.eval('document.readyState')) as string | null,
      seen: (await frame.eval(seenOf(first))) as Seen | null,
    };

    step('let the picture through');
    relay.release();
    await loaded;
    const settle = (picture: string, round: number) =>
      poll('the pictures are in', async () => {
        const s = (await frame.eval(
          `document.getElementById('round')?.textContent === 'Round ${round}' && document.readyState === 'complete' ? ${seenOf(picture)} : null`,
        )) as Seen | null;
        return s?.picture?.width === WIDTH ? s : null;
      });
    const after = await settle(first, 1);
    const leftover = (await frame.eval(
      'Object.keys(window).filter((k) => /^cw.*picture/i.test(k))',
    )) as string[];

    step('save the next round');
    writeFileSync(file, mockPage(2, second));
    const nextRound = await settle(second, 2);

    const reportOf = (n: number) =>
      poll(`load report ${n} was filed`, async () => {
        const res = await fetch(`${api}/workspaces/${ws}/load-reports`);
        const { reports } = (await res.json()) as { reports: Array<Record<string, unknown>> };
        const ours = reports.filter((r) => r.page === 'mock');
        return ours.length === n ? ours : null;
      });
    const [report = {}] = await reportOf(1);

    step('open the mock that draws itself');
    const marsh = join(dir, 'marsh.html');
    writeFileSync(marsh, drawnPage(first));
    const drawnId = String(
      (await post(`/workspaces/${ws}/docs`, { docId: 'marsh', type: 'mockup', sourceUrl: marsh }))
        .docId,
    );
    await post(`/workspaces/${ws}/docs:attach`, { docId: drawnId });
    await navigate(cdp, `${api}/workspaces/${ws}/mockups/${drawnId}`);
    await ready(frame);
    const heading = (await frame.eval(`document.getElementById('title')?.textContent`)) as
      | string
      | null;
    const both = await reportOf(2);
    const drawn = {
      heading,
      report: both.find((r) => JSON.stringify(r) !== JSON.stringify(report)) ?? {},
    };
    cdp.close();
    process.stdout.write(
      `\n${JSON.stringify({ held, after, leftover, nextRound, report, drawn } satisfies Reading)}\n`,
    );
  } finally {
    if (browser) await stopBrowser(browser.proc, browser.profile);
    relay?.stop();
    await handle?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

setTimeout(() => {
  step('gave up after 150s');
  const b = browser;
  void (b ? stopBrowser(b.proc, b.profile) : Promise.resolve()).finally(() => process.exit(3));
}, 150_000).unref();
if (import.meta.main) {
  await main();
  process.exit(0);
}
