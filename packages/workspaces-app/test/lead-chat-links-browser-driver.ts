#!/usr/bin/env bun
/**
 * Tapping a link in the lead's reply, in headless Chromium against a real
 * server and the real bundles, on a board's Home at 1180x820 and 430x932.
 *
 * The chat holds a spoken question and the lead's answer to it (drawn as a
 * spoken bubble, its words always shown) and a typed reply; each reply
 * carries an absolute link to a doc on this server, written as a markdown
 * bullet, and a root-relative one. Each link is pressed, and while the press
 * is held the chat redraws — the lead's session takes a question still on its
 * way, as happens throughout a conversation — and then released. The driver
 * records where the tap went: a new tab's URL, or the page's own.
 *
 * The redraw is the point. While voice is on the chat redraws on every word
 * the listener hears, and a list rebuilt under a press loses the tap: Chromium
 * sends the click to what the press and release share, not to the link, and
 * iOS Safari drops it.
 *
 * Spawned by `lead-chat-links-browser.test.ts`, which reads the JSON it
 * prints.
 */
import { type ChildProcess, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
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
import { LeadChatLog } from '../../server/src/lead-chat/log.ts';
import { type ServerHandle, createServer } from '../../server/src/server.ts';
import { agentStream } from '../../server/test/agent-voice-stream.ts';
import { buildWidget } from '../../widget/test/frame-driver-kit.ts';
import { FORGET_TAB } from './lead-chat-fresh-tab.ts';

const LEAD = { agentId: 'harborlight-lead', agentName: 'Harborlight Lead' };
const ALICE = { id: 'known-alice', name: 'Alice', kind: 'known' };

/** One tap on one link: where the reader ended up. */
export interface LinkTap {
  /** Which message and which link: `voice-absolute`, `typed-relative`, … */
  name: string;
  /** The link's href as drawn, or null when the reply drew no link. */
  href: string | null;
  /** URLs of the tabs the tap opened. */
  opened: string[];
  /** The board tab's URL after the tap. */
  pageUrl: string;
  /** How far above the list's foot it was scrolled when pressed, in px. */
  offFoot: number;
}

export interface LinksWidthRun {
  width: number;
  /** The doc URL each tap should reach. */
  docPath: string;
  taps: LinkTap[];
}

export interface LinksRun {
  widths: LinksWidthRun[];
}

const step = (what: string): void => {
  process.stderr.write(`[lead-chat-links] ${what}\n`);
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

const browsers: Array<{ proc: ChildProcess; profile: string }> = [];

interface Opened {
  cdp: Cdp;
  port: number;
}

async function openBrowser(width: number, height: number): Promise<Opened> {
  const b = await launchChrome(
    resolveChromeBin(undefined),
    (profile) => chromeLaunchArgs({ width, height }, profile, ['--mute-audio']),
    STARTUP_TIMEOUT_MS,
    `lead-chat-links-${width}-${process.pid}`,
    (started) => {
      browsers.push(started);
    },
  );
  const cdp = await Cdp.connect(await pageSocketUrl(b.port, STARTUP_TIMEOUT_MS));
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  const mobile = width <= 1100;
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile,
  });
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `try { localStorage.setItem('feedback-user-name', 'Alice'); } catch {}`,
  });
  return { cdp, port: b.port };
}

/** Every page tab the browser holds, by URL. */
async function tabs(port: number): Promise<Array<{ id: string; url: string }>> {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`);
  const list = (await res.json()) as Array<{ id: string; type: string; url: string }>;
  return list.filter((t) => t.type === 'page').map((t) => ({ id: t.id, url: t.url }));
}

const BUTTON = `(() => {
  const host = document.querySelector('[data-lead-chat="button"]');
  const btn = host && host.shadowRoot && host.shadowRoot.querySelector('button');
  const r = btn ? btn.getBoundingClientRect() : null;
  return r && r.width > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
})()`;

/** The centre of an element inside the chat's shadow root, or null when it
 *  is not drawn. It is scrolled into view, and then to a few px short of
 *  the list's foot when it stays in view there: inside the 40px in which the
 *  chat follows the conversation down, where a redraw that pulled the list
 *  to its foot would move the link out from under the press. */
const centreOf = (selector: string): string => `(() => {
  const sr = document.querySelector('[data-lead-chat="layer"]')?.shadowRoot;
  const pane = sr && sr.querySelector('.lc-pane');
  if (!pane || pane.hidden || pane.getAnimations().length > 0) return null;
  const el = sr.querySelector(${JSON.stringify(selector)});
  if (!el) return null;
  el.scrollIntoView({ block: 'center' });
  const list = sr.querySelector('.lc-list');
  const box = list.getBoundingClientRect();
  const was = list.scrollTop;
  const foot = list.scrollHeight - list.clientHeight;
  // The first offset inside the follow window that keeps the link in view.
  for (const off of [20, 10, 30, 5, 35, 2, 38]) {
    if (foot - off <= 0) continue;
    list.scrollTop = foot - off;
    const s = el.getBoundingClientRect();
    if (s.top >= box.top && s.bottom <= box.bottom) break;
    list.scrollTop = was;
  }
  const r = el.getBoundingClientRect();
  if (r.width === 0) return null;
  const offFoot = Math.round(list.scrollHeight - list.clientHeight - list.scrollTop);
  return { x: r.left + Math.min(r.width / 2, 12), y: r.top + r.height / 2, href: el.getAttribute('href'), offFoot };
})()`;

type Mouse = 'mousePressed' | 'mouseReleased';
const mouse = (cdp: Cdp, type: Mouse, x: number, y: number) =>
  cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });

async function tap(cdp: Cdp, x: number, y: number): Promise<void> {
  await mouse(cdp, 'mousePressed', x, y);
  await mouse(cdp, 'mouseReleased', x, y);
}

/** The state line a person's message wears, or null before it is drawn. */
const stateOf = (id: string): string => `(() => {
  const sr = document.querySelector('[data-lead-chat="layer"]')?.shadowRoot;
  const s = sr && sr.querySelector('.lc-msg[data-message-id=${JSON.stringify(id)}] .lc-state');
  return s ? s.dataset.s : null;
})()`;

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'lead-chat-links-'));
  let handle: ServerHandle | undefined;
  const leads: Array<Awaited<ReturnType<typeof agentStream>>> = [];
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
    const dataDir = join(dir, 'data');
    handle = createServer({
      port: 0,
      dataDir,
      widgetDistDir: widgetDist,
      markdownAppDistDir: appDist,
      requireSignInToWrite: false,
    });
    const server = handle;
    const base = `http://127.0.0.1:${server.port}`;
    const log = new LeadChatLog(dataDir);
    const leadAuthor = { id: LEAD.agentId, name: LEAD.agentName };
    const reply = (label: string, docPath: string): string =>
      [
        `Here is the ${label} summary.`,
        '',
        `- [What We Know](${base}${docPath}): the research summary`,
        `- [Same doc, relative](${docPath}): the same page`,
      ].join('\n');

    /**
     * A board of its own for each width, holding a spoken question and the
     * lead's answer, then a typed one and its answer. Every question a run
     * asks stays in the chat under the links, so a board shared across widths
     * pushed the second width's links out of reach of the list's foot.
     */
    const board = async () => {
      const res = await fetch(`${base}/workspaces`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Harborlight', author: ALICE }),
      });
      if (!res.ok) throw new Error(`/workspaces: ${res.status} ${await res.text()}`);
      const ws = ((await res.json()) as { workspace: { id: string } }).workspace.id;
      server.tasks.attachAgent(ws, { ...LEAD, runtime: 'claude-code-local' });
      server.tasks.setLeadAgent(ws, LEAD.agentId, { actor: ALICE });
      const stream = await agentStream(base, ws, LEAD.agentId);
      leads.push(stream);
      const docPath = `/workspaces/${ws}/docs/d-riverbend`;
      const t0 = Date.now() - 10 * 60_000;
      log.append(ws, {
        id: 'asked',
        role: 'person',
        author: ALICE,
        text: 'Where is the Saltmarsh research?',
        ts: t0,
        state: 'answered',
        via: 'voice',
      });
      log.append(ws, {
        id: 'voice',
        role: 'agent',
        author: leadAuthor,
        text: reply('spoken', docPath),
        ts: t0 + 1000,
        replyTo: 'asked',
      });
      log.append(ws, {
        id: 'typed-ask',
        role: 'person',
        author: ALICE,
        text: 'And in writing?',
        ts: t0 + 2000,
        state: 'answered',
        via: 'chat',
      });
      log.append(ws, {
        id: 'typed',
        role: 'agent',
        author: leadAuthor,
        text: reply('typed', docPath),
        ts: t0 + 3000,
        replyTo: 'typed-ask',
      });

      /** A question typed to the lead, still on its way: the lead's session
       *  has not taken it, so taking it later redraws the chat. */
      const ask = async (text: string): Promise<{ id: string; queueId: string }> => {
        const r = await fetch(`${base}/workspaces/${ws}/lead-chat`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text, author: ALICE }),
        });
        if (!r.ok) throw new Error(`/lead-chat: ${r.status} ${await r.text()}`);
        const id = ((await r.json()) as { message: { id: string } }).message.id;
        const frame = await until('the question to reach the lead', () => {
          return stream.voice.find((f) => f.transcript === text) ?? null;
        });
        if (!frame.queueId) throw new Error('the question carried no queue id');
        return { id, queueId: frame.queueId };
      };
      return { ws, docPath, ask, homeUrl: `${base}/workspaces/${ws}/home` };
    };

    const widths: LinksWidthRun[] = [];
    for (const [width, height] of [
      [1180, 820],
      [430, 932],
    ] as const) {
      const { ws, docPath, ask, homeUrl } = await board();
      const { cdp, port } = await openBrowser(width, height);
      const taps: LinkTap[] = [];
      for (const [msg, which, nth] of [
        ['voice', 'absolute', 1],
        ['voice', 'relative', 2],
        ['typed', 'absolute', 1],
        ['typed', 'relative', 2],
      ] as const) {
        const name = `${msg}-${which}`;
        step(`${name} at ${width}`);
        const asked = await ask(`Which doc for ${name} at ${width}?`);
        // A link followed while voice was starting brings the bar out on the next
        // page, where a tap on the agent button closes it and opens no chat.
        await cdp.evaluate(`location.protocol === 'about:' || ${FORGET_TAB}`);
        const loaded = cdp.once('Page.loadEventFired');
        await cdp.send('Page.navigate', { url: homeUrl });
        await loaded;
        const btn = await until('the agent button', async () => {
          return (await cdp.evaluate(BUTTON)) as { x: number; y: number } | null;
        });
        await tap(cdp, btn.x, btn.y);
        const body = `.lc-msg[data-message-id="${msg}"] .lc-md`;
        const link = await until(`the ${name} link`, async () => {
          return (await cdp.evaluate(centreOf(`${body} li:nth-of-type(${nth}) a`))) as {
            x: number;
            y: number;
            href: string | null;
            offFoot: number;
          } | null;
        }).catch(() => null);
        if (!link) {
          taps.push({ name, href: null, opened: [], pageUrl: homeUrl, offFoot: -1 });
          continue;
        }
        const before = new Set((await tabs(port)).map((t) => t.id));
        // The finger goes down on the link; while it is down the lead's
        // session takes the question, which redraws the chat; then it lifts.
        await mouse(cdp, 'mousePressed', link.x, link.y);
        const acked = await fetch(`${base}/workspaces/${ws}/voice-queue/${asked.queueId}/ack`, {
          method: 'POST',
        });
        if (!acked.ok) throw new Error(`ack: ${acked.status}`);
        await until('the chat to redraw with the question received', async () => {
          return (await cdp.evaluate(stateOf(asked.id))) === 'received' ? true : null;
        });
        await mouse(cdp, 'mouseReleased', link.x, link.y);
        // A tap that goes somewhere goes within a second or two; one that
        // does not leaves both the tabs and the page where they were.
        const landed = await until(
          'the tap to go somewhere',
          async () => {
            const now = await tabs(port);
            const fresh = now.filter((t) => !before.has(t.id) && t.url !== 'about:blank');
            const here = String(await cdp.evaluate('location.href').catch(() => ''));
            if (fresh.length > 0) return { opened: fresh.map((t) => t.url), pageUrl: here };
            if (here.includes('/docs/')) return { opened: [], pageUrl: here };
            return null;
          },
          4000,
        ).catch(async () => ({
          opened: [],
          pageUrl: String(await cdp.evaluate('location.href').catch(() => '')),
        }));
        for (const t of await tabs(port)) {
          if (!before.has(t.id)) await fetch(`http://127.0.0.1:${port}/json/close/${t.id}`);
        }
        taps.push({ name, href: link.href, offFoot: link.offFoot, ...landed });
      }
      widths.push({ width, docPath, taps });
      cdp.close();
    }
    const run: LinksRun = { widths };
    process.stdout.write(`\n${JSON.stringify(run)}\n`);
  } finally {
    for (const l of leads) l.close();
    for (const b of browsers) await stopBrowser(b.proc, b.profile);
    await handle?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

setTimeout(() => {
  step('gave up after 170s');
  void Promise.all(browsers.map((b) => stopBrowser(b.proc, b.profile))).finally(() =>
    process.exit(3),
  );
}, 170_000).unref();
await main();
process.exit(0);
