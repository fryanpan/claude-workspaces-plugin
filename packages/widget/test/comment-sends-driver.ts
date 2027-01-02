#!/usr/bin/env bun
/**
 * Comments on a mock whose sends are slow, unanswered or refused by the
 * network, in headless Chromium against a real board server, at 1180x820 and
 * 430x932.
 *
 * Each comment POST is stopped on its way out (CDP `Fetch`, at the request
 * stage) and let go, or failed, when the case says so. Three cases a width,
 * each on a mock of its own so no pin stands over an element the next one taps:
 *  - `elsewhere`: a send is held, another element is tapped, the send lands.
 *  - `unanswered`: a send is held until the page sends again, then both go.
 *  - `failed`: a send is held, another element is tapped, every try fails.
 *
 * Spawned by `comment-sends-browser.test.ts`, which reads the JSON it prints.
 */
// audit: no-text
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
  Q,
  SHADOW,
  frameSessions,
  frameSurface,
  navigate,
  poll,
  step,
  tap,
  tapUntil,
  typeComment,
} from './draft-reload-page.ts';
import { buildWidget } from './frame-driver-kit.ts';

const WORDS = 'Saltmarsh ferry should be first';
const OTHER = 'Riverbend opens at ten now';

/** One stored comment: its words, and the id of the element it is on. */
export type Stored = [text: string, on: string | null];

export interface Reading {
  runs: Record<
    string,
    {
      elsewhere: {
        /** The field the second tap opened, before anything was typed in it. */
        box: string | null;
        /** That field, typed in, once the first comment had landed. */
        kept: string | null;
        landed: Stored[];
        /** After the second comment was posted too. */
        both: Stored[];
      };
      unanswered: {
        /** The page sent the comment a second time with the first unanswered. */
        again: boolean;
        stored: Stored[];
        /** The composer went once the comment had landed. */
        closed: boolean;
      };
      failed: {
        /** The card holding the words that were not sent. */
        card: { on: string | null; note: string | null } | null;
        /** The other element's field, still open until Escape. */
        open: string | null;
        stored: Stored[];
        /** After Post was tapped on that card. */
        resent: Stored[];
      };
    }
  >;
}

/** The heading stands below the picking cue, which would take its taps. */
const mockPage = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Harborlight Ferries</title>
<style>
 body{margin:0;padding:24px;font:16px/1.5 system-ui,sans-serif;color:#1d1d1b}
 h1{margin:70px 0 260px;font-size:22px}
</style></head>
<body><h1 id="title">Harborlight Ferries</h1><p id="lede">Riverbend opens at nine.</p></body></html>`;

const FIELD = `(${SHADOW}?.activeElement?.tagName === 'TEXTAREA' ? ${SHADOW}.activeElement : null)`;
/** The composer whose field holds the words of the first comment. */
const CARD = `[...(${SHADOW}?.querySelectorAll('.composer') ?? [])].find((c) => c.querySelector('textarea')?.value === ${JSON.stringify(WORDS)})`;

let browser: { proc: ChildProcess; profile: string } | undefined;

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'comment-sends-'));
  let handle: ServerHandle | undefined;
  try {
    const dist = join(dir, 'widget');
    await buildWidget(dist);
    handle = createServer({
      port: 0,
      dataDir: join(dir, 'data'),
      widgetDistDir: dist,
      requireSignInToWrite: false,
    });
    const base = `http://127.0.0.1:${handle.port}`;
    const post = async (path: string, payload: unknown) => {
      const res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
      return (await res.json()) as Record<string, unknown>;
    };
    const agent = { id: 'agent-harborlight', name: 'Harborlight agent', kind: 'agent' };
    const ws = (
      (await post('/workspaces', { name: 'Harborlight', author: agent })) as {
        workspace: { id: string };
      }
    ).workspace.id;

    const b = await launchChrome(
      resolveChromeBin(undefined),
      (profile) => chromeLaunchArgs({ width: 1180, height: 820 }, profile),
      STARTUP_TIMEOUT_MS,
      `comment-sends-${process.pid}`,
      (started) => {
        browser = started;
      },
    );
    const cdp = await Cdp.connect(await pageSocketUrl(b.port, STARTUP_TIMEOUT_MS));
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    const sessions = await frameSessions(cdp);
    const frame = frameSurface(cdp, sessions);

    // Every comment POST stops here on its way out, and its answer is counted
    // on the way back.
    let rule: 'hold' | 'pass' | 'fail' = 'pass';
    let sends = 0;
    let answers = 0;
    let held: Array<() => Promise<unknown>> = [];
    const settle = (requestId: string, session: string | undefined) => () =>
      rule === 'fail'
        ? cdp
            .send('Fetch.failRequest', { requestId, errorReason: 'ConnectionFailed' }, session)
            .catch(() => {})
        : cdp.send('Fetch.continueRequest', { requestId }, session).catch(() => {});
    cdp.on('Fetch.requestPaused', (p, session) => {
      const requestId = p.requestId as string;
      const go = settle(requestId, session);
      const onTheWayBack =
        p.responseStatusCode !== undefined || p.responseErrorReason !== undefined;
      if ((p.request as { method?: string }).method !== 'POST') return void go();
      if (onTheWayBack) {
        answers += 1;
        void cdp.send('Fetch.continueRequest', { requestId }, session).catch(() => {});
        return;
      }
      sends += 1;
      if (rule === 'hold') held.push(go);
      else void go();
    });
    const from = (r: 'hold' | 'pass' | 'fail') => {
      rule = r;
      const go = held;
      held = [];
      return Promise.all(go.map((f) => f()));
    };
    const allAnswered = () =>
      poll('every send answered', () => (answers >= sends && held.length === 0 ? true : null));

    const runs: Reading['runs'] = {};
    for (const [width, height, mobile] of [
      [1180, 820, false],
      [430, 932, true],
    ] as const) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 1,
        mobile,
      });
      /** A mock of its own, with the first comment typed on its title and its
       *  send held. Answers what the server stored on it. */
      const held1 = async (name: string): Promise<() => Promise<Stored[]>> => {
        step(`${name} at ${width}`);
        const file = join(dir, `${name}-${width}.html`);
        writeFileSync(file, mockPage);
        const docId = String(
          (
            await post(`/workspaces/${ws}/docs`, {
              docId: `${name}-${width}`,
              type: 'mockup',
              sourceUrl: file,
            })
          ).docId,
        );
        await post(`/workspaces/${ws}/docs:attach`, { docId });
        await navigate(cdp, `${base}/workspaces/${ws}/mockups/${docId}`);
        await poll('the widget', () => frame.eval(`!!${Q('.fab')} || null`));
        const patterns = ['Request', 'Response'].map((requestStage) => ({
          urlPattern: '*/threads*',
          requestStage,
        }));
        await cdp.send('Fetch.enable', { patterns });
        for (const s of [...sessions])
          await cdp.send('Fetch.enable', { patterns }, s).catch(() => {});
        await typeComment(cdp, frame, WORDS, 'title');
        sends = 0;
        answers = 0;
        rule = 'hold';
        await tap(cdp, frame, Q('.composer .submit'), 'Post');
        await poll('the comment on its way', () => (sends > 0 ? true : null));
        return async () => {
          const res = await fetch(`${base}/workspaces/${ws}/docs/${docId}/threads`);
          const { threads } = (await res.json()) as {
            threads: Array<{
              anchor: { fingerprint?: { id?: string } };
              comments: Array<{ text: string }>;
            }>;
          };
          return threads
            .map((t): Stored => [t.comments[0]?.text ?? '', t.anchor.fingerprint?.id ?? null])
            .sort();
        };
      };
      const escape = () =>
        frame.eval(`dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
      /** The reader leaves the comment that is posting and starts another. */
      const onLede = async () => {
        await escape();
        await tapUntil(cdp, frame, Q('.fab'), Q('.picker-banner'), 'the comment button');
        await tapUntil(
          cdp,
          frame,
          `document.getElementById('lede')`,
          `/solid/.test(document.getElementById('lede').style.outline) && ${FIELD}`,
          'the paragraph',
        );
      };
      const field = async () => (await frame.eval(`${FIELD}?.value ?? null`)) as string | null;
      const typeOther = async () => {
        await cdp.send('Input.insertText', { text: OTHER });
        await poll('the second words typed', () => field().then((v) => (v ? true : null)));
      };

      let stored = await held1('elsewhere');
      await onLede();
      const box = await field();
      await typeOther();
      await from('pass');
      await allAnswered();
      await poll('the first comment stored', () => stored().then((l) => (l.length ? true : null)));
      const landed = await stored();
      const kept = await field();
      await tap(cdp, frame, `${FIELD}?.closest('.composer').querySelector('.submit')`, 'Post');
      await poll('the second comment stored', () =>
        stored().then((l) => (l.length > landed.length ? true : null)),
      );
      await allAnswered();
      const elsewhere = { box, kept, landed, both: await stored() };

      stored = await held1('unanswered');
      const again = await poll('the comment sent again', () => (sends > 1 ? true : null)).catch(
        () => false,
      );
      await from('pass');
      await allAnswered();
      const closed = await poll('the composer gone', () =>
        frame.eval(`${Q('.composer')} ? null : true`),
      ).catch(() => false);
      const unanswered = { again, stored: await stored(), closed: closed === true };

      stored = await held1('failed');
      await onLede();
      await typeOther();
      await from('fail');
      const open = await field();
      // The failed one waits for the comment being written to end.
      await escape();
      const card = (await poll('the words back, marked', () =>
        frame.eval(
          `(() => { const c = ${CARD}; const note = c?.querySelector('.composer-err')?.textContent; return note ? { on: c.querySelector('.composer-snippet b')?.textContent ?? null, note } : null; })()`,
        ),
      ).catch(() => null)) as Reading['runs'][string]['failed']['card'];
      const none = await stored();
      rule = 'pass';
      if (card) {
        await tap(cdp, frame, `${CARD}?.querySelector('.submit')`, 'Post on the card');
        await poll('the comment stored', () => stored().then((l) => (l.length ? true : null)));
      }
      runs[String(width)] = {
        elsewhere,
        unanswered,
        failed: { card, open, stored: none, resent: await stored() },
      };
    }
    cdp.close();
    process.stdout.write(`\n${JSON.stringify({ runs } satisfies Reading)}\n`);
  } finally {
    if (browser) await stopBrowser(browser.proc, browser.profile);
    await handle?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

setTimeout(() => {
  step('gave up after 200s');
  const b = browser;
  void (b ? stopBrowser(b.proc, b.profile) : Promise.resolve()).finally(() => process.exit(3));
}, 200_000).unref();
await main();
process.exit(0);
