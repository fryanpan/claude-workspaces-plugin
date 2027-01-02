#!/usr/bin/env bun
/**
 * A file change in an attached app that announces nothing, seen from an open
 * page: a plain file server (`static-site-fixture.ts`), a real board server
 * and headless Chromium.
 *
 * One reader, in order: reads the page scrolled down while the file changes;
 * writes half a comment while it changes again, and takes the offered reload;
 * does the same at a phone's width; then opens a page that differs on every
 * request, and one that holds a stream of its own.
 *
 * Spawned by `app-live-browser.test.ts`, which reads the JSON it prints.
 * `CW_BROWSER_SHOTS=<dir>` also writes the line at each size as a PNG.
 */
// audit: no-text
import type { ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Cdp,
  drawn,
  launchChrome,
  pageSocketUrl,
  sleep,
  stopBrowser,
} from '../../../scripts/headless-chrome.ts';
import {
  STARTUP_TIMEOUT_MS,
  chromeLaunchArgs,
  resolveChromeBin,
} from '../../../scripts/ui-shot-lib.ts';
import { type ServerHandle, createServer } from '../../server/src/server.ts';
import { startStaticSite } from '../../server/test/static-site-fixture.ts';
import {
  COMMENT,
  SHADOW,
  type Surface,
  frameSessions,
  frameSurface,
  markDocument,
  navigate,
  poll,
  ready,
  step,
  tap,
  typeComment,
} from './draft-reload-page.ts';
import { buildWidget } from './frame-driver-kit.ts';

/** What the page shows. */
export interface Shown {
  words: string;
  /** What the page's own script wrote, so it ran in this document. A classic
   *  script: the sandboxed frame gets a module only from a dev server that
   *  sends CORS headers, which a plain file server does not. */
  script: string;
  address: string;
  scroll: number;
  box: number;
}

/** The line, and the widget's controls it may not cover. */
export interface Line {
  words: string;
  over: string[];
  inView: boolean;
}

export interface Reading {
  before: Shown | null;
  after: Shown | null;
  /** What the page's script wrote after the script alone was edited. */
  edited: string | null;
  /** From the file's write to the new words read in the frame. Reported only. */
  latencyMs: number;
  held: { words: string; comment: string | null; line: Line | null };
  /** After the line's button: the new page, with the comment still in hand. */
  taken: { words: string; comment: string | null };
  phone: { words: string; line: Line | null };
  restless: { requests: number; sameDocument: boolean };
  own: { words: string; sameDocument: boolean };
}

const page = (words: string, script = '') =>
  `<!doctype html><html><head><meta charset="utf-8"><title>Harborlight</title>
<style>body{margin:0;padding:40px 60px;font:16px/1.5 system-ui}#tall{height:3000px}
#box{height:100px;overflow:auto}#box div{height:900px}</style>
<script defer src="page.js"></script></head>
<body><h1 id="title">${words}</h1><p id="script"></p>
<div id="box"><div>Saltmarsh ferry times</div></div><div id="tall"></div>${script}</body></html>`;

const SCRIPT = (says: string) =>
  `document.getElementById('script').textContent = '${says}: ' + document.getElementById('title').textContent;`;

const SHOWN = `(() => ({
  words: document.getElementById('title').textContent,
  script: document.getElementById('script').textContent,
  address: location.search + location.hash,
  scroll: Math.round(scrollY),
  box: Math.round(document.getElementById('box').scrollTop),
}))()`;
const COMPOSED = `(${SHADOW}?.querySelector('.composer textarea')?.value ?? null)`;
const LINE = `(() => {
  const host = document.querySelector('[data-cw-page-changed]');
  if (!host) return null;
  const r = host.getBoundingClientRect();
  const over = [...${SHADOW}.querySelectorAll('button,.picker-banner')]
    .filter((e) => !e.closest('.composer,.panel'))
    .filter((e) => {
      const b = e.getBoundingClientRect();
      return b.width && b.left < r.right && b.right > r.left && b.top < r.bottom && b.bottom > r.top;
    })
    .map((e) => e.className);
  return {
    words: host.shadowRoot.querySelector('[role=status] span').textContent,
    over,
    inView: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight,
  };
})()`;
const RELOAD = `document.querySelector('[data-cw-page-changed]')?.shadowRoot.querySelector('button')`;
const SAME = 'window.__cwBefore === 1';

/** Press Reload. A first tap after the page is laid out anew can reach nothing
 *  (`edit-mode-driver.ts` measured it), so one the button did not count is
 *  made again. One it did count is not: a press that reloads nothing fails. */
async function pressReload(cdp: Cdp, frame: Surface): Promise<void> {
  await frame.eval(
    `(() => { window.__presses = 0; ${RELOAD}.addEventListener('click', () => window.__presses++); })()`,
  );
  for (let attempt = 1; attempt <= 4; attempt++) {
    await drawn(cdp);
    await tap(cdp, frame, RELOAD, 'the Reload button');
    for (let i = 0; i < 20; i++) {
      // Undefined once the reload has put a new document there.
      if ((await frame.eval('window.__presses')) !== 0) return;
      await sleep(50);
    }
    step(`tap ${attempt} on the Reload button did not reach it`);
  }
}

async function shoot(cdp: Cdp, name: string): Promise<void> {
  const dir = process.env.CW_BROWSER_SHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  const { data } = (await cdp.send('Page.captureScreenshot')) as { data: string };
  writeFileSync(join(dir, `app-changed-${name}.png`), Buffer.from(data, 'base64'));
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'app-live-'));
  let handle: ServerHandle | undefined;
  let browser: { proc: ChildProcess; profile: string } | undefined;
  let visits = 0;
  const site = startStaticSite({
    '/': page('one'),
    '/page.js': SCRIPT('ran'),
    '/restless.html': () => page(`visit ${++visits}`),
    '/own.html': page('own one', '<script>new EventSource("stream")</script>'),
  });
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
    const post = async (path: string, body: unknown) => {
      const res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
      return (await res.json()) as { workspace: { id: string }; prefix: string };
    };
    const author = { id: 'agent-harborlight', name: 'Harborlight site', kind: 'agent' };
    const ws = (await post('/workspaces', { name: 'Harborlight', author })).workspace.id;
    const { prefix } = await post(`/workspaces/${ws}/apps`, {
      docId: 'harborlight-site',
      origin: site.origin,
    });

    const b = await launchChrome(
      resolveChromeBin(undefined),
      (profile) => chromeLaunchArgs({ width: 1180, height: 820 }, profile),
      STARTUP_TIMEOUT_MS,
      `app-live-${process.pid}`,
      (started) => {
        browser = started;
      },
    );
    const cdp = await Cdp.connect(await pageSocketUrl(b.port, STARTUP_TIMEOUT_MS));
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    const sessions = await frameSessions(cdp);
    const size = (width: number, height: number) =>
      cdp.send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false,
      });
    await size(1180, 820);
    const frame = frameSurface(cdp, sessions);
    const words = () =>
      frame.eval(`document.getElementById('title').textContent`).then((v) => String(v));
    /** The value once it is there, or null: a step that never happens is
     *  read by the test rather than ending the run. */
    const once = <T>(what: string, read: () => Promise<T | null>): Promise<T | null> =>
      poll(what, read, 100).catch(() => {
        step(`never: ${what}`);
        return null;
      });
    const showing = (want: string) =>
      once(`the page saying ${want}`, () => words().then((w) => (w === want ? w : null)));
    const line = () => once('the line', () => frame.eval(LINE) as Promise<Line | null>);
    /** Checks going on, so the page's version is known before it changes. */
    const watched = async (path: string) => {
      const from = site.asked(path);
      await once(`checks of ${path}`, async () => (site.asked(path) > from + 4 ? true : null));
    };

    step('read the page, scrolled');
    await navigate(cdp, `${base}${prefix}?a=1#map`);
    await ready(frame);
    await frame.eval(`(scrollTo(0, 900), document.getElementById('box').scrollTop = 120)`);
    await watched('/');
    const before = (await frame.eval(SHOWN)) as Shown | null;
    const t0 = performance.now();
    site.put('/', page('two'));
    await showing('two');
    const latencyMs = Math.round(performance.now() - t0);
    let after: Shown | null = null;
    await once('the page back where it was', async () => {
      after = (await frame.eval(SHOWN)) as Shown | null;
      const back = after?.scroll === before?.scroll && after?.box === 120;
      return back && after?.script !== '' ? true : null;
    });

    step('edit the script alone');
    await watched('/page.js');
    site.put('/page.js', SCRIPT('edited'));
    const edited = await once('the edited script running', async () => {
      const s = (await frame.eval(SHOWN)) as Shown | null;
      return s?.script.startsWith('edited') ? s.script : null;
    });

    step('write half a comment');
    await ready(frame);
    // By wheel, as a reader would: a page just reloaded holds their place for
    // a moment against its own scripts, and lets go when they scroll.
    await once('the page wheeled to its top', async () => {
      const at = { x: 600, y: 600, deltaX: 0, deltaY: -5000 };
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...at });
      return (await frame.eval('scrollY')) === 0 ? true : null;
    });
    await typeComment(cdp, frame, COMMENT);
    site.put('/', page('three'));
    const held = {
      line: await line(),
      words: await words(),
      comment: (await frame.eval(COMPOSED)) as string | null,
    };

    await shoot(cdp, '1180');

    step('take the reload, at a phone width');
    await size(430, 820);
    if (held.line) await pressReload(cdp, frame);
    await showing('three');
    const comment = await once(
      'the comment back',
      () => frame.eval(COMPOSED) as Promise<string | null>,
    );
    const taken = { words: await words(), comment };
    await watched('/');
    site.put('/', page('four'));
    const phone = { line: await line(), words: await words() };
    await shoot(cdp, '430');

    step('a page that differs every time');
    await size(1180, 820);
    await navigate(cdp, `${base}${prefix}restless.html`);
    await ready(frame);
    await markDocument(frame);
    await watched('/restless.html');
    const restless = {
      requests: site.asked('/restless.html'),
      sameDocument: (await frame.eval(SAME)) === true,
    };

    step('a page with a stream of its own');
    await navigate(cdp, `${base}${prefix}own.html`);
    await ready(frame);
    await markDocument(frame);
    site.put('/own.html', page('own two', '<script>new EventSource("stream")</script>'));
    // Longer than the change took to show on the first page.
    await sleep(1500);
    const own = { words: await words(), sameDocument: (await frame.eval(SAME)) === true };

    cdp.close();
    const reading: Reading = {
      before,
      after,
      edited,
      latencyMs,
      held,
      taken,
      phone,
      restless,
      own,
    };
    // Last line of stdout: the server logs its own lines above it.
    process.stdout.write(`\n${JSON.stringify(reading)}\n`);
  } finally {
    if (browser) await stopBrowser(browser.proc, browser.profile);
    await handle?.stop();
    await site.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

await main();
process.exit(0);
