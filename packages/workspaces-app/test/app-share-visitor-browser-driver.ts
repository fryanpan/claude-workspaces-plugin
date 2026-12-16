#!/usr/bin/env bun
/**
 * A share visitor on an attached app, in headless Chromium against a real
 * server and the real bundles, at 1180x820: the design's decision 2. A
 * visitor gets live state, presence and follow, and cannot write.
 *
 * The owner opens the app on the board's own host; Riverbend, a share-link
 * member who may only view, opens it on the share hostname with the Access
 * token Cloudflare would add. The driver reads:
 *
 * 1. the owner's frame lists the visitor among the people on the app, with
 *    the view the visitor's app reported (the visitor's host page is in the
 *    presence room);
 * 2. the visitor's frame draws the owner's shared layer, and a write of the
 *    visitor's is refused;
 * 3. the visitor follows the owner from inside the app, and the owner's
 *    next zoom reaches the visitor's frame.
 *
 * Spawned by `app-share-visitor-browser.test.ts`, which reads the JSON it
 * prints last.
 *
 * audit: no-text — every value it returns came from the running page and server.
 */
import { type ChildProcess, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Cdp, launchChrome, pageSocketUrl, stopBrowser } from '../../../scripts/headless-chrome.ts';
import {
  STARTUP_TIMEOUT_MS,
  chromeLaunchArgs,
  extraChromeArgs,
  resolveChromeBin,
} from '../../../scripts/ui-shot-lib.ts';
import { type ServerHandle, createServer } from '../../server/src/server.ts';
import { accessHarness } from '../../server/test/access-share.ts';
import {
  type Surface,
  buildWidget,
  frameSessions,
  frameSurface,
  tap,
} from '../../widget/test/frame-driver-kit.ts';
import { APP_HTML, LAYERS, ZOOM, button } from './app-multiplayer-fixture.ts';
import { navigate, until } from './follow-browser-kit.ts';

const TAG = 'app-share-visitor';
const SHARE_AUD = 'aud-app-share-visitor';
const SHARE_HOST = 'share.example.test';
const VISITOR_EMAIL = 'riverbend@example.com';

export interface ShareVisitorRun {
  /** The owner's frame listed a person named like the visitor, with a view. */
  ownerSeesVisitor: { name: string } | null;
  /** The visitor's socket said it may not write. */
  visitorCanWrite: boolean;
  /** The visitor drew the owner's layer. */
  visitorLayers: string[];
  /** What the visitor's own write came back with. */
  visitorWrite: string;
  /** The visitor's zoom after following the owner and the owner zooming to 3. */
  followed: number;
}

const browsers: { proc: ChildProcess; profile: string }[] = [];

function step(what: string): void {
  process.stderr.write(`[${TAG}] ${what}\n`);
}

async function person(
  name: string,
  headers: Record<string, string> | null,
): Promise<{ cdp: Cdp; frame: Surface }> {
  const b = await launchChrome(
    resolveChromeBin(undefined),
    (profile) =>
      chromeLaunchArgs({ width: 1180, height: 820 }, profile, [
        ...extraChromeArgs(),
        `--host-resolver-rules=MAP ${SHARE_HOST} 127.0.0.1`,
      ]),
    STARTUP_TIMEOUT_MS,
    `${TAG}-${name}-${process.pid}`,
    (started) => {
      browsers.push(started);
    },
  );
  const cdp = await Cdp.connect(await pageSocketUrl(b.port, STARTUP_TIMEOUT_MS));
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `try { localStorage.setItem('feedback-user-name', ${JSON.stringify(name)}); } catch {}`,
  });
  if (headers) {
    await cdp.send('Network.enable');
    await cdp.send('Network.setExtraHTTPHeaders', { headers });
  }
  const frame = frameSurface(cdp, await frameSessions(cdp), "!!document.getElementById('zoom-in')");
  return { cdp, frame };
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), `${TAG}-`));
  let handle: ServerHandle | undefined;
  let dev: ReturnType<typeof Bun.serve> | undefined;
  try {
    step('build the widget and the board client');
    const widgetDist = join(dir, 'widget');
    await buildWidget(widgetDist);
    const appDist = join(dir, 'app');
    const built = spawnSync(
      'bun',
      ['run', join(import.meta.dirname, '..', 'scripts', 'build.ts'), '--outdir', appDist],
      { encoding: 'utf8', timeout: 120_000 },
    );
    if (built.status !== 0) throw new Error(`board client build failed:\n${built.stderr}`);
    const access = await accessHarness(VISITOR_EMAIL);
    const jwt = await access.signJwt(SHARE_AUD);
    const visitorHeaders = { 'cf-ray': '8a1b2c3d4e5f-SJC', 'cf-access-jwt-assertion': jwt };
    dev = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () =>
        new Response(APP_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } }),
    });
    handle = createServer({
      port: 0,
      dataDir: join(dir, 'data'),
      widgetDistDir: widgetDist,
      markdownAppDistDir: appDist,
      requireSignInToWrite: false,
      ...access.serverOptions,
      shareLinkHosts: [SHARE_HOST],
      shareLinkAudience: SHARE_AUD,
    });
    const port = handle.port;
    const base = `http://127.0.0.1:${port}`;
    const local = async (path: string, payload: unknown) => {
      const res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { host: `localhost:${port}`, 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
      return (await res.json()) as Record<string, unknown>;
    };
    const ws = (
      (await local('/workspaces', { name: 'Harborlight' })) as { workspace: { id: string } }
    ).workspace.id;
    const app = String(
      (
        await local(`/workspaces/${ws}/apps`, {
          docId: 'riverbend-map',
          origin: `http://127.0.0.1:${dev.port}/`,
        })
      ).docId,
    );
    handle.shareLinks.addToAudience(ws, ['@example.com'], 'Harborlight');
    const minted = (await local('/api/share/workspace', { workspaceId: ws })) as {
      link: { linkId: string };
    };
    const redeemed = await fetch(`${base}/s/${minted.link.linkId}`, {
      redirect: 'manual',
      headers: { host: SHARE_HOST, ...visitorHeaders },
    });
    if (redeemed.status !== 302) throw new Error(`redeem: ${redeemed.status}`);
    // A member who may only view: decision 2's visitor, who reads but never writes.
    if (!handle.shareLinks.setMemberRole(ws, VISITOR_EMAIL, 'member', 'view')) {
      throw new Error('could not make the visitor view-only');
    }
    const page = `/workspaces/${ws}/apps/${app}/`;

    step('open the owner on the board host and the visitor on the share host');
    const owner = await person('Saltmarsh', null);
    await navigate(owner.cdp, `${base}${page}`);
    await until('the owner’s app connected', () => owner.frame.eval('window.__ready || null'));
    const visitor = await person('Riverbend', visitorHeaders);
    await navigate(visitor.cdp, `http://${SHARE_HOST}:${port}${page}`);
    await until('the visitor’s app connected', () => visitor.frame.eval('window.__ready || null'));

    step('the owner sees the visitor on the app');
    const ownerSeesVisitor = (await until(
      'the visitor in the owner’s people',
      () =>
        owner.frame.eval(
          `(() => { const p = (window.__app?.people ?? []).find((x) => x.name === 'Riverbend'); return p ? { name: p.name } : null; })()`,
        ),
      10_000,
    ).catch(() => null)) as ShareVisitorRun['ownerSeesVisitor'];

    step('the owner adds a layer; the visitor draws it and cannot write');
    await tap(owner.cdp, owner.frame, button('add-layer'), 'owner add layer');
    const visitorLayers = (await until('the visitor drew the layer', async () => {
      const l = (await visitor.frame.eval(LAYERS)) as string[] | null;
      return l && l.length > 0 ? l : null;
    })) as string[];
    const visitorCanWrite = (await visitor.frame.eval('window.__app.canWrite')) === true;
    const visitorWrite = String(
      await visitor.frame.eval(
        "window.__app.push('layers', 'visitor-layer').then(() => 'applied', (e) => e.message)",
      ),
    );

    step('the visitor follows the owner; the owner zooms');
    let followed = 0;
    if (ownerSeesVisitor) {
      await until('the visitor sees the owner', () =>
        visitor.frame.eval('(window.__app?.people ?? []).length > 0 || null'),
      );
      await tap(visitor.cdp, visitor.frame, button('follow'), 'visitor follow');
      await until('the follow is on', () =>
        visitor.frame.eval('(window.__app?.people ?? []).some((p) => p.followed) || null'),
      );
      await tap(owner.cdp, owner.frame, button('zoom-in'), 'owner zoom in');
      await tap(owner.cdp, owner.frame, button('zoom-in'), 'owner zoom in');
      followed = await until('the visitor follows to zoom 3', async () =>
        Number(await visitor.frame.eval(ZOOM)) === 3 ? 3 : null,
      ).catch(async () => Number(await visitor.frame.eval(ZOOM)));
    }

    const run: ShareVisitorRun = {
      ownerSeesVisitor,
      visitorCanWrite,
      visitorLayers,
      visitorWrite,
      followed,
    };
    process.stdout.write(`${JSON.stringify(run)}\n`);
  } finally {
    for (const b of browsers) await stopBrowser(b.proc, b.profile);
    dev?.stop(true);
    await handle?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

await main().then(
  () => process.exit(0),
  (err) => {
    process.stderr.write(`[${TAG}] ${err instanceof Error ? err.stack : String(err)}\n`);
    process.exit(1);
  },
);
