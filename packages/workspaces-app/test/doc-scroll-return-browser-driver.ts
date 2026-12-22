#!/usr/bin/env bun
/**
 * A reader scrolled part way down a doc full of late-sizing content leaves it
 * and comes back, on the real doc page in headless Chromium against a real
 * server and the real doc bundle.
 *
 * The doc holds sixteen images written `{width=220}` — no height until the
 * bytes arrive — and four `::html` frames whose page posts its height only
 * after a delay, the way a map sizes itself once its tiles are in. Every image
 * request is held back by the browser (CDP `Fetch`) until the driver has seen
 * the doc's text on that return, so the content above the reader grows after
 * the text has painted however long the runner takes to paint it.
 *
 * Three returns, each from the same reading: a reload, the browser's back
 * from another page, and the in-app back from another doc (the router's
 * popstate). Then a reload sent with no pause after the scroll, with the line
 * parked part way down the pane, and a scroll made by the page itself while
 * the restored line is still held against loading images. Each reports the block at the top of the pane once everything has
 * loaded, beside the block that was there when the reader left.
 *
 * Spawned by `doc-scroll-return-browser.test.ts`, which reads the JSON it
 * prints: once for the three returns (`returns`) and once for the other two
 * (`held`), side by side.
 *
 * audit: no-text — every value returned comes from the running page.
 */
import { type ChildProcess, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import {
  Cdp,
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

/** Where the pane's top block sat: its first words and its offset below the
 *  pane's top edge, in CSS pixels. */
export interface TopBlock {
  text: string;
  offset: number;
  scrollTop: number;
}

export interface ReturnReading {
  /** The block at the top when the reader left. */
  left: TopBlock;
  /** The block at the top once every image and frame had sized. */
  back: TopBlock;
  /** Images still without their bytes when the doc's text first painted on
   *  return — the control that late content really did land after it. */
  lateAtFirstPaint: number;
}

/** The three returns, the argument `returns`. */
export interface Returns {
  reload: ReturnReading;
  browserBack: ReturnReading;
  inAppBack: ReturnReading;
}

/** The line held against loading images, the argument `held`. */
export interface Held {
  /** A reload sent the moment the reader stopped scrolling, with the line
   *  parked part way down the pane rather than at its top edge. */
  fastReload: ReturnReading;
  /** A scroll the reader did not make by hand — an agent pointing, a
   *  follow — while the restored line is still pinned: `left` is where that
   *  scroll put the pane, `back` where it was after a frame above grew. */
  movedWhilePinned: ReturnReading;
}

const step = (what: string): void => {
  process.stderr.write(`[doc-scroll-return-driver] ${what}\n`);
};

async function until<T>(what: string, read: () => Promise<T | null>, ms = 40_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await read();
    if (v !== null && v !== undefined && v !== false) return v;
    await sleep(100);
  }
  throw new Error(`never happened: ${what}`);
}

/** A grey PNG, `w` by `h`: eight-bit greyscale, one filter byte a row. */
function png(w: number, h: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (b: Buffer): number => {
    let c = 0xffffffff;
    for (const x of b) c = (crcTable[(c ^ x) & 0xff] ?? 0) ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 0;
  const rows = Buffer.alloc((w + 1) * h, 0x80);
  for (let y = 0; y < h; y++) rows[y * (w + 1)] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** The framed page: blank until its "tiles" are in, then it tells the doc
 *  how tall it is — the way a map embed sizes itself. */
const MAP_PAGE = `<!doctype html><html><body style="margin:0">
<div style="height:100%;background:#cde">Saltmarsh map</div>
<script>
setTimeout(() => {
  window.parent.postMessage({ type: 'sfworks:height', height: 640 }, '*');
}, 500);
</script></body></html>`;

const IMAGES = 16;
const FRAMES = 4;
/** The least time the browser holds an image request back. */
const IMAGE_DELAY_MS = 600;

function docMarkdown(): string {
  const parts = ['# Harborlight trip notes', ''];
  for (let i = 1; i <= IMAGES; i++) {
    parts.push(`Riverbend section ${i} opens here, before its picture.`, '');
    parts.push(`![Riverbend view ${i}](img/view-${i}.png){width=220}`, '');
    parts.push(`Riverbend section ${i} closes here, after its picture.`, '');
    // Every frame sits above the line the reader leaves at.
    if (i % 2 === 0 && i <= FRAMES * 2) parts.push('::html{src="map/index.html"}', '');
  }
  parts.push('Saltmarsh appendix at the foot.', '');
  return parts.join('\n');
}

/** The pane's top block: the first block that begins on screen, as the
 *  reading hold picks it. Every read here is of the editor, never the text
 *  painted ahead of it (`doc/prose-paint.ts`), which carries the same
 *  `ProseMirror` class and the same images. */
const TOP_BLOCK = `(() => {
  const pane = document.getElementById('editor');
  const pm = pane && pane.querySelector('.ProseMirror:not(.doc-first-paint)');
  if (!pane || !pm) return null;
  const top = pane.getBoundingClientRect().top;
  for (const b of pm.children) {
    const r = b.getBoundingClientRect();
    if (r.height <= 0 || r.top < top - 1) continue;
    return { text: (b.textContent || '').trim().slice(0, 60), offset: r.top - top, scrollTop: pane.scrollTop };
  }
  return null;
})()`;

/** How much late content is still to land: images without bytes and frames
 *  still at their default height. */
const LATE = `(() => {
  const pm = document.querySelector('#editor .ProseMirror:not(.doc-first-paint)');
  if (!pm) return -1;
  const imgs = [...pm.querySelectorAll('img')];
  const frames = [...pm.querySelectorAll('iframe[data-embed-files]')];
  if (imgs.length < ${IMAGES} || frames.length < ${FRAMES}) return -1;
  return imgs.filter((i) => !i.complete || i.naturalWidth === 0).length;
})()`;

const FRAME_HEIGHTS = `[...document.querySelectorAll('#editor iframe[data-embed-files]')].map((f) => f.style.height).join()`;

const TARGET = 'Riverbend section 11 opens';

let browser: { proc: ChildProcess; profile: string } | undefined;

async function main(): Promise<void> {
  const width = Number(process.env.SCROLL_RETURN_WIDTH ?? 1180);
  const height = Number(process.env.SCROLL_RETURN_HEIGHT ?? 820);
  const dir = mkdtempSync(join(tmpdir(), 'doc-scroll-return-'));
  let handle: ServerHandle | undefined;
  try {
    step('build the doc bundle');
    const appDist = join(dir, 'app');
    const built = spawnSync(
      'bun',
      ['run', join(import.meta.dirname, '..', 'scripts', 'build.ts'), '--outdir', appDist],
      { encoding: 'utf8', timeout: 120_000 },
    );
    if (built.status !== 0) throw new Error(`doc bundle build failed:\n${built.stderr}`);
    const docDir = join(dir, 'harborlight');
    mkdirSync(join(docDir, 'img'), { recursive: true });
    mkdirSync(join(docDir, 'map'), { recursive: true });
    spawnSync('git', ['init', '-q'], { cwd: docDir });
    writeFileSync(join(docDir, 'trip.md'), docMarkdown());
    writeFileSync(join(docDir, 'other.md'), '# Saltmarsh other doc\n\nAlice and Bob.\n');
    for (let i = 1; i <= IMAGES; i++) {
      writeFileSync(join(docDir, 'img', `view-${i}.png`), png(400, 300));
    }
    writeFileSync(join(docDir, 'map', 'index.html'), MAP_PAGE);
    handle = createServer({
      port: 0,
      dataDir: join(dir, 'data'),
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
    const author = { id: 'agent-harborlight', name: 'Harborlight notes', kind: 'agent' };
    const ws = (
      (await post('/workspaces', { name: 'Harborlight', author })) as { workspace: { id: string } }
    ).workspace.id;
    const addDoc = async (docId: string, file: string): Promise<string> =>
      String(
        (
          await post(`/workspaces/${ws}/docs`, {
            docId,
            type: 'markdown',
            sourceUrl: join(docDir, file),
          })
        ).docId,
      );
    const tripId = await addDoc('trip', 'trip.md');
    const otherId = await addDoc('other', 'other.md');
    const tripUrl = `${base}/workspaces/${ws}/docs/${tripId}`;
    const otherPath = `/workspaces/${ws}/docs/${otherId}`;

    const b = await launchChrome(
      resolveChromeBin(undefined),
      (profile) => chromeLaunchArgs({ width, height }, profile),
      STARTUP_TIMEOUT_MS,
      `doc-scroll-return-${process.pid}`,
      (started) => {
        browser = started;
      },
    );
    const cdp = await Cdp.connect(await pageSocketUrl(b.port, STARTUP_TIMEOUT_MS));
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    // Every load fetches the images afresh, so each return waits on them.
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `try { localStorage.setItem('feedback-user-name', 'Alice'); } catch {}`,
    });
    // Hold every image back, so the doc's text paints first and the pictures
    // above the reader grow it afterwards.
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*/img/view-*' }] });
    // A delay alone lost to a slow runner: the pictures arrived while the
    // editor was still mounting, and there was nothing late left to count. So
    // a return also holds them (`leave`) until its text was seen (`firstPaint`).
    let imagesHeld = false;
    const waiting: Array<() => void> = [];
    cdp.on('Fetch.requestPaused', (p) => {
      const requestId = String(p.requestId);
      setTimeout(() => {
        const send = () => void cdp.send('Fetch.continueRequest', { requestId }).catch(() => {});
        if (imagesHeld) waiting.push(send);
        else send();
      }, IMAGE_DELAY_MS);
    });
    /** Leave by `go`, holding the pictures of the page it opens. Resolves once
     *  that page's document is there; its load event waits on the pictures. */
    const leave = async (go: () => Promise<unknown>): Promise<void> => {
      imagesHeld = true;
      const opened = cdp.once('Page.domContentEventFired');
      await go();
      await opened;
    };

    const late = async (): Promise<number> => Number(await cdp.evaluate(LATE));
    const top = async (): Promise<TopBlock> =>
      until('a top block', async () => (await cdp.evaluate(TOP_BLOCK)) as TopBlock | null);
    const settled = async (what: string): Promise<void> => {
      await until(what, async () => (await late()) === 0);
      // The frames size themselves a while after they load, and a lazy one
      // loads only once it nears the pane: wait for their heights to hold.
      let last = '';
      let still = 0;
      await until(`${what}: frames`, async () => {
        const now = String(await cdp.evaluate(FRAME_HEIGHTS));
        still = now === last ? still + 1 : 0;
        last = now;
        // A second past the map page's own delay.
        return still >= 15;
      });
      // Two frames, so the last resize has been laid out.
      await cdp.evaluate(
        'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))',
      );
    };
    /** Wait for the doc's text, then count what is still to land. */
    const firstPaint = async (): Promise<number> => {
      await until('the doc text', async () =>
        cdp.evaluate(
          `[...document.querySelectorAll('#editor .ProseMirror:not(.doc-first-paint) > *')].some((b) => (b.textContent || '').includes('section 16 closes'))`,
        ),
      );
      // The editor's images, not the text painted ahead of it: until all
      // sixteen are drawn there is nothing to count yet.
      const n = await until('the images drawn', async () => {
        const now = await late();
        return now >= 0 ? now : null;
      });
      imagesHeld = false;
      for (const send of waiting.splice(0)) send();
      return n;
    };

    /** Scroll so the target block sits at the pane's top, as a reader would. */
    const scrollTo = (target: string, below: number): Promise<unknown> =>
      cdp.evaluate(`(() => {
        const pane = document.getElementById('editor');
        const b = [...pane.querySelectorAll('.ProseMirror:not(.doc-first-paint) > *')].find((x) => (x.textContent || '').includes(${JSON.stringify(target)}));
        pane.scrollTop += b.getBoundingClientRect().top - pane.getBoundingClientRect().top - ${below};
      })()`);
    const readTo = async (target = TARGET, below = 0): Promise<TopBlock> => {
      await scrollTo(target, below);
      await sleep(400);
      return top();
    };

    step('open the doc');
    const firstLoad = cdp.once('Page.loadEventFired');
    await cdp.send('Page.navigate', { url: tripUrl });
    await firstLoad;
    await firstPaint();
    await settled('the first load to settle');

    const returns = async (): Promise<Returns> => {
      step('reload');
      let left = await readTo();
      await leave(() => cdp.send('Page.reload', {}));
      let lateN = await firstPaint();
      await settled('the reload to settle');
      await sleep(500);
      const reload: ReturnReading = { left, back: await top(), lateAtFirstPaint: lateN };

      step('browser back from another page');
      left = await readTo();
      const loaded = cdp.once('Page.loadEventFired');
      await cdp.send('Page.navigate', { url: `${base}/workspaces/${ws}` });
      await loaded;
      await sleep(1000);
      await leave(() => cdp.evaluate('history.back()'));
      lateN = await firstPaint();
      await settled('the browser back to settle');
      await sleep(500);
      const browserBack: ReturnReading = { left, back: await top(), lateAtFirstPaint: lateN };

      step('in-app back from another doc');
      left = await readTo();
      await cdp.evaluate(`(() => {
      history.pushState(null, '', ${JSON.stringify(otherPath)});
      dispatchEvent(new PopStateEvent('popstate'));
    })()`);
      await until('the other doc', async () =>
        cdp.evaluate(
          `(document.querySelector('#editor .ProseMirror:not(.doc-first-paint)')?.textContent || '').includes('Alice and Bob')`,
        ),
      );
      await sleep(800);
      imagesHeld = true;
      await cdp.evaluate('history.back()');
      lateN = await firstPaint();
      await settled('the in-app back to settle');
      await sleep(500);
      const inAppBack: ReturnReading = { left, back: await top(), lateAtFirstPaint: lateN };
      return { reload, browserBack, inAppBack };
    };

    const held = async (): Promise<Held> => {
      step('reload at once, the line part way down');
      await readTo();
      await scrollTo(TARGET, 120);
      let left = (await cdp.evaluate(TOP_BLOCK)) as TopBlock;
      await leave(() => cdp.send('Page.reload', {}));
      let lateN = await firstPaint();
      await settled('the fast reload to settle');
      await sleep(500);
      const fastReload: ReturnReading = { left, back: await top(), lateAtFirstPaint: lateN };

      step('a scroll the page makes while the line is pinned');
      await readTo();
      await leave(() => cdp.send('Page.reload', {}));
      lateN = await firstPaint();
      // Everything loads first, well inside the pin's 20s: a script scroll in
      // the same frame as a burst of image loads is a race the reading hold
      // loses on its own (it re-reads the line against the grown layout), and
      // CI's runner hit it. With nothing else moving, the scroll below is the
      // only thing that can release the pin.
      await settled('the reload to settle before the move');
      // Move the pane the way an agent's point does: by script, with no
      // pointer and no wheel.
      await scrollTo('Riverbend section 14 opens', 0);
      await cdp.evaluate(
        'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))',
      );
      left = await top();
      // Then something above grows, as a frame does when it posts a new
      // height. A pin still holding would answer by pulling the pane back.
      await cdp.evaluate(`(() => {
      const f = document.querySelector('#editor iframe[data-embed-files]');
      f.style.height = (parseFloat(f.style.height) + 100) + 'px';
    })()`);
      await cdp.evaluate(
        'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))',
      );
      await sleep(300);
      const movedWhilePinned: ReturnReading = { left, back: await top(), lateAtFirstPaint: lateN };

      return { fastReload, movedWhilePinned };
    };

    const run = process.argv[2] === 'held' ? await held() : await returns();
    cdp.close();
    process.stdout.write(`\n${JSON.stringify(run)}\n`);
  } finally {
    if (browser) await stopBrowser(browser.proc, browser.profile);
    await handle?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

setTimeout(() => {
  step('gave up after 170s');
  const b = browser;
  void (b ? stopBrowser(b.proc, b.profile) : Promise.resolve()).finally(() => process.exit(3));
}, 170_000).unref();
if (process.argv[2] !== 'returns' && process.argv[2] !== 'held') {
  step(`name one set: returns, held; got ${process.argv[2] ?? 'none'}`);
  process.exit(2);
}
await main();
process.exit(0);
