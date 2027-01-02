#!/usr/bin/env bun
/**
 * A board opened again on a device that kept its copy, in headless Chromium
 * against a real server and the real bundle.
 *
 * While `held`, nothing of the board's data reaches the page: its early copy
 * is not asked for and its socket's messages wait. What shows then came from
 * the device. Four visits: tasks changed while the board was closed; the
 * server rebuilt the board's doc in between; another person on the same
 * browser; and a sign-out.
 *
 * Who is signed in is the page's `/api/auth/session` answer, given by the
 * probe, so no account is needed.
 *
 * Spawned by `board-device-copy-browser.test.ts`, which reads the JSON.
 */
import { type ChildProcess, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as Y from 'yjs';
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
import { buildWidget } from '../../widget/test/frame-driver-kit.ts';
import type { DeviceCopyRun, Visit } from './board-device-copy-browser-reading.ts';

const TITLES = [
  'Survey the pilings',
  'Survey the ferry steps',
  'Paint the ferry',
  'Order new rope',
  'Order new chain',
  'Hang the Riverbend sign',
];

const step = (what: string): void => {
  process.stderr.write(`[board-device-copy-driver] ${what}\n`);
};

async function until<T>(what: string, read: () => Promise<T | null>, ms = 40_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await read().catch(() => null);
    if (v !== null) return v;
    await sleep(100);
  }
  throw new Error(`never happened: ${what}`);
}

/** Installed before the page's own scripts. */
const PROBE = `(() => {
  if (window.top !== window || location.protocol === 'about:') return;
  // In cookies, because a sign-out clears the page's storage.
  const kept = {
    getItem: (k) => document.cookie.split('; ').find((c) => c.startsWith(k + '='))?.slice(k.length + 1) || null,
    setItem: (k, v) => { document.cookie = k + '=' + v + '; Path=/'; },
    removeItem: (k) => { document.cookie = k + '=; Max-Age=0; Path=/'; },
  };
  window.__cwNotes = kept;
  localStorage.setItem('feedback-user-name', 'Alice');
  kept.setItem('cw-test-documents', String(Number(kept.getItem('cw-test-documents') ?? 0) + 1));
  const titles = ${JSON.stringify(TITLES)};
  const w = window.__cwHeld = { held: kept.getItem('cw-test-hold') === '1', saw: [], waiting: [] };
  w.shown = () => {
    const text = document.getElementById('board')?.textContent ?? '';
    return titles.filter((t) => text.includes(t));
  };
  w.release = () => {
    w.held = false;
    for (const go of w.waiting.splice(0)) go();
  };
  new MutationObserver(() => {
    if (!w.held) return;
    for (const t of w.shown()) if (!w.saw.includes(t)) w.saw.push(t);
  }).observe(document, { subtree: true, childList: true, characterData: true });
  const real = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (url.pathname === '/api/auth/session') {
      const who = kept.getItem('cw-test-who');
      return Response.json(who
        ? { authenticated: true, canWrite: true, user: { id: 'u-' + who.toLowerCase(), name: who } }
        : { authenticated: false, canWrite: true });
    }
    if (url.pathname === '/api/auth/logout') kept.removeItem('cw-test-who');
    if (w.held && url.searchParams.get('snapshot') === '1') {
      await new Promise((go) => w.waiting.push(go));
    }
    return real(input, init);
  };
  const Real = window.WebSocket;
  window.WebSocket = class extends Real {
    constructor(url, protocols) {
      super(url, protocols);
      if (!/\\/workspaces\\/[^/]+\\/y$/.test(new URL(url, location.href).pathname)) return;
      // First to hear each message, so it can keep it from the client.
      this.addEventListener('message', (ev) => {
        if (!w.held) return;
        ev.stopImmediatePropagation();
        w.waiting.push(() => this.dispatchEvent(new MessageEvent('message', { data: ev.data })));
      });
    }
  };
})();`;

let browser: { proc: ChildProcess; profile: string } | undefined;

/** What the server's own compaction does to a board's doc: the same rows in
 *  a new doc, whose history shares nothing with the old. */
function rebuild(file: string): void {
  const old = new Y.Doc();
  Y.applyUpdate(old, readFileSync(file));
  const names = [...old.share.keys()];
  const rebuilt = new Y.Doc();
  rebuilt.transact(() => {
    for (const name of names) {
      const to = rebuilt.getMap(name);
      old.getMap(name).forEach((value, key) => void to.set(key, value));
    }
  });
  writeFileSync(file, Y.encodeStateAsUpdate(rebuilt));
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'board-device-copy-'));
  let handle: ServerHandle | undefined;
  try {
    const widgetDist = join(dir, 'widget');
    await buildWidget(widgetDist);
    const appDist = join(dir, 'app');
    const built = spawnSync(
      'bun',
      ['run', join(import.meta.dirname, '..', 'scripts', 'build.ts'), '--outdir', appDist],
      { encoding: 'utf8', timeout: 120_000 },
    );
    if (built.status !== 0) throw new Error(`app build failed:\n${built.stderr}`);
    const dataDir = join(dir, 'data');
    const serve = (port: number) =>
      createServer({
        port,
        dataDir,
        widgetDistDir: widgetDist,
        markdownAppDistDir: appDist,
        requireSignInToWrite: false,
      });
    handle = serve(0);
    const { port } = handle;
    const base = `http://127.0.0.1:${port}`;
    const author = { id: 'agent-harborlight', name: 'Harborlight notes', kind: 'agent' };
    const post = async (path: string, payload: object) => {
      const res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...payload, author }),
      });
      if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
      return (await res.json()) as Record<string, unknown>;
    };
    const ws = (
      (await post('/workspaces', { name: 'Harborlight' })) as { workspace: { id: string } }
    ).workspace.id;
    const add = async (title: string): Promise<string> => {
      const body = 'Alice can cross the harbour so that she is home by dark.';
      const made = await post(`/workspaces/${ws}/tasks`, { title, body });
      return (made as { task: { id: string } }).task.id;
    };
    const pilings = await add('Survey the pilings');
    const ferry = await add('Paint the ferry');
    const rope = await add('Order new rope');
    /** Which client ids the server's doc is made of. */
    const buildOf = async (): Promise<number[]> => {
      const res = await fetch(`${base}/workspaces/${ws}/y?snapshot=1`);
      const sv = Y.encodeStateVectorFromUpdate(new Uint8Array(await res.arrayBuffer()));
      return [...Y.decodeStateVector(sv).keys()];
    };

    const b = await launchChrome(
      resolveChromeBin(undefined),
      (profile) => chromeLaunchArgs({ width: 1180, height: 820 }, profile),
      STARTUP_TIMEOUT_MS,
      `board-device-copy-${process.pid}`,
      (started) => {
        browser = started;
      },
    );
    const cdp = await Cdp.connect(await pageSocketUrl(b.port, STARTUP_TIMEOUT_MS));
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: PROBE });
    const evaluate = <T>(expression: string) => cdp.evaluate(expression) as Promise<T>;
    const go = async (url: string) => {
      const loaded = cdp.once('Page.loadEventFired');
      await cdp.send('Page.navigate', { url });
      await loaded;
    };
    const board = `${base}/workspaces/${ws}/tasks`;
    const shown = () => evaluate<string[]>('window.__cwHeld.shown()');
    const documents = async () =>
      Number(await evaluate(`window.__cwNotes.getItem('cw-test-documents')`));
    /** The copy of this board on the device: whose, and when it was written. */
    const kept = async (): Promise<{ who: string; savedAt: number } | null> => {
      const raw = await evaluate<string>(`new Promise((r) => {
        const o = indexedDB.open('cw-doc-cache');
        o.onsuccess = () => {
          if (!o.result.objectStoreNames.contains('docs')) return r('null');
          const g = o.result.transaction('docs').objectStore('docs').get(${JSON.stringify(`ws:${ws}`)});
          g.onsuccess = () => {
            const c = g.result;
            o.result.close();
            r(JSON.stringify(c ? { who: c.who, savedAt: c.savedAt } : null));
          };
        };
      })`);
      return JSON.parse(raw);
    };
    const newerCopy = (than: number) =>
      until('a copy on the device', async () => {
        const c = await kept();
        return c && c.savedAt > than ? c : null;
      });
    /** Settings for the next document, from a page of the same origin. */
    const next = (who: string | null, hold: boolean) =>
      evaluate(`(() => {
        ${who === null ? '' : `window.__cwNotes.setItem('cw-test-who', ${JSON.stringify(who)});`}
        window.__cwNotes.setItem('cw-test-hold', ${hold ? "'1'" : "'0'"});
      })()`);
    const settledAs = (who: string) =>
      until(`the page to know it is ${who}`, async () =>
        (await evaluate(`localStorage.getItem('cw.docCache.who')`)) === who ? true : null,
      );
    const showing = (title: string) =>
      until(`"${title}" on screen`, async () => {
        const now = await shown();
        return now.includes(title) ? now : null;
      });
    /** Let the board's data through, and read the page either side of it. */
    const releaseAndRead = async (last: string): Promise<Visit> => {
      const docs = await documents();
      // The board's record is in and two frames have passed: a copy that was
      // going to show has shown.
      await until('the record', async () =>
        (await evaluate(`performance.getEntriesByType('resource')
          .some((r) => r.name.includes('?format=json') && r.responseEnd > 0)`))
          ? true
          : null,
      );
      await evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
      const saw = await evaluate<string[]>('(window.__cwHeld.release(), window.__cwHeld.saw)');
      const after = await showing(last);
      return { saw, after, reloads: (await documents()) - docs };
    };

    step('first visit, as Alice');
    await go(`${base}/api/auth/session`);
    await next('Alice', false);
    await go(board);
    await showing('Survey the pilings');
    const first = await newerCopy(0);

    step('change the tasks while the board is closed');
    await next('Alice', true);
    await go('about:blank');
    await post(`/workspaces/${ws}/tasks/${pilings}/title`, { title: 'Survey the ferry steps' });
    await post(`/workspaces/${ws}/tasks/${ferry}/archive`, {});
    await add('Hang the Riverbend sign');
    await go(board);
    await showing('Survey the pilings');
    const changed = await releaseAndRead('Hang the Riverbend sign');
    const report = await until('the load report', async () => {
      const res = await fetch(`${base}/workspaces/${ws}/load-reports`);
      const { reports } = (await res.json()) as { reports: Record<string, unknown>[] };
      return reports.find((r) => r.earlyCopy === 'device') ?? null;
    });
    const second = await newerCopy(first.savedAt);

    step("rebuild the board's doc while it is closed");
    await go('about:blank');
    const buildBefore = await buildOf();
    await handle.stop();
    rebuild(join(dataDir, `ws:${ws}.ydoc`));
    handle = serve(port);
    await post(`/workspaces/${ws}/tasks/${rope}/title`, { title: 'Order new chain' });
    const buildAfter = await buildOf();
    await go(board);
    await showing('Order new rope');
    const rebuilt = await releaseAndRead('Order new chain');
    await newerCopy(second.savedAt);

    step('Bob on the same browser');
    await next('Bob', true);
    await go(board);
    await settledAs('user:u-bob');
    const keptForBob = await kept();
    const bob = await releaseAndRead('Order new chain');

    step('Alice again, then her sign-out');
    await next('Alice', false);
    await go(board);
    await showing('Order new chain');
    const beforeSignOut = await until("Alice's copy", async () => {
      const c = await kept();
      return c?.who === 'user:u-alice' ? c : null;
    });
    await next(null, true);
    const docs = await documents();
    await evaluate(`document.getElementById('board-me').click()`);
    await until('the sign-out button', () =>
      evaluate<true | null>(`(() => {
        const b = document.querySelector('.board-me-signout');
        b?.click();
        return b ? true : null;
      })()`),
    );
    await until('the page after sign-out', async () => ((await documents()) > docs ? true : null));
    await settledAs('anon');
    const keptAfterSignOut = await kept();
    const signedOut = await releaseAndRead('Order new chain');
    cdp.close();

    const run: DeviceCopyRun = {
      changed,
      report,
      sharedClients: buildAfter.filter((id) => buildBefore.includes(id)),
      rebuilt,
      keptForBob,
      bob,
      beforeSignOut,
      keptAfterSignOut,
      signedOut,
    };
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
await main();
process.exit(0);
