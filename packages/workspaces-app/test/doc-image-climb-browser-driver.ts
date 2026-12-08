#!/usr/bin/env bun
/**
 * A doc bound alone from `sub/` of a git checkout names two images by `../`
 * paths: one inside the checkout, one above it. The real doc page opens in
 * headless Chromium against a real server and the real doc bundle, and this
 * reads, for each picture, every HTTP status the browser received for it and
 * whether it decoded.
 *
 * Spawned by `doc-image-climb-browser.test.ts`, which reads the JSON it prints.
 *
 * audit: no-text — every value returned comes from the running page.
 */
import { type ChildProcess, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import { tinyPng } from '../../server/test/tiny-png.ts';

/** The inside picture's own size, so a natural width names which file decoded. */
const INSIDE_PX = { width: 7, height: 5 };

export interface ImageLoad {
  /** The `src` the page set, which carries the climb as `?up=<n>`. */
  src: string;
  /** Every HTTP status the browser received for this picture, retries included. */
  statuses: number[];
  natural: number;
  /** Whether `img.decode()` resolved. */
  decoded: boolean;
}

export interface ImageClimbReading {
  /** The inside file's pixel width, which its natural width must match. */
  insideFileWidth: number;
  /** `![](../images/inside.png)`: one folder up, inside the checkout. */
  inside: ImageLoad;
  /** `![](../../outside.png)`: two folders up, above the checkout. */
  outside: ImageLoad;
}

const step = (what: string): void => {
  process.stderr.write(`[doc-image-climb-driver] ${what}\n`);
};

async function until<T>(what: string, read: () => Promise<T | null>, ms = 40_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await read();
    if (v !== null && v !== undefined) return v;
    await sleep(100);
  }
  throw new Error(`never happened: ${what}`);
}

/** The picture's `src`, natural width and decode result, or null until it has settled. */
const readImg = (alt: string) => `(async () => {
  const img = document.querySelector('#editor > .ProseMirror img[alt="${alt}"]');
  if (!img || !img.complete) return null;
  const decoded = await img.decode().then(() => true, () => false);
  return { src: img.getAttribute('src'), natural: img.naturalWidth, decoded };
})()`;

let browser: { proc: ChildProcess; profile: string } | undefined;
/** The scratch folder, removed on the guard's exit as well as main's. */
let scratch: string | undefined;

async function main(): Promise<void> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'doc-image-climb-')));
  scratch = dir;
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

    // dir/outside.png sits above the checkout; dir/riverbend is the checkout.
    writeFileSync(join(dir, 'outside.png'), tinyPng(40, 9, 9));
    const checkout = join(dir, 'riverbend');
    mkdirSync(join(checkout, 'sub'), { recursive: true });
    mkdirSync(join(checkout, 'images'), { recursive: true });
    if (spawnSync('git', ['init', '-q'], { cwd: checkout }).status !== 0)
      throw new Error('git init failed');
    writeFileSync(
      join(checkout, 'images', 'inside.png'),
      tinyPng(200, INSIDE_PX.width, INSIDE_PX.height),
    );
    writeFileSync(
      join(checkout, 'sub', 'ferry.md'),
      [
        '# Riverbend ferry',
        '![inside](../images/inside.png)',
        '![outside](../../outside.png)',
        'Saltmarsh notes below.',
        '',
      ].join('\n\n'),
    );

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
    const author = { id: 'agent-riverbend', name: 'Riverbend notes', kind: 'agent' };
    const ws = (
      (await post('/workspaces', { name: 'Riverbend', author })) as { workspace: { id: string } }
    ).workspace.id;
    const docId = String(
      (
        await post(`/workspaces/${ws}/docs`, {
          docId: 'ferry',
          type: 'markdown',
          sourceUrl: join(checkout, 'sub', 'ferry.md'),
        })
      ).docId,
    );

    const b = await launchChrome(
      resolveChromeBin(undefined),
      (profile) => chromeLaunchArgs({ width: 1180, height: 820 }, profile),
      STARTUP_TIMEOUT_MS,
      `doc-image-climb-${process.pid}`,
      (started) => {
        browser = started;
      },
    );
    const cdp = await Cdp.connect(await pageSocketUrl(b.port, STARTUP_TIMEOUT_MS));
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
    const statuses = { inside: [] as number[], outside: [] as number[] };
    cdp.on('Network.responseReceived', (params) => {
      const res = params.response as { url: string; status: number };
      const path = new URL(res.url).pathname;
      if (!path.includes('/assets/')) return;
      if (path.endsWith('/inside.png')) statuses.inside.push(res.status);
      if (path.endsWith('/outside.png')) statuses.outside.push(res.status);
    });
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `try { localStorage.setItem('feedback-user-name', 'Alice'); } catch {}`,
    });
    step('open the doc at 1180x820');
    const loaded = cdp.once('Page.loadEventFired');
    await cdp.send('Page.navigate', { url: `${base}/workspaces/${ws}/docs/${docId}` });
    await loaded;

    type Seen = Omit<ImageLoad, 'statuses'>;
    // Settled means it decoded; a picture that never does fails on the timeout.
    const insideSeen = (await until('the inside image decoded', async () => {
      const s = (await cdp.evaluate(readImg('inside'))) as Seen | null;
      return s && s.natural > 0 ? s : null;
    })) as Seen;
    // A refused picture is retried each second; two refusals show it stays refused.
    const outsideSeen = (await until('the outside image was answered twice', async () => {
      const s = (await cdp.evaluate(readImg('outside'))) as Seen | null;
      return s && statuses.outside.length >= 2 ? s : null;
    })) as Seen;
    cdp.close();
    const reading: ImageClimbReading = {
      insideFileWidth: INSIDE_PX.width,
      inside: { ...insideSeen, statuses: [...statuses.inside] },
      outside: { ...outsideSeen, statuses: [...statuses.outside] },
    };
    process.stdout.write(`\n${JSON.stringify(reading)}\n`);
  } finally {
    if (browser) await stopBrowser(browser.proc, browser.profile);
    await handle?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

setTimeout(() => {
  // Above the worst case: a 120s build plus two 40s waits.
  step('gave up after 230s');
  const b = browser;
  void (b ? stopBrowser(b.proc, b.profile) : Promise.resolve()).finally(() => {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
    process.exit(3);
  });
}, 230_000).unref();
await main();
process.exit(0);
