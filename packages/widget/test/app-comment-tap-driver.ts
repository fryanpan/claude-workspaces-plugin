#!/usr/bin/env bun
/**
 * A tap on a comment on an attached app's page, in headless Chromium against
 * a real board server with the real board client, at 1180x820 and 430x932.
 *
 * The app is a map behind a door (`attach_app`): its view rides in `?view=`
 * and moves with every pan, written in place as a map library writes it, and
 * a layer toggle is state the address does not hold. The owner opened the
 * page from a link to one thread (`?thread=` on the host page), tapped a
 * comment, and the whole frame reloaded, losing the map's position.
 *
 * Three threads: one a reader made at the address the frame opened on, and two
 * an agent made by naming the page (`threads/by_find`), one without the
 * trailing slash the frame's address has and one at `index.html`. The app
 * answers all three addresses with the same page, so all three are this page.
 * The reader opens the page at the first thread's link, turns the layer on,
 * pans, taps the first thread's pin, then opens Comments in the host page's
 * right panel, where the board lists the app's threads, and taps each agent
 * thread's card. After each tap the driver reads whether the frame's document
 * and the host page's are the ones it marked before the first tap, the
 * frame's address, the layer, and which thread is open: the panel's card and
 * the frame's pin, which must agree.
 *
 * Spawned by `app-comment-tap-browser.test.ts`, which reads the JSON it
 * prints. With `CW_SHOT_DIR` set it also writes a screenshot per tap per width.
 *
 * audit: no-text — every value it returns came from the running page and server.
 */
import { type ChildProcess, spawnSync } from 'node:child_process';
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
import { tapPointDelivered } from '../../workspaces-app/test/lead-chat-tap-probe.ts';
import { navigate, step } from './draft-reload-page.ts';
import {
  type Surface,
  buildWidget,
  centre,
  frameSessions,
  frameSurface,
  pageSurface,
  poll,
  tap,
} from './frame-driver-kit.ts';

/** What the page holds after one tap on a comment. */
export interface AfterTap {
  /** The frame's document is the one marked before the first tap. */
  frameKept: boolean;
  /** The host page's document is the one marked before the first tap. */
  hostKept: boolean;
  /** The frame's `location.search`. */
  search: string;
  /** The layer the reader turned on is still on. */
  layerOn: boolean;
  /** The thread open in the frame's widget, in the view or at its pin. */
  active: string | null;
}

export interface WidthReading {
  ids: { linked: string; slashless: string; index: string };
  /** The frame's search once the reader panned. */
  panned: string;
  /** After a tap on the card of the thread made without the trailing slash. */
  slashless: AfterTap;
  /** After a tap on the card of the thread made at `index.html`. */
  index: AfterTap;
  /** After a tap on the linked thread's pin. */
  pin: AfterTap;
}

export interface Reading {
  runs: Record<string, WidthReading>;
}

const PANNED_VIEW = '-122.4000,37.7548,12.00';

const mapPage = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Riverbend convenience map</title>
<style>
 body{margin:0;font:16px/1.5 system-ui,sans-serif;color:#1d1d1b}
 header{display:flex;gap:12px;align-items:center;padding:8px 16px;border-bottom:1px solid #e5e7eb}
 #map{position:relative;height:1400px;background:#e8f1f5}
 .stop{position:absolute;padding:6px 10px;background:#fff;border:1px solid #0b4f6c;border-radius:6px}
 #ferry{display:none;position:absolute;left:20px;right:20px;top:300px;height:6px;background:#0b4f6c}
 body.ferry #ferry{display:block}
</style></head>
<body>
<header><h1 style="font-size:18px;margin:0">Riverbend convenience</h1>
<label><input type="checkbox" id="layer"> Ferry routes</label>
<button id="pan">Pan east</button></header>
<div id="map">
 <div class="stop" id="stop-riverbend" style="left:40px;top:120px">Riverbend market</div>
 <div class="stop" id="stop-harborlight" style="left:200px;top:260px">Harborlight grocer</div>
 <div class="stop" id="stop-saltmarsh" style="left:60px;top:420px">Saltmarsh deli</div>
 <div id="ferry"></div>
</div>
<script>
 document.getElementById('layer').addEventListener('change', (e) => {
   document.body.classList.toggle('ferry', e.target.checked);
 });
 document.getElementById('pan').addEventListener('click', () => {
   const u = new URL(location.href);
   u.searchParams.set('view', '${PANNED_VIEW}');
   history.replaceState(history.state, '', u.pathname + u.search + u.hash);
 });
</script>
</body></html>`;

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

const AFTER = `(() => {
  const w = document.querySelector('claude-feedback-widget');
  return {
    frameKept: window.__cwBefore === 1,
    search: location.search,
    layerOn: document.body.classList.contains('ferry') && document.getElementById('layer').checked,
    active: w?.activeThread ?? null,
  };
})()`;

/** The host page's right panel, where the board lists the app's threads. */
const LIST = `document.querySelector('[data-lead-chat="layer"] > .frame-threads')`;
const PANEL = `(() => {
  const sr = document.querySelector('[data-lead-chat="layer"]')?.shadowRoot;
  const pane = sr?.querySelector('.lc-pane');
  const tab = sr?.querySelector('.rp-tab[data-tab="comments"]');
  return {
    shown: !!pane && !pane.hidden && tab?.getAttribute('aria-selected') === 'true',
    active: ${LIST}?.querySelector('.thread.active')?.dataset.threadId ?? null,
  };
})()`;
const BAR = `document.querySelector('.cw-bar [data-cw-comments]')`;

let browser: { proc: ChildProcess; profile: string } | undefined;
let cdpFor: Cdp | undefined;

async function shoot(name: string): Promise<void> {
  const dir = process.env.CW_SHOT_DIR;
  if (!dir || !cdpFor) return;
  const shot = (await cdpFor.send('Page.captureScreenshot', { format: 'png' })) as { data: string };
  writeFileSync(join(dir, `app-comment-tap-${name}.png`), Buffer.from(shot.data, 'base64'));
}

/** Loads any frame of the page has started since the reader's first tap:
 *  a load starts the moment a tap assigns an address, so no wait is needed
 *  for one to show here. */
let loads = 0;

const panelOf = async (top: Surface) =>
  (await top.eval(PANEL)) as { shown: boolean; active: string | null };

/** A tap on the host page once its target is at rest, sent again if the page
 *  saw no press (`lead-chat-tap-probe.ts` says why). */
async function tapTop(top: Surface, find: string, what: string): Promise<void> {
  let last = '';
  const at = await poll(`${what} at rest`, async () => {
    const now = await centre(top, find);
    const still = now && JSON.stringify(now) === last ? now : null;
    last = JSON.stringify(now);
    return still;
  });
  await tapPointDelivered(cdpFor as Cdp, at, step);
}

/** Read both documents once the tapped thread is open in the panel and at its
 *  pin, or once the poll gives up on a frame that loaded instead. The thread
 *  is open only when the panel's card and the frame's pin agree. */
async function readAfter(top: Surface, frame: Surface, want: string): Promise<AfterTap> {
  const read = async () => {
    const inFrame = (await frame.eval(AFTER)) as Omit<AfterTap, 'hostKept'> | null;
    const { active } = await panelOf(top);
    return {
      inFrame,
      active: active === inFrame?.active ? active : `${active}/${inFrame?.active}`,
    };
  };
  await poll('the thread open', () => read().then((r) => (r.active === want ? true : null))).catch(
    () => null,
  );
  const hostKept = loads === 0 && (await top.eval('window.__cwHostBefore === 1')) === true;
  const { inFrame, active } = await read();
  const got = inFrame ?? { frameKept: false, search: '', layerOn: false, active: null };
  return { hostKept, ...got, active, frameKept: got.frameKept && loads === 0 };
}

/** Tap a thread's card in the panel's Comments tab, opening it first. */
async function tapCard(top: Surface, frame: Surface, id: string): Promise<AfterTap> {
  if (!(await panelOf(top)).shown) await tapTop(top, BAR, 'Comments');
  await poll('the comments open', () => panelOf(top).then((p) => p.shown || null));
  const card = `${LIST}?.querySelector('.thread[data-thread-id="${id}"]')`;
  await top.eval(`${card}?.scrollIntoView({ block: 'center' })`);
  await tapTop(top, `${card}?.querySelector('.thread-head') ?? ${card}`, `the card of ${id}`).catch(
    () => step(`no card for ${id}`),
  );
  return readAfter(top, frame, id);
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'app-comment-tap-'));
  let handle: ServerHandle | undefined;
  let dev: ReturnType<typeof Bun.serve> | undefined;
  try {
    const dist = join(dir, 'widget');
    await buildWidget(dist);
    step('build the board client');
    const appPkg = join(import.meta.dirname, '../../workspaces-app');
    const appDist = join(dir, 'app');
    const built = spawnSync(
      'bun',
      ['run', join(appPkg, 'scripts', 'build.ts'), '--outdir', appDist],
      { encoding: 'utf8', timeout: 120_000 },
    );
    if (built.status !== 0) throw new Error(`board client build failed:\n${built.stderr}`);
    handle = createServer({
      port: 0,
      dataDir: join(dir, 'data'),
      widgetDistDir: dist,
      markdownAppDistDir: appDist,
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
    const agent = { id: 'agent-riverbend', name: 'Riverbend agent', kind: 'agent' };
    const reader = { id: 'u-reader', name: 'Alice', kind: 'known', color: '#1a7f37' };
    const ws = (
      (await post('/workspaces', { name: 'Riverbend', author: agent })) as {
        workspace: { id: string };
      }
    ).workspace.id;
    dev = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () =>
        new Response(mapPage, { headers: { 'content-type': 'text/html; charset=utf-8' } }),
    });

    const b = await launchChrome(
      resolveChromeBin(undefined),
      (profile) => chromeLaunchArgs({ width: 1180, height: 820 }, profile),
      STARTUP_TIMEOUT_MS,
      `app-comment-tap-${process.pid}`,
      (started) => {
        browser = started;
      },
    );
    const cdp = await Cdp.connect(await pageSocketUrl(b.port, STARTUP_TIMEOUT_MS));
    cdpFor = cdp;
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `try { localStorage.setItem('feedback-user-name', 'Alice'); } catch {}`,
    });
    cdp.on('Page.frameStartedLoading', () => {
      loads += 1;
    });
    const sessions = await frameSessions(cdp);
    const frame = frameSurface(cdp, sessions, "document.getElementById('map')");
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
      const app = String(
        (
          await post(`/workspaces/${ws}/apps`, {
            docId: `convenience-${width}`,
            origin: `http://127.0.0.1:${dev.port}/`,
          })
        ).docId,
      );
      const page = `/workspaces/${ws}/apps/${app}/transportation/convenience-map/`;

      step(`open the page once to read the address a thread is made at, ${width} wide`);
      await navigate(cdp, `${base}${page}`);
      const here = String(
        await poll('the widget read its page', () =>
          frame.eval(
            `document.querySelector('claude-feedback-widget')?.getContext?.().url ?? null`,
          ),
        ),
      );
      const byFind = async (path: string, find: string, said: string) =>
        String(
          (
            (await post(`/workspaces/${ws}/docs/${app}/threads/by_find`, {
              author: agent,
              text: said,
              find,
              path,
            })) as { thread: { id: string } }
          ).thread.id,
        );
      const ids = {
        linked: String(
          (
            (await post(`/workspaces/${ws}/docs/${app}/threads`, {
              author: reader,
              text: 'Open later on Sundays?',
              anchor: anchorAt(here, 'stop-riverbend', 'Riverbend market'),
            })) as { thread: { id: string } }
          ).thread.id,
        ),
        slashless: await byFind(
          '/transportation/convenience-map',
          'Harborlight grocer',
          'This closed last year.',
        ),
        index: await byFind(
          '/transportation/convenience-map/index.html',
          'Saltmarsh deli',
          'Hours are wrong.',
        ),
      };

      step('open the page at the first thread, as a link to it does');
      await navigate(cdp, `${base}${page}?thread=${ids.linked}`);
      await poll('the linked pin drawn', () =>
        frame.eval(
          `document.querySelector('.cfw-pin[data-thread-id="${ids.linked}"]') ? true : null`,
        ),
      );
      // The frame opens the linked thread itself; let it, if it does, before marking.
      await poll('the linked thread open', () =>
        frame
          .eval(AFTER)
          .then((a) => ((a as AfterTap | null)?.active === ids.linked ? true : null)),
      ).catch(() => step('the link did not open its thread'));
      step(`TRACE ${JSON.stringify(await frame.eval(`({tr: window.__tr, pops: document.querySelector('claude-feedback-widget')?.shadowRoot?.querySelectorAll('.thread-popover,.popover').length ?? -1, active: document.querySelector('claude-feedback-widget')?.activeThread})`))}`);
      await frame.eval('(window.__cwBefore = 1)');
      await top.eval('(window.__cwHostBefore = 1)');
      loads = 0;
      await frame.eval(`document.getElementById('layer').click()`);
      await frame.eval(`document.getElementById('pan').click()`);
      const panned = String(await frame.eval('location.search'));

      step('fold the linked thread, close Comments, and tap the thread at its pin');
      // Off the linked thread first, so the pin's tap is what opens it.
      if ((await panelOf(top)).active === ids.linked) {
        const card = `${LIST}?.querySelector('.thread[data-thread-id="${ids.linked}"]')`;
        await tapTop(top, `${card}?.querySelector('.thread-head') ?? ${card}`, 'the linked card');
        await poll('the card folded', () => panelOf(top).then((p) => (p.active ? null : true)));
      }
      if ((await panelOf(top)).shown) {
        await tapTop(top, BAR, 'Comments');
        await poll('the comments closed', () => panelOf(top).then((p) => (p.shown ? null : true)));
      }
      const pin = `document.querySelector('.cfw-pin[data-thread-id="${ids.linked}"]')`;
      // A frame that reloaded to another address may draw no pin for it.
      await tap(cdp, frame, pin, `the pin of ${ids.linked}`).catch(() => step('no pin to tap'));
      const pinAfter = await readAfter(top, frame, ids.linked);
      await shoot(`${width}-pin`);
      step('tap the thread an agent made at the address without its slash');
      const slashless = await tapCard(top, frame, ids.slashless);
      await shoot(`${width}-slashless`);
      step('tap the thread an agent made at the index.html address');
      const index = await tapCard(top, frame, ids.index);
      await shoot(`${width}-index`);

      runs[String(width)] = { ids, panned, slashless, index, pin: pinAfter };
    }
    cdp.close();
    process.stdout.write(`\n${JSON.stringify({ runs } satisfies Reading)}\n`);
  } finally {
    if (browser) await stopBrowser(browser.proc, browser.profile);
    dev?.stop(true);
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
