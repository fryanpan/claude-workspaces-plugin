#!/usr/bin/env bun
/**
 * The lead chat's meeting in headless Chromium against a real server and the
 * real bundles, at 1180x820 and at 430x932: Start a meeting, the wizard,
 * Start meeting; the microphone streams to the doc's meeting socket; a line
 * the engine hears shows in the live notes on the recording page AND on a
 * second tab that is only watching; the recording tab moves page by page
 * across the board (Tasks, Home, Library, the mock, the doc) and every page
 * resumes the same recording; End meeting on the watching tab stops it.
 *
 * What it measures per page move is the speech gap: the longest stretch in
 * which the engine received no audio, from the old page's last frame to the
 * new page's first, and how many of the new page's first frames came as one
 * burst (audio the page held while its socket reopened, so not lost).
 *
 * No real device and no billed engine: Chrome's fake microphone, muted
 * output, a scripted engine that records when each frame arrived and says
 * whatever line this driver hands it.
 *
 * Spawned by `lead-chat-meeting-browser.test.ts`, which reads the JSON it
 * prints. `LEAD_CHAT_SHOTS=<dir>` also writes screenshots.
 */
import { type ChildProcess, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Cdp, launchChrome, sleep, stopBrowser } from '../../../scripts/headless-chrome.ts';
import {
  STARTUP_TIMEOUT_MS,
  chromeLaunchArgs,
  resolveChromeBin,
} from '../../../scripts/ui-shot-lib.ts';
import { type ServerHandle, createServer } from '../../server/src/server.ts';
import type { TranscriptionEngine } from '../../server/src/transcribe.ts';
import { buildWidget } from '../../widget/test/frame-driver-kit.ts';
import { CHROME_LOG_ARGS, boundCdp, connectWatched, dumpRunning, watchOf } from './chrome-stall.ts';
import type { MeetingBrowserRun, MeetingSizeRun, Rect } from './lead-chat-browser-reading.ts';
import { bounded, go, read, tap, until } from './lead-chat-meeting-page.ts';
import { dumpTrace, tracePage } from './page-trace.ts';

/** The step under way, which the overall deadline names when it fires. */
let current = 'starting';
const step = (what: string): void => {
  current = what;
  process.stderr.write(`[lead-chat-meeting-driver] ${what}\n`);
};

const browsers: Array<{ proc: ChildProcess; profile: string }> = [];
/** The two tabs under way, whose records a failed run prints. */
let tabs: Array<[string, Cdp]> = [];
/** The engine sessions so far, which a failed run prints too. */
let legs: object[] = [];
/** A dump, written without becoming the step under way. */
const dump = (text: string): void => {
  process.stderr.write(`[lead-chat-meeting-driver] ${text}\n`);
};

async function setup(cdp: Cdp, width: number, height: number): Promise<Cdp> {
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  // A dialog holds the page's main thread, and every evaluate behind it.
  cdp.on('Page.javascriptDialogOpening', (p) => step(`a dialog opened: ${JSON.stringify(p)}`));
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: width <= 1100,
  });
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `try { localStorage.setItem('feedback-user-name', 'Alice'); } catch {}`,
  });
  return cdp;
}

async function openBrowser(width: number, height: number) {
  const b = await launchChrome(
    resolveChromeBin(undefined),
    (profile) =>
      chromeLaunchArgs({ width, height }, profile, [
        '--use-fake-ui-for-media-stream',
        '--use-fake-device-for-media-stream',
        '--mute-audio',
        ...CHROME_LOG_ARGS,
      ]),
    STARTUP_TIMEOUT_MS,
    `lead-chat-meeting-${width}-${process.pid}`,
    (started) => {
      browsers.push(started);
    },
  );
  const main = await setup(
    await connectWatched(b, `recording tab at ${width}`, dump),
    width,
    height,
  );
  // A second tab of the same browser: its own session storage, so it is not
  // the recorder — only a page watching the meeting.
  const res = await fetch(`http://127.0.0.1:${b.port}/json/new?about:blank`, {
    method: 'PUT',
    signal: AbortSignal.timeout(15_000),
  });
  const target = (await res.json()) as { webSocketDebuggerUrl: string };
  const second = await Cdp.connect(target.webSocketDebuggerUrl);
  const w = watchOf(main);
  const watcher = await setup(
    w ? boundCdp(second, w, `watching tab at ${width}`, dump) : second,
    width,
    height,
  );
  await tracePage(main);
  await tracePage(watcher);
  tabs = [
    [`the recording tab at ${width}`, main],
    [`the watching tab at ${width}`, watcher],
  ];
  return { main, watcher, browser: b };
}

async function shot(cdp: Cdp, dir: string | undefined, name: string): Promise<void> {
  if (!dir) return;
  const png = (await cdp.send('Page.captureScreenshot', { format: 'png' })) as { data: string };
  writeFileSync(join(dir, `${name}.png`), Buffer.from(png.data, 'base64'));
}

/** One engine session: each page the recording moves to opens its own. */
interface Leg {
  opened: number;
  frames: number;
  last: number;
  closed?: number;
}

interface Ear {
  /** When each audio frame arrived, on any session. */
  frames: number[];
  legs: Leg[];
  /** Makes the session opened last hear one settled line. */
  say: ((text: string) => void) | null;
}

/** What one size of the run needs from the server `main` set up. */
interface Meet {
  ear: Ear;
  at: (path: string) => string;
  doc: string;
  ws: string;
  shots: string | undefined;
  route: Array<[string, string]>;
}

/**
 * One size, start to end, in a function of its own rather than the body of
 * `main`'s loop over sizes. Bun 1.3.10's optimising JIT (DFG) can keep
 * reading the FIRST pass's `page` inside a closure made in the second pass of
 * that loop: the `until` callbacks at 430 then evaluated in the 1180 browser,
 * already killed, and waited out their 15s ("recording tab at 1180: CDP
 * Runtime.evaluate did not finish", raised while moving at 430). A scope a
 * call creates is a new scope each call.
 */
async function meetAt(width: number, height: number, meet: Meet): Promise<MeetingSizeRun> {
  const { ear, at, doc, ws, shots, route } = meet;
  step(`start a meeting at ${width}`);
  const { main: page, watcher, browser } = await openBrowser(width, height);
  // Started on the board at one size and on a doc page at the other: the
  // first is a full page load to the notes doc, the second a move in place.
  const startedFrom = width === 1180 ? 'board' : 'doc';
  const first = await go(page, startedFrom === 'doc' ? at(`/docs/${doc}`) : at(''));
  await tap(page, first.button as Rect);
  const open = await until('Start a meeting in the panel', async () => {
    const r = await read(page);
    return r.start && r.pane ? r : null;
  });
  await tap(page, open.start as Rect);
  const step1 = await until('the wizard, its docs read', async () => {
    const r = await read(page);
    return r.next ? r : null;
  });
  await shot(page, shots, `meeting-wizard-${width}`);
  await tap(page, step1.next as Rect);
  const step2 = await until('step 2', async () => {
    const r = await read(page);
    return r.go ? r : null;
  });
  const wizard = step2.wizard;
  await tap(page, step2.go as Rect);
  const n0 = ear.frames.length;
  await until('audio reaching the engine', () => (ear.frames.length > n0 + 10 ? true : null));
  // The page goes to the doc the notes land in, as the board records it.
  const landed = await until('the page on the notes doc', async () => {
    const snap = (await (await fetch(at('/lead-chat'))).json()) as {
      meeting: { docId: string; meetingId?: string } | null;
    };
    const notesDoc = snap.meeting?.meetingId ? snap.meeting.docId : null;
    if (!notesDoc) return null;
    try {
      const path = String(await bounded(page.evaluate('location.pathname'), 'the address'));
      return path === `/workspaces/${ws}/docs/${notesDoc}` ? { path, notesDoc } : null;
    } catch {
      return null; // between documents
    }
  });
  const started = await until('the meeting heading', async () => {
    try {
      const r = await read(page);
      return r.head ? r : null;
    } catch {
      return null;
    }
  });
  await shot(page, shots, `meeting-heading-${width}`);

  step(`a second tab watches at ${width}`);
  await go(watcher, at(''));
  const watchOpen = await read(watcher);
  await tap(watcher, watchOpen.button as Rect);
  await until('the watcher shows the meeting', async () => {
    const r = await read(watcher);
    return r.head ? r : null;
  });
  const line = `The slipway opens at nine, said at ${width}.`;
  const said = Date.now();
  ear.say?.(line);
  await until('the line on the recording page', async () =>
    (await read(page)).notes.includes(line) ? true : null,
  );
  const recorderMs = Date.now() - said;
  await until('the line on the watching tab', async () =>
    (await read(watcher)).notes.includes(line) ? true : null,
  );
  const watcherMs = Date.now() - said;
  const watching = await read(watcher);
  const moves: MeetingSizeRun['moves'] = [];
  for (const [surface, url] of route) {
    step(`move to ${surface} at ${width}`);
    const before = ear.frames.length;
    const legsBefore = ear.legs.length;
    const landed = await go(page, url);
    // Only the new page's own session counts. The page it left can go on
    // sending past the new document's load on a slow machine, and those frames
    // read as "back", so the next line was said into the session it left.
    const back = () => ear.legs.slice(legsBefore).reduce((n, l) => n + l.frames, 0) > 20;
    // Resumed with no tap, or waiting for one.
    const state = await until(
      `the recording back on ${surface}`,
      async () => {
        if (back()) return 'recording';
        const r = await read(page);
        return r.tap ? 'tap' : null;
      },
      20_000,
    );
    let tapped = false;
    if (state === 'tap') {
      tapped = true;
      const r = await read(page);
      await tap(page, r.tap as Rect);
      await until(`audio again on ${surface} after the tap`, () => (back() ? true : null));
    }
    const window = ear.frames.slice(Math.max(0, before - 1));
    let gap = 0;
    let gapAt = 0;
    for (let i = 1; i < window.length; i++) {
      const d = (window[i] ?? 0) - (window[i - 1] ?? 0);
      if (d > gap) {
        gap = d;
        gapAt = i;
      }
    }
    // The new page's opening burst: frames it held while its socket came
    // back, delivered together.
    const firstAfter = window[gapAt] ?? 0;
    const burst = window.slice(gapAt).filter((t) => t - firstAfter < 30).length;
    const after = await read(page);
    if (surface === 'mock') await shot(page, shots, `meeting-mock-${width}`);
    moves.push({
      surface,
      gapMs: gap,
      burstFrames: burst,
      tapped,
      engineReopened: ear.legs.length > legsBefore,
      headShown: after.head !== null,
      notesKept: after.notes.includes(line),
      paneOpen: after.pane !== null,
      ...(surface === 'mock'
        ? {
            nav: landed.nav,
            navLinks: landed.navLinks,
            frame: landed.frame,
            buttonOnTop: landed.buttonOnTop,
          }
        : {}),
    });
  }
  step(`the watching tab closes its chat, then ends the meeting, at ${width}`);
  await bounded(
    watcher.evaluate(
      `document.querySelector('[data-lead-chat="layer"]').shadowRoot.querySelector('.lc-close').click()`,
    ),
    'closing the watching tab’s chat',
  );
  const later = `The ferry leaves at ten, said at ${width}.`;
  ear.say?.(later);
  const closed = await until('the line in the closed chat’s bar', async () => {
    const r = await read(watcher);
    return r.pane === null && r.barText.includes(later) ? r : null;
  });
  await tap(watcher, closed.bar as Rect);
  const w = await until('the watching tab’s chat open again', async () => {
    const r = await read(watcher);
    return r.end ? r : null;
  });
  await tap(watcher, w.end as Rect);
  await until('the meeting gone on the recording page', async () => {
    const r = await read(page);
    return r.head === null ? true : null;
  });
  const stoppedAt = ear.frames.length;
  await sleep(600);
  const framesAfterEnd = ear.frames.length - stoppedAt;
  const snap = (await (await fetch(at('/lead-chat'))).json()) as { meeting: unknown };
  const run: MeetingSizeRun = {
    width,
    startedFrom,
    landedPath: landed.path,
    notesDoc: landed.notesDoc,
    wizard,
    headText: started.headText,
    head: started.head,
    pane: started.pane,
    viewport: started.viewport,
    recorderMs,
    watcherMs,
    notesBox: watching.notesBox,
    composeBox: watching.composeBox,
    closedBar: closed.bar,
    moves,
    framesAfterEnd,
    endedOnServer: snap.meeting === null,
  };
  page.close();
  watcher.close();
  // Closed, so its pages leave the board before the next size meets.
  await stopBrowser(browser.proc, browser.profile);
  const held = browsers.findIndex((x) => x.proc === browser.proc);
  if (held >= 0) browsers.splice(held, 1);
  return run;
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'lead-chat-meeting-'));
  const shots = process.env.LEAD_CHAT_SHOTS;
  if (shots) mkdirSync(shots, { recursive: true });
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

    // Every audio frame the engine is sent, by when it arrived; `say` makes
    // the open session hear one settled line.
    const ear: Ear = { frames: [], legs: [], say: null };
    legs = ear.legs;
    let turn = 0;
    const engine: TranscriptionEngine = {
      name: 'scripted',
      async open(o) {
        const leg: Leg = { opened: Date.now(), frames: 0, last: 0 };
        ear.legs.push(leg);
        ear.say = (text) => o.onTurn({ turn: turn++, text, final: true });
        return {
          send: () => {
            leg.frames++;
            leg.last = Date.now();
            ear.frames.push(leg.last);
          },
          close: async () => {
            leg.closed = Date.now();
          },
        };
      },
    };
    handle = createServer({
      port: 0,
      dataDir: join(dir, 'data'),
      widgetDistDir: widgetDist,
      markdownAppDistDir: appDist,
      requireSignInToWrite: false,
      transcription: engine,
    });
    const server = handle;
    const base = `http://127.0.0.1:${server.port}`;
    const post = async (path: string, payload: unknown) => {
      const res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
      return (await res.json()) as Record<string, unknown>;
    };
    const author = { id: 'agent-harborlight', name: 'Harborlight notes', kind: 'agent' };
    const ws = (
      (await post('/workspaces', { name: 'Harborlight', author })) as { workspace: { id: string } }
    ).workspace.id;
    const plan = join(dir, 'saltmarsh-plan.md');
    writeFileSync(plan, '# Saltmarsh signup\n');
    const doc = String(
      (
        await post(`/workspaces/${ws}/docs`, {
          docId: 'saltmarsh-plan',
          type: 'markdown',
          title: 'Saltmarsh plan',
          sourceUrl: plan,
        })
      ).docId,
    );
    const mockFile = join(dir, 'signup.html');
    writeFileSync(
      mockFile,
      '<!doctype html><html><head><title>Signup</title></head><body><h1>Join Saltmarsh</h1></body></html>',
    );
    const mock = String(
      (
        await post(`/workspaces/${ws}/docs`, {
          docId: 'signup-mock',
          type: 'mockup',
          sourceUrl: mockFile,
        })
      ).docId,
    );
    await post(`/workspaces/${ws}/docs:attach`, { docId: mock });
    const at = (p: string) => `${base}/workspaces/${ws}${p}`;
    const route: Array<[string, string]> = [
      ['tasks', at('')],
      ['home', at('/home')],
      ['library', at('/library')],
      ['mock', at(`/mockups/${mock}`)],
      ['doc', at(`/docs/${doc}`)],
    ];

    const sizes: MeetingSizeRun[] = [];
    const meet: Meet = { ear, at, doc, ws, shots, route };
    for (const [width, height] of [
      [1180, 820],
      [430, 932],
    ] as const) {
      sizes.push(await meetAt(width, height, meet));
    }
    const run: MeetingBrowserRun = { sizes };
    process.stdout.write(`\n${JSON.stringify(run)}\n`);
  } catch (e) {
    await dumpRunning(dump);
    dump(`engine sessions:\n${legs.map((l) => `  ${JSON.stringify(l)}`).join('\n')}`);
    for (const [name, cdp] of tabs) await dumpTrace(cdp, name);
    throw e;
  } finally {
    for (const b of browsers) await stopBrowser(b.proc, b.profile);
    await handle?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

setTimeout(() => {
  process.stderr.write(`[lead-chat-meeting-driver] gave up after 230s, during: ${current}\n`);
  void dumpRunning(dump)
    .finally(() => Promise.all(browsers.map((b) => stopBrowser(b.proc, b.profile))))
    .finally(() => process.exit(3));
}, 230_000).unref();
await main();
process.exit(0);
