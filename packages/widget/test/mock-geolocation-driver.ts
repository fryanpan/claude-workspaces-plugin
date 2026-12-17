#!/usr/bin/env bun
/**
 * A mock's own "my location" button — `navigator.geolocation` — called in
 * headless Chromium against a real board server, in three places:
 *
 * - `framed`: the board's page for the mock, which holds the sandboxed,
 *   opaque-origin frame.
 * - `frameHost`: the board's page for the mock on a server with the
 *   frame-only hostname (`frame-host.ts`), whose frame has an origin of its own.
 * - `control`: the same HTML served unsandboxed by a plain server on loopback.
 *
 * Each place is read three times, as the viewer's answer to Chrome's prompt
 * would leave it. With Chrome's default (`prompt`) the permission state is
 * read. With the viewer having said no, a call that reached the browser's
 * permission check comes back "User denied Geolocation". With the viewer
 * having said yes and a fixed position emulated, it comes back with that
 * position. A call the frame blocks comes back "disabled in this document by
 * permissions policy" in both, whatever the viewer said: that is the reading
 * before `geolocation` joined the frame's `allow` list.
 *
 * Spawned by `mock-geolocation.test.ts`, which reads the JSON it prints.
 *
 * audit: no-text — nothing here reads a source file, a bundle or a
 * stylesheet; every value it returns came from a running page.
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
import {
  type Surface,
  frameSessions,
  frameSurface,
  navigate,
  pageSurface,
  poll,
  step,
} from './draft-reload-page.ts';
import { buildWidget } from './frame-driver-kit.ts';

/** What one page saw under each of the viewer's possible answers. */
export interface GeoSight {
  /** `self.origin`: the string `null` for an opaque origin. */
  origin: string;
  /** `navigator.permissions.query` at Chrome's default: `prompt`, `denied`, or `error:<message>`. */
  before: string;
  /** With the permission denied: `refused:<code>: <message>`. */
  denied: string;
  /** With the permission granted: `ok:<lat>,<lng>`, or `refused:<code>: <message>`. */
  granted: string;
}

export interface GeoReading {
  framed: GeoSight | null;
  frameHost: GeoSight | null;
  control: GeoSight | null;
}

/** The emulated position: a call that reaches the browser returns exactly this. */
export const AT = { latitude: 37.7793, longitude: -122.4193 };

const MOCK = `<!doctype html><html><head><meta charset="utf-8">
<title>Harborlight map</title></head><body><h1 id="title">Riverbend map</h1>
<script>
window.__state = async () => {
  try { return (await navigator.permissions.query({ name: 'geolocation' })).state; }
  catch (e) { return 'error:' + (e && e.message); }
};
window.__locate = () => new Promise((done) => {
  if (!navigator.geolocation) return done('refused:none: no navigator.geolocation');
  navigator.geolocation.getCurrentPosition(
    (p) => done('ok:' + p.coords.latitude + ',' + p.coords.longitude),
    (e) => done('refused:' + e.code + ': ' + e.message),
    { timeout: 10000 },
  );
});
</script></body></html>`;

let browser: { proc: ChildProcess; profile: string } | undefined;

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'mock-geo-'));
  const servers: ServerHandle[] = [];
  let plain: ReturnType<typeof Bun.serve> | undefined;
  try {
    const dist = join(dir, 'widget');
    await buildWidget(dist);
    const mockFile = join(dir, 'map.html');
    writeFileSync(mockFile, MOCK);

    /** A board with the mock attached; `frames` turns the frame hostname on. */
    const board = async (name: string, frames: boolean) => {
      const probe = createServer({ port: 0, dataDir: join(dir, `${name}-probe`) });
      const port = probe.port;
      await probe.stop();
      const h = createServer({
        port,
        dataDir: join(dir, name),
        widgetDistDir: dist,
        requireSignInToWrite: false,
        ...(frames
          ? { frameOrigin: `http://frames.localhost:${port}`, frameBoardHosts: ['127.0.0.1'] }
          : {}),
      });
      servers.push(h);
      const base = `http://127.0.0.1:${port}`;
      const post = async (path: string, body: unknown) => {
        const res = await fetch(`${base}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
        return (await res.json()) as Record<string, unknown>;
      };
      const agent = { id: 'agent-cartographer', name: 'Cartographer', kind: 'agent' };
      const ws = String(
        (
          (await post('/workspaces', { name: 'Harborlight', author: agent })) as {
            workspace: { id: string };
          }
        ).workspace.id,
      );
      const doc = String(
        (
          await post(`/workspaces/${ws}/docs`, {
            docId: 'map',
            type: 'mockup',
            sourceUrl: mockFile,
          })
        ).docId,
      );
      await post(`/workspaces/${ws}/docs:attach`, { docId: doc });
      return { origin: base, page: `${base}/workspaces/${ws}/mockups/${doc}` };
    };
    const opaque = await board('opaque', false);
    const frames = await board('frames', true);

    plain = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => new Response(MOCK, { headers: { 'content-type': 'text/html; charset=utf-8' } }),
    });
    const plainOrigin = `http://127.0.0.1:${plain.port}`;

    const b = await launchChrome(
      resolveChromeBin(undefined),
      (profile) => chromeLaunchArgs({ width: 1180, height: 820 }, profile),
      STARTUP_TIMEOUT_MS,
      `mock-geo-${process.pid}`,
      (started) => {
        browser = started;
      },
    );
    const cdp = await Cdp.connect(await pageSocketUrl(b.port, STARTUP_TIMEOUT_MS));
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    // Sent on the top page's session only. Chrome applies it to the frames the
    // page holds, including a frame in another process: the granted reading
    // in each frame is exactly AT, which headless Chrome, with no location
    // provider of its own, can only have got from this override.
    await cdp.send('Emulation.setGeolocationOverride', { ...AT, accuracy: 5 });
    const sessions = await frameSessions(cdp);
    const frame = frameSurface(cdp, sessions);
    const top = pageSurface(cdp);

    /**
     * One place, read under each setting. Chrome keys an embedded frame's
     * permission to the TOP page's origin (permission delegation), so the
     * setting names the page the reader opened. `prompt` is set explicitly
     * first so that reading names Chrome's default.
     */
    const sight = async (
      s: Surface,
      url: string,
      topOrigin: string,
      what: string,
    ): Promise<GeoSight> => {
      const set = (setting: 'prompt' | 'denied' | 'granted') =>
        cdp.send('Browser.setPermission', {
          permission: { name: 'geolocation' },
          setting,
          origin: topOrigin,
        });
      await set('prompt');
      await navigate(cdp, url);
      // A page that never loads throws here, naming `what`, and the driver
      // exits non-zero with that message for the test to print.
      // poll stops on any non-null value, so "not yet" must be null, not false.
      await poll(what, async () =>
        (await s.eval('typeof window.__state')) === 'function' ? true : null,
      );
      const origin = String(await s.eval('self.origin'));
      const before = String(await s.eval('window.__state()'));
      await set('denied');
      const denied = String(await s.eval('window.__locate()'));
      await set('granted');
      const granted = String(await s.eval('window.__locate()'));
      return { origin, before, denied, granted };
    };

    step('control: the mock unsandboxed, in its own tab');
    const control = await sight(top, `${plainOrigin}/`, plainOrigin, 'the control page answered');

    step("framed: the board's page for the mock");
    const framed = await sight(frame, opaque.page, opaque.origin, 'the frame answered');

    step('frameHost: framed on the frame-only hostname');
    const frameHost = await sight(
      frame,
      frames.page,
      frames.origin,
      'the frame-host frame answered',
    );

    const reading: GeoReading = { framed, frameHost, control };
    cdp.close();
    process.stdout.write(`\n${JSON.stringify(reading)}\n`);
  } finally {
    if (browser) await stopBrowser(browser.proc, browser.profile);
    plain?.stop(true);
    for (const h of servers) await h.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

await main();
process.exit(0);
