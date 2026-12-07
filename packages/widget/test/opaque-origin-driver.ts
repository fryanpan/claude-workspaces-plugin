#!/usr/bin/env bun
/**
 * The server a widget picks when it runs inline in an opaque origin.
 *
 * A served mock inlines the widget bundle into a frame sandboxed with
 * `allow-scripts` and without `allow-same-origin`. There the document's own
 * origin (`self.origin`) is the string "null", while `location.protocol` and
 * `location.host` still name the board's server. happy-dom has no opaque origins, so this loads that
 * shape in headless Chromium: a host page whose sandboxed frame inlines the
 * bundle under a tag with no `server-url`, and reports back what the widget
 * chose.
 *
 * Spawned by `opaque-origin-browser.test.ts`, which reads the JSON it prints.
 *
 * audit: no-text — nothing here reads a source file, a bundle or a
 * stylesheet; every value it returns was read in a running browser.
 */
import { spawnSync } from 'node:child_process';
import { readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type Browser,
  Cdp,
  launchChrome,
  pageSocketUrl,
  sleep,
} from '../../../scripts/headless-chrome.ts';
import { chromeLaunchArgs, profilesOfRun, resolveChromeBin } from '../../../scripts/ui-shot-lib.ts';

export interface OpaqueReading {
  /** The frame's own `self.origin`: "null" when the sandbox took. */
  origin: string;
  /** `opts.serverUrl` of the widget inside the frame. */
  serverUrl: string | null;
  /** The address the frame was served from, `127.0.0.1:<port>`. */
  host: string;
}

const built = spawnSync(
  'bun',
  [
    'build',
    join(import.meta.dirname, '../src/widget-iife.ts'),
    '--target=browser',
    '--format=iife',
  ],
  { encoding: 'utf8', timeout: 120_000 },
);
if (built.status !== 0) throw new Error(`bun build failed: ${built.stderr}`);
// Inline, the way a served mock carries it: no script src, so the widget
// cannot learn its server from where its bundle came from.
const inlined = built.stdout.replace(/<\/script/gi, '<\\/script');

const MOCK = `<!doctype html><html><head><meta charset="utf-8"></head><body>
<h1>Saltmarsh tide table</h1>
<claude-feedback-widget doc-id="d-tide" workspace-id="w-saltmarsh"></claude-feedback-widget>
<script>${inlined}</script>
<script>
  const el = document.querySelector('claude-feedback-widget');
  parent.postMessage({ probe: 1, origin: self.origin, serverUrl: el.opts ? el.opts.serverUrl : null }, '*');
</script>
</body></html>`;

const HOST = `<!doctype html><html><body>
<script>// Only the probe's own message: the widget posts to its parent too.
addEventListener('message', (e) => { if (e.data && e.data.probe) window.__reading = e.data; });</script>
<iframe sandbox="allow-scripts" src="/mock" width="800" height="600"></iframe>
</body></html>`;

const runId = `opaqueorigin${process.pid}`;
let browser: Browser | undefined;
let server: ReturnType<typeof Bun.serve> | undefined;
try {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const { pathname } = new URL(req.url);
      const html = pathname === '/mock' ? MOCK : pathname === '/' ? HOST : null;
      if (html) return new Response(html, { headers: { 'content-type': 'text/html' } });
      return new Response('not found', { status: 404 });
    },
  });
  const host = `127.0.0.1:${server.port}`;
  browser = await launchChrome(
    resolveChromeBin(undefined),
    (profile) => chromeLaunchArgs({ width: 1180, height: 820 }, profile),
    60_000,
    runId,
    (b) => {
      browser = b;
    },
  );
  const cdp = await Cdp.connect(await pageSocketUrl(browser.port, 30_000));
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Page.navigate', { url: `http://${host}/` });
  let reading: Omit<OpaqueReading, 'host'> | null = null;
  for (let i = 0; i < 150 && !reading; i += 1) {
    reading = (await cdp.evaluate('window.__reading ?? null')) as typeof reading;
    if (!reading) await sleep(100);
  }
  cdp.close();
  if (!reading) throw new Error('the sandboxed frame never reported');
  const { origin, serverUrl } = reading;
  console.log(JSON.stringify({ origin, serverUrl, host } satisfies OpaqueReading));
} finally {
  server?.stop(true);
  try {
    browser?.proc.kill();
  } catch {}
  await sleep(400);
  for (const name of profilesOfRun(readdirSync(tmpdir()), runId)) {
    try {
      rmSync(join(tmpdir(), name), { recursive: true, force: true });
    } catch {}
  }
}
process.exit(0);
