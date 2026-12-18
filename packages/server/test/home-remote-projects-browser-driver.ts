#!/usr/bin/env bun
/**
 * An open Home with two boards on other servers, in headless Chromium against
 * a real server and the real client build. The other servers are a stand-in
 * `fetch` in this process, so the driver decides when one answers.
 *
 * The page is loaded once, at 1180x820. Then something happens on a remote
 * board, its server stops answering, and it answers again. After each the
 * driver waits for the row to say so, and reads the list at 1180x820 and at
 * 430x932.
 *
 * Spawned by `packages/workspaces-app/test/home-remote-projects-browser.test.ts`,
 * which reads the JSON this prints on its last line.
 */
import { spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Cdp,
  launchChrome,
  pageSocketUrl,
  stopBrowser,
  withTimeout,
} from '../../../scripts/headless-chrome.ts';
import {
  STARTUP_TIMEOUT_MS,
  chromeLaunchArgs,
  resolveChromeBin,
} from '../../../scripts/ui-shot-lib.ts';
import { type FetchLike, parseHomeRemotesConfig } from '../src/home-remotes.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { waitFor } from './wait-for.ts';

const HOUR = 3_600_000;
const RIVERBEND = 'w-riverbend';
const SALTMARSH = 'w-saltmarsh';

export interface ProjectRow {
  name: string;
  when: string;
  href: string | null;
  /** The row's box, in CSS px. */
  left: number;
  width: number;
  height: number;
  /** The text's right edge, to show it stays inside the row. */
  textRight: number;
}

export interface ListReading {
  rows: ProjectRow[];
  /** The page's own width, and the viewport's: equal when nothing overflows. */
  scrollWidth: number;
  innerWidth: number;
}

export interface HomeRemoteProjectsReading {
  wide: { loaded: ListReading; changed: ListReading; down: ListReading; back: ListReading };
  narrow: { down: ListReading; back: ListReading };
  /** A mark set on the window after the load, read at the end: gone if the
   *  page was ever reloaded. */
  samePage: boolean;
  errors: string[];
}

const READ = `(() => {
  const rows = [...document.querySelectorAll('#landing-boards > ul > li')].map((li) => {
    const box = li.getBoundingClientRect();
    const name = li.querySelector('.grp-name');
    const when = li.querySelector('.ago');
    const range = document.createRange();
    range.selectNodeContents(when);
    return {
      name: name.textContent,
      when: when.textContent,
      href: li.querySelector('a')?.getAttribute('href') ?? null,
      left: Math.round(box.left),
      width: Math.round(box.width),
      height: Math.round(box.height),
      textRight: Math.round(range.getBoundingClientRect().right),
    };
  });
  return { rows, scrollWidth: document.documentElement.scrollWidth, innerWidth };
})()`;

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'home-remote-projects-browser-'));
  let handle: ServerHandle | undefined;
  let browser: { proc: ChildProcess; profile: string } | undefined;
  try {
    const appDist = join(dir, 'app');
    const build = join(import.meta.dirname, '../../workspaces-app/scripts/build.ts');
    const built = spawnSync('bun', ['run', build, '--outdir', appDist], {
      encoding: 'utf8',
      timeout: 120_000,
    });
    if (built.status !== 0) throw new Error(`client build failed:\n${built.stderr}`);

    const token = { clientId: 'test-client.access', clientSecret: 'test-secret' };
    const config = parseHomeRemotesConfig(
      JSON.stringify({
        address: 'https://workspaces.harborlight.test',
        self: '',
        boardOrigins: {
          'riverbend-origin.harborlight.test': [RIVERBEND],
          'saltmarsh-origin.harborlight.test': [SALTMARSH],
        },
        serviceTokens: {
          'riverbend-origin.harborlight.test': token,
          'saltmarsh-origin.harborlight.test': token,
        },
        addresses: {
          'riverbend-origin.harborlight.test': 'https://riverbend.harborlight.test',
          'saltmarsh-origin.harborlight.test': 'https://saltmarsh.harborlight.test',
        },
      }),
    );
    if ('error' in config) throw new Error(config.error);

    const names: Record<string, string> = { [RIVERBEND]: 'Riverbend', [SALTMARSH]: 'Saltmarsh' };
    const active: Record<string, number> = {
      [RIVERBEND]: Date.now() - 3 * HOUR,
      [SALTMARSH]: Date.now() - 30 * HOUR,
    };
    let down = false;
    const streams = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
    const remote: FetchLike = async (input) => {
      const url = new URL(input);
      const boardId = url.pathname.split('/')[2] ?? '';
      if (url.pathname.endsWith('/events:stream')) {
        return new Response(
          new ReadableStream<Uint8Array>({ start: (c) => void streams.set(boardId, c) }),
          { headers: { 'content-type': 'text/event-stream' } },
        );
      }
      if (down && boardId === RIVERBEND) return new Response('', { status: 502 });
      return Response.json({
        v: 1,
        boardId,
        boardName: names[boardId],
        rows: [],
        lastActivity: active[boardId],
      });
    };
    const changed = () =>
      streams
        .get(RIVERBEND)
        ?.enqueue(new TextEncoder().encode('event: landing.changed\ndata: {}\n\n'));

    handle = createServer({
      port: 0,
      dataDir: join(dir, 'data'),
      markdownAppDistDir: appDist,
      homeRemotes: { config, fetch: remote, retryMs: 50 },
    });
    handle.tasks.createWorkspace('Harborlight');
    const home = `http://127.0.0.1:${handle.port}/`;
    await waitFor(
      async () => {
        const html = await (await fetch(home)).text();
        return Object.values(names).every((n) => html.includes(n));
      },
      { timeout: 20_000, describe: 'both remote boards on Home' },
    );

    const b = await launchChrome(
      resolveChromeBin(undefined),
      (profile) => chromeLaunchArgs({ width: 1180, height: 820 }, profile),
      STARTUP_TIMEOUT_MS,
      `home-remote-projects-browser-${process.pid}`,
      (started) => {
        browser = started;
      },
    );
    const cdp = await Cdp.connect(await pageSocketUrl(b.port, STARTUP_TIMEOUT_MS));
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    const errors: string[] = [];
    cdp.on('Runtime.exceptionThrown', (p) => {
      const d = (p as { exceptionDetails?: { exception?: { description?: string } } })
        .exceptionDetails;
      errors.push(d?.exception?.description?.split('\n')[0] ?? 'exception');
    });
    const read = () => cdp.evaluate(READ) as Promise<ListReading>;
    const size = (width: number, height: number, mobile: boolean) =>
      cdp.send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 1,
        mobile,
      });
    const at = async (width: number, height: number, mobile: boolean) => {
      await size(width, height, mobile);
      await waitFor(async () => (await read()).innerWidth === width, {
        timeout: 20_000,
        describe: `the page at ${width} wide`,
      });
      return read();
    };
    /** The list once Riverbend's row says `when`. */
    const saying = (when: string) =>
      waitFor(
        async () => {
          const list = await read();
          return list.rows.some((r) => r.name === 'Riverbend' && r.when === when)
            ? list
            : undefined;
        },
        { timeout: 20_000, describe: `the open page saying "${when}"` },
      );

    await size(1180, 820, false);
    const page = cdp.once('Page.loadEventFired');
    await cdp.send('Page.navigate', { url: home });
    await withTimeout(page, 30_000, 'Home to load');
    await cdp.evaluate('window.__opened = true');
    const loaded = await saying('3 hr ago');

    // A frame sent before the page's stream registered is lost, as it would be
    // for any page still opening, so the change is announced until it shows.
    let tick = 0;
    const changedList = await waitFor(
      async () => {
        if (tick++ % 25 === 0) {
          active[RIVERBEND] = Date.now() - 2 * HOUR;
          changed();
        }
        const list = await read();
        return list.rows.some((r) => r.name === 'Riverbend' && r.when === '2 hr ago')
          ? list
          : undefined;
      },
      { timeout: 20_000, describe: 'the change on the open page' },
    );

    down = true;
    changed();
    const downWide = await saying('2 hr ago, may be out of date');
    const downNarrow = await at(430, 932, true);
    await at(1180, 820, false);
    // Nothing is announced: the read repeats by itself.
    down = false;
    const backWide = await saying('2 hr ago');
    const backNarrow = await at(430, 932, true);

    const reading: HomeRemoteProjectsReading = {
      wide: { loaded, changed: changedList, down: downWide, back: backWide },
      narrow: { down: downNarrow, back: backNarrow },
      samePage: (await cdp.evaluate('window.__opened === true')) as boolean,
      errors,
    };
    process.stdout.write(`\n${JSON.stringify(reading)}\n`);
  } finally {
    if (browser) await stopBrowser(browser.proc, browser.profile);
    await handle?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

await main();
process.exit(0);
