#!/usr/bin/env bun
/**
 * How long after an outside write to a doc's file the open page says so, in
 * headless Chromium against a real server at its production timings.
 * A measurement, run by `file-conflict-time.yml` on its own branch.
 *
 * Both ends are `Date.now()` on one machine: the write returning in this
 * process, and a MutationObserver in the page seeing the notice added. The
 * server's own steps are read by wrapping its methods, which changes none.
 */
import { type ChildProcess, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
import { DOC_STORE_TIMINGS } from '../../server/src/doc-store-timings.ts';
import { type ServerHandle, createServer } from '../../server/src/server.ts';

const TRIALS = Number(process.env.TRIALS ?? 30);
const LINES = Array.from({ length: 40 }, (_, i) => `Harborlight line ${i + 1}.`);
const DOC = `# Riverbend ferry notes\n\n${LINES.join('\n\n')}\n`;

const step = (what: string): void => {
  process.stderr.write(`[file-conflict-time] ${what}\n`);
};

async function until<T>(what: string, read: () => Promise<T | null> | T | null): Promise<T> {
  const end = Date.now() + 30_000;
  while (Date.now() < end) {
    const v = await read();
    if (v !== null && v !== undefined && v !== false) return v;
    await sleep(50);
  }
  throw new Error(`never happened: ${what}`);
}

/** When each step of one conflict happened, by `Date.now()`. */
type Marks = {
  written: number;
  lastKey: number;
  seen?: number;
  read?: number;
  told?: number;
  by?: 'poll' | 'save';
};
type PageMarks = { frame: number | null; up: number | null; paint: number | null; count: number };
type Row = Marks & PageMarks;

const PAGE = `(() => {
  try { localStorage.setItem('feedback-user-name', 'Alice'); } catch {}
  window.__t = { frame: null, up: null, paint: null, count: 0 };
  const Real = window.WebSocket;
  window.WebSocket = class extends Real {
    constructor(...a) {
      super(...a);
      this.addEventListener('message', (e) => {
        const now = Date.now();
        if (e.data instanceof ArrayBuffer && new Uint8Array(e.data)[0] === 5) window.__t.frame ??= now;
      });
    }
  };
  new MutationObserver((all) => {
    const now = Date.now();
    for (const m of all) for (const n of m.addedNodes) {
      if (!(n instanceof Element) || !(n.matches('.file-conflict') || n.querySelector('.file-conflict'))) continue;
      const t = window.__t;
      t.count++;
      if (t.up !== null) continue;
      t.up = now;
      requestAnimationFrame(() => { t.paint = Date.now(); });
    }
  }).observe(document, { childList: true, subtree: true });
})()`;

const median = (v: number[]): number => {
  const s = [...v].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? (s[m] ?? 0) : ((s[m - 1] ?? 0) + (s[m] ?? 0)) / 2;
};

let browser: { proc: ChildProcess; profile: string } | undefined;

async function main(): Promise<void> {
  if (process.env.CW_TEST_TIMING_SCALE !== undefined) throw new Error('timings are scaled');
  console.log(`timings ${JSON.stringify(DOC_STORE_TIMINGS)}`);
  const dir = mkdtempSync(join(tmpdir(), 'file-conflict-'));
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
    const server = createServer({
      port: 0,
      dataDir: join(dir, 'data'),
      markdownAppDistDir: appDist,
      requireSignInToWrite: false,
    });
    handle = server;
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
    // In a repository, as a bound doc usually is: the server asks git about
    // the bytes it writes over.
    const repo = join(dir, 'notes');
    mkdirSync(repo);
    const file = join(repo, 'ferry-notes.md');
    writeFileSync(file, DOC);
    for (const args of [
      ['init', '-q'],
      ['add', '.'],
      ['-c', 'user.name=Alice', '-c', 'user.email=user@example.com', 'commit', '-qm', 'notes'],
    ]) {
      if (spawnSync('git', args, { cwd: repo }).status !== 0) throw new Error(`git ${args[0]}`);
    }
    const ws = (
      (await post('/workspaces', { name: 'Harborlight' })) as { workspace: { id: string } }
    ).workspace.id;
    const docId = String(
      (
        await post(`/workspaces/${ws}/docs`, {
          docId: 'ferry-notes',
          type: 'markdown',
          sourceUrl: file,
        })
      ).docId,
    );

    const b = await launchChrome(
      resolveChromeBin(undefined),
      (profile) => chromeLaunchArgs({ width: 1180, height: 820 }, profile),
      STARTUP_TIMEOUT_MS,
      `file-conflict-time-${process.pid}`,
      (started) => {
        browser = started;
      },
    );
    const cdp = await Cdp.connect(await pageSocketUrl(b.port, STARTUP_TIMEOUT_MS));
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: PAGE });
    const loaded = cdp.once('Page.loadEventFired');
    await cdp.send('Page.navigate', { url: `${base}/workspaces/${ws}/docs/${docId}` });
    await loaded;
    await until('the doc, saved and editable', async () =>
      (await cdp.evaluate(`(() => {
        const pm = document.querySelector('#editor .ProseMirror');
        return pm?.getAttribute('contenteditable') === 'true' &&
          pm.textContent.includes('Harborlight line 40') &&
          (document.getElementById('save-state')?.textContent ?? '').includes('saved');
      })()`))
        ? true
        : null,
    );

    // The two clocks, by the evaluate with the shortest round trip.
    let clock = { trip: Number.POSITIVE_INFINITY, off: 0 };
    for (let i = 0; i < 40; i++) {
      const a = Date.now();
      const p = (await cdp.evaluate('Date.now()')) as number;
      const b2 = Date.now();
      if (b2 - a < clock.trip) clock = { trip: b2 - a, off: p - (a + b2) / 2 };
    }
    console.log(`page clock minus server clock ${clock.off}ms, round trip ${clock.trip}ms`);

    // biome-ignore lint/suspicious/noExplicitAny: wraps private methods, to time them
    const bindings = server.docStore.bindings as any;
    let now: Marks | null = null;
    const { applyPolledStat, reconcileFromDisk } = bindings;
    bindings.applyPolledStat = function (id: string, b3: never, mtime: number, size: number) {
      const { writeInFlight, lastMtimeMs, lastSize } = b3 as Record<string, unknown>;
      if (now && !writeInFlight && (mtime !== lastMtimeMs || size !== lastSize))
        now.seen ??= Date.now();
      return applyPolledStat.call(this, id, b3, mtime, size);
    };
    bindings.reconcileFromDisk = function (doc: never, b3: never, pre?: unknown) {
      if (now && now.read === undefined) {
        now.read = Date.now();
        now.by = pre ? 'poll' : 'save';
      }
      return reconcileFromDisk.call(this, doc, b3, pre);
    };
    const { tellFileConflict } = bindings.p;
    bindings.p.tellFileConflict = function (...args: unknown[]) {
      if (now) now.told ??= Date.now();
      return tellFileConflict.apply(this, args);
    };

    let lastKey = 0;
    const key = async (text: string) => {
      await cdp.send('Input.insertText', { text });
      lastKey = Date.now();
    };
    const page = async () => (await cdp.evaluate('window.__t')) as PageMarks;

    const conflict = async (typing: boolean, n: number): Promise<Row> => {
      await cdp.evaluate(`(() => {
        document.querySelector('.file-conflict button')?.click();
        window.__t = { frame: null, up: null, paint: null, count: 0 };
        const p = [...document.querySelectorAll('#editor .ProseMirror p')][8];
        document.querySelector('#editor .ProseMirror').focus({ preventScroll: true });
        const s = getSelection();
        s.selectAllChildren(p);
        s.collapseToEnd();
      })()`);
      const tag = `${typing ? 'a' : 'b'}${n}`;
      await key(` ${tag}`);
      await until('the tag in the file', () => readFileSync(file, 'utf8').includes(tag) || null);
      await until('nothing waiting', () =>
        server.docStore.bindings.hasPendingWrite(docId) ? null : true,
      );
      // Anywhere in the server's half-second round of file checks.
      await sleep(Math.random() * 500);
      let stop = false;
      let keys: Promise<void> = Promise.resolve();
      if (typing) {
        keys = (async () => {
          while (!stop) {
            await key('x');
            await sleep(100);
          }
        })();
        await sleep(1500 + Math.random() * 500);
      } else {
        await key('x');
      }
      while (!server.docStore.bindings.hasPendingWrite(docId)) await sleep(1);
      const text = `${readFileSync(file, 'utf8')}\nSaltmarsh version ${tag}\n`;
      writeFileSync(file, text);
      const mine: Marks = { written: Date.now(), lastKey };
      now = mine;
      const seen = await until('the notice', async () => {
        const t = await page();
        return t.paint === null ? null : t;
      });
      now = null;
      stop = true;
      await keys;
      await until('the edit back in the file', () => {
        const f = readFileSync(file, 'utf8');
        return !f.includes('Saltmarsh') && !server.docStore.bindings.hasPendingWrite(docId);
      });
      const { count } = await page();
      return { ...mine, ...seen, count };
    };

    const halves: Record<'typing' | 'after a key', Row[]> = { typing: [], 'after a key': [] };
    for (let i = 0; i < TRIALS; i++) {
      halves.typing.push(await conflict(true, i));
      halves['after a key'].push(await conflict(false, i));
    }
    for (const [name, rows] of Object.entries(halves)) {
      const total = rows.map((r) => (r.up ?? 0) - r.written);
      console.log(`\n## ${name}: ${rows.length} conflicts`);
      console.log(
        `median ${median(total)} slowest ${Math.max(...total)} fastest ${Math.min(...total)}`,
      );
      console.log(`every value: ${total.join(' ')}`);
      console.log(
        'total | key->write | write->seen | seen->read | read->told | told->frame | frame->notice | notice->paint | by | notices',
      );
      const cols = rows.map((r) => [
        (r.up ?? 0) - r.written,
        r.written - r.lastKey,
        (r.seen ?? Number.NaN) - r.written,
        (r.read ?? Number.NaN) - (r.seen ?? Number.NaN),
        (r.told ?? Number.NaN) - (r.read ?? Number.NaN),
        (r.frame ?? Number.NaN) - (r.told ?? Number.NaN),
        (r.up ?? 0) - (r.frame ?? Number.NaN),
        (r.paint ?? 0) - (r.up ?? 0),
      ]);
      cols.forEach((c, i) => console.log(`${c.join(' | ')} | ${rows[i]?.by} | ${rows[i]?.count}`));
      const at = (f: (v: number[]) => number) =>
        (cols[0] ?? []).map((_, i) => f(cols.map((c) => c[i] ?? 0))).join(' | ');
      console.log(`median: ${at(median)}\nslowest: ${at((v) => Math.max(...v))}`);
    }
    cdp.close();
  } finally {
    if (browser) await stopBrowser(browser.proc, browser.profile);
    await handle?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

await main();
process.exit(0);
