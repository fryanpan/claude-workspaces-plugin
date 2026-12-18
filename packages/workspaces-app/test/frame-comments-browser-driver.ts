#!/usr/bin/env bun
/**
 * A mock's and an attached app's comments in the host page's right panel,
 * in headless Chromium against a real server and the real bundles, at
 * 1180x820 and 430x932. On each page it opens Comments from the bar, reads
 * the threads the panel lists, taps one and reads its pin in the frame, taps
 * another's pin in the frame and reads which card the panel opened, then
 * makes a thread over REST and reads it arriving in the open panel.
 *
 * Spawned by `frame-comments-browser.test.ts`, which asserts on the JSON this
 * prints. `FRAME_COMMENTS_SHOTS=<dir>` also writes a screenshot of each state.
 */
import { type ChildProcess, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Cdp, launchChrome, pageSocketUrl, stopBrowser } from '../../../scripts/headless-chrome.ts';
import {
  STARTUP_TIMEOUT_MS,
  chromeLaunchArgs,
  resolveChromeBin,
} from '../../../scripts/ui-shot-lib.ts';
import { type ServerHandle, createServer } from '../../server/src/server.ts';
import { startDevServer } from '../../server/test/app-dev-server-fixture.ts';
import {
  type Surface,
  buildWidget,
  centre,
  frameSessions,
  frameSurface,
  pageSurface,
  poll,
  sleep,
  tap,
} from '../../widget/test/frame-driver-kit.ts';
import { tapPointDelivered } from './lead-chat-tap-probe.ts';

export interface PanelState {
  /** The thread ids the host panel lists, in order. */
  listed: string[];
  /** The panel is open on its Comments tab, and its list is on screen in it. */
  shown: boolean;
  /** The card the panel has open. */
  active: string | null;
  /** The frame's own comment view is open. */
  frameView: boolean;
}

export interface FrameState {
  /** The pin the frame has ringed, and the widget's open thread. */
  ringed: string | null;
  activeThread: string | null;
  /** The frame's own comment view is open. */
  view: boolean;
}

export interface SurfaceRun {
  surface: string;
  width: number;
  ids: { first: string; second: string; live: string };
  opened: PanelState;
  /** After a tap on the first thread's card. */
  card: { panel: PanelState; frame: FrameState };
  /** After a tap on the second thread's pin, in the frame. */
  pin: { panel: PanelState; frame: FrameState };
  /** After a thread was made over REST with the panel open. */
  live: PanelState;
  /** The width the frame's own view took from the page, with that view
   *  opened before the host's list was up, then after the host's word. */
  late: { before: number; after: number; view: boolean };
}

const step = (what: string): void => {
  process.stderr.write(`[frame-comments-driver] ${what}\n`);
};

const STOPS = ['Riverbend market', 'Harborlight grocer', 'Saltmarsh deli'];
const BODY = STOPS.map((s, i) => `<p id="stop-${i}" style="margin:40px 24px">${s}</p>`).join('');
const PAGE = (title: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1>${BODY}</body></html>`;
const MARKER = "!!document.getElementById('stop-0')";

const anchorAt = (url: string, i: number) => ({
  kind: 'element',
  fingerprint: {
    id: `stop-${i}`,
    tag: 'P',
    stableAttrs: {},
    classes: [],
    text: STOPS[i],
    path: '',
    dataAttrs: {},
  },
  snippet: { text: STOPS[i] },
  context: { url },
});

const PANEL = `(() => {
  const list = document.querySelector('[data-lead-chat="layer"] > .frame-threads');
  const sr = document.querySelector('[data-lead-chat="layer"]')?.shadowRoot;
  const pane = sr?.querySelector('.lc-pane');
  const p = pane && !pane.hidden ? pane.getBoundingClientRect() : null;
  const r = list?.getBoundingClientRect();
  const tab = sr?.querySelector('.rp-tab[data-tab="comments"]');
  return {
    listed: [...(list?.querySelectorAll('.thread[data-thread-id]') ?? [])].map((t) => t.dataset.threadId),
    shown: !!p && !!r && r.width > 0 && r.height > 20 && tab?.getAttribute('aria-selected') === 'true'
      && r.left >= p.left - 1 && r.right <= p.right + 1,
    active: list?.querySelector('.thread.active')?.dataset.threadId ?? null,
    frameView: document.querySelector('.cw-bar [data-cw-comments]')?.getAttribute('aria-pressed') === 'true',
  };
})()`;

const FRAME = `(() => {
  const w = document.querySelector('claude-feedback-widget');
  return {
    ringed: document.querySelector('.cfw-pin[data-hl]')?.dataset.threadId ?? null,
    activeThread: w?.activeThread ?? null,
    view: !!w?.shadowRoot?.querySelector('.panel.open'),
  };
})()`;

let browser: { proc: ChildProcess; profile: string } | undefined;

async function navigate(cdp: Cdp, url: string): Promise<void> {
  const loaded = cdp.once('Page.loadEventFired');
  await cdp.send('Page.navigate', { url });
  await loaded;
}

/** Wait until a node has stopped moving: the panel slides in, and a tap
 *  aimed while it does lands beside the card. */
async function steady(s: Surface, find: string, what: string): Promise<void> {
  let last = '';
  await poll(`${what} at rest`, async () => {
    const now = JSON.stringify(await centre(s, find));
    const still = now !== 'null' && now === last;
    last = now;
    return still || null;
  });
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'frame-comments-'));
  const shots = process.env.FRAME_COMMENTS_SHOTS;
  if (shots) mkdirSync(shots, { recursive: true });
  const dev = startDevServer();
  dev.setPage(PAGE('Harborlight events'));
  let handle: ServerHandle | undefined;
  try {
    const widgetDist = join(dir, 'widget');
    await buildWidget(widgetDist);
    step('build the app bundles');
    const appDist = join(dir, 'app');
    const built = spawnSync(
      'bun',
      ['run', join(import.meta.dirname, '..', 'scripts', 'build.ts'), '--outdir', appDist],
      { encoding: 'utf8', timeout: 120_000 },
    );
    if (built.status !== 0) throw new Error(`app build failed:\n${built.stderr}`);
    handle = createServer({
      port: 0,
      dataDir: join(dir, 'data'),
      widgetDistDir: widgetDist,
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
    const ws = (
      (await post('/workspaces', { name: 'Riverbend', author: agent })) as {
        workspace: { id: string };
      }
    ).workspace.id;
    const mockFile = join(dir, 'stops.html');
    writeFileSync(mockFile, PAGE('Saltmarsh stops'));
    const mock = String(
      (
        await post(`/workspaces/${ws}/docs`, {
          docId: 'stops',
          type: 'mockup',
          sourceUrl: mockFile,
        })
      ).docId,
    );
    await post(`/workspaces/${ws}/docs:attach`, { docId: mock });
    const app = String(
      (
        await post(`/workspaces/${ws}/apps`, {
          docId: 'harborlight-site',
          origin: `${dev.origin}/`,
          title: 'Harborlight site',
        })
      ).docId,
    );

    const b = await launchChrome(
      resolveChromeBin(undefined),
      (profile) => chromeLaunchArgs({ width: 1180, height: 820 }, profile, ['--mute-audio']),
      STARTUP_TIMEOUT_MS,
      `frame-comments-${process.pid}`,
      (started) => {
        browser = started;
      },
    );
    const cdp = await Cdp.connect(await pageSocketUrl(b.port, STARTUP_TIMEOUT_MS));
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `try { localStorage.setItem('feedback-user-name', 'Alice'); } catch {}`,
    });
    const sessions = await frameSessions(cdp);
    const frame = frameSurface(cdp, sessions, MARKER);
    const top = pageSurface(cdp);
    // A tap on the host page, once its target is at rest, sent again if
    // the page saw no press (`lead-chat-tap-probe.ts` says why).
    const tapTop = async (find: string, what: string): Promise<void> => {
      await steady(top, find, what);
      await tapPointDelivered(cdp, (await centre(top, find)) ?? { x: 0, y: 0 }, step);
    };
    const panel = async () => (await top.eval(PANEL)) as PanelState;
    const inFrame = async () => (await frame.eval(FRAME)) as FrameState;
    const until = <T>(what: string, read: () => Promise<T>, done: (v: T) => boolean) =>
      poll(what, async () => {
        const v = await read();
        return done(v) ? v : null;
      });

    const runs: SurfaceRun[] = [];
    let n = 0;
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
      const shot = async (name: string): Promise<void> => {
        if (!shots) return;
        // Past the card's 150ms morph, so the picture is the resting state.
        await sleep(400);
        const png = (await cdp.send('Page.captureScreenshot', { format: 'png' })) as {
          data: string;
        };
        writeFileSync(join(shots, `${name}-${width}.png`), Buffer.from(png.data, 'base64'));
      };
      for (const [surface, docId, url] of [
        ['mock', mock, `${base}/workspaces/${ws}/mockups/${mock}`],
        ['app', app, `${base}/workspaces/${ws}/apps/${app}/`],
      ] as const) {
        step(`${surface} at ${width}: read the address a thread is made at`);
        await navigate(cdp, url);
        const here = String(
          await poll('the widget read its page', () =>
            frame.eval(
              `document.querySelector('claude-feedback-widget')?.getContext?.().url ?? null`,
            ),
          ),
        );
        const make = async (i: number, text: string) =>
          String(
            (
              (await post(`/workspaces/${ws}/docs/${docId}/threads`, {
                author: agent,
                text: `${text} (${++n})`,
                anchor: anchorAt(here, i),
              })) as { thread: { id: string } }
            ).thread.id,
          );
        const first = await make(0, 'Open later on Sundays?');
        const second = await make(1, 'This closed last year.');

        step(`${surface} at ${width}: open Comments from the bar`);
        await navigate(cdp, url);
        await poll('the pins drawn', () =>
          frame.eval(`document.querySelectorAll('.cfw-pin[data-thread-id]').length >= 2 || null`),
        );
        await poll('the host listing', () =>
          top.eval(
            `document.querySelector('[data-lead-chat="layer"] > .frame-threads') ? true : null`,
          ),
        );
        step(`${surface} at ${width}: a view the frame opened before the host's word`);
        const STRIP = `(() => { const w = document.querySelector('claude-feedback-widget'); return { strip: innerWidth - document.documentElement.getBoundingClientRect().width, view: !!w?.shadowRoot?.querySelector('.panel.open') }; })()`;
        type Strip = { strip: number; view: boolean };
        const lateBefore = (await frame.eval(
          `(window.cwHostList = false, document.querySelector('claude-feedback-widget').togglePanel(true), ${STRIP})`,
        )) as Strip;
        await top.eval(
          `document.querySelector('iframe[data-cw-mock-frame]').contentWindow.postMessage({ cw: 'host-list' }, '*')`,
        );
        const lateAfter = await until(
          'the frame gave the width back',
          async () => (await frame.eval(STRIP)) as Strip,
          (r) => !r.view,
        ).catch(async () => (await frame.eval(STRIP)) as Strip);
        await tapTop(`document.querySelector('.cw-bar [data-cw-comments]')`, 'Comments');
        const opened = await until(
          'the panel listing the threads',
          panel,
          (p) => [first, second].every((id) => p.listed.includes(id)) && p.shown,
        );
        await shot(`${surface}-opened`);

        step(`${surface} at ${width}: tap the first thread's card`);
        const card = `document.querySelector('[data-lead-chat="layer"] > .frame-threads .thread[data-thread-id="${first}"]')`;
        await top.eval(`${card}?.scrollIntoView({ block: 'center' })`);
        const head = `${card}?.querySelector('.thread-item-headline, .thread-head') ?? ${card}`;
        await tapTop(head, `the card of ${first}`);
        const cardFrame = await until(
          'its pin ringed in the frame',
          inFrame,
          (f) => f?.ringed === first,
        ).catch(inFrame);
        const cardPanel = await panel();
        await shot(`${surface}-card`);

        step(`${surface} at ${width}: tap the second thread's pin in the frame`);
        const pin = `document.querySelector('.cfw-pin[data-thread-id="${second}"]')`;
        await frame.eval(`${pin}?.scrollIntoView({ block: 'center' })`);
        // A phone's sheet covers the page; the reader shuts it to reach a pin.
        const covered = await top.eval(`(() => {
          const r = document.querySelector('iframe[data-cw-mock-frame]').getBoundingClientRect();
          const sr = document.querySelector('[data-lead-chat="layer"]')?.shadowRoot;
          const pane = sr?.querySelector('.lc-pane');
          const p = pane && !pane.hidden ? pane.getBoundingClientRect() : null;
          return !!p && p.top < r.bottom && p.left < r.right && p.width >= r.width - 1;
        })()`);
        if (covered) {
          await tapTop(
            `document.querySelector('[data-lead-chat="layer"]').shadowRoot.querySelector('.rp-close')`,
            'Close',
          );
          await until('the panel shut', panel, (p) => !p.shown);
        }
        await steady(frame, pin, `the pin of ${second}`);
        await tap(cdp, frame, pin, `the pin of ${second}`);
        const pinPanel = await until(
          'the panel on its card',
          panel,
          (p) => p.active === second && p.shown,
        ).catch(panel);
        const pinFrame = await inFrame();
        await shot(`${surface}-pin`);

        step(`${surface} at ${width}: a thread made elsewhere arrives`);
        const live = await make(2, 'Hours are wrong.');
        const liveRead = await until('the new thread listed', panel, (p) =>
          p.listed.includes(live),
        ).catch(panel);
        runs.push({
          surface,
          width,
          ids: { first, second, live },
          opened,
          card: { panel: cardPanel, frame: cardFrame },
          pin: { panel: pinPanel, frame: pinFrame },
          live: liveRead,
          late: { before: lateBefore.strip, after: lateAfter.strip, view: lateAfter.view },
        });
      }
    }
    cdp.close();
    process.stdout.write(`\n${JSON.stringify(runs)}\n`);
  } finally {
    if (browser) await stopBrowser(browser.proc, browser.profile);
    await handle?.stop();
    await dev.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

setTimeout(() => {
  step('gave up after 170s');
  void (browser ? stopBrowser(browser.proc, browser.profile) : Promise.resolve()).finally(() =>
    process.exit(3),
  );
}, 170_000).unref();
await main();
process.exit(0);
