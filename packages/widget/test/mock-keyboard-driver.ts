#!/usr/bin/env bun
/**
 * A reader on a phone commenting on a full-screen mock while the screen above
 * the keyboard is all they can see, in headless Chromium against a real board
 * server.
 *
 * The mock is the kind that cannot scroll: its body is the frame's height, a
 * map canvas beside an aside. The reader taps the comment button, taps the
 * map and starts typing. Then the HOST page's visual viewport shrinks, as a
 * keyboard shrinks it: the frame's own viewport does not change, because a
 * keyboard (or a pinch) only ever resizes the top-level one.
 *
 * Headless Chromium has no soft keyboard, and `Emulation.setVisibleSize`
 * left every viewport at its full size when measured, so the shrink is a
 * pinch: `Emulation.setPageScaleFactor` at 2 leaves the host's visual
 * viewport the top-left quarter of the page, at scale 1 nothing else moves.
 * Either way the question is the same one the keyboard asks: is the open
 * comment box inside the part of the page the reader can see?
 *
 * Spawned by `mock-keyboard.test.ts`, which reads the JSON it prints.
 */
// audit: no-text
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Cdp, launchChrome, pageSocketUrl, stopBrowser } from '../../../scripts/headless-chrome.ts';
import {
  STARTUP_TIMEOUT_MS,
  chromeLaunchArgs,
  resolveChromeBin,
} from '../../../scripts/ui-shot-lib.ts';
import { type ServerHandle, createServer } from '../../server/src/server.ts';
import {
  Q,
  SHADOW,
  frameSessions,
  frameSurface,
  navigate,
  poll,
  step,
  tapUntil,
} from './draft-reload-page.ts';
import { buildWidget } from './frame-driver-kit.ts';

/** [left, top, right, bottom] in the host page's layout coordinates. */
export type Box = [number, number, number, number];

export interface Look {
  /** The open comment box. */
  card: Box;
  /** The host page's visual viewport: the part of it on screen. */
  screen: Box;
  /** The visual viewport's scale: 2 once pinched. */
  scale: number;
}

export interface Reading {
  /** The comment box open, before the screen shrank. */
  full: Look;
  /** The same box after the host's visual viewport shrank. */
  shrunk: Look;
}

/** `id="title"` is what `frameSurface` looks for to find the mock's frame. */
const MOCK = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Harborlight ferry map</title>
<style>
 html,body{margin:0;height:100%;overflow:hidden;font:15px system-ui}
 body{display:flex}
 #map{flex:1;min-width:0;position:relative}
 #map canvas{position:absolute;inset:0;width:100%;height:100%;background:#cfe3ef}
 aside{width:120px;padding:12px;background:#fff}
</style></head>
<body><div id="map"><canvas></canvas></div><aside><h1 id="title">Riverbend</h1><p>Saltmarsh pier</p></aside>
</body></html>`;

const inside = (inner: Box, outer: Box): boolean =>
  inner[0] >= outer[0] - 1 &&
  inner[1] >= outer[1] - 1 &&
  inner[2] <= outer[2] + 1 &&
  inner[3] <= outer[3] + 1;

let browser: { proc: ChildProcess; profile: string } | undefined;

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'mock-keyboard-'));
  let handle: ServerHandle | undefined;
  try {
    const dist = join(dir, 'widget');
    await buildWidget(dist);
    handle = createServer({
      port: 0,
      dataDir: join(dir, 'data'),
      widgetDistDir: dist,
      requireSignInToWrite: false,
    });
    const base = `http://127.0.0.1:${handle.port}`;
    const post = async (path: string, payload: unknown) => {
      const res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
      return (await res.json()) as Record<string, unknown>;
    };
    const agent = { id: 'agent-harborlight', name: 'Harborlight maps', kind: 'agent' };
    const ws = (
      (await post('/workspaces', { name: 'Harborlight', author: agent })) as {
        workspace: { id: string };
      }
    ).workspace.id;
    const file = join(dir, 'ferry-map.html');
    writeFileSync(file, MOCK);
    const id = String(
      (
        await post(`/workspaces/${ws}/docs`, {
          docId: 'ferry-map',
          type: 'mockup',
          sourceUrl: file,
        })
      ).docId,
    );
    await post(`/workspaces/${ws}/docs:attach`, { docId: id });

    const b = await launchChrome(
      resolveChromeBin(undefined),
      (profile) => chromeLaunchArgs({ width: 430, height: 932 }, profile),
      STARTUP_TIMEOUT_MS,
      `mock-keyboard-${process.pid}`,
      (started) => {
        browser = started;
      },
    );
    const cdp = await Cdp.connect(await pageSocketUrl(b.port, STARTUP_TIMEOUT_MS));
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 430,
      height: 932,
      deviceScaleFactor: 1,
      mobile: true,
    });
    const sessions = await frameSessions(cdp);
    const frame = frameSurface(cdp, sessions);

    step('open the mock on a phone');
    await navigate(cdp, `${base}/workspaces/${ws}/mockups/${id}`);
    await poll('the widget', () => frame.eval(`!!${Q('.fab')} || null`));
    step('comment on the map');
    await tapUntil(cdp, frame, Q('.fab'), Q('.picker-banner'), 'the comment button');
    await tapUntil(
      cdp,
      frame,
      `document.querySelector('#map canvas')`,
      `${Q('.composer textarea')} && ${SHADOW}.activeElement === ${Q('.composer textarea')}`,
      'the map',
    );
    await cdp.send('Input.insertText', { text: 'Riverbend pier is missing' });

    const look = async (): Promise<Look> => {
      const o = await frame.offset();
      const r = (await frame.eval(
        `(() => { const b = ${Q('.composer')}.getBoundingClientRect(); return [b.left, b.top, b.right, b.bottom]; })()`,
      )) as Box;
      const v = (await cdp.evaluate(
        '[visualViewport.offsetLeft, visualViewport.offsetTop, visualViewport.width, visualViewport.height, visualViewport.scale]',
      )) as number[];
      const [l = 0, t = 0, w = 0, h = 0, scale = 1] = v;
      const round = (n: number) => Math.round(n);
      return {
        card: [r[0] + o.x, r[1] + o.y, r[2] + o.x, r[3] + o.y].map(round) as Box,
        screen: [l, t, l + w, t + h].map(round) as Box,
        scale,
      };
    };
    const full = await look();

    step('shrink the host page to the top-left quarter of the screen');
    await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 2 });
    await poll('the pinch', () => cdp.evaluate('visualViewport.scale === 2 || null'));
    // The box has until the poll gives up to move; the last look is reported
    // either way, and the test judges it.
    let shrunk = await look();
    try {
      await poll('the box inside the screen', async () => {
        shrunk = await look();
        return inside(shrunk.card, shrunk.screen) ? true : null;
      });
    } catch {}
    cdp.close();
    process.stdout.write(`\n${JSON.stringify({ full, shrunk } satisfies Reading)}\n`);
  } finally {
    if (browser) await stopBrowser(browser.proc, browser.profile);
    await handle?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

// A driver that never finishes holds a browser open; the test's own spawn
// timeout is longer than this.
setTimeout(() => {
  step('gave up after 100s');
  const b = browser;
  void (b ? stopBrowser(b.proc, b.profile) : Promise.resolve()).finally(() => process.exit(3));
}, 100_000).unref();
await main();
process.exit(0);
