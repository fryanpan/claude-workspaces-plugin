#!/usr/bin/env bun
/**
 * Home's "For you" on a page that is ALREADY OPEN: headless Chromium against
 * a real server and the real client build, at 1180x820 and then at 430x932.
 *
 * The reader is the board's owner on a loopback browser. With Home open, a
 * collaborator replies on a thread the owner wrote on and tags the owner on a
 * new thread, and the lead agent files an ask for @all — in that order, so
 * the list's order is the design's (asks, tags, replies) and not the order
 * things arrived. Tags and replies are a person's: an agent's comment makes
 * no For you row (`for-you.ts`). Then:
 *
 *  - one more tag is posted and the time until the open page draws it is
 *    read (the "within 1s" line — reported, never asserted on);
 *  - the reply row is tapped, which opens its thread and records it opened;
 *    the row leaves the list;
 *  - a second Home tab is opened on the same board, and the tag row is
 *    tapped in the first; the tag leaves both, the second without a reload;
 *  - the collaborator replies on that thread, and the tag comes back on the
 *    second tab, citing the reply;
 *  - the collaborator tags the owner on a second task, and the first tab opens that
 *    task's panel by its link, not from Home; the tag leaves the second tab,
 *    and the tags on the first task stay.
 *
 * At 430 the page is reloaded, a fresh tag is posted and read the same way,
 * and every row is measured against the viewport.
 *
 * Spawned by `for-you-live-browser.test.ts`, which reads the JSON this
 * prints on its last line. `CW_SHOT_DIR` set: both widths are saved there.
 */
import { type ChildProcess, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Cdp,
  launchChrome,
  pageSocketUrl,
  sleep,
  stopBrowser,
  withTimeout,
} from '../../../scripts/headless-chrome.ts';
import {
  STARTUP_TIMEOUT_MS,
  chromeLaunchArgs,
  resolveChromeBin,
} from '../../../scripts/ui-shot-lib.ts';
import { resetOwnerIdentities } from '../../server/src/actor-identity.ts';
import { type ServerHandle, createServer } from '../../server/src/server.ts';

const LEAD = { id: 'agent-harborlight', name: 'Harborlight', kind: 'agent' };
/** A person: only a person's tag or reply makes a For you row. */
const PEER = { id: 'user-saltmarsh', name: 'Saltmarsh', kind: 'known' };

export interface ForYouRowRead {
  /** `ask`, `tag` or `reply`. */
  kind: string;
  title: string;
  /** Within the viewport's width. */
  fits: boolean;
}

export interface ForYouLiveReading {
  /** The rows once the reply, the tag and the ask had all been posted. */
  first: ForYouRowRead[];
  /** No header, label or other element sits between two rows. */
  oneList: boolean;
  /** Milliseconds from a tag's POST returning to the open page drawing it. */
  tagMs: number;
  /** The rows after the reply row was tapped. */
  afterReplyOpened: ForYouRowRead[];
  /** The rows after the tag row was tapped. */
  afterTagOpened: ForYouRowRead[];
  /** What each step read, by row title, so the cases need no fixture text. */
  seen: {
    /** The panel the tap opened marked the other tag on its task too. */
    siblingGone: boolean;
    /** The tapped tag is off the first tab, and off the second without a reload. */
    tagOffBoth: boolean;
    /** The lead's reply brought it back on the second tab, citing the reply. */
    backWithReply: boolean;
    /** Opening the second task's panel took its tag off the second tab… */
    panelTagOff: boolean;
    /** …and left the first task's returned tag where it was. */
    otherTaskKept: boolean;
  };
  /** The second tab's rows once the tap's clear reached it, and how long that took. */
  otherTab: {
    cleared: ForYouRowRead[];
    clearMs: number;
    retagged: ForYouRowRead[];
    /** After the first tab opened the second task's panel by its link. */
    afterPanel: ForYouRowRead[];
  };
  /** At 430: the rows, the new tag's time, and whether the page scrolls sideways. */
  narrow: { rows: ForYouRowRead[]; tagMs: number; sideways: boolean };
  /** Every read came off the page opened before the first post. */
  samePage: boolean;
  errors: string[];
}

const step = (what: string): void => {
  process.stderr.write(`[for-you-live-driver] ${what}\n`);
};

const READ_ROWS = `[...document.querySelectorAll('#board-home-review .board-home-review-card > .board-review-row:not(.board-review-row-done)')].map((r) => {
  const rect = r.getBoundingClientRect();
  return {
    kind: r.dataset.forYou ?? 'ask',
    title: r.querySelector('.board-review-row-title')?.textContent ?? '',
    fits: rect.left >= 0 && rect.right <= window.innerWidth + 0.5,
  };
})`;

const ONE_LIST = `(() => {
  const rows = [...document.querySelectorAll('#board-home-review .board-home-review-card > .board-review-row')];
  return rows.every((r, i) => i === 0 || r.previousElementSibling === rows[i - 1]);
})()`;

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'for-you-live-'));
  let handle: ServerHandle | undefined;
  let browser: { proc: ChildProcess; profile: string } | undefined;
  try {
    step('build the client');
    const appDist = join(dir, 'app');
    const built = spawnSync(
      'bun',
      ['run', join(import.meta.dirname, '..', 'scripts', 'build.ts'), '--outdir', appDist],
      { encoding: 'utf8', timeout: 120_000 },
    );
    if (built.status !== 0) throw new Error(`client build failed:\n${built.stderr}`);

    const dataDir = join(dir, 'data');
    handle = createServer({
      port: 0,
      dataDir,
      markdownAppDistDir: appDist,
      requireSignInToWrite: false,
    });
    const base = `http://127.0.0.1:${handle.port}`;
    const call = async (path: string, body?: unknown) => {
      const r = await fetch(`${base}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
      return (await r.json()) as Record<string, unknown>;
    };
    const ws = (
      (await call('/workspaces', { name: 'Harborlight', leadAgentId: LEAD.id })) as {
        workspace: { id: string };
      }
    ).workspace.id;
    await call(`/workspaces/${ws}/agents`, {
      agentId: LEAD.id,
      agentName: LEAD.name,
      runtime: 'claude-code-local',
    });
    const { targets } = (await call(`/workspaces/${ws}/mentions`)) as {
      targets: Array<{ id: string; name: string; kind: string }>;
    };
    const owner = targets.find((t) => t.kind === 'person');
    if (!owner) throw new Error('the @ list named no owner');
    const { task } = (await call(`/workspaces/${ws}/tasks`, {
      title: 'Chart the Riverbend channel',
      body: 'Agent can chart the channel so that ferries keep to it.',
      author: LEAD,
    })) as { task: { id: string } };
    const threads = `/workspaces/${ws}/docs/${encodeURIComponent(`task:${task.id}`)}/threads`;
    const thread = async (text: string, extra: Record<string, unknown>) =>
      (
        (await call(threads, { text, anchor: { kind: 'subject' }, ...extra })) as {
          thread: { id: string };
        }
      ).thread.id;
    // The owner's own thread, written before Home opens: the reply lands on
    // it. It sits on a task of its own because tapping its row opens that
    // task's panel, and opening a panel marks every thread on the task opened
    // (`board-discussion.ts`); on the first task it would take the tags the
    // later steps read, as soon as the panel had been open 400ms.
    const { task: replyTask } = (await call(`/workspaces/${ws}/tasks`, {
      title: 'Log the Riverbend tide marks',
      body: 'Agent can log the tide marks so that the chart can show them.',
      author: LEAD,
    })) as { task: { id: string } };
    const replyThreads = `/workspaces/${ws}/docs/${encodeURIComponent(`task:${replyTask.id}`)}/threads`;
    const ownThread = (
      (await call(replyThreads, {
        text: 'Does the channel chart include the tide marks?',
        anchor: { kind: 'subject' },
        author: { id: owner.id, name: owner.name, kind: 'known' },
      })) as { thread: { id: string } }
    ).thread.id;

    step('launch Chrome');
    const b = await launchChrome(
      resolveChromeBin(undefined),
      (profile) => chromeLaunchArgs({ width: 1180, height: 820 }, profile),
      STARTUP_TIMEOUT_MS,
      `for-you-live-${process.pid}`,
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
    const ev = <T>(expr: string) => cdp.evaluate(expr) as Promise<T>;
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `try { localStorage.setItem('feedback-anon-id', 'owner-reader'); localStorage.setItem('feedback-user-name', ${JSON.stringify(owner.name)}); } catch {}`,
    });
    const until = async <T>(what: string, read: () => Promise<T | null>, ms = 20_000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        const v = await read();
        if (v !== null) return v;
        await sleep(25);
      }
      const seen = await ev<string>(
        `location.pathname + ' | ' + document.body.innerText.slice(0, 400).replace(/\\s+/g, ' ')`,
      ).catch(() => 'unreadable');
      throw new Error(`never happened: ${what} — the page: ${seen}`);
    };
    const rows = () => ev<ForYouRowRead[]>(READ_ROWS);
    const openHome = async () => {
      const loaded = cdp.once('Page.loadEventFired');
      await cdp.send('Page.navigate', { url: `${base}/workspaces/${ws}/home` });
      await withTimeout(loaded, 30_000, 'Home to load');
      await until('the review card', async () =>
        (await ev<boolean>(`!!document.querySelector('#board-home .board-home-review-card')`))
          ? true
          : null,
      );
      await until('Home to read the queue', async () =>
        (await ev<boolean>(
          `performance.getEntriesByType('resource').some((e) => e.name.endsWith('/review-items') && e.responseEnd > 0)`,
        ))
          ? true
          : null,
      );
    };
    /** Post a tag of the owner and time the open page drawing it. */
    const timedTag = async (text: string): Promise<number> => {
      await thread(text, { author: PEER, mentions: [owner.id] });
      const t0 = Date.now();
      await until(`the tag “${text}”`, async () =>
        (await rows()).some((r) => r.kind === 'tag' && r.title === text) ? true : null,
      );
      return Date.now() - t0;
    };
    const tap = async (kind: string, title: string) => {
      const ok = await ev<boolean>(`(() => {
        const r = [...document.querySelectorAll('#board-home-review .board-review-row[data-for-you="${kind}"]')]
          .find((x) => x.querySelector('.board-review-row-title')?.textContent === ${JSON.stringify(title)});
        if (!r) return false;
        r.click();
        return true;
      })()`);
      if (!ok) throw new Error(`no ${kind} row titled ${title}`);
    };

    step('open Home at 1180x820');
    await openHome();
    await ev(`window.__forYouLive = 'open-before-posts'`);

    step('reply, tag, ask');
    const REPLY = 'Yes, every mark from the last survey is on it.';
    const TAG = 'Can you confirm the Saltmarsh buoy positions?';
    await call(`${replyThreads}/${ownThread}/comments`, { text: REPLY, author: PEER });
    const tagThread = await thread(TAG, { author: PEER, mentions: [owner.id] });
    await thread('Which survey should the chart follow?', {
      author: LEAD,
      review: {
        review_type: 'question',
        headline: 'Pick the survey the channel chart follows',
        detail: 'Two surveys disagree on the channel depth; say which one the chart uses.',
        assignee: 'all',
      },
    });
    const first = await until('an ask, a tag and a reply', async () => {
      const r = await rows();
      return r.length >= 3 ? r : null;
    });
    const oneList = await ev<boolean>(ONE_LIST);
    const LIGHT = 'Is the Harborlight light on the chart?';
    const tagMs = await timedTag(LIGHT);

    step('open the reply row');
    await tap('reply', REPLY);
    const afterReplyOpened = await until('the reply row to leave', async () => {
      const r = await rows();
      return r.some((x) => x.kind === 'reply') ? null : r;
    });
    step('open a second Home tab');
    const made = await fetch(`http://127.0.0.1:${b.port}/json/new?about:blank`, { method: 'PUT' });
    const other = await Cdp.connect(
      ((await made.json()) as { webSocketDebuggerUrl: string }).webSocketDebuggerUrl,
    );
    await other.send('Page.enable');
    await other.send('Runtime.enable');
    const otherRows = () => other.evaluate(READ_ROWS) as Promise<ForYouRowRead[]>;
    const otherLoaded = other.once('Page.loadEventFired');
    await other.send('Page.navigate', { url: `${base}/workspaces/${ws}/home` });
    await withTimeout(otherLoaded, 30_000, 'the second Home to load');
    await until('the tag on the second tab', async () =>
      (await otherRows()).some((r) => r.kind === 'tag' && r.title === TAG) ? true : null,
    );
    await other.evaluate(`window.__forYouLive = 'second-tab'`);

    step('open the tag row');
    await tap('tag', TAG);
    const afterTagOpened = await until('the tag row to leave', async () => {
      const r = await rows();
      return r.some((x) => x.kind === 'tag' && x.title === TAG) ? null : r;
    });
    const t1 = Date.now();
    const cleared = await until('the tag to leave the second tab', async () => {
      const r = await otherRows();
      return r.some((x) => x.kind === 'tag' && x.title === TAG) ? null : r;
    });
    const clearMs = Date.now() - t1;
    // The tap opened the first task's panel, which marks every thread on it
    // once it has been open 400ms; the other tag on that task leaving the
    // second tab is that mark landing. Only after it does the peer reply, so
    // the reply cannot fall inside the window and be marked with the rest.
    const siblingGone = await until('the panel to mark the other tag on its task', async () =>
      (await otherRows()).some((x) => x.title === LIGHT) ? null : true,
    );
    step('reply on the opened tag');
    const AGAIN = 'The north buoy moved last week, so please check it again.';
    await call(`${threads}/${tagThread}/comments`, { text: AGAIN, author: PEER });
    const retagged = await until('the tag to come back on the second tab', async () => {
      const r = await otherRows();
      return r.some((x) => x.kind === 'tag' && x.title === AGAIN) ? r : null;
    });
    const samePage = (await ev<string | undefined>('window.__forYouLive')) === 'open-before-posts';
    step('open a task panel by its link');
    const { task: task2 } = (await call(`/workspaces/${ws}/tasks`, {
      title: 'Survey the Saltmarsh shoals',
      body: 'Agent can survey the shoals so that the chart stays current.',
      author: LEAD,
    })) as { task: { id: string } };
    const PANEL_TAG = 'Are the Saltmarsh shoal depths still right?';
    await call(`/workspaces/${ws}/docs/${encodeURIComponent(`task:${task2.id}`)}/threads`, {
      text: PANEL_TAG,
      anchor: { kind: 'subject' },
      author: PEER,
      mentions: [owner.id],
    });
    await until('the panel tag on the second tab', async () =>
      (await otherRows()).some((r) => r.title === PANEL_TAG) ? true : null,
    );
    const panelLoaded = cdp.once('Page.loadEventFired');
    await cdp.send('Page.navigate', { url: `${base}/workspaces/${ws}?task=${task2.id}` });
    await withTimeout(panelLoaded, 30_000, 'the task panel to load');
    const afterPanel = await until('the panel tag to leave the second tab', async () => {
      const r = await otherRows();
      return r.some((x) => x.title === PANEL_TAG) ? null : r;
    });
    if ((await other.evaluate('window.__forYouLive')) !== 'second-tab') {
      throw new Error('the second tab reloaded');
    }
    if (process.env.CW_SHOT_DIR) {
      const png = (await other.send('Page.captureScreenshot', { format: 'png' })) as {
        data: string;
      };
      writeFileSync(
        join(process.env.CW_SHOT_DIR, 'for-you-1180-second-tab.png'),
        Buffer.from(png.data, 'base64'),
      );
    }
    other.close();
    const shotDir = process.env.CW_SHOT_DIR;
    const shot = async (name: string) => {
      if (!shotDir) return;
      const png = (await cdp.send('Page.captureScreenshot', { format: 'png' })) as {
        data: string;
      };
      writeFileSync(join(shotDir, name), Buffer.from(png.data, 'base64'));
    };
    await shot('for-you-1180.png');

    step('at 430x932');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 430,
      height: 932,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await openHome();
    const narrowTagMs = await timedTag('Who checks the Riverbend soundings?');
    const narrowRows = await rows();
    const sideways = await ev<boolean>(
      'document.documentElement.scrollWidth > document.documentElement.clientWidth',
    );
    await shot('for-you-430.png');

    const reading: ForYouLiveReading = {
      first,
      oneList,
      tagMs,
      afterReplyOpened,
      afterTagOpened,
      seen: {
        siblingGone,
        tagOffBoth:
          !afterTagOpened.some((x) => x.title === TAG) && !cleared.some((x) => x.title === TAG),
        backWithReply: retagged.some((x) => x.kind === 'tag' && x.title === AGAIN),
        panelTagOff: !afterPanel.some((x) => x.title === PANEL_TAG),
        otherTaskKept: afterPanel.some((x) => x.kind === 'tag' && x.title === AGAIN),
      },
      otherTab: { cleared, clearMs, retagged, afterPanel },
      narrow: { rows: narrowRows, tagMs: narrowTagMs, sideways },
      samePage,
      errors,
    };
    process.stdout.write(`${JSON.stringify(reading)}\n`);
  } finally {
    if (browser) await stopBrowser(browser.proc, browser.profile);
    await handle?.stop();
    resetOwnerIdentities();
    rmSync(dir, { recursive: true, force: true });
  }
}

await main();
process.exit(0);
