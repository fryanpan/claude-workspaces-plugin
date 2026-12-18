#!/usr/bin/env bun
/**
 * The windows an attachment opens, in headless Chromium against a real board
 * server with a frame hostname.
 *
 * Harborlight is an app; Riverbend, another app, and Saltmarsh, a mock, are on
 * the same board, and each tells a dev server when its script runs. `windows`:
 * Harborlight opens a page with `window.open`, and whether it came up as a
 * separate window. `links`: the ways a mock or an app opens the board, and what
 * arrived.
 *
 * Spawned by `host-window-browser.test.ts`, which reads the JSON it prints.
 *
 * audit: no-text — nothing here reads a source file, a bundle or a
 * stylesheet; every value it returns came from the running page and server.
 */
import type { ChildProcess } from 'node:child_process';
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
import { frameSessions, navigate, poll, step } from './draft-reload-page.ts';
import { buildWidget } from './frame-driver-kit.ts';

export interface WindowReading {
  /** The window opened, and the attachment in it ran. */
  loaded: boolean;
  /** It is a window of its own. */
  separate: boolean;
}

/** What a link opened. */
export interface LinkReading {
  /** The address the tab ended at, or null when no tab came. */
  url: string | null;
  /** The page's origin as its own script reads it; "null" for an opaque one. */
  origin: string | null;
  /** Its own storage works. */
  storage: boolean;
  /** The attachment there ran, for a link to one. */
  loaded: boolean;
}

export interface HostWindowReading {
  windows: Record<string, WindowReading>;
  links: Record<string, LinkReading>;
  /** The sign-in popup's opener, as that popup reads it. */
  popupHasOpener: boolean;
  /** The board's origin. */
  base: string;
}

const BOARD_HOST = 'harborlight.board.localhost';
const FRAME_HOST = 'harborlight.frames.localhost';
const GUEST_HOST = 'guest.localhost';

let browser: { proc: ChildProcess; profile: string } | undefined;

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'host-window-'));
  let handle: ServerHandle | undefined;
  const devs: ReturnType<typeof Bun.serve>[] = [];
  try {
    const dist = join(dir, 'widget');
    await buildWidget(dist);
    const probe = createServer({ port: 0, dataDir: join(dir, 'probe') });
    const port = probe.port;
    await probe.stop();
    handle = createServer({
      port,
      dataDir: join(dir, 'data'),
      widgetDistDir: dist,
      requireSignInToWrite: false,
      accessOnlyBrowserHosts: false,
      trustedHosts: [BOARD_HOST],
      frameOrigin: `http://${FRAME_HOST}:${port}`,
      frameBoardHosts: [BOARD_HOST],
    });
    const api = `http://127.0.0.1:${port}`;
    const base = `http://${BOARD_HOST}:${port}`;
    const send = async (method: string, path: string, body: unknown) => {
      const res = await fetch(`${api}${path}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
      return (await res.json()) as Record<string, unknown>;
    };
    const board = async (name: string) =>
      (
        (await send('POST', '/workspaces', {
          name,
          author: { id: 'agent-cartographer', name: 'Cartographer', kind: 'agent' },
        })) as { workspace: { id: string } }
      ).workspace.id;

    /** Loads of the other attachments, and the dev servers' pages. */
    let ran = 0;
    const serve = (page: () => string) => {
      const dev = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        fetch(req) {
          const u = new URL(req.url);
          if (u.pathname === '/ran') {
            ran++;
            return new Response('');
          }
          return new Response(page(), {
            headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
          });
        },
      });
      devs.push(dev);
      return dev;
    };
    const page = (words: string, from: number) =>
      `<!doctype html><html><head><meta charset="utf-8"><title>${words}</title></head><body>
<h1 id="title">${words}</h1>
<script>new Image().src = 'http://127.0.0.1:${from}/ran';</script></body></html>`;
    const plain = serve(
      () => '<!doctype html><title>Guest</title><h1 id="title">Guest</h1><a id="go">on</a>',
    );

    const ws = await board('Harborlight');
    const ws2 = await board('Riverbend');
    const attach = async (docId: string, dev: ReturnType<typeof Bun.serve>) =>
      String(
        (
          await send('POST', `/workspaces/${ws}/apps`, {
            docId,
            origin: `http://127.0.0.1:${dev.port}`,
          })
        ).prefix,
      );
    const own = await attach(
      'harborlight-streets',
      serve(() => '<!doctype html><h1 id="title">Harborlight streets</h1>'),
    );
    const other = await attach(
      'riverbend-berths',
      serve(() => page('Riverbend berth prices', plain.port ?? 0)),
    );
    const file = join(dir, 'tides.html');
    writeFileSync(file, page('Saltmarsh tides', plain.port ?? 0));
    const tides = String(
      (
        await send('POST', `/workspaces/${ws}/docs`, {
          docId: 'saltmarsh-tides',
          type: 'mockup',
          sourceUrl: file,
        })
      ).docId,
    );
    await send('POST', `/workspaces/${ws}/docs:attach`, { docId: tides });
    const mock = `/workspaces/${ws}/mockups/${tides}`;

    const b = await launchChrome(
      resolveChromeBin(undefined),
      (profile) => chromeLaunchArgs({ width: 1180, height: 820 }, profile),
      STARTUP_TIMEOUT_MS,
      `host-window-${process.pid}`,
      (started) => {
        browser = started;
      },
    );
    const cdp = await Cdp.connect(await pageSocketUrl(b.port, STARTUP_TIMEOUT_MS));
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    const sessions = await frameSessions(cdp);

    /** Run in the attachment's frame as a tap would; throws when it throws. */
    const inFrame = async (c: Cdp, ids: string[], expression: string): Promise<unknown> => {
      const sessionId = await poll('the frame is up', async () => {
        for (const id of [...ids]) {
          const r = (await c
            .send(
              'Runtime.evaluate',
              { expression: `!!document.getElementById('title')`, returnByValue: true },
              id,
            )
            .catch(() => null)) as { result?: { value?: unknown } } | null;
          if (r?.result?.value === true) return id;
        }
        return null;
      });
      const r = (await c.send(
        'Runtime.evaluate',
        { expression, returnByValue: true, awaitPromise: true, userGesture: true },
        sessionId,
      )) as { result?: { value?: unknown }; exceptionDetails?: unknown };
      if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
      return r.result?.value;
    };
    const here = (expression: string) => inFrame(cdp, sessions, expression);

    interface Target {
      id: string;
      type: string;
      url: string;
      webSocketDebuggerUrl: string;
    }
    const tabs = async () =>
      ((await (await fetch(`http://127.0.0.1:${b.port}/json/list`)).json()) as Target[]).filter(
        (t) => t.type === 'page',
      );
    const first = (await tabs())[0]?.id;
    const popups = async () => (await tabs()).filter((t) => t.id !== first);
    const start = async (url: string) => {
      for (const t of await popups())
        await fetch(`http://127.0.0.1:${b.port}/json/close/${t.id}`).catch(() => null);
      await poll('the tabs closed', async () => ((await popups()).length === 0 ? true : null));
      await navigate(cdp, 'about:blank');
      await poll('no frame is left', () => (sessions.length === 0 ? true : null));
      await navigate(cdp, url);
      await here('1');
      ran = 0;
    };
    const otherRan = () =>
      poll('the other attachment ran', () => (ran > 0 ? true : null)).catch(() => null);

    const windows: Record<string, WindowReading> = {};
    const BLANK = `window.open('about:blank')`;
    /** Open with `open`, and look for the window at `hold`. */
    const windowCase = async (name: string, open: string, hold = 'window.__w') => {
      step(`window: ${name}`);
      await start(`${base}${own}`);
      await here(`(() => { window.__w = ${open}; return 1; })()`);
      const opened = async () =>
        ran > 0 || (open === BLANK && (await popups()).length > 0) ? true : null;
      const loaded = (await poll('the window opened', opened).catch(() => false)) === true;
      const separate = (await here(`(() => {
        try { const w = ${hold}; return !w || w.closed; } catch { return true; }
      })()`)) as boolean;
      windows[name] = { loaded, separate };
    };
    await windowCase('an app', `window.open('${base}${other}')`);
    await windowCase('a mock', `window.open('${base}${mock}')`);
    await windowCase('a blank page', BLANK);
    await windowCase(
      'a page by name',
      `(window.open('${base}${other}', 'harbor'), null)`,
      `(window.__again ??= window.open('', 'harbor'))`,
    );
    const second = (await popups()).find((t) => t.url === `${base}${other}`);
    if (!second) throw new Error('no second tab');
    const opened = await Cdp.connect(second.webSocketDebuggerUrl);
    windows['as it reads itself'] = {
      loaded: windows['a page by name']?.loaded === true,
      separate: (await opened.evaluate('window.opener === null')) === true,
    };
    opened.close();

    const links: Record<string, LinkReading> = {};
    const arrived = async (t: Target | null, wantLoad: boolean): Promise<LinkReading> => {
      if (!t) return { url: null, origin: null, storage: false, loaded: false };
      const loaded = wantLoad && (await otherRan()) === true;
      const c = await Cdp.connect(t.webSocketDebuggerUrl);
      // Chrome lists a tab at the address it is going to while the tab still
      // holds its first `about:blank`, so wait for the page itself to be there.
      await poll('the tab shows its page', async () =>
        (await c.evaluate('location.href').catch(() => null)) === t.url ? true : null,
      ).catch(() => null);
      const said = (await c.evaluate(`(() => {
        let storage = false;
        try { localStorage.setItem('cw-own', '1'); storage = localStorage.getItem('cw-own') === '1'; } catch {}
        return { url: location.href, origin: self.origin, storage };
      })()`)) as { url: string; origin: string; storage: boolean };
      c.close();
      return { ...said, loaded };
    };
    const settled = (want: (t: Target) => boolean) =>
      poll('the tab arrived', async () => (await popups()).find(want) ?? null, 100).catch(
        async () => (await popups())[0] ?? null,
      );
    const anchor = (to: string, extra = '') => `(() => {
      const a = document.createElement('a');
      a.href = '${to}'; a.target = '_blank'; ${extra}
      document.body.append(a); a.click(); return 1;
    })()`;
    const linkCase = async (name: string, from: string, act: string, to: string, loads = true) => {
      step(`link: ${name}`);
      await start(from);
      await here(act);
      links[name] = await arrived(await settled((t) => t.url === to), loads);
    };
    const toApp = `${base}${other}`;
    const toMock = `${base}${mock}`;
    const toBoard = `${base}/workspaces/${ws2}`;
    const fromApp = `${base}${own}`;
    await linkCase('app to app', fromApp, anchor(toApp), toApp);
    await linkCase('app to mock', fromApp, anchor(toMock), toMock);
    await linkCase('app to another board', fromApp, anchor(toBoard), toBoard, false);
    await linkCase('mock to app', toMock, anchor(toApp), toApp);
    await linkCase('script', fromApp, `(window.open('${toApp}'), 1)`, toApp);
    await linkCase(
      'script, no opener',
      fromApp,
      `(window.open('${toApp}', '_blank', 'noopener'), 1)`,
      toApp,
    );

    step('link: through another site');
    await start(fromApp);
    const guest = `http://${GUEST_HOST}:${plain.port}/`;
    await here(anchor(guest));
    const at = await settled((t) => t.url === guest);
    if (at) {
      const c = await Cdp.connect(at.webSocketDebuggerUrl);
      await poll('the guest page', async () =>
        (await c.evaluate(`!!document.getElementById('go')`).catch(() => false)) ? true : null,
      );
      await c.evaluate(`location.href = '${toApp}'`);
      c.close();
    }
    links['through another site'] = await arrived(await settled((t) => t.url === toApp), true);

    for (const [name, from] of [
      ['same tab', fromApp],
      ['same tab, from an opaque mock', `${api}${mock}`],
    ] as const) {
      step(`link: ${name}`);
      await start(from);
      await here(anchor(toApp, `a.target = '_top';`));
      const top = await poll(
        'the tab moved',
        async () => (await tabs()).find((t) => t.id === first && t.url === toApp) ?? null,
        100,
      ).catch(() => null);
      links[name] = await arrived(top, true);
    }

    step('the sign-in popup');
    await start(fromApp);
    await navigate(cdp, guest);
    await cdp.send('Runtime.evaluate', {
      expression: `(window.open('${base}/widget-auth?origin=' + encodeURIComponent(location.origin) + '&workspace=${ws}', 'cw-widget-auth', 'popup,width=420,height=560'), 1)`,
      userGesture: true,
    });
    const auth = await settled((t) => t.url.includes('/widget-auth'));
    let popupHasOpener = false;
    if (auth) {
      const c = await Cdp.connect(auth.webSocketDebuggerUrl);
      popupHasOpener = (await c.evaluate('!!window.opener')) === true;
      c.close();
    }

    const reading: HostWindowReading = { windows, links, popupHasOpener, base };
    cdp.close();
    process.stdout.write(`\n${JSON.stringify(reading)}\n`);
  } finally {
    if (browser) await stopBrowser(browser.proc, browser.profile);
    for (const dev of devs) dev.stop(true);
    await handle?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

await main();
process.exit(0);
