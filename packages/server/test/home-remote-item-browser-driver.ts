#!/usr/bin/env bun
/**
 * An open Home with two review items another server holds, in headless
 * Chromium against a real server and the real client build. The other server
 * is a stand-in `fetch` in this process that, once Home has loaded, answers
 * nothing at all: every request to it is left open until the driver says.
 *
 * One item is ranked, so it stands in the goal view; the other stands under
 * "On other servers". The driver clicks each at 1180x820 and at 430x932 and
 * reads the card. Then it types, has the list redraw underneath, sends, reads
 * the card while the other server still has not answered, and lets it answer.
 *
 * Spawned by `packages/workspaces-app/test/home-remote-item-browser.test.ts`,
 * which reads the JSON this prints on its last line.
 */
import { spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
import { generateAnswerKeys } from '../src/auth/home-answer-signature.ts';
import { type FetchLike, parseHomeRemotesConfig } from '../src/home-remotes.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { signedInPerson } from './signed-in-person.ts';
import { waitFor } from './wait-for.ts';

const OWNER = 'owner@harborlight.test';
const LEAD = { id: 'agent-harbour-master', name: 'Harbour Master', kind: 'agent' };
const MAC = 'mac-origin.harborlight.test';
const CLOUD = 'riverbend-origin.harborlight.test';
const BOARD = 'w-riverbend';
const RANKED = `${BOARD}:task-review:t-1:r-1`;
const LISTED = `${BOARD}:task-review:t-2:r-2`;

export interface CardReading {
  title: string;
  body: string;
  options: string[];
  link: string | null;
  /** Whether anything of Home itself is still drawn. */
  homeShown: boolean;
  scrollWidth: number;
  innerWidth: number;
  /** The smallest height of an option, in CSS px; null with no options. */
  smallestOption: number | null;
}

export interface HomeRemoteItemReading {
  wide: { ranked: CardReading; listed: CardReading };
  narrow: { ranked: CardReading; listed: CardReading };
  /** Requests to the other server between the load and the last card read. */
  askedWhileOpening: number;
  /** The typed words, read after the list was redrawn underneath. */
  typedAfterRedraw: string;
  sending: { status: string; rowOnHome: boolean; cardOpen: boolean };
  sent: { rowOnHome: boolean; cardOpen: boolean; homeShown: boolean };
  errors: string[];
}

const READ_CARD = `(() => {
  const host = document.getElementById('remote-item');
  const title = host && !host.hidden && host.querySelector('.board-walk-title');
  if (!title) return null;
  const list = document.getElementById('landing-boards').getBoundingClientRect();
  const targets = [...host.querySelectorAll('.board-walk-option')];
  return {
    title: title.textContent,
    body: host.querySelector('.board-walk-body')?.textContent ?? '',
    options: [...host.querySelectorAll('.board-walk-option-label')].map((o) => o.textContent),
    link: host.querySelector('.board-walk-where-link')?.getAttribute('href') ?? null,
    homeShown: list.width > 0 && list.height > 0,
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth,
    smallestOption: targets.length === 0 ? null
      : Math.min(...targets.map((t) => Math.round(t.getBoundingClientRect().height))),
  };
})()`;
const STATE = `(() => {
  const host = document.getElementById('remote-item');
  const list = document.getElementById('landing-boards').getBoundingClientRect();
  return {
    status: host.querySelector('.board-walk-remote-status')?.textContent ?? '',
    rowOnHome: document.querySelector('[data-remote-item="${LISTED}"]') !== null,
    cardOpen: !host.hidden,
    homeShown: list.width > 0 && list.height > 0,
  };
})()`;
const TYPED = `document.querySelector('#remote-item .ProseMirror')?.textContent
  ?? document.querySelector('#remote-item textarea')?.value ?? ''`;

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'home-remote-item-browser-'));
  const dataDir = join(dir, 'data');
  let handle: ServerHandle | undefined;
  let browser: { proc: ChildProcess; profile: string } | undefined;
  /** Requests the other server has been sent and not answered. */
  const unanswered: Array<(r: Response) => void> = [];
  try {
    const appDist = join(dir, 'app');
    const build = join(import.meta.dirname, '../../workspaces-app/scripts/build.ts');
    const built = spawnSync('bun', ['run', build, '--outdir', appDist], {
      encoding: 'utf8',
      timeout: 120_000,
    });
    if (built.status !== 0) throw new Error(`client build failed:\n${built.stderr}`);

    const boot = (extra: Parameters<typeof createServer>[0] = {}) =>
      createServer({
        port: 0,
        dataDir,
        ownerEmail: OWNER,
        spawnerAgentId: null,
        identifyAgentCaller: async () => ({ ok: true, agentId: LEAD.id, via: 'session' }),
        keepMovingCadenceMs: 0,
        markdownAppDistDir: appDist,
        ...extra,
      });
    const send = async (method: string, path: string, body: unknown, headers = {}) => {
      const res = await fetch(`http://127.0.0.1:${handle?.port}${path}`, {
        method,
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });
      if (res.status !== 200) throw new Error(`${path}: ${res.status} ${await res.text()}`);
      return (await res.json()) as Record<string, unknown>;
    };

    // The plan board first, because ranking needs its lead from the start.
    handle = boot();
    const plan = handle.tasks.createWorkspace('Saltmarsh plan').id;
    await send('PUT', `/workspaces/${plan}/lead`, { leadAgentId: LEAD.id, author: LEAD });
    await handle.stop();
    writeFileSync(join(dataDir, 'review-plan.json'), JSON.stringify({ planWorkspaceId: plan }));

    const keyFile = join(dir, 'riverbend.pem');
    writeFileSync(keyFile, generateAnswerKeys().privateKey, { mode: 0o600 });
    const config = parseHomeRemotesConfig(
      JSON.stringify({
        address: 'https://workspaces.harborlight.test',
        self: MAC,
        boardOrigins: { [MAC]: [plan], [CLOUD]: [BOARD] },
        serviceTokens: { [CLOUD]: { clientId: 'test.access', clientSecret: 'test-secret' } },
        addresses: { [CLOUD]: 'https://riverbend.harborlight.test' },
        answerKeys: { [CLOUD]: keyFile },
      }),
    );
    if ('error' in config) throw new Error(config.error);

    const row = (key: string, task: string, ask: string, content: unknown) => ({
      key,
      kind: 'task-review',
      title: `Riverbend ${task}`,
      ask,
      askedBy: 'Riverbend lead',
      since: Date.UTC(2026, 10, 1),
      href: `/workspaces/${BOARD}?task=${task}`,
      content,
    });
    let rows = [
      row(RANKED, 't-1', 'Ship Friday or Monday?', {
        shape: 'decision',
        detail: 'Friday reaches more readers.',
        options: [
          { id: 'fri', label: 'Friday' },
          { id: 'mon', label: 'Monday', detail: 'After the freeze' },
        ],
        answerable: true,
      }),
      row(LISTED, 't-2', 'Read the tide summary', {
        shape: 'review',
        detail: 'Two gauges disagree by a metre.',
        answerable: true,
      }),
    ];
    let silent = false;
    let asked = 0;
    const feed = () => Response.json({ v: 1, boardId: BOARD, boardName: 'Riverbend', rows });
    const remote: FetchLike = async (input) => {
      const url = new URL(input);
      if (url.pathname.endsWith('/events:stream')) {
        return new Response(new ReadableStream<Uint8Array>({ start() {} }), {
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      if (!silent) return feed();
      asked += 1;
      return new Promise<Response>((resolve) => unanswered.push(resolve));
    };
    handle = boot({ homeRemotes: { config, fetch: remote, retryMs: 50 } });
    const base = `http://127.0.0.1:${handle.port}`;
    const { token } = (await (await fetch(`${base}/api/agents/${LEAD.id}/token`)).json()) as {
      token: string;
    };
    const html = async () => (await fetch(`${base}/`)).text();
    await waitFor(async () => (await html()).includes(LISTED), {
      timeout: 20_000,
      describe: 'the items on Home',
    });
    await send(
      'POST',
      '/api/review-queue/rank',
      { agentId: LEAD.id, key: RANKED, rank: 1, goal: 'urgent' },
      { authorization: `Bearer ${token}` },
    );

    const b = await launchChrome(
      resolveChromeBin(undefined),
      (profile) => chromeLaunchArgs({ width: 1180, height: 820 }, profile),
      STARTUP_TIMEOUT_MS,
      `home-remote-item-browser-${process.pid}`,
      (started) => {
        browser = started;
      },
    );
    const cdp = await Cdp.connect(await pageSocketUrl(b.port, STARTUP_TIMEOUT_MS));
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    const errors: string[] = [];
    cdp.on('Runtime.exceptionThrown', (p) => {
      const d = (p as { exceptionDetails?: { exception?: { description?: string } } })
        .exceptionDetails;
      errors.push(d?.exception?.description?.split('\n')[0] ?? 'exception');
    });
    const { cookie = '' } = signedInPerson(handle, dataDir, base, { email: OWNER }).headers;
    const eq = cookie.indexOf('=');
    await cdp.send('Network.setCookie', {
      name: cookie.slice(0, eq),
      value: cookie.slice(eq + 1),
      url: base,
      httpOnly: true,
    });

    const ev = <T>(js: string) => cdp.evaluate(js) as Promise<T>;
    /** Press the middle of the first drawn match, as a finger or mouse does. */
    const click = async (selector: string) => {
      const at = await waitFor(
        () =>
          ev<{ x: number; y: number } | null>(`(() => {
            const el = [...document.querySelectorAll(${JSON.stringify(selector)})]
              .find((e) => e.getClientRects().length > 0);
            if (!el) return null;
            el.scrollIntoView({ block: 'center' });
            const r = el.getClientRects()[0];
            return { x: r.left + Math.min(r.width / 2, 60), y: r.top + r.height / 2 };
          })()`),
        { timeout: 20_000, describe: selector },
      );
      for (const type of ['mousePressed', 'mouseReleased']) {
        await cdp.send('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount: 1 });
      }
    };
    const size = async (width: number, height: number, mobile: boolean) => {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 1,
        mobile,
      });
      await waitFor(async () => (await ev<number>('innerWidth')) === width, {
        timeout: 20_000,
        describe: `the page at ${width} wide`,
      });
    };
    type State = { status: string; rowOnHome: boolean; cardOpen: boolean; homeShown: boolean };
    const state = () => ev<State>(STATE);
    const settled = (what: string, ok: (s: State) => boolean) =>
      waitFor(
        async () => {
          const s = await state();
          return ok(s) ? s : undefined;
        },
        { timeout: 20_000, describe: what },
      );
    const openCard = async (key: string) => {
      await click(`[data-remote-item="${key}"]`);
      return waitFor(() => ev<CardReading | null>(READ_CARD), {
        timeout: 20_000,
        describe: `the card of ${key}`,
      });
    };
    const readBoth = async () => {
      const ranked = await openCard(RANKED);
      await click('#remote-item .board-walk-home');
      await settled('Home again', (s) => !s.cardOpen && s.homeShown);
      const listed = await openCard(LISTED);
      await click('#remote-item .board-walk-home');
      await settled('Home again', (s) => !s.cardOpen && s.homeShown);
      return { ranked, listed };
    };

    const page = cdp.once('Page.loadEventFired');
    await cdp.send('Page.navigate', { url: `${base}/` });
    await withTimeout(page, 30_000, 'Home to load');
    // From here the other server answers nothing.
    silent = true;

    await size(1180, 820, false);
    const wide = await readBoth();
    await size(430, 932, true);
    const narrow = await readBoth();
    await size(1180, 820, false);
    await openCard(LISTED);
    const askedWhileOpening = asked;

    await click('#remote-item .ProseMirror, #remote-item textarea');
    await cdp.send('Input.insertText', { text: 'Trust the north gauge' });
    await waitFor(async () => (await ev<string>(TYPED)).includes('north gauge'), {
      timeout: 20_000,
      describe: 'the typed words',
    });
    // A new board here redraws the list under the card.
    handle.tasks.createWorkspace('Harborlight');
    await waitFor(
      () =>
        ev<boolean>(
          `document.getElementById('landing-boards').textContent.includes('Harborlight')`,
        ),
      { timeout: 20_000, describe: 'the redrawn list' },
    );
    const typedAfterRedraw = await ev<string>(TYPED);

    await click('#remote-item form button[type=submit]');
    await waitFor(() => unanswered.length > 0, { timeout: 20_000, describe: 'the answer sent' });
    const sending = await settled('the card while it is sent', (s) => s.status !== '');
    rows = rows.filter((r) => r.key !== LISTED);
    silent = false;
    unanswered.shift()?.(Response.json({ recorded: 'answered', open: false }));
    const sent = await settled('the card closed', (s) => !s.cardOpen && !s.rowOnHome);

    const reading: HomeRemoteItemReading = {
      wide,
      narrow,
      askedWhileOpening,
      typedAfterRedraw,
      sending,
      sent,
      errors,
    };
    process.stdout.write(`\n${JSON.stringify(reading)}\n`);
  } finally {
    for (const reply of unanswered) reply(new Response('', { status: 503 }));
    if (browser) await stopBrowser(browser.proc, browser.profile);
    await handle?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

await main();
process.exit(0);
