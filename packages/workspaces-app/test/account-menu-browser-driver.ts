#!/usr/bin/env bun
/**
 * The account menu on every page kind, and a switch from one account to
 * another, in headless Chromium against a real server and the real bundles.
 *
 * Every request carries a genuine Access token. Cloudflare's own logout page
 * is the one thing stood in for: the driver answers it, records where it was
 * told to return, and then changes whose token the browser sends, which is
 * what signing in as somebody else does.
 *
 * Spawned by `account-menu-browser.test.ts`, which reads the JSON it prints.
 * `CW_BROWSER_SHOTS=<dir>` also writes each open menu as a PNG.
 *
 * audit: no-text — every value returned comes from the running pages.
 */
import { type ChildProcess, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Cdp,
  launchChrome,
  pageSocketUrl,
  sleep,
  stopBrowser,
  withTimeout,
} from '../../../scripts/headless-chrome.ts';
import {
  STARTUP_TIMEOUT_MS,
  chromeLaunchArgs,
  extraChromeArgs,
  resolveChromeBin,
} from '../../../scripts/ui-shot-lib.ts';
import { type ServerHandle, createServer } from '../../server/src/server.ts';
import { accessHarness } from '../../server/test/access-share.ts';
import { buildWidget, frameSessions, frameSurface } from '../../widget/test/frame-driver-kit.ts';
import {
  type AccountMenuReading,
  DEVICE,
  type DeviceReading,
  type MenuReading,
  OPENER,
  PAGE_HELPERS,
  READ_MENU,
  SIGN_OUT,
} from './account-menu-probes.ts';

const SHARE_AUD = 'aud-account-menu';
const OWNER_AUD = 'aud-account-menu-owner';
const SHARE_HOST = 'share.example.test';
const OWNER_HOST = 'workspaces.example.test';
const OWNER_EMAIL = 'owner@example.test';
const ALICE = 'alice@harborlight.example';
const BOB = 'bob@harborlight.example';
const CF_RAY = { 'cf-ray': '8a1b2c3d4e5f-SJC' };
const SIZES = [
  { width: 1180, height: 820 },
  { width: 430, height: 932 },
] as const;
const DOC_WORDS = 'Saltmarsh tide table';

const step = (what: string): void => {
  process.stderr.write(`[account-menu-driver] ${what}\n`);
};

async function until<T>(what: string, read: () => Promise<T | null>, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // A read during a navigation throws; the next one reaches the new page.
    const v = await withTimeout(read(), 10_000, what).catch((e: Error) => {
      if (e.message.includes('did not finish')) step(e.message);
      return null;
    });
    if (v !== null && v !== undefined && v !== false) return v;
    await sleep(100);
  }
  throw new Error(`never happened: ${what}`);
}

let browser: { proc: ChildProcess; profile: string } | undefined;
/** What the page showed when the run failed. */
let whatItShows: () => Promise<void> = async () => {};

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'account-menu-'));
  const shots = process.env.CW_BROWSER_SHOTS;
  if (shots) mkdirSync(shots, { recursive: true });
  let handle: ServerHandle | undefined;
  try {
    step('build the bundles');
    const appDist = join(dir, 'app');
    const built = spawnSync(
      'bun',
      ['run', join(import.meta.dirname, '..', 'scripts', 'build.ts'), '--outdir', appDist],
      { encoding: 'utf8', timeout: 120_000 },
    );
    if (built.status !== 0) throw new Error(`bundle build failed:\n${built.stderr}`);

    // Without it a mock's host page has no script to give the frame its address.
    const widgetDist = join(dir, 'widget');
    await buildWidget(widgetDist);

    const access = await accessHarness(ALICE);
    handle = createServer({
      port: 0,
      dataDir: join(dir, 'data'),
      markdownAppDistDir: appDist,
      widgetDistDir: widgetDist,
      requireSignInToWrite: false,
      ...access.serverOptions,
      cfAccess: { ...access.serverOptions.cfAccess, audience: OWNER_AUD },
      shareLinkHosts: [SHARE_HOST],
      shareLinkAudience: SHARE_AUD,
      proxiedTrustedHosts: [OWNER_HOST],
      proxiedTrustedEmails: [OWNER_EMAIL],
      ownerEmail: OWNER_EMAIL,
    });
    const server = handle;
    const port = server.port;
    const local = `http://127.0.0.1:${port}`;
    const post = async (path: string, payload: unknown) => {
      const res = await fetch(`${local}${path}`, {
        method: 'POST',
        headers: { host: `localhost:${port}`, 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
      return (await res.json()) as Record<string, unknown>;
    };
    const proof = async (email: string) => ({
      ...CF_RAY,
      'cf-access-jwt-assertion': await access.signJwt(
        email === OWNER_EMAIL ? OWNER_AUD : SHARE_AUD,
        email,
      ),
    });

    const ws = server.tasks.createWorkspace('Harborlight').id;
    const aliceOnly = server.tasks.createWorkspace('Riverbend').id;
    const file = async (docId: string, type: string, name: string, text: string) => {
      const path = join(dir, name);
      writeFileSync(path, text);
      const made = await post(`/workspaces/${ws}/docs`, { docId, type, sourceUrl: path });
      await post(`/workspaces/${ws}/docs:attach`, { docId: made.docId });
      return String(made.docId);
    };
    const doc = await file('tides', 'markdown', 'tides.md', `# ${DOC_WORDS}\n\nHigh at six.\n`);
    const mock = await file(
      'moorings',
      'mockup',
      'moorings.html',
      '<!doctype html><html><head><title>Moorings</title></head><body><h1>Moorings</h1></body></html>',
    );
    const wb = (await post(`/workspaces/${ws}/whiteboards`, { title: 'Ferry flow' })) as {
      url: string;
    };
    const join_ = async (board: string, emails: string[]) => {
      server.shareLinks.addToAudience(board, emails, 'Harborlight');
      for (const email of emails) {
        const minted = (await post('/api/share/workspace', { workspaceId: board })) as {
          link: { linkId: string };
        };
        const redeemed = await fetch(`${local}/s/${minted.link.linkId}`, {
          redirect: 'manual',
          headers: { host: SHARE_HOST, ...(await proof(email)) },
        });
        if (redeemed.status !== 302) throw new Error(`redeem ${email}: ${redeemed.status}`);
      }
    };
    await join_(ws, [ALICE, BOB]);
    await join_(aliceOnly, [ALICE]);

    step('launch Chrome');
    const b = await launchChrome(
      resolveChromeBin(undefined),
      (profile) =>
        chromeLaunchArgs({ width: 1180, height: 820 }, profile, [
          ...extraChromeArgs(),
          `--host-resolver-rules=MAP ${SHARE_HOST} 127.0.0.1, MAP ${OWNER_HOST} 127.0.0.1`,
        ]),
      STARTUP_TIMEOUT_MS,
      `account-menu-${process.pid}`,
      (started) => {
        browser = started;
      },
    );
    const tab = await Cdp.connect(await pageSocketUrl(b.port, STARTUP_TIMEOUT_MS));
    const { targetId } = (await tab.send('Target.createTarget', { url: 'about:blank' })) as {
      targetId: string;
    };
    const targets = (await (await fetch(`http://127.0.0.1:${b.port}/json/list`)).json()) as Array<{
      id: string;
      webSocketDebuggerUrl: string;
    }>;
    const second = targets.find((t) => t.id === targetId);
    if (!second) throw new Error('the second tab is not listed');
    const other = await Cdp.connect(second.webSocketDebuggerUrl);

    const errors: string[] = [];
    const logouts: string[] = [];
    let logoutDown = false;
    for (const t of [tab, other]) {
      await t.send('Page.enable');
      await t.send('Runtime.enable');
      await t.send('Network.enable');
      await t.send('Emulation.setFocusEmulationEnabled', { enabled: true });
      await t.send('Page.addScriptToEvaluateOnNewDocument', { source: PAGE_HELPERS });
      t.on('Runtime.exceptionThrown', (p, sessionId) => {
        if (sessionId) return; // a mock's frame, not the page
        const d = (p as { exceptionDetails?: { exception?: { description?: string } } })
          .exceptionDetails;
        errors.push(d?.exception?.description?.split('\n')[0] ?? 'exception');
      });
    }
    const inMock = frameSurface(tab, await frameSessions(tab), "document.title === 'Moorings'");
    /** The mock's heading has a size, and its frame has drawn since. */
    const MOCK_DRAWN = `new Promise((ok) => {
      const h = document.querySelector('h1');
      if (h?.textContent !== 'Moorings' || !h.getBoundingClientRect().height) return ok(null);
      requestAnimationFrame(() => requestAnimationFrame(() => ok(true)));
    })`;
    tab.on('Fetch.requestPaused', (p) => {
      const { requestId, request } = p as { requestId: string; request: { url: string } };
      const url = new URL(request.url);
      if (url.pathname === '/api/auth/logout') {
        void (logoutDown
          ? tab.send('Fetch.failRequest', { requestId, errorReason: 'InternetDisconnected' })
          : tab.send('Fetch.continueRequest', { requestId }));
        return;
      }
      logouts.push(url.searchParams.get('returnTo') ?? '');
      void tab.send('Fetch.fulfillRequest', {
        requestId,
        responseCode: 200,
        responseHeaders: [{ name: 'content-type', value: 'text/html' }],
        body: Buffer.from('<!doctype html><title>Signed out</title><h1>Signed out</h1>').toString(
          'base64',
        ),
      });
    });
    await tab.send('Fetch.enable', {
      patterns: [
        { urlPattern: '*/cdn-cgi/access/logout*' },
        { urlPattern: '*/api/auth/logout', requestStage: 'Request' },
      ],
    });

    whatItShows = async () => {
      const seen = await tab.evaluate(
        'location.href + " | " + document.body.innerText.slice(0, 600)',
      );
      step(`the page: ${String(seen)}; exceptions: ${JSON.stringify(errors)}`);
    };
    for (const t of [tab, other]) {
      t.on('Page.javascriptDialogOpening', (p) => {
        errors.push(`a dialog: ${String(p.message)}`);
        void t.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
      });
      t.on('Inspector.targetCrashed', () => step('a page crashed'));
    }

    const signInAs = async (t: Cdp, email: string) =>
      t.send('Network.setExtraHTTPHeaders', { headers: await proof(email) });
    const open = async (t: Cdp, host: string, path: string) => {
      const loaded = t.once('Page.loadEventFired');
      const url = `http://${host}:${port}${path}`;
      await withTimeout(t.send('Page.navigate', { url }), 30_000, `${path} to open`);
      await withTimeout(loaded, 30_000, `${path} to load`);
    };
    const size = (t: Cdp, s: { width: number; height: number }) =>
      t.send('Emulation.setDeviceMetricsOverride', {
        ...s,
        deviceScaleFactor: 1,
        mobile: s.width < 600,
      });
    const click = async (t: Cdp, expr: string, what: string) => {
      const at = await until(
        what,
        async () =>
          t.evaluate(
            `(() => { const e = ${expr}; if (!e) return null; const r = __am.box(e); return { x: r.x + r.w / 2, y: r.y + r.h / 2 }; })()`,
          ) as Promise<{ x: number; y: number } | null>,
      );
      for (const type of ['mousePressed', 'mouseReleased']) {
        await t.send('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount: 1 });
      }
    };
    const pathOf = (t: Cdp) => t.evaluate('location.pathname') as Promise<string>;
    const openMenu = async (t: Cdp) => {
      await click(t, OPENER, 'the account opener');
      await until('the sign-out item', async () =>
        t.evaluate(`!!__am.find('${SIGN_OUT}') || null`),
      );
    };
    /** Every element in the bar, by name, where it is now. */
    const barBoxes = () =>
      tab.evaluate(
        `__am.inBar().map((e, i) => [i + ':' + __am.name(e), JSON.stringify(__am.box(e))])`,
      ) as Promise<[string, string][]>;
    /** Two reads 300ms apart that agree: late parts of the bar are in. */
    const settled = () =>
      until('the bar to settle', async () => {
        const a = JSON.stringify(await barBoxes());
        await sleep(300);
        const later = await barBoxes();
        return a === JSON.stringify(later) && later.length > 0 ? later : null;
      });

    const menus: MenuReading[] = [];
    const readMenu = async (page: string, s: (typeof SIZES)[number]) => {
      // A tab behind another draws no frame to take.
      await tab.send('Page.bringToFront');
      if (page === 'mock') await until('the mock to draw', () => inMock.eval(MOCK_DRAWN));
      await until(`${page}: the opener`, async () => tab.evaluate(`!!${OPENER} || null`));
      const before = await settled();
      await openMenu(tab);
      step('  open');
      const after = new Map(await barBoxes());
      const read = (await tab.evaluate(READ_MENU)) as Omit<MenuReading, 'page' | 'width' | 'moved'>;
      const moved = before.filter(([k, v]) => after.get(k) !== v).map(([k]) => k);
      menus.push({ page, width: s.width, moved, ...read });
      if (shots) {
        const shot = (await withTimeout(
          tab.send('Page.captureScreenshot', { format: 'png' }),
          15_000,
          `the picture of ${page}`,
        )) as { data: string };
        writeFileSync(
          join(shots, `account-menu-${page.replace(/\W+/g, '-')}-${s.width}.png`),
          Buffer.from(shot.data, 'base64'),
        );
      }
    };

    const B = `/workspaces/${ws}`;
    const ownerPages: [string, string][] = [
      ['list', '/'],
      ['board', B],
      ['home', `${B}/home`],
      ['doc', `${B}/docs/${doc}`],
      ['mock', `${B}/mockups/${mock}`],
      ['whiteboard', new URL(wb.url, local).pathname],
      ['settings', '/settings/prompts'],
      ['who has access', '/access'],
      ['review', '/review'],
      ['voice', '/voice'],
    ];
    for (const s of SIZES) {
      await size(tab, s);
      await signInAs(tab, OWNER_EMAIL);
      for (const [name, path] of ownerPages) {
        step(`${name} at ${s.width}`);
        await open(tab, OWNER_HOST, path);
        await readMenu(name, s);
      }
      await signInAs(tab, ALICE);
      step(`a member’s list at ${s.width}`);
      await open(tab, SHARE_HOST, '/');
      await readMenu('member list', s);
      await open(tab, SHARE_HOST, `${B}/docs/${doc}`);
      await readMenu('member doc', s);
    }

    await size(tab, SIZES[0]);
    const device = async (): Promise<DeviceReading> =>
      (await tab.evaluate(DEVICE)) as DeviceReading;

    step('Alice opens the doc in two tabs; this device keeps a copy');
    await signInAs(other, ALICE);
    await open(tab, SHARE_HOST, `${B}/docs/${doc}`);
    await open(other, SHARE_HOST, `${B}/docs/${doc}`);
    const showsDoc = async (t: Cdp) =>
      (await t.evaluate(
        `document.body.textContent.includes(${JSON.stringify(DOC_WORDS)})`,
      )) as boolean;
    await until('the doc in the other tab', async () => (await showsDoc(other)) || null);
    await until('the copy', async () => ((await device()).copies > 0 ? true : null));
    await tab.evaluate(`(() => {
      localStorage.setItem('cw-frame-held:${ws}', 'read');
      localStorage.setItem('feedback-user-name', 'Alice');
      sessionStorage.setItem('cfw:draft:tides', 'Harborlight question');
    })()`);
    const before = await device();

    step('unsent words: the menu asks, and Cancel keeps them');
    await openMenu(tab);
    await click(tab, `__am.find('${SIGN_OUT}')`, 'the sign-out item');
    const asked = await until(
      'the question',
      async () =>
        tab.evaluate(
          `__am.find('.board-me-leave-go')?.closest('.menu, #board-me-menu')?.textContent ?? null`,
        ) as Promise<string | null>,
    );
    await click(tab, `__am.find('.board-me-leave-cancel')`, 'Cancel');
    await until('the menu again', async () => tab.evaluate(`!!__am.find('${SIGN_OUT}') || null`));
    const afterCancel = {
      path: await pathOf(tab),
      drafts: (await device()).sessionKeys.filter((k) => k.startsWith('cfw:draft:')).length,
    };

    step('the network is down: the menu says so and nothing is cleared');
    logoutDown = true;
    await click(tab, `__am.find('${SIGN_OUT}')`, 'the sign-out item');
    await click(tab, `__am.find('.board-me-leave-go')`, 'the confirm');
    const said = await until(
      'the failure',
      async () =>
        tab.evaluate(`__am.find('[role=alert]')?.textContent?.trim() || null`) as Promise<
          string | null
        >,
    );
    const failed = { said, path: await pathOf(tab), copies: (await device()).copies };
    logoutDown = false;

    step('Alice signs out');
    await click(tab, `__am.find('${SIGN_OUT}')`, 'the sign-out item');
    await click(tab, `__am.find('.board-me-leave-go')`, 'the confirm');
    await until('the Access logout page', async () =>
      (await pathOf(tab)) === '/cdn-cgi/access/logout' ? true : null,
    );
    const after = await device();
    const saidOther = await until(
      'the other tab to stop',
      async () =>
        other.evaluate(
          `document.getElementById('cw-signed-out')?.textContent?.trim() || null`,
        ) as Promise<string | null>,
    );
    const otherTab = { said: saidOther, showsDoc: await showsDoc(other) };

    step('Bob signs in');
    await signInAs(tab, BOB);
    await signInAs(other, BOB);
    await open(tab, SHARE_HOST, '/');
    await until('the other tab to follow', async () =>
      (await pathOf(other)) === '/' ? true : null,
    );
    const nameOn = (t: Cdp) =>
      until(
        'who is signed in',
        async () =>
          t.evaluate(`document.querySelector('.who b')?.textContent || null`) as Promise<
            string | null
          >,
      );
    const switched = {
      before,
      after,
      returnTo: logouts.at(-1) ?? '',
      otherTab,
      thenSignedInAs: [await nameOn(tab), await nameOn(other)],
    };

    step('Bob on a board he was not given');
    await open(tab, SHARE_HOST, `/workspaces/${aliceOnly}/home`);
    const heading = (await tab.evaluate(
      `document.querySelector('.notice h2')?.textContent ?? ''`,
    )) as string;
    const count = logouts.length;
    await click(tab, `__am.find('.notice [data-account-signout]')`, 'Use a different account');
    await until('the logout page', async () => (logouts.length > count ? true : null));
    const refused = { heading, returnTo: logouts.at(-1) ?? '' };

    tab.close();
    other.close();
    const reading: AccountMenuReading = {
      menus,
      failed,
      unsent: { asked, afterCancel },
      switched,
      refused: {
        heading: refused.heading,
        returnTo: refused.returnTo.replace(aliceOnly, '<board>').replace(String(port), '<port>'),
      },
      errors,
    };
    process.stdout.write(`\n${JSON.stringify(reading)}\n`);
  } catch (e) {
    // Said before the cleanup, which may not come back from a broken page.
    step(String(e));
    await withTimeout(whatItShows(), 5_000, 'reading the page').catch((x) => step(String(x)));
    throw e;
  } finally {
    if (browser) await stopBrowser(browser.proc, browser.profile);
    await handle?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

setTimeout(() => {
  step('gave up after 220s');
  const b = browser;
  void (b ? stopBrowser(b.proc, b.profile) : Promise.resolve()).finally(() => process.exit(3));
}, 220_000).unref();
await main();
process.exit(0);
