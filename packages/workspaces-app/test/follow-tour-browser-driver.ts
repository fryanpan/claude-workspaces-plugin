#!/usr/bin/env bun
/**
 * A tour: the owner follows the lead from one doc to another with the lead
 * chat open and voice on, in headless Chromium against a real server and the
 * real bundles, at 1180x820 and 430x932.
 *
 * The owner reads the Quay doc, following the lead, with the chat open,
 * listening, and one question and its answer in the chat. The lead comments
 * on the Ferry status doc and points at the comment, so the follow opens that
 * doc. The driver records whether the tab still follows (its stored follow
 * and a second point carrying it back), whether voice is still on with the
 * chat open and its history drawn, and what the chat shows while the
 * listener reports words still being heard.
 *
 * No real device and no billed engine: Chrome's fake microphone, muted
 * output, a listener the driver speaks through.
 *
 * Spawned by `follow-tour-browser.test.ts`, which reads the JSON it prints.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Cdp } from '../../../scripts/headless-chrome.ts';
import { VOICE_ON_KEY } from '../src/lead-chat/lead-chat-mount.ts';
import {
  ADDRESS,
  type Board,
  DOC_PHRASE,
  LEAD,
  SAY_AGAIN_MS,
  SIZES,
  bootBoard,
  closePerson,
  deadline,
  navigate,
  openPerson,
  shutdown,
  tap,
  until,
} from './follow-browser-kit.ts';

export interface TourCase {
  width: number;
  /** Where the lead's point on the other doc took the tab. */
  movedTo: string;
  /** Who the tab follows once that doc has loaded, from its own storage. */
  followingAfter: string | null;
  /** Where a second point, back on the first doc, took the tab. */
  carriedBack: string;
  /** Voice on, the chat open, and the first answer drawn, on the new page. */
  listeningAfter: boolean;
  paneOpenAfter: boolean;
  historyAfter: boolean;
  /** What the chat showed while the listener reported unfinished words. */
  heardShown: string;
  /** What the chat says about itself, for a failure. */
  said: string;
  /** The lead took the tab to the other doc with `show_person`: where it
   *  went, who the tab follows there, and where the next point took it. */
  shownTo: string;
  followingAfterShow: string | null;
  carriedAfterShow: string;
}

export interface TourRun {
  workspaceId: string;
  docId: string;
  otherDocId: string;
  cases: TourCase[];
}

const step = (what: string): void => {
  process.stderr.write(`[follow-tour-driver] ${what}\n`);
};

const BUTTON = `(() => {
  const host = document.querySelector('[data-lead-chat="button"]');
  const b = host && host.shadowRoot && host.shadowRoot.querySelector('button');
  if (!b) return null;
  const r = b.getBoundingClientRect();
  return r.width > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
})()`;

const STATE = `(() => {
  const host = document.querySelector('[data-lead-chat="button"]');
  const b = host && host.shadowRoot && host.shadowRoot.querySelector('button');
  const sr = document.querySelector('[data-lead-chat="layer"]')?.shadowRoot;
  const shown = (el) => !!el && !el.hidden && el.getBoundingClientRect().width > 0;
  const pane = sr && sr.querySelector('.lc-pane');
  return {
    listening: !!b && b.dataset.listening === 'true',
    barOut: shown(sr && sr.querySelector('.lc-bar')),
    paneOpen: shown(pane) && pane.getAnimations().length === 0,
    list: ((sr && sr.querySelector('.lc-list')) || {}).textContent || '',
    said: [sr && sr.querySelector('.lc-bar'), sr && sr.querySelector('.lc-status')].map((el) => (el && el.textContent) || '').join(' | '),
  };
})()`;

type ChatState = {
  listening: boolean;
  barOut: boolean;
  paneOpen: boolean;
  list: string;
  said: string;
};

const BAR = `(() => {
  const sr = document.querySelector('[data-lead-chat="layer"]')?.shadowRoot;
  const el = sr && sr.querySelector('.lc-bar');
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return r.width > 0 ? { x: r.left + Math.min(r.width / 2, 12), y: r.top + r.height / 2 } : null;
})()`;

const FERRY_MD =
  '# Ferry status\n\nThe Riverbend ferry runs at noon.\n\n## Crossings\n\nTwo crossings a day while the tide allows.\n';
const FERRY_PHRASE = 'Two crossings a day while the tide allows.';

const followOf = (ws: string) =>
  `(() => { try { return JSON.parse(sessionStorage.getItem('cw-follow:${ws}') || 'null')?.key ?? null; } catch { return null; } })()`;

async function main(): Promise<void> {
  deadline('follow-tour-driver', 200_000);
  const board: Board = await bootBoard('follow-tour', {
    // `show_person` asks for the lead's agent token; this names the caller.
    identifyAgentCaller: async () => ({ ok: true, agentId: LEAD.agentId, via: 'session' }),
  } as Parameters<typeof bootBoard>[1]);
  const { base, ws } = board;
  const B = `/workspaces/${ws}`;
  const ferryDir = mkdtempSync(join(tmpdir(), 'follow-tour-ferry-'));
  const ferryFile = join(ferryDir, 'ferry-status.md');
  writeFileSync(ferryFile, FERRY_MD);
  const otherDocId = (
    (await board.post(`${B}/docs`, {
      docId: 'ferry-status',
      type: 'markdown',
      sourceUrl: ferryFile,
    })) as { docId: string }
  ).docId;
  const cases: TourCase[] = [];
  try {
    for (const [width, height] of SIZES) {
      step(`tour at ${width}`);
      const docPath = `${B}/docs/${board.docId}`;
      await board.point({ docId: board.docId });
      const cdp: Cdp = await openPerson(width, height, {
        anonId: `tour-person${width}`,
        name: 'Alice',
        signIn: 'owner',
        ws,
        voice: true,
        follow: 'a-agent-house-lead',
      });
      const state = async () => (await cdp.evaluate(STATE)) as ChatState;
      await navigate(cdp, `${base}${docPath}`);

      // Voice on, the chat open, one question answered in it.
      const since = board.opened.length;
      const btn = await until(
        'the agent button',
        async () =>
          (await cdp.evaluate(BUTTON)) as {
            x: number;
            y: number;
          } | null,
      );
      await tap(cdp, btn);
      await until('listening', async () => ((await state()).listening ? true : null));
      await until('the listener opened', () => (board.opened.length > since ? true : null));
      const bar = await until(
        'the bar',
        async () =>
          (await cdp.evaluate(BAR)) as {
            x: number;
            y: number;
          } | null,
      );
      await tap(cdp, bar);
      await until('the chat open', async () => ((await state()).paneOpen ? true : null));
      const asked = `Where are the Harborlight moorings, at ${width}?`;
      let last = 0;
      const heard = await until('the lead heard it', () => {
        if (Date.now() - last > SAY_AGAIN_MS) {
          last = Date.now();
          board.opened.at(-1)?.onTurn({ turn: 0, text: asked, final: true });
        }
        return board.lead.voice.find((v) => v.transcript === asked) ?? null;
      });
      const answer = `The moorings are past the quay, at ${width}.`;
      await board.post(`${B}/voice-queue/${heard.queueId}/answer`, {
        agentId: LEAD.agentId,
        text: answer,
        written: answer,
      });
      await until('the answer in the chat', async () =>
        (await state()).list.includes(answer) ? true : null,
      );
      await until('listening again', async () => ((await state()).listening ? true : null));

      // The lead comments on the other doc and points at its comment.
      const made = (await board.post(`${B}/docs/${otherDocId}/threads/by_find`, {
        author: { id: LEAD.agentId, name: LEAD.agentName, kind: 'agent' },
        text: 'The crossings changed this week.',
        find: FERRY_PHRASE,
      })) as { thread: { id: string } };
      const beforeMove = board.opened.length;
      await board.point({ docId: otherDocId, threadId: made.thread.id });
      const movedTo = await until('the follow opened the other doc', async () => {
        const at = (await cdp.evaluate(ADDRESS).catch(() => null)) as string | null;
        return at?.startsWith(`${B}/docs/${otherDocId}`) ? at : null;
      });
      // The page has had its chance to bring voice and the chat back.
      const settled = await until(
        'voice back on the new page',
        async () => {
          const s = await state().catch(() => null);
          return s?.listening && board.opened.length > beforeMove ? s : null;
        },
        8000,
      ).catch(async () => await state());
      const s = await until(
        'the chat back with its history',
        async () => {
          const v = await state().catch(() => null);
          return v?.paneOpen && v.list.includes(answer) ? v : null;
        },
        4000,
      ).catch(() => settled);
      const followingAfter = (await cdp.evaluate(followOf(ws))) as string | null;
      const kept = (await cdp.evaluate(
        `sessionStorage.getItem(${JSON.stringify(VOICE_ON_KEY)})`,
      )) as string | null;
      step(`after the move: ${JSON.stringify({ ...s, list: s.list.length, kept })}`);

      // Words still being heard: the chat shows them, not a bare ellipsis.
      const unfinished = `The ferry at Saltmarsh, at ${width}`;
      let heardShown = '';
      if (s.listening) {
        board.opened.at(-1)?.onTurn({ turn: 0, text: unfinished, final: false });
        heardShown = await until(
          'the words in the chat',
          async () => {
            const v = await state();
            return v.said.includes(unfinished) ? v.said : null;
          },
          4000,
        ).catch(async () => (await state()).said);
      }

      // A second point, back on the first doc: a tab still following goes.
      await board.point({ docId: board.docId, quote: DOC_PHRASE });
      const carriedBack = await until(
        'the second point carried the tab',
        async () => {
          const at = (await cdp.evaluate(ADDRESS).catch(() => null)) as string | null;
          return at === docPath ? at : null;
        },
        6000,
      ).catch(async () => String(await cdp.evaluate(ADDRESS).catch(() => '')));

      // The lead takes the tab with `show_person` while it follows.
      const token = (
        (await (await fetch(`${base}/api/agents/${LEAD.agentId}/token`)).json()) as {
          token: string;
        }
      ).token;
      const shown = await fetch(`${base}${B}/person/show`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ agentId: LEAD.agentId, docId: otherDocId, quote: FERRY_PHRASE }),
      });
      step(`show: ${shown.status} ${await shown.text()}`);
      await until(
        'the show opened the other doc',
        async () => {
          const at = (await cdp.evaluate(ADDRESS).catch(() => null)) as string | null;
          return at?.startsWith(`${B}/docs/${otherDocId}`) ? at : null;
        },
        6000,
      ).catch(() => null);
      await until('the page up', async () =>
        (await cdp.evaluate(BUTTON).catch(() => null)) ? true : null,
      );
      // timed: the page holds still on the doc it was shown. Before the fix
      // its own follow took it back to the lead's last point within a second.
      await Bun.sleep(1500);
      const shownTo = String(await cdp.evaluate(ADDRESS).catch(() => ''));
      const followingAfterShow = (await cdp.evaluate(followOf(ws))) as string | null;
      await board.point({ docId: board.docId, scroll: 0 });
      const carriedAfterShow = await until(
        'a point after the show carried the tab',
        async () => {
          const at = (await cdp.evaluate(ADDRESS).catch(() => null)) as string | null;
          return at === docPath ? at : null;
        },
        6000,
      ).catch(async () => String(await cdp.evaluate(ADDRESS).catch(() => '')));

      cases.push({
        shownTo,
        followingAfterShow,
        carriedAfterShow,
        width,
        movedTo,
        followingAfter,
        carriedBack,
        listeningAfter: s.listening,
        paneOpenAfter: s.paneOpen,
        historyAfter: s.list.includes(answer),
        heardShown,
        said: s.said,
      });
      await closePerson(cdp);
    }
    const run: TourRun = { workspaceId: ws, docId: board.docId, otherDocId, cases };
    process.stdout.write(`\n${JSON.stringify(run)}\n`);
  } finally {
    board.lead.close();
    await shutdown();
    rmSync(ferryDir, { recursive: true, force: true });
  }
}

await main();
process.exit(0);
