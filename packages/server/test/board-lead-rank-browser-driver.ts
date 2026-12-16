#!/usr/bin/env bun
/**
 * A board's lead ranks two of its board's review items, and the board page's
 * queue shows them first, in rank order, then the item marked `blocks`, then
 * the rest. A third rank set while the page is open reaches it without a
 * reload. Headless Chromium at 1180x820 against a real server; the ranks go
 * through `POST /api/review-queue/rank` with the lead's own agent token.
 *
 * Spawned by `packages/workspaces-app/test/board-lead-rank-browser.test.ts`,
 * which reads the JSON this prints on its last line.
 *
 * audit: no-text — nothing here reads a source file, a bundle or a
 * stylesheet; every value it returns was read off the running page.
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
import { type ServerHandle, createServer } from '../src/server.ts';
import { waitFor } from './wait-for.ts';

const LEAD = 'agent-harborlight-lead';
const FILER = { id: 'agent-riverbend', name: 'Riverbend Bot', kind: 'agent' };

/** The asks, filed in this order onto tasks in this board order. */
const ASKS = {
  plainFirst: 'Does the Harborlight timetable read right?',
  blocking: 'Which Saltmarsh tide source counts?',
  rankedSecond: 'Is the Riverbend ferry chart right?',
  rankedFirst: 'Which Harborlight logo goes on the cover?',
} as const;

export interface BoardLeadRankReading {
  /** The queue's row titles before any rank: the board's own order. */
  unranked: string[];
  /** After the lead ranked `rankedFirst` 1 and `rankedSecond` 2, on load. */
  ranked: string[];
  /** After the lead ranked `plainFirst` 3 with the page open. */
  live: string[];
  errors: string[];
}

const step = (what: string): void => {
  process.stderr.write(`[board-lead-rank-browser-driver] ${what}\n`);
};

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'board-lead-rank-browser-'));
  let handle: ServerHandle | undefined;
  let browser: { proc: ChildProcess; profile: string } | undefined;
  try {
    step('build the board client');
    const appDist = join(dir, 'app');
    const built = spawnSync(
      'bun',
      [
        'run',
        join(import.meta.dirname, '../../workspaces-app/scripts/build.ts'),
        '--outdir',
        appDist,
      ],
      { encoding: 'utf8', timeout: 120_000 },
    );
    if (built.status !== 0) throw new Error(`board client build failed:\n${built.stderr}`);

    let callerIs: string | null = null;
    handle = createServer({
      port: 0,
      dataDir: join(dir, 'data'),
      markdownAppDistDir: appDist,
      spawnerAgentId: null,
      identifyAgentCaller: async () => ({ ok: true, agentId: callerIs, via: 'session' }),
    });
    const local = `http://127.0.0.1:${handle.port}`;
    const send = async (method: string, path: string, body: unknown, headers = {}) => {
      const r = await fetch(`${local}${path}`, {
        method,
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });
      if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
      return (await r.json()) as Record<string, { id: string }>;
    };
    const board = handle.tasks.createWorkspace('Harborlight').id;
    await send('PUT', `/workspaces/${board}/lead`, {
      leadAgentId: LEAD,
      author: { id: LEAD, name: 'Harborlight Lead', kind: 'agent' },
    });
    const ids: Record<string, string> = {};
    for (const [name, headline] of Object.entries(ASKS)) {
      const task = (
        await send('POST', `/workspaces/${board}/tasks`, {
          title: `Agent can settle ${name} so that the Harborlight launch holds`,
          author: FILER,
        })
      ).task;
      const item = (
        await send('POST', `/workspaces/${board}/tasks/${task?.id}/review-items`, {
          author: FILER,
          review: {
            shape: 'review',
            headline,
            ...(name === 'blocking' ? { blocks: { what: 'the Saltmarsh tide import' } } : {}),
          },
        })
      ).item;
      ids[name] = item?.id ?? '';
    }
    const rank = async (name: keyof typeof ASKS, value: number) => {
      callerIs = LEAD;
      const { token } = (await (await fetch(`${local}/api/agents/${LEAD}/token`)).json()) as {
        token: string;
      };
      await send(
        'POST',
        '/api/review-queue/rank',
        { agentId: LEAD, key: ids[name], rank: value },
        { authorization: `Bearer ${token}` },
      );
    };

    step('launch Chrome');
    const b = await launchChrome(
      resolveChromeBin(undefined),
      (profile) => chromeLaunchArgs({ width: 1180, height: 820 }, profile),
      STARTUP_TIMEOUT_MS,
      `board-lead-rank-browser-${process.pid}`,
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
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1180,
      height: 820,
      deviceScaleFactor: 2,
      mobile: false,
    });
    const titles = async (): Promise<string[]> =>
      (await cdp.evaluate(
        `[...document.querySelectorAll('.board-review-row .board-review-row-title')].map((e) => e.textContent.trim())`,
      )) as string[];
    const open = async () => {
      const loaded = cdp.once('Page.loadEventFired');
      await cdp.send('Page.navigate', { url: `${local}/workspaces/${board}/home` });
      await withTimeout(loaded, 30_000, 'the board page to load');
    };
    const settle = async (want: number, describe: string, match?: (t: string[]) => boolean) => {
      await waitFor(
        async () => {
          const t = await titles().catch(() => []);
          return t.length === want && (!match || match(t));
        },
        { timeout: 20_000, describe },
      ).catch(() => undefined);
      return titles();
    };

    step('the board unranked');
    await open();
    const unranked = await settle(4, 'four queue rows');

    step('the lead ranks two, and the page loads');
    await rank('rankedFirst', 1);
    await rank('rankedSecond', 2);
    await open();
    const ranked = await settle(4, 'the ranked rows first', (t) => t[0] === ASKS.rankedFirst);

    step('the lead ranks a third with the page open');
    await rank('plainFirst', 3);
    const live = await settle(4, 'the live rank', (t) => t[2] === ASKS.plainFirst);

    cdp.close();
    const reading: BoardLeadRankReading = { unranked, ranked, live, errors };
    process.stdout.write(`\n${JSON.stringify(reading)}\n`);
  } finally {
    if (browser) await stopBrowser(browser.proc, browser.profile);
    await handle?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

await main();
process.exit(0);
