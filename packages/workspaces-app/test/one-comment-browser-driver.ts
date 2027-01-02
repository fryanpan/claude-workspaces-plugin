#!/usr/bin/env bun
/**
 * One comment on a mock, from the button to the pin, in headless Chromium at
 * 1180x820 and 430x932 against a real server and the real bundles.
 *
 * The reader presses the comment button, picks one of the page's own buttons,
 * writes and posts, then goes on using the page. What of the widget's is on
 * screen is read at each step, and so is every press the page's buttons hear.
 *
 * Spawned by `one-comment-browser.test.ts`, which reads the JSON it prints.
 * `CW_BROWSER_SHOTS=<dir>` also writes picking, writing and posted as PNGs.
 *
 * audit: no-text — nothing here reads a source file, a bundle or a
 * stylesheet; every value it returns was measured in a running browser.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Cdp, drawn, sleep } from '../../../scripts/headless-chrome.ts';
import {
  type Surface,
  frameSessions,
  frameSurface,
  tap as press,
} from '../../widget/test/frame-driver-kit.ts';
import {
  SIZES,
  bootBoard,
  closePerson,
  deadline,
  navigate,
  openPerson,
  phase,
  shutdown,
  until,
} from './follow-browser-kit.ts';

export const WORDS = 'Say which berth this books';
const TAG = 'one-comment-driver';

/** What of commenting is on the page. */
export interface OnScreen {
  armed: boolean;
  composers: number;
  /** The picking cue, and the line to the element. */
  cue: boolean;
  line: boolean;
  /** The pointer over the page's own text, which a pick changes. */
  cursor: string;
  /** The page's elements wearing the picker's outline. */
  outlined: number;
  /** The comment button: pressed or not, and where it stands when painted. */
  button: { pressed: string | null; box: number[] | null };
  /** The words in the composer with the caret in it, or null. */
  typing: string | null;
  pins: number;
  /** Presses the page's two buttons have heard. */
  heard: { book: number; tide: number };
}

export interface Reading {
  width: number;
  idle: OnScreen;
  picking: OnScreen;
  writing: OnScreen;
  /** The page's other button pressed with the composer open. */
  pressedWriting: OnScreen;
  posted: OnScreen;
  /** And pressed again, once, after the post. */
  pressedAfter: OnScreen;
  /** The comments the server holds. */
  stored: string[];
}

const MOCK = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Saltmarsh berths</title>
<style>
 body{margin:0;padding:24px;font:16px/1.5 system-ui,sans-serif;color:#1d1d1b}
 h1{margin:70px 0 16px;font-size:22px} p{max-width:420px}
 button{display:block;margin:0 0 20px;padding:12px 18px;font:inherit;border:1px solid #98a;border-radius:8px;background:#fff}
</style></head><body>
<h1>Saltmarsh berths</h1>
<p id="lede">Two berths are free this week. Boats over nine metres go to Riverbend.</p>
<button id="book">Book a berth</button>
<button id="tide">Show the tides</button>
<script>
window.__heard = { book: 0, tide: 0 };
for (const id of ['book', 'tide'])
  document.getElementById(id).addEventListener('click', () => { window.__heard[id]++; });
</script></body></html>`;

const W = `document.querySelector('claude-feedback-widget')`;
const Q = (sel: string) => `${W}?.shadowRoot?.querySelector(${JSON.stringify(sel)})`;
const ON_SCREEN = `(() => {
  const s = ${W}.shadowRoot;
  const fab = s.querySelector('.fab');
  const r = fab.getBoundingClientRect();
  const field = s.querySelector('.composer textarea');
  return {
    armed: ${W}.feedbackMode || document.body.classList.contains('cfw-feedback-mode'),
    composers: s.querySelectorAll('.composer').length,
    cue: !!s.querySelector('.picker-banner'),
    line: !!s.querySelector('.leader polyline'),
    cursor: getComputedStyle(document.getElementById('lede')).cursor,
    outlined: [...document.querySelectorAll('h1,p,button')].filter((e) => /solid/.test(e.style.outline)).length,
    button: {
      pressed: fab.getAttribute('aria-pressed'),
      box: r.width ? [r.left, r.top, r.right, r.bottom].map(Math.round) : null,
    },
    typing: field && s.activeElement === field ? field.value : null,
    pins: [...document.querySelectorAll('.cfw-pin')].filter((p) => p.getBoundingClientRect().width > 0).length,
    heard: { ...window.__heard },
  };
})()`;

async function shoot(cdp: Cdp, name: string): Promise<void> {
  const dir = process.env.CW_BROWSER_SHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  await drawn(cdp);
  const { data } = (await cdp.send('Page.captureScreenshot')) as { data: string };
  writeFileSync(join(dir, `one-comment-${name}.png`), Buffer.from(data, 'base64'));
}

/** Press `find` until `done` holds: the first press after a frame loads can
 *  reach nothing. Once it holds nothing more is pressed. */
async function pressUntil(cdp: Cdp, s: Surface, find: string, done: string): Promise<void> {
  for (let attempt = 1; attempt <= 4; attempt++) {
    await press(cdp, s, find, find);
    for (let i = 0; i < 40; i++) {
      if (await s.eval(`!!(${done})`)) return;
      await sleep(50);
    }
    phase(TAG, `press ${attempt} on ${find} changed nothing`);
  }
  throw new Error(`never happened: ${done}`);
}

async function drive(
  cdp: Cdp,
  s: Surface,
  width: number,
  stored: () => string[],
): Promise<Reading> {
  const read = () => s.eval(ON_SCREEN) as Promise<OnScreen>;
  const tide = `document.getElementById('tide')`;
  /** One press of the page's own button, and what it did. */
  const pressTide = async (): Promise<OnScreen> => {
    const before = (await read()).heard.tide;
    await press(cdp, s, tide, "the page's button");
    await until('the page hearing its button', async () =>
      (await read()).heard.tide > before ? true : null,
    ).catch(() => phase(TAG, 'the page never heard it'));
    return read();
  };
  await until('the widget', () => s.eval(`!!${Q('.fab')} || null`));
  const idle = await read();

  phase(TAG, `pick at ${width}`);
  await pressUntil(cdp, s, Q('.fab'), Q('.picker-banner'));
  const picking = await read();
  await shoot(cdp, `${width}-1-picking`);

  phase(TAG, 'write');
  await pressUntil(cdp, s, `document.getElementById('book')`, Q('.composer'));
  await cdp.send('Input.insertText', { text: WORDS });
  await until('the words', async () => ((await read()).typing === WORDS ? true : null));
  const writing = await read();
  await shoot(cdp, `${width}-2-writing`);
  const pressedWriting = await pressTide();

  phase(TAG, 'post');
  await press(cdp, s, Q('.composer .submit'), 'Post');
  await until('the comment stored', () => (stored().length > 0 ? true : null));
  await until('the pin', async () => ((await read()).pins > 0 ? true : null)).catch(() =>
    phase(TAG, 'no pin'),
  );
  // Off the comment button, which grows under the pointer.
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 300, y: 200 });
  await until('the button at rest', async () =>
    (await s.eval(`getComputedStyle(${Q('.fab')}).transform`)) === 'none' ? true : null,
  );
  const posted = await read();
  await shoot(cdp, `${width}-3-posted`);
  const pressedAfter = await pressTide();
  return { width, idle, picking, writing, pressedWriting, posted, pressedAfter, stored: stored() };
}

async function main(): Promise<void> {
  deadline(TAG, 200_000);
  const board = await bootBoard('one-comment');
  const mocks = mkdtempSync(join(tmpdir(), 'one-comment-mock-'));
  try {
    const readings: Reading[] = [];
    for (const [width, height] of SIZES) {
      const file = join(mocks, `berths-${width}.html`);
      writeFileSync(file, MOCK);
      const B = `/workspaces/${board.ws}`;
      const { docId } = (await board.post(`${B}/docs`, {
        docId: `berths-${width}`,
        type: 'mockup',
        sourceUrl: file,
      })) as { docId: string };
      const cdp = await openPerson(width, height, {
        anonId: `one-${width}`,
        name: 'Alice',
        ws: board.ws,
      });
      const sessions = await frameSessions(cdp);
      await navigate(cdp, `${board.base}${B}/mockups/${docId}`);
      const frame = frameSurface(cdp, sessions, `!!document.getElementById('tide')`);
      readings.push(
        await drive(cdp, frame, width, () =>
          board.server.docStore.listThreads(docId).map((t) => t.comments[0]?.text ?? ''),
        ),
      );
      await closePerson(cdp);
    }
    process.stdout.write(`\n${JSON.stringify(readings)}\n`);
  } finally {
    board.lead.close();
    await shutdown();
    rmSync(mocks, { recursive: true, force: true });
  }
}

await main();
process.exit(0);
