/**
 * What the kept-page drivers share: a real server behind a gate that can hold
 * a page's HTML, the real bundle, a second build of it, and Chromium.
 */
import { type ChildProcess, spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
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
import { type GateRule, type PageGate, htmlAnswer, startPageGate } from './page-gate.ts';

export async function until<T>(
  what: string,
  read: () => Promise<T | null> | T | null,
  ms = 30_000,
): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await Promise.resolve(read()).catch(() => null);
    if (v !== null && v !== undefined) return v;
    await sleep(50);
  }
  throw new Error(`never happened: ${what}`);
}

/**
 * The same bundle as a later build would name it: every content-addressed
 * file under a new name, and a new build id inside.
 */
function laterBuild(dist: string, out: string): void {
  cpSync(realpathSync(dist), out, { recursive: true });
  const names = readdirSync(out).filter((n) => /-[0-9a-z]{8,}\.(?:js|css)$/.test(n));
  const renamed = new Map(
    names.map((n) => [
      n,
      n.replace(/([0-9a-z])\.(js|css)$/, (_, c, ext) => `${c === '0' ? '1' : '0'}.${ext}`),
    ]),
  );
  const info = join(out, 'BUILD_INFO.txt');
  const id = readFileSync(info, 'utf8').trim().split(' ')[1] ?? '';
  const later = `${id.slice(0, -1)}${id.endsWith('0') ? '1' : '0'}`;
  for (const file of readdirSync(out)) {
    if (!/\.(?:js|css|html|json|txt)$/.test(file)) continue;
    const text = readFileSync(join(out, file), 'utf8')
      .replace(/[\w.-]+-[0-9a-z]{8,}\.(?:js|css)/g, (n) => renamed.get(n) ?? n)
      .replaceAll(id, later);
    writeFileSync(join(out, renamed.get(file) ?? file), text);
    if (renamed.has(file)) rmSync(join(out, file));
  }
}

export interface Rig {
  dir: string;
  base: string;
  gate: PageGate;
  cdp: Cdp;
  /** Serve the first build, or the later one, from here on. */
  deploy(which: 'first' | 'later'): Promise<void>;
  post(path: string, payload: object): Promise<Record<string, unknown>>;
  evaluate<T>(expression: string): Promise<T>;
  /** Leave the page that is up, then start opening another, without waiting
   *  for its HTML. `rule` goes in between the two, so it sees only the new
   *  page's requests. */
  open(path: string, rule?: GateRule): Promise<void>;
  /** Go to a page of this origin that runs none of the app, so nothing of
   *  the last page is left running and its storage can still be read. */
  park(): Promise<void>;
  close(): Promise<void>;
}

const author = { id: 'agent-harborlight', name: 'Harborlight notes', kind: 'agent' };

export async function startRig(o: {
  name: string;
  size: { width: number; height: number };
  probe: string;
  /** The port Chromium talks to, given the gate's. A throttle goes here. */
  front?: (gatePort: number) => Promise<number>;
}): Promise<Rig> {
  let browser: { proc: ChildProcess; profile: string } | undefined;
  setTimeout(() => {
    process.stderr.write(`[${o.name}] gave up after 170s\n`);
    const b = browser;
    void (b ? stopBrowser(b.proc, b.profile) : Promise.resolve()).finally(() => process.exit(3));
  }, 170_000).unref();
  const dir = mkdtempSync(join(tmpdir(), `${o.name}-`));
  const widgetDist = join(dir, 'widget');
  await buildWidget(widgetDist);
  const first = join(dir, 'app');
  const built = spawnSync(
    'bun',
    ['run', join(import.meta.dirname, '..', 'scripts', 'build.ts'), '--outdir', first],
    { encoding: 'utf8', timeout: 120_000 },
  );
  if (built.status !== 0) throw new Error(`app build failed:\n${built.stderr}`);
  const later = join(dir, 'app-later');
  laterBuild(first, later);
  const serve = (port: number, dist: string): ServerHandle =>
    createServer({
      port,
      dataDir: join(dir, 'data'),
      widgetDistDir: widgetDist,
      markdownAppDistDir: dist,
      requireSignInToWrite: false,
    });
  let handle = serve(0, first);
  const { port } = handle;
  const gate = await startPageGate(() => port);
  const base = `http://127.0.0.1:${o.front ? await o.front(gate.port) : gate.port}`;
  const close = async (): Promise<void> => {
    if (browser) await stopBrowser(browser.proc, browser.profile);
    browser = undefined;
    await gate.close();
    await handle.stop();
    rmSync(dir, { recursive: true, force: true });
  };
  const b = await launchChrome(
    resolveChromeBin(undefined),
    (profile) => chromeLaunchArgs(o.size, profile),
    STARTUP_TIMEOUT_MS,
    `${o.name}-${process.pid}`,
    (started) => {
      browser = started;
    },
  );
  const cdp = await Cdp.connect(await pageSocketUrl(b.port, STARTUP_TIMEOUT_MS));
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: o.probe });
  const evaluate = <T>(expression: string) => cdp.evaluate(expression) as Promise<T>;
  return {
    dir,
    base,
    gate,
    cdp,
    close,
    async deploy(which) {
      await handle.stop();
      handle = serve(port, which === 'first' ? first : later);
    },
    async post(path, payload) {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...payload, author }),
      });
      if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
      return (await res.json()) as Record<string, unknown>;
    },
    evaluate,
    async open(path, rule) {
      // Chrome drops a navigation asked for before the blank page has loaded.
      const loaded = cdp.once('Page.loadEventFired');
      await cdp.send('Page.navigate', { url: 'about:blank' });
      await loaded;
      await until('the blank page', () =>
        evaluate<true | null>(
          `location.href === 'about:blank' && document.readyState === 'complete' ? true : null`,
        ),
      );
      if (rule) gate.use(rule);
      // Answered only once the page's HTML is, which a held page never is.
      // Said aloud, not thrown: a page the test leaves early is aborted.
      const say = (why: unknown): void => {
        process.stderr.write(`[${o.name}] opening ${path}: ${String(why)}\n`);
      };
      cdp.send('Page.navigate', { url: `${base}${path}` }).then((r) => {
        const { errorText } = r as { errorText?: string };
        if (errorText) say(errorText);
      }, say);
    },
    async park() {
      gate.use((r) => (r.path === '/riverbend/parked' ? htmlAnswer('200 OK', 'Parked') : null));
      const loaded = cdp.once('Page.loadEventFired');
      await cdp.send('Page.navigate', { url: `${base}/riverbend/parked` });
      await loaded;
    },
  };
}

/** A board and one markdown doc on it, whose file is `text`. */
export async function seedDoc(
  rig: Rig,
  name: string,
  text: string,
): Promise<{ ws: string; docPath: string; docId: string }> {
  const made = await rig.post('/workspaces', { name });
  const ws = (made as { workspace: { id: string } }).workspace.id;
  const file = join(rig.dir, `${ws}.md`);
  writeFileSync(file, text);
  const doc = await rig.post(`/workspaces/${ws}/docs`, {
    docId: `tide-table-${name.toLowerCase()}`,
    type: 'markdown',
    sourceUrl: file,
  });
  const docId = String(doc.docId);
  return { ws, docId, docPath: `/workspaces/${ws}/docs/${docId}` };
}

/**
 * True once the worker holds every file the kept page of this kind names, and
 * this device a copy of `record`; null until then, and forever for a kind the
 * worker keeps no page for.
 */
export const keptWhole = async (
  rig: Rig,
  kind: 'doc' | 'board',
  record: string,
): Promise<true | null> =>
  (await rig.evaluate(`(async () => {
    const shell = await caches.match('/__cw/${kind}-shell');
    if (!shell) return false;
    const files = [...(await shell.text()).matchAll(/(?:src|href)="(\\/app\\/[^"]+)"/g)].map((m) => m[1]);
    for (const f of files) if (!(await caches.match(f, { ignoreVary: true }))) return false;
    return new Promise((r) => {
      const o = indexedDB.open('cw-doc-cache');
      o.onerror = () => r(false);
      o.onsuccess = () => {
        if (!o.result.objectStoreNames.contains('docs')) return r(false);
        const g = o.result.transaction('docs').objectStore('docs').get(${JSON.stringify(record)});
        g.onsuccess = () => { o.result.close(); r(!!g.result); };
      };
    });
  })()`)) === true
    ? true
    : null;
