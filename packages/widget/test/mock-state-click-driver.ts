#!/usr/bin/env bun
/**
 * A tap on a thread in the comment view of a mock that keeps its state in its
 * query, in headless Chromium against a real board server, at 1180x820 and
 * 430x932.
 *
 * The mock is a map: its view rides in `?view=` and moves with every pan, as a
 * MapLibre page writes it (not `?v=`, which the board reads as a round), and a layer toggle is state the address does not
 * hold. The owner tapped a thread in the view and the frame reloaded at the
 * address the thread was made at, losing both.
 *
 * Three threads: one made at the address the frame opened on, one made at
 * another view on an element this view also draws, and one made at another
 * view on an element this view does not draw. The reader turns the layer on,
 * opens Comments, taps the first; pans; taps the second, then the third. After
 * each tap the driver reads whether the frame's document is the one it marked
 * before the first tap, the frame's address, the layer, which thread is open
 * and whether its pin is ringed, and the note the open thread shows.
 *
 * Spawned by `mock-state-click-browser.test.ts`, which reads the JSON it
 * prints. With `CW_SHOT_DIR` set it also writes a screenshot per tap per width.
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
  type Surface,
  frameSessions,
  frameSurface,
  navigate,
  pageSurface,
  poll,
  step,
  tap,
} from './draft-reload-page.ts';
import { buildWidget } from './frame-driver-kit.ts';

/** What the frame holds after one tap on a thread's card. */
export interface AfterTap {
  /** The frame's document is the one marked before the first tap. */
  sameDocument: boolean;
  /** The frame's `location.search`. */
  search: string;
  /** The layer the reader turned on is still on. */
  layerOn: boolean;
  /** The thread open in the view. */
  active: string | null;
  /** The open thread's pin is ringed. */
  ringed: boolean;
  /** The note saying where the thread was made, or null. */
  madeAt: string | null;
}

export interface WidthReading {
  /** The three threads' ids. */
  ids: { same: string; moved: string; gone: string };
  /** The frame's search before any tap, and after the pan. */
  opened: string;
  panned: string;
  same: AfterTap;
  moved: AfterTap;
  gone: AfterTap;
}

export interface Reading {
  runs: Record<string, WidthReading>;
}

/** The view the frame opens on, and the one the other two threads were made at. */
const OPEN_VIEW = '-122.4287%2C37.7548%2C12.00';
const OTHER_VIEW = '-122.4100%2C37.7600%2C13.00';
/** Where the pan moves the view to. */
const PANNED_VIEW = '-122.4000,37.7548,12.00';

const mockPage = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Saltmarsh transit map</title>
<style>
 body{margin:0;font:16px/1.5 system-ui,sans-serif;color:#1d1d1b}
 header{display:flex;gap:12px;align-items:center;padding:8px 16px;border-bottom:1px solid #e5e7eb}
 #map{position:relative;height:1400px;background:#e8f1f5}
 .stop{position:absolute;padding:6px 10px;background:#fff;border:1px solid #0b4f6c;border-radius:6px}
 #ferry{display:none;position:absolute;left:20px;right:20px;top:300px;height:6px;background:#0b4f6c}
 body.ferry #ferry{display:block}
</style></head>
<body>
<header><h1 id="title" style="font-size:18px;margin:0">Saltmarsh transit</h1>
<label><input type="checkbox" id="layer"> Ferry routes</label>
<button id="pan">Pan east</button></header>
<div id="map">
 <div class="stop" id="stop-riverbend" style="left:40px;top:120px">Riverbend stop</div>
 <div class="stop" id="stop-harborlight" style="left:200px;top:900px">Harborlight stop</div>
 <div id="ferry"></div>
</div>
<script>
 document.getElementById('layer').addEventListener('change', (e) => {
   document.body.classList.toggle('ferry', e.target.checked);
 });
 // A stop this map draws only in the view the third thread was made in.
 if (new URLSearchParams(location.search).get('view') === decodeURIComponent('${OTHER_VIEW}')) {
   document.getElementById('map').insertAdjacentHTML('beforeend', '<div class="stop" id="stop-saltmarsh" style="left:60px;top:600px">Saltmarsh stop</div>');
 }
 // As a map library writes its view: into the address, in place.
 document.getElementById('pan').addEventListener('click', () => {
   const u = new URL(location.href);
   u.searchParams.set('view', '${PANNED_VIEW}');
   history.replaceState(history.state, '', u.pathname + u.search + u.hash);
 });
</script>
</body></html>`;

/** An element anchor by id, at one address of the mock, as the widget makes. */
const anchorAt = (url: string, id: string, text: string) => ({
  kind: 'element',
  fingerprint: {
    id,
    tag: 'DIV',
    stableAttrs: {},
    classes: ['stop'],
    text,
    path: '',
    dataAttrs: {},
  },
  snippet: { text },
  context: { url },
});

const AFTER = (id: string) => `(() => {
  const s = ${SHADOW};
  const pin = document.querySelector('.cfw-pin[data-thread-id="${id}"]');
  return {
    sameDocument: window.__cwBefore === 1,
    search: location.search,
    layerOn: document.body.classList.contains('ferry') && document.getElementById('layer').checked,
    active: s?.querySelector('.thread.active')?.dataset.threadId ?? null,
    ringed: !!pin && pin.hasAttribute('data-hl'),
    madeAt: s?.querySelector('.thread.active .cw-made-at')?.textContent ?? null,
  };
})()`;

let browser: { proc: ChildProcess; profile: string } | undefined;
let cdpFor: Cdp | undefined;

async function shoot(name: string): Promise<void> {
  const dir = process.env.CW_SHOT_DIR;
  if (!dir || !cdpFor) return;
  const shot = (await cdpFor.send('Page.captureScreenshot', { format: 'png' })) as { data: string };
  writeFileSync(join(dir, `mock-state-click-${name}.png`), Buffer.from(shot.data, 'base64'));
}

/** Tap a thread's card in the view and read the frame once it is open. */
async function tapCard(cdp: Cdp, frame: Surface, id: string): Promise<AfterTap> {
  // On a phone an opened thread fills the sheet alone; back to the list first.
  const back = `${SHADOW}?.querySelector('[data-back]')`;
  if (await frame.eval(`!!${back} && ${back}.offsetParent !== null`)) {
    await tap(cdp, frame, back, 'All comments');
  }
  const card = `${SHADOW}?.querySelector('.thread[data-thread-id="${id}"] .snippet')`;
  await frame.eval(`${card}?.scrollIntoView({ block: 'center' })`);
  await tap(cdp, frame, card, `the card of ${id}`);
  // A load would take the frame away and bring a new one; read until the
  // thread is open in whichever document answers, or give up and read anyway.
  await poll('the thread open', () =>
    frame.eval(
      `${SHADOW}?.querySelector('.thread.active')?.dataset.threadId === '${id}' ? true : null`,
    ),
  ).catch(() => null);
  await frame.eval(
    'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))',
  );
  return (await frame.eval(AFTER(id))) as AfterTap;
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'mock-state-click-'));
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
    const agent = { id: 'agent-saltmarsh', name: 'Saltmarsh agent', kind: 'agent' };
    const alice = { id: 'u-alice', name: 'Alice', kind: 'known', color: '#1a7f37' };
    const ws = (
      (await post('/workspaces', { name: 'Saltmarsh', author: agent })) as {
        workspace: { id: string };
      }
    ).workspace.id;

    const b = await launchChrome(
      resolveChromeBin(undefined),
      (profile) => chromeLaunchArgs({ width: 1180, height: 820 }, profile),
      STARTUP_TIMEOUT_MS,
      `mock-state-click-${process.pid}`,
      (started) => {
        browser = started;
      },
    );
    const cdp = await Cdp.connect(await pageSocketUrl(b.port, STARTUP_TIMEOUT_MS));
    cdpFor = cdp;
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    const sessions = await frameSessions(cdp);
    const frame = frameSurface(cdp, sessions);
    const top = pageSurface(cdp);
    const runs: Reading['runs'] = {};
    for (const [width, height, mobile] of [
      [1180, 820, false],
      [430, 932, true],
    ] as const) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 1,
        mobile,
      });
      const file = join(dir, `map-${width}.html`);
      writeFileSync(file, mockPage);
      const docId = String(
        (
          await post(`/workspaces/${ws}/docs`, {
            docId: `map-${width}`,
            type: 'mockup',
            sourceUrl: file,
          })
        ).docId,
      );
      await post(`/workspaces/${ws}/docs:attach`, { docId });
      const mockPath = `/workspaces/${ws}/mockups/${docId}`;

      step(`open the mock at ${width} wide`);
      await navigate(cdp, `${base}${mockPath}?inj=1&view=${OPEN_VIEW}`);
      // The address the widget inside the frame reads, which a thread made
      // there carries: the server's frame flag is part of it.
      const here = String(
        await poll('the frame loaded', () => frame.eval('location.pathname + location.search')),
      );
      const other = here.replace(OPEN_VIEW, OTHER_VIEW);
      const thread = async (url: string, id: string, text: string, said: string) =>
        (
          (await post(`/workspaces/${ws}/docs/${docId}/threads`, {
            author: alice,
            text: said,
            anchor: anchorAt(url, id, text),
          })) as { thread: { id: string } }
        ).thread.id;
      const ids = {
        same: await thread(here, 'stop-riverbend', 'Riverbend stop', 'Label the stop.'),
        moved: await thread(other, 'stop-harborlight', 'Harborlight stop', 'Too close to shore.'),
        gone: await thread(other, 'stop-saltmarsh', 'Saltmarsh stop', 'Where did this go?'),
      };
      await poll('two pins drawn', () =>
        frame
          .eval(`document.querySelectorAll('.cfw-pin').length`)
          .then((n) => (Number(n) >= 2 ? true : null)),
      );
      await frame.eval('(window.__cwBefore = 1)');
      await tap(cdp, frame, `document.getElementById('layer')`, 'the layer toggle');
      await poll('the layer on', () =>
        frame.eval(`document.body.classList.contains('ferry') ? true : null`),
      );
      await tap(cdp, top, `document.querySelector('[data-cw-comments]')`, 'Comments');
      await poll('the view opened', () => frame.eval(`${Q('.panel.open')} ? true : null`));
      const opened = String(await frame.eval('location.search'));

      step('tap the thread made at this address');
      const same = await tapCard(cdp, frame, ids.same);
      await shoot(`${width}-same`);

      step('pan, then tap the thread made at another view');
      // Off the panel's sheet on a phone: the button is in the frame's header.
      await frame.eval(`document.getElementById('pan').click()`);
      const panned = String(await frame.eval('location.search'));
      const moved = await tapCard(cdp, frame, ids.moved);
      await shoot(`${width}-moved`);

      step('tap the thread whose element this view does not draw');
      const gone = await tapCard(cdp, frame, ids.gone);
      await shoot(`${width}-gone`);
      runs[String(width)] = { ids, opened, panned, same, moved, gone };
    }
    cdp.close();
    process.stdout.write(`\n${JSON.stringify({ runs } satisfies Reading)}\n`);
  } finally {
    if (browser) await stopBrowser(browser.proc, browser.profile);
    await handle?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

setTimeout(() => {
  step('gave up after 200s');
  const b = browser;
  void (b ? stopBrowser(b.proc, b.profile) : Promise.resolve()).finally(() => process.exit(3));
}, 200_000).unref();
await main();
process.exit(0);
