#!/usr/bin/env bun
/**
 * The lead's spoken reply in the board's chat, in headless Chromium against a
 * real server and the real bundles, at 1180x820 and 430x932.
 *
 * The chat is open on Home. A dictated question and a typed one are posted,
 * and the lead answers both while the page stays open, so each answer reaches
 * the page live. The driver reads what the page drew: the spoken answer's
 * words, its speaker mark, the typed answer with no mark, any control that
 * shows or hides words, and where each answer's text sits in its bubble.
 *
 * `LEAD_CHAT_SHOTS=<dir>` also saves a screenshot per width there.
 *
 * Spawned by `lead-chat-spoken-browser.test.ts`, which reads the JSON it
 * prints.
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
} from '../../../scripts/headless-chrome.ts';
import {
  STARTUP_TIMEOUT_MS,
  chromeLaunchArgs,
  resolveChromeBin,
} from '../../../scripts/ui-shot-lib.ts';
import { type ServerHandle, createServer } from '../../server/src/server.ts';
import { agentStream } from '../../server/test/agent-voice-stream.ts';
import { buildWidget } from '../../widget/test/frame-driver-kit.ts';

const LEAD = { agentId: 'harborlight-lead', agentName: 'Harborlight Lead' };
const ALICE = { id: 'known-alice', name: 'Alice', kind: 'known' };
/** How long an answer may take to reach the open page. */
const LIVE_MS = 1000;

/** One answer as the page drew it. */
export interface DrawnReply {
  /** The bubble's text, the speaker's name included. */
  text: string;
  /** How many speaker marks the bubble holds. */
  marks: number;
  /** The mark's accessible name, if it has one. */
  markLabel: string | null;
  /** The mark's box, to show it is a fixed size. */
  markBox: { width: number; height: number } | null;
  /** Animations running on the mark. */
  markAnimations: number;
  /** The speaker line's height, and where the words start below the
   *  bubble's top: equal for both answers when the mark moves nothing. */
  whoHeight: number;
  textOffset: number;
  textLeft: number;
}

export interface SpokenWidthRun {
  width: number;
  /** Each answer reached the open page within `LIVE_MS`, without a reload. */
  spokenLive: boolean;
  typedLive: boolean;
  /** The page was not reloaded while the answers came. */
  samePage: boolean;
  spoken: DrawnReply | null;
  typed: DrawnReply | null;
  /** Any control in the chat that says Show words or Hide words, or the old
   *  voice bubble's button. */
  toggles: number;
}

export interface SpokenRun {
  widths: SpokenWidthRun[];
}

const step = (what: string): void => {
  process.stderr.write(`[lead-chat-spoken] ${what}\n`);
};

async function until<T>(
  what: string,
  read: () => Promise<T | null> | T | null,
  ms = 20_000,
): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await read();
    if (v !== null && v !== undefined) return v;
    await sleep(25);
  }
  throw new Error(`never happened: ${what}`);
}

const SR = `document.querySelector('[data-lead-chat="layer"]')?.shadowRoot`;

const BUTTON = `(() => {
  const host = document.querySelector('[data-lead-chat="button"]');
  const b = host && host.shadowRoot && host.shadowRoot.querySelector('button');
  if (!b) return null;
  const r = b.getBoundingClientRect();
  return r.width > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
})()`;

const OPEN = `(() => {
  const pane = ${SR}?.querySelector('.lc-pane');
  return !!pane && !pane.hidden && pane.getAnimations().length === 0 ? true : null;
})()`;

/** The agent bubble whose words include `words`, as drawn. */
const REPLY = (words: string): string => `(() => {
  const sr = ${SR};
  const msg = sr && [...sr.querySelectorAll('.lc-list .lc-msg')].find((m) => m.textContent.includes(${JSON.stringify(words)}));
  if (!msg) return null;
  msg.scrollIntoView({ block: 'center' });
  const who = msg.querySelector('.lc-msg-who');
  const body = msg.querySelector('.lc-msg-text');
  if (!who || !body) return null;
  const top = msg.getBoundingClientRect().top;
  const b = body.getBoundingClientRect();
  if (b.width === 0) return null;
  const marks = msg.querySelectorAll('.lc-spoken');
  const mark = marks[0];
  const m = mark ? mark.getBoundingClientRect() : null;
  return {
    text: msg.textContent,
    marks: marks.length,
    markLabel: mark ? mark.getAttribute('aria-label') : null,
    markBox: m ? { width: m.width, height: m.height } : null,
    markAnimations: mark ? mark.getAnimations({ subtree: true }).length : 0,
    whoHeight: who.getBoundingClientRect().height,
    textOffset: b.top - top,
    textLeft: b.left - msg.getBoundingClientRect().left,
  };
})()`;

const TOGGLES = `(() => {
  const sr = ${SR};
  if (!sr) return 0;
  const named = [...sr.querySelectorAll('button, [role="button"], [data-toggle]')].filter((b) => /show words|hide words/i.test(b.textContent + ' ' + (b.getAttribute('aria-label') || '')));
  return named.length + sr.querySelectorAll('.lc-voice-btn, .lc-voice').length;
})()`;

const browsers: Array<{ proc: ChildProcess; profile: string }> = [];

async function openBrowser(width: number, height: number): Promise<Cdp> {
  const b = await launchChrome(
    resolveChromeBin(undefined),
    (profile) => chromeLaunchArgs({ width, height }, profile, ['--mute-audio']),
    STARTUP_TIMEOUT_MS,
    `lead-chat-spoken-${width}-${process.pid}`,
    (started) => {
      browsers.push(started);
    },
  );
  const cdp = await Cdp.connect(await pageSocketUrl(b.port, STARTUP_TIMEOUT_MS));
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: width <= 1100,
  });
  // A reader who types: the agent button opens the panel.
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `try { localStorage.setItem('feedback-user-name', 'Alice'); localStorage.setItem('cw.lead-chat.mode', 'chat'); } catch {}`,
  });
  return cdp;
}

async function tap(cdp: Cdp, at: { x: number; y: number }): Promise<void> {
  for (const type of ['mousePressed', 'mouseReleased'] as const) {
    await cdp.send('Input.dispatchMouseEvent', {
      type,
      x: at.x,
      y: at.y,
      button: 'left',
      buttons: type === 'mousePressed' ? 1 : 0,
      clickCount: 1,
    });
  }
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'lead-chat-spoken-'));
  const shots = process.env.LEAD_CHAT_SHOTS;
  if (shots) mkdirSync(shots, { recursive: true });
  let handle: ServerHandle | undefined;
  let lead: Awaited<ReturnType<typeof agentStream>> | undefined;
  try {
    const widgetDist = join(dir, 'widget');
    await buildWidget(widgetDist);
    step('build the app bundles');
    const appDist = join(dir, 'app');
    const built = spawnSync(
      'bun',
      ['run', join(import.meta.dirname, '..', 'scripts', 'build.ts'), '--outdir', appDist],
      { encoding: 'utf8', timeout: 120_000 },
    );
    if (built.status !== 0) throw new Error(`app build failed:\n${built.stderr}`);
    handle = createServer({
      port: 0,
      dataDir: join(dir, 'data'),
      widgetDistDir: widgetDist,
      markdownAppDistDir: appDist,
      requireSignInToWrite: false,
    });
    const server = handle;
    const base = `http://127.0.0.1:${server.port}`;
    const post = async (path: string, payload: unknown) => {
      const res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
      return (await res.json()) as Record<string, unknown>;
    };
    const ws = (
      (await post('/workspaces', { name: 'Harborlight', author: ALICE })) as {
        workspace: { id: string };
      }
    ).workspace.id;
    server.tasks.attachAgent(ws, { ...LEAD, runtime: 'claude-code-local' });
    server.tasks.setLeadAgent(ws, LEAD.agentId, { actor: ALICE });
    lead = await agentStream(base, ws, LEAD.agentId);
    const stream = lead;
    const homeUrl = `${base}/workspaces/${ws}/home`;

    /** A question posted to the chat, and the lead's answer to it. */
    const askAndAnswer = async (question: string, via: 'voice' | 'chat', answer: string) => {
      await post(`/workspaces/${ws}/lead-chat`, { text: question, via, author: ALICE });
      const frame = await until(
        `the lead heard: ${question}`,
        () => stream.voice.find((v) => v.transcript === question) ?? null,
      );
      await post(`/workspaces/${ws}/voice-queue/${frame.queueId}/answer`, {
        agentId: LEAD.agentId,
        text: answer,
      });
    };

    const widths: SpokenWidthRun[] = [];
    for (const [width, height] of [
      [1180, 820],
      [430, 932],
    ] as const) {
      step(`open the chat at ${width}`);
      const cdp = await openBrowser(width, height);
      const loaded = cdp.once('Page.loadEventFired');
      await cdp.send('Page.navigate', { url: homeUrl });
      await loaded;
      await cdp.evaluate('window.__stillThisPage = true');
      const button = await until(
        'the agent button',
        async () => (await cdp.evaluate(BUTTON)) as { x: number; y: number } | null,
      );
      await tap(cdp, button);
      await until('the panel open', async () => (await cdp.evaluate(OPEN)) as true | null);

      const spokenWords = `Two tasks are left on Riverbend, at ${width}.`;
      const typedWords = `The Saltmarsh deploy is green, at ${width}.`;
      const read = (words: string) => async () =>
        (await cdp.evaluate(REPLY(words))) as DrawnReply | null;

      step(`a spoken answer reaches the open chat at ${width}`);
      await askAndAnswer(`What is left on Riverbend, at ${width}?`, 'voice', spokenWords);
      const spoken = await until('the spoken answer', read(spokenWords), LIVE_MS).catch(() => null);

      step(`a typed answer reaches the open chat at ${width}`);
      await askAndAnswer(`Is the Saltmarsh deploy green, at ${width}?`, 'chat', typedWords);
      const typed = await until('the typed answer', read(typedWords), LIVE_MS).catch(() => null);

      const toggles = (await cdp.evaluate(TOGGLES)) as number;
      const samePage = (await cdp.evaluate('window.__stillThisPage === true')) === true;
      if (shots) {
        await cdp.evaluate(REPLY(spokenWords));
        const png = (await cdp.send('Page.captureScreenshot', { format: 'png' })) as {
          data: string;
        };
        writeFileSync(
          join(shots, `lead-chat-spoken-${width}.png`),
          Buffer.from(png.data, 'base64'),
        );
      }
      widths.push({
        width,
        spokenLive: spoken !== null,
        typedLive: typed !== null,
        samePage,
        spoken: spoken ?? (await read(spokenWords)()),
        typed: typed ?? (await read(typedWords)()),
        toggles,
      });
      cdp.close();
    }
    const run: SpokenRun = { widths };
    process.stdout.write(`\n${JSON.stringify(run)}\n`);
  } finally {
    lead?.close();
    for (const b of browsers) await stopBrowser(b.proc, b.profile);
    await handle?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

setTimeout(() => {
  step('gave up after 150s');
  void Promise.all(browsers.map((b) => stopBrowser(b.proc, b.profile))).finally(() =>
    process.exit(3),
  );
}, 150_000).unref();
await main();
process.exit(0);
