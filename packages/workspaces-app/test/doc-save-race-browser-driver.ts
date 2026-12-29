#!/usr/bin/env bun
/**
 * A slow device reloads an offline doc right after typing, in headless
 * Chromium against a real server and the real doc bundle.
 *
 * The page keeps a copy of the doc in IndexedDB (doc-cache.ts). The reader
 * opens a doc online, the network is cut (the server stopped AND the page's
 * network emulated offline, proved by a fetch that answered online and fails
 * now), the CPU is slowed 25 times, they type and reload at once: well inside
 * the 800ms the copy's full save waits. The words have to be on the offline
 * page after the reload, and once the page reloads online they have to reach
 * the doc's file exactly once. Repeated for the part's tries
 * (`doc-save-race-parts.ts`), because it is a race. `SAVE_RACE_TRIES`
 * overrides the count per part, for a hand run only: the test files assert
 * each part's own count, so any other value fails them.
 *
 * A try whose reload went out after the window tested nothing: the full save
 * may have run first. So a slow runner is not failed for being slow. The try
 * is kept, marked outside the window, and run again with the CPU slowed less
 * (`SAVE_RACE_CPU` is where it starts, `MIN_CPU` the floor) until it lands
 * inside. Attempts are capped at `MAX_ATTEMPTS`; a run that used them up
 * with fewer than its tries inside the window fails the test.
 *
 * The file is counted again for every try after one wait past the last
 * try's landing, not after a wait per try: a second copy of an earlier try's
 * words would land on a later write-back, and every later try's reconnect and
 * the closing wait give it longer to show than its own wait did.
 *
 * Then it cuts the network once more, and, in the `identity` part only,
 * checks that a session answering as somebody else clears what the old
 * identity left in the copy, the appended edits included.
 *
 * Plays ONE part, named as its only argument (`bun <driver> tries`). Spawned
 * by `doc-save-race-{tries,more,identity}-browser.test.ts` through
 * `doc-save-race-cases.ts`, which read the JSON it prints.
 */
import { type ChildProcess, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
import { buildWidget } from '../../widget/test/frame-driver-kit.ts';
import { PERSIST_DELAY_MS } from '../src/doc-cache.ts';
import { watchSaves } from './doc-save-race-browser-diagnosis.ts';
import type { IdentityChange, SaveRaceRun, SaveRaceTry } from './doc-save-race-browser-reading.ts';
import {
  DOC_SAVE_RACE_PARTS,
  DOC_SAVE_RACE_PART_NAMES,
  isDocSaveRacePart,
} from './doc-save-race-parts.ts';
import { keptForOffline } from './offline-kept.ts';

const DOC = '# Saltmarsh field notes\n\nThe tide table for Harborlight.\n';
const TEXT = `document.querySelector('#editor .ProseMirror')?.textContent ?? ''`;
const PROBE = `fetch('/api/auth/session', { cache: 'no-store' }).then(() => 'reached', () => 'failed')`;
const SLOW_CPU = Math.max(2, Number(process.env.SAVE_RACE_CPU ?? 25) || 25);
/** The least a retry slows the CPU: below it the race is barely a race. */
const MIN_CPU = 4;
const PART = process.argv[2];
if (!isDocSaveRacePart(PART)) {
  process.stderr.write(
    `[doc-save-race-driver] name one part: ${DOC_SAVE_RACE_PART_NAMES.join(', ')}; got ${PART ?? 'none'}\n`,
  );
  process.exit(2);
}
const { tries: PART_TRIES, identity: CHECKS_IDENTITY } = DOC_SAVE_RACE_PARTS[PART];
const TRIES = Math.max(1, Number(process.env.SAVE_RACE_TRIES ?? PART_TRIES) || PART_TRIES);
const WORDS = ['slipway', 'jetty', 'mooring', 'breakwater', 'boathouse', 'lighthouse', 'buoy'];
/** After the last try's words land: room for a second copy's write-back. */
const SECOND_COPY_WAIT_MS = 2_500;
/** How long a run that failed keeps looking for missing words: past the 60s a
 *  file is paused for after a slow answer (`slow-fs.ts`). */
const LATE_WATCH_MS = 75_000;
/** Every try may be run twice more outside the window before the run stops. */
const MAX_ATTEMPTS = TRIES * 3;
/** Setup and the closing steps, plus room for every attempt (one takes ~6s
 *  here). Under the test's spawn timeout, so the browser is always stopped. */
const WATCHDOG_MS = 150_000 + MAX_ATTEMPTS * 20_000;

const step = (what: string): void => {
  process.stderr.write(`[doc-save-race-driver] ${what}\n`);
};

async function until<T>(
  what: string,
  read: () => Promise<T | null> | T | null,
  ms = 60_000,
): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await read();
    if (v !== null && v !== undefined) return v;
    await sleep(100);
  }
  throw new Error(`never happened: ${what}`);
}

const count = (hay: string, needle: string): number => hay.split(needle).length - 1;

let browser: { proc: ChildProcess; profile: string } | undefined;

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'doc-save-race-'));
  let handle: ServerHandle | undefined;
  try {
    const widgetDist = join(dir, 'widget');
    await buildWidget(widgetDist);
    step('build the doc bundle');
    const appDist = join(dir, 'app');
    const built = spawnSync(
      'bun',
      ['run', join(import.meta.dirname, '..', 'scripts', 'build.ts'), '--outdir', appDist],
      { encoding: 'utf8', timeout: 120_000 },
    );
    if (built.status !== 0) throw new Error(`doc bundle build failed:\n${built.stderr}`);
    const serve = (port: number) =>
      createServer({
        port,
        dataDir: join(dir, 'data'),
        widgetDistDir: widgetDist,
        markdownAppDistDir: appDist,
        requireSignInToWrite: false,
      });
    handle = serve(0);
    const port = handle.port;
    const base = `http://127.0.0.1:${port}`;
    const post = async (path: string, payload: unknown) => {
      const res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
      return (await res.json()) as Record<string, unknown>;
    };
    const file = join(dir, 'field-notes.md');
    writeFileSync(file, DOC);
    const author = { id: 'agent-harborlight', name: 'Harborlight notes', kind: 'agent' };
    const ws = (
      (await post('/workspaces', { name: 'Harborlight', author })) as { workspace: { id: string } }
    ).workspace.id;
    const docId = String(
      (
        await post(`/workspaces/${ws}/docs`, {
          docId: 'field-notes',
          type: 'markdown',
          sourceUrl: file,
        })
      ).docId,
    );
    const url = `${base}/workspaces/${ws}/docs/${docId}`;

    const b = await launchChrome(
      resolveChromeBin(undefined),
      (profile) => chromeLaunchArgs({ width: 1180, height: 820 }, profile),
      STARTUP_TIMEOUT_MS,
      `doc-save-race-${process.pid}`,
      (started) => {
        browser = started;
      },
    );
    const cdp = await Cdp.connect(await pageSocketUrl(b.port, STARTUP_TIMEOUT_MS));
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `try { localStorage.setItem('feedback-user-name', 'Alice'); } catch {}`,
    });
    cdp.on('Page.javascriptDialogOpening', () => {
      void cdp.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
    });
    const saves = watchSaves({
      cdp,
      server: () => handle,
      docId,
      dataDir: join(dir, 'data'),
      file,
    });
    const text = async () => String(await cdp.evaluate(TEXT));
    const load = async (go: () => Promise<unknown>) => {
      const loaded = cdp.once('Page.loadEventFired');
      await go();
      await Promise.race([loaded, sleep(60_000)]);
    };
    const showsDoc = () =>
      until('the doc', async () => ((await text()).includes('tide table') ? true : null));
    const net = (offline: boolean) =>
      cdp.send('Network.emulateNetworkConditions', {
        offline,
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: -1,
      });
    const cpu = (rate: number) => cdp.send('Emulation.setCPUThrottlingRate', { rate });
    /** When the doc's copy was last written in full, or 0 for none. */
    const copySavedAt = async (): Promise<number> =>
      Number(
        await cdp.evaluate(`new Promise((r) => {
          const o = indexedDB.open('cw-doc-cache');
          o.onsuccess = () => {
            const d = o.result;
            if (!d.objectStoreNames.contains('docs')) return r(0);
            const g = d.transaction('docs').objectStore('docs').get(${JSON.stringify(docId)});
            g.onsuccess = () => r(g.result?.savedAt ?? 0);
            g.onerror = () => r(0);
          };
          o.onerror = () => r(0);
        })`),
      );
    /** Appended edits kept for the doc, or null when the browser has no such
     *  store. Asks for the database list first: opening one that does not
     *  exist would create it empty. */
    const appendedRows = async (): Promise<number | null> =>
      (await cdp.evaluate(`indexedDB.databases().then((all) => {
        if (!all.some((d) => d.name === 'cw-doc-cache-updates')) return null;
        return new Promise((r) => {
          const o = indexedDB.open('cw-doc-cache-updates');
          o.onsuccess = () => {
            const d = o.result;
            if (!d.objectStoreNames.contains('updates')) return r(null);
            const id = ${JSON.stringify(docId)};
            const g = d.transaction('updates').objectStore('updates')
              .count(IDBKeyRange.bound([id], [id, []]));
            g.onsuccess = () => r(g.result);
            g.onerror = () => r(null);
          };
          o.onerror = () => r(null);
        });
      })`)) as number | null;
    const caretAtEnd = () =>
      cdp.evaluate(`(() => {
        const ed = document.querySelector('#editor .ProseMirror');
        ed.focus();
        const p = [...ed.querySelectorAll('p')].find((x) => x.textContent.includes('tide table'));
        const r = document.createRange();
        r.selectNodeContents(p);
        r.collapse(false);
        const s = getSelection();
        s.removeAllRanges();
        s.addRange(r);
      })()`);
    const probesOffline: string[] = [];
    const goOffline = async () => {
      await handle?.stop();
      handle = undefined;
      await net(true);
      const probe = String(await cdp.evaluate(PROBE));
      probesOffline.push(probe);
      if (probe !== 'failed') throw new Error(`the cut did not hold: the page ${probe} the server`);
    };
    const goOnline = async () => {
      await net(false);
      handle = serve(port);
      await until('the server reachable', async () =>
        (await fetch(`${base}/api/auth/session`).then(
          (r) => r.ok,
          () => false,
        ))
          ? true
          : null,
      );
    };
    /** Type at the slowed CPU and reload at once, still offline. */
    const typeAndReload = async (words: string, rate = SLOW_CPU) => {
      await caretAtEnd();
      await cpu(rate);
      const t0 = Date.now();
      await cdp.send('Input.insertText', { text: words });
      const onScreenBeforeReload = (await text()).includes(words.trim());
      const typedToReloadMs = Date.now() - t0;
      await load(() => cdp.send('Page.reload', {}));
      await showsDoc();
      const shownAfterReload = (await text()).includes(words.trim());
      await cpu(1);
      return { onScreenBeforeReload, typedToReloadMs, shownAfterReload };
    };

    step('open the doc online');
    await load(() => cdp.send('Page.navigate', { url }));
    await showsDoc();
    const probeOnline = String(await cdp.evaluate(PROBE));
    await until('the worker in control', async () =>
      (await cdp.evaluate('!!navigator.serviceWorker.controller')) ? true : null,
    );
    await until('the copy kept', async () => ((await copySavedAt()) > 0 ? true : null));
    await until('the doc bundle and the shell kept', () => keptForOffline(cdp));

    const tries: SaveRaceTry[] = [];
    let rate = SLOW_CPU;
    let attempt = 0;
    for (let i = 0; i < TRIES && attempt < MAX_ATTEMPTS; ) {
      attempt++;
      const words = ` Riverbend ${WORDS[i % WORDS.length]} ${attempt} typed offline.`;
      step(`try ${i + 1} (attempt ${attempt}): cut, type at ${rate}x CPU, reload at once`);
      saves.reset();
      await goOffline();
      const r = await typeAndReload(words, rate);
      const inFileWhileOffline = count(readFileSync(file, 'utf8'), words.trim());
      step(`try ${i + 1}: back online, reload`);
      await goOnline();
      await load(() => cdp.send('Page.reload', {}));
      await showsDoc();
      const onlineAt = Date.now();
      const landed = await until(
        'the words in the file',
        () => {
          const n = count(readFileSync(file, 'utf8'), words.trim());
          return n > 0 ? n : null;
        },
        10_000,
      ).catch(() => 0);
      const landedAfterMs = landed > 0 ? Date.now() - onlineAt : null;
      const inWindow = r.typedToReloadMs < PERSIST_DELAY_MS;
      tries.push({
        words: words.trim(),
        ...r,
        cpuSlowdown: rate,
        inWindow,
        inFileWhileOffline,
        // Counted again for every try once the loop ends.
        inFileAfterOnline: landed,
        landedAfterMs,
        ...(landed === 1 ? {} : { missing: { atMiss: await saves.look(words.trim()) } }),
      });
      step(`try ${i + 1}: ${JSON.stringify(tries[tries.length - 1])}`);
      if (inWindow) i++;
      else rate = Math.max(MIN_CPU, Math.floor(rate * 0.6));
    }

    // A second copy of any try's words would land on a later write-back: give
    // the last try one, and count every try's words now.
    await sleep(tries.some((t) => t.inFileAfterOnline > 0) ? SECOND_COPY_WAIT_MS : 0);
    const onDisk = readFileSync(file, 'utf8');
    // One watch for all of them, so many misses still end before the watchdog.
    const watchUntil = Date.now() + LATE_WATCH_MS;
    for (const t of tries) {
      t.inFileAfterOnline = count(onDisk, t.words);
      if (t.inFileAfterOnline === 1 && !t.missing) continue;
      const atEnd = await saves.look(t.words);
      t.missing = { atMiss: t.missing?.atMiss ?? atEnd, atEnd };
      if (t.inFileAfterOnline > 0) continue;
      // Late or lost: the count above stands either way, and this says which.
      const from = Date.now();
      t.missing.landedLateMs = await until(
        'the words, late',
        () => (readFileSync(file, 'utf8').includes(t.words) ? Date.now() - from : null),
        Math.max(0, watchUntil - Date.now()),
      ).catch(() => null);
      t.missing.afterLateWatch = await saves.look(t.words);
    }
    step(`after the wait: ${tries.map((t) => `${t.inFileAfterOnline}x ${t.words}`).join('; ')}`);

    // One more cut after the last try, which the probes count.
    await goOffline();

    /** The identity check, played by the `identity` part only. */
    const identityChange = async (): Promise<IdentityChange> => {
      step('a session answering as somebody else clears the copy');
      await typeAndReload(' Saltmarsh slipway typed under the old identity.');
      // Whether the closing page's full write landed and dropped its own edits
      // is the race above, so the control does not rest on it: an edit another
      // tab appended, which no full write on this page knows to drop.
      await cdp.evaluate(`indexedDB.databases().then((all) => {
      if (!all.some((d) => d.name === 'cw-doc-cache-updates')) return;
      return new Promise((r) => {
        const o = indexedDB.open('cw-doc-cache-updates');
        o.onsuccess = () => {
          const id = ${JSON.stringify(docId)};
          const tx = o.result.transaction('updates', 'readwrite');
          tx.objectStore('updates').put({ who: 'anon', update: new Uint8Array([0, 0]) }, [id, 'other-tab', 0]);
          tx.oncomplete = () => r();
          tx.onerror = () => r();
        };
        o.onerror = () => r();
      });
    })`);
      const appendedBeforeIdentityChange = await appendedRows();
      const savedBefore = await copySavedAt();
      await cdp.evaluate(`localStorage.setItem('cw.docCache.who', 'user:riverbend')`);
      await goOnline();
      await load(() => cdp.send('Page.reload', {}));
      await showsDoc();
      const appendedAfterIdentityChange = await appendedRows();
      const savedAfter = await copySavedAt();
      return {
        appendedBeforeIdentityChange,
        appendedAfterIdentityChange,
        oldCopyAfterIdentityChange: savedBefore > 0 && savedAfter === savedBefore,
      };
    };

    const run: SaveRaceRun = {
      probeOnline,
      probesOffline,
      cpuSlowdown: SLOW_CPU,
      tries,
    };
    if (CHECKS_IDENTITY) Object.assign(run, await identityChange());
    cdp.close();
    process.stdout.write(`\n${JSON.stringify(run)}\n`);
  } finally {
    if (browser) await stopBrowser(browser.proc, browser.profile);
    await handle?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

setTimeout(() => {
  step(`gave up after ${WATCHDOG_MS / 1000}s`);
  const b = browser;
  void (b ? stopBrowser(b.proc, b.profile) : Promise.resolve()).finally(() => process.exit(3));
}, WATCHDOG_MS).unref();
await main();
process.exit(0);
