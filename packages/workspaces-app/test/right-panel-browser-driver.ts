#!/usr/bin/env bun
/**
 * The lead chat's right panel in headless Chromium against a real server and
 * the real bundles, on the board with a task open, a doc, a mock and an
 * attached app, at 1180x820 and 430x932. On each it opens the chat and reads
 * where the panel sits against the page's top bar and the page's rightmost
 * control; scrolls the chat's list, the page and every scroller in it (the
 * open task's among them) and reads the close control again; taps it once
 * and reads the page with the chat shut.
 *
 * Spawned by `right-panel-browser.test.ts`, which asserts on the JSON this
 * prints. `RIGHT_PANEL_SHOTS=<dir>` also writes a screenshot of each state.
 */
import { type ChildProcess, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Cdp, launchChrome, sleep, stopBrowser } from '../../../scripts/headless-chrome.ts';
import {
  STARTUP_TIMEOUT_MS,
  chromeLaunchArgs,
  resolveChromeBin,
} from '../../../scripts/ui-shot-lib.ts';
import { LeadChatLog } from '../../server/src/lead-chat/log.ts';
import { type ServerHandle, createServer } from '../../server/src/server.ts';
import { startDevServer } from '../../server/test/app-dev-server-fixture.ts';
import { buildWidget } from '../../widget/test/frame-driver-kit.ts';
import { CHROME_LOG_ARGS, connectWatched, dumpRunning, onceWithin } from './chrome-stall.ts';
import { tapDelivered } from './lead-chat-tap-probe.ts';
import {
  type DocTabsRun,
  type FrameTabsRun,
  type PanelRead,
  type Rect,
  type RightPanelRun,
  SCROLL_PAGE,
  type SurfaceRun,
  TABS_READ,
  type TabsRead,
  panelRead,
} from './right-panel-browser-reading.ts';

const LEAD = { agentId: 'harborlight-lead', agentName: 'Harborlight Lead' };
const ALICE = { id: 'known-alice', name: 'Alice', kind: 'known' as const };

const step = (what: string): void => {
  process.stderr.write(`[right-panel-driver] ${what}\n`);
};

async function until<T>(what: string, read: () => Promise<T | null>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await read();
    if (v !== null && v !== undefined) return v;
    await sleep(50);
  }
  throw new Error(`never happened: ${what}`);
}

const browsers: Array<{ proc: ChildProcess; profile: string }> = [];

async function openBrowser(width: number, height: number): Promise<Cdp> {
  const b = await launchChrome(
    resolveChromeBin(undefined),
    (profile) => chromeLaunchArgs({ width, height }, profile, ['--mute-audio', ...CHROME_LOG_ARGS]),
    STARTUP_TIMEOUT_MS,
    `right-panel-${width}-${process.pid}`,
    (started) => {
      browsers.push(started);
    },
  );
  const cdp = await connectWatched(b, `page at ${width}`, step);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: width <= 1100,
  });
  // A returning reader in Chat first, so no prompt sits over the page.
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `try { localStorage.setItem('feedback-user-name', 'Alice'); } catch {}`,
  });
  return cdp;
}

/** Many short lines and a long one, so every scroller has somewhere to go. */
const LONG = Array.from({ length: 60 }, (_, i) => `Line ${i + 1} of the Saltmarsh notes.`);
/** Whether the page's body holds the last of those lines. The served page has
 *  its body, without them, until its script draws the task or the doc: about
 *  4s for a doc when Chrome never answers the page's IndexedDB open. */
const drawnTo = (body: string): string =>
  `!!document.querySelector(${JSON.stringify(body)})?.textContent.includes(${JSON.stringify(LONG.at(-1))})`;

/**
 * On a doc: the doc's Comments button opens the panel on its comments, the
 * agent button brings the chat forward as the other tab, one tap on the
 * Comments tab goes back, "Show both" stacks them, and Close shuts both.
 */
async function tabsOnDoc(
  cdp: Cdp,
  width: number,
  url: string,
  shot: (name: string) => Promise<void>,
): Promise<DocTabsRun> {
  step(`the doc's tabs at ${width}`);
  const read = async (): Promise<TabsRead> => (await cdp.evaluate(TABS_READ)) as TabsRead;
  const loaded = onceWithin(cdp, 'Page.loadEventFired', step);
  await cdp.send('Page.navigate', { url });
  await loaded;
  // The Comments button is in the served page before the doc's script wires
  // it; a tap before then does nothing, so wait for the drawer to be adopted.
  const first = await until('the doc with its comments in the panel, closed', async () => {
    const r = await read();
    return r.at.toggle && r.at.agent && r.adopted && !r.open ? r : null;
  });
  const after = async (what: string, at: Rect | null, done: (r: TabsRead) => boolean) => {
    if (!at) throw new Error(`nothing to tap for ${what}`);
    await tapDelivered(cdp, at, step);
    const r = await until(what, async () => {
      const r = await read();
      return done(r) ? r : null;
    });
    await shot(`doc-tabs-${what.replace(/\W+/g, '-')}`);
    return r;
  };
  const comments = await after('the comments in the panel', first.at.toggle, (r) => r.comments);
  const agent = await after('the chat in front', comments.at.agent, (r) => r.chat);
  const back = await after('the comments in front again', agent.at.comments, (r) => r.comments);
  const both = await after('both stacked', back.at.split, (r) => r.comments && r.chat);
  const closed = await after('the panel shut', both.at.close, (r) => !r.open);
  return { width, steps: { comments, agent, back, both, closed } };
}

/**
 * On a mock or an app the Comments tab shows the frame's threads in the
 * panel, as the host page lists them, and the agent button brings the chat
 * back. Close then shuts the panel.
 */
async function tabsOnFrame(
  cdp: Cdp,
  width: number,
  surface: string,
  url: string,
  shot: (name: string) => Promise<void>,
): Promise<FrameTabsRun> {
  step(`the ${surface}'s tabs at ${width}`);
  const read = async (): Promise<TabsRead> => (await cdp.evaluate(TABS_READ)) as TabsRead;
  const loaded = onceWithin(cdp, 'Page.loadEventFired', step);
  await cdp.send('Page.navigate', { url });
  await loaded;
  const first = await until(`the agent button on the ${surface}`, async () => {
    const r = await read();
    return r.at.agent && !r.open ? r : null;
  });
  const after = async (what: string, at: Rect | null, done: (r: TabsRead) => boolean) => {
    if (!at) throw new Error(`nothing to tap for ${what}`);
    await tapDelivered(cdp, at, step);
    const r = await until(what, async () => {
      const r = await read();
      return done(r) ? r : null;
    });
    await shot(`${surface}-tabs-${what.replace(/\W+/g, '-')}`);
    return r;
  };
  const chat = await after(
    'the chat open',
    first.at.agent,
    (r) => r.chat && r.at.comments !== null,
  );
  const comments = await after(
    'the frame comments in the panel',
    chat.at.comments,
    (r) => r.open && r.comments && r.frameView,
  );
  const back = await after('the chat back', comments.at.agent, (r) => r.chat && !r.frameView);
  // Shut, so the next page does not open with the chat already up.
  await after('the panel shut', back.at.close, (r) => !r.open);
  return { surface, width, steps: { chat, comments, back } };
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'right-panel-'));
  const shots = process.env.RIGHT_PANEL_SHOTS;
  if (shots) mkdirSync(shots, { recursive: true });
  const dev = startDevServer();
  let handle: ServerHandle | undefined;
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
    const post = async (path: string, payload: unknown) => {
      const res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', host: `localhost:${server.port}` },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
      return (await res.json()) as Record<string, unknown>;
    };
    const author = { id: 'agent-harborlight', name: 'Harborlight notes', kind: 'agent' };
    const ws = (
      (await post('/workspaces', { name: 'Harborlight', author })) as { workspace: { id: string } }
    ).workspace.id;
    server.tasks.attachAgent(ws, { ...LEAD, runtime: 'claude-code-local' });
    server.tasks.setLeadAgent(ws, LEAD.agentId, { actor: ALICE });

    const made = server.tasks.createTask(ws, {
      title: 'Moor the Riverbend ferry',
      body: `Alice can moor the ferry so that it stays at the dock.\n\n${LONG.join('\n\n')}`,
      actor: ALICE,
    });
    if (!made.ok) throw new Error('the task was refused');

    // A chat long enough to scroll.
    const log = new LeadChatLog(dataDir);
    const t0 = Date.now() - 60 * 60_000;
    for (let i = 0; i < 30; i++) {
      log.append(ws, {
        id: `m${i}`,
        role: i % 2 ? 'agent' : 'person',
        author: i % 2 ? { id: LEAD.agentId, name: LEAD.agentName } : ALICE,
        text: `Message ${i + 1} about the Harborlight dock, long enough to wrap once or twice in the panel.`,
        ts: t0 + i * 1000,
        ...(i % 2 ? {} : { state: 'answered' as const, via: 'chat' as const }),
      });
    }

    const plan = join(dir, 'saltmarsh-plan.md');
    writeFileSync(plan, `# Saltmarsh signup\n\n${LONG.join('\n\n')}\n`);
    const doc = String(
      (
        await post(`/workspaces/${ws}/docs`, {
          docId: 'saltmarsh-plan',
          type: 'markdown',
          sourceUrl: plan,
        })
      ).docId,
    );
    const mockFile = join(dir, 'signup.html');
    writeFileSync(
      mockFile,
      `<!doctype html><html><head><title>Signup</title></head><body><h1>Join Saltmarsh</h1>${LONG.map((l) => `<p>${l}</p>`).join('')}</body></html>`,
    );
    const mock = String(
      (
        await post(`/workspaces/${ws}/docs`, {
          docId: 'signup-mock',
          type: 'mockup',
          sourceUrl: mockFile,
        })
      ).docId,
    );
    await post(`/workspaces/${ws}/docs:attach`, { docId: mock });
    const app = String(
      (
        await post(`/workspaces/${ws}/apps`, {
          docId: 'harborlight-site',
          origin: `${dev.origin}/`,
          title: 'Harborlight site',
        })
      ).docId,
    );

    const FRAME = 'iframe[data-cw-mock-frame]';
    const surfaces: Array<[string, string, string]> = [
      ['board', `${base}/workspaces/${ws}?task=${made.task.id}`, '.board-detail'],
      ['doc', `${base}/workspaces/${ws}/docs/${doc}`, '#main'],
      ['mock', `${base}/workspaces/${ws}/mockups/${mock}`, FRAME],
      ['app', `${base}/workspaces/${ws}/apps/${app}/`, FRAME],
    ];
    const runs: SurfaceRun[] = [];
    const docTabs: DocTabsRun[] = [];
    const frameTabs: FrameTabsRun[] = [];
    for (const [width, height] of [
      [1180, 820],
      [430, 932],
    ] as const) {
      const cdp = await openBrowser(width, height);
      const shot = async (name: string): Promise<void> => {
        if (!shots) return;
        const png = (await cdp.send('Page.captureScreenshot', { format: 'png' })) as {
          data: string;
        };
        writeFileSync(join(shots, `${name}-${width}.png`), Buffer.from(png.data, 'base64'));
      };
      for (const [surface, url, body] of surfaces) {
        step(`${surface} at ${width}`);
        const read = async (): Promise<PanelRead> =>
          (await cdp.evaluate(panelRead(body))) as PanelRead;
        const loaded = onceWithin(cdp, 'Page.loadEventFired', step);
        await cdp.send('Page.navigate', { url });
        await loaded;
        const before = await until(
          `the agent button and the page's body on the ${surface}`,
          async () => {
            const r = await read();
            if (!r.button || !r.body || r.body.width <= 0) return null;
            // A mock's and an app's text is in their frame, which scrolls itself.
            return body === FRAME || (await cdp.evaluate(drawnTo(body))) ? r : null;
          },
        );
        await tapDelivered(cdp, before.button as Rect, step);
        const open = await until('the panel open, its list filled', async () => {
          const r = await read();
          return r.pane && r.close && r.listScroll.max > 0 ? r : null;
        });
        await shot(`${surface}-open`);

        // The chat's list first, under a real wheel, then the page beside or
        // above it, then every scroller the page has.
        const pane = open.pane as Rect;
        const wheel = async (x: number, y: number): Promise<void> => {
          await cdp.send('Input.dispatchMouseEvent', {
            type: 'mouseWheel',
            x,
            y,
            deltaX: 0,
            deltaY: -4000,
          });
          await cdp.send('Input.dispatchMouseEvent', {
            type: 'mouseWheel',
            x,
            y,
            deltaX: 0,
            deltaY: 4000,
          });
        };
        await wheel(pane.left + pane.width / 2, pane.top + pane.height / 2);
        const pageAt =
          width > 1100
            ? { x: pane.left / 2, y: height / 2 }
            : { x: 60, y: (open.barBottom ?? 48) / 2 };
        await wheel(pageAt.x, pageAt.y);
        const pageScrollers = (await cdp.evaluate(SCROLL_PAGE)) as number;
        await sleep(100);
        const scrolled = await read();
        await shot(`${surface}-scrolled`);
        await tapDelivered(cdp, (scrolled.close ?? open.close) as Rect, step);
        const closed = await until('the panel shut', async () => {
          const r = await read();
          return r.pane ? null : r;
        });
        runs.push({ surface, width, before, open, scrolled, pageScrollers, closed });
      }
      docTabs.push(await tabsOnDoc(cdp, width, `${base}/workspaces/${ws}/docs/${doc}`, shot));
      for (const [surface, url] of surfaces.filter(([s]) => s === 'mock' || s === 'app')) {
        frameTabs.push(await tabsOnFrame(cdp, width, surface, url, shot));
      }
      cdp.close();
    }
    const run: RightPanelRun = { surfaces: runs, docTabs, frameTabs };
    process.stdout.write(`\n${JSON.stringify(run)}\n`);
  } catch (e) {
    await dumpRunning(step);
    throw e;
  } finally {
    for (const b of browsers) await stopBrowser(b.proc, b.profile);
    await handle?.stop();
    await dev.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

setTimeout(() => {
  step('gave up after 200s');
  void dumpRunning(step)
    .finally(() => Promise.all(browsers.map((b) => stopBrowser(b.proc, b.profile))))
    .finally(() => process.exit(3));
}, 200_000).unref();
await main();
process.exit(0);
