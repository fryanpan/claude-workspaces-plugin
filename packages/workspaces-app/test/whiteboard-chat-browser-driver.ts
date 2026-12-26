#!/usr/bin/env bun
/**
 * The chat with the lead on a whiteboard, in headless Chromium against a real
 * server and the real bundles, at 1180x820 and 430x932.
 *
 * Plays ONE part, named as its only argument (`bun <driver> links`), at both
 * sizes; the parts are `whiteboard-chat-parts.ts`. Spawned by
 * `whiteboard-chat-{pages,links,canvas}-browser.test.ts` through
 * `whiteboard-chat-cases.ts`, which read the JSON it prints. A size's entry
 * holds only the fields its part's phases fill.
 */
import {
  ADDRESS,
  type Board,
  LEAD,
  SAY_AGAIN_MS,
  SIZES,
  bootBoard,
  closePerson,
  deadline,
  navigate,
  openPerson,
  personIdOf,
  shutdown,
  tap,
  until,
} from './follow-browser-kit.ts';
import { holdRequests } from './hold-request.ts';
import { readTrace, tracePage } from './page-trace.ts';
import { quickPauses } from './quick-pauses.ts';
import {
  type Point,
  agentButton,
  canvasStill,
  chatAfterTap,
  leaveByNav,
  liveDraw,
  openWhiteboard,
  read,
  shot,
} from './whiteboard-chat-browser-canvas.ts';
import {
  CANVAS,
  CHAT,
  LINK,
  LISTENING,
  PAGE,
  READY,
  VOICE_BUBBLES,
  leadPlace,
} from './whiteboard-chat-browser-probes.ts';
import {
  type ArrivalCase,
  type CanvasRead,
  type ChatRead,
  LIVE_MS,
  type LinkCase,
  type LiveCase,
  type PageRead,
  type PresenceCase,
  type SizeRun,
} from './whiteboard-chat-browser-reading.ts';
import {
  WHITEBOARD_CHAT_PARTS,
  WHITEBOARD_CHAT_PART_NAMES,
  type WhiteboardChatPart,
  type WhiteboardChatPhase,
  isWhiteboardChatPart,
} from './whiteboard-chat-parts.ts';

const step = (what: string): void => {
  process.stderr.write(`[whiteboard-chat] ${what}\n`);
};

/** Says `text` through the newest listener; returns what the lead heard. */
async function say(board: Board, text: string) {
  // Again after a while: a listener that has only just opened can miss a
  // turn, which is the fake listener's timing and not what this tests.
  let last = 0;
  return until('the lead heard it', () => {
    if (Date.now() - last > SAY_AGAIN_MS) {
      last = Date.now();
      board.opened.at(-1)?.onTurn({ turn: 0, text, final: true });
    }
    return board.lead.voice.find((v) => v.transcript === text) ?? null;
  });
}

async function comparePages(
  board: Board,
  width: number,
  height: number,
  whiteboard: string,
): Promise<
  Pick<SizeRun, 'mockPage' | 'docPage' | 'whiteboardPage' | 'docChat' | 'whiteboardChat'>
> {
  const B = `/workspaces/${board.ws}`;
  const openFresh = () =>
    openPerson(width, height, { anonId: `compare${width}`, name: 'Alice', ws: board.ws });
  const mockTab = await openFresh();
  await navigate(mockTab, `${board.base}${B}/mockups/${board.mockId}`);
  await agentButton(mockTab);
  const mockPage = await read<PageRead>(mockTab, PAGE);
  await shot(mockTab, `mock-${width}`);
  await closePerson(mockTab);

  const docTab = await openFresh();
  await navigate(docTab, `${board.base}${B}/docs/${board.docId}`);
  await agentButton(docTab);
  // The shell's arrow says "/" until the doc's meta lands (`applyBackLink`),
  // which the chat's mount does not wait for.
  const docPage = await until('the doc page’s arrow on its board', async () => {
    const page = await read<PageRead>(docTab, PAGE);
    return page.bar?.back === B ? page : null;
  });
  await shot(docTab, `doc-${width}`);
  const docChat = await chatAfterTap(docTab);
  await closePerson(docTab);

  const boardTab = await openFresh();
  await openWhiteboard(boardTab, `${board.base}${B}/whiteboards/${whiteboard}`);
  await agentButton(boardTab);
  const whiteboardPage = await read<PageRead>(boardTab, PAGE);
  await shot(boardTab, `whiteboard-${width}`);
  const whiteboardChat = await chatAfterTap(boardTab);
  await shot(boardTab, `whiteboard-chat-${width}`);
  await closePerson(boardTab);
  return { mockPage, docPage, whiteboardPage, docChat, whiteboardChat };
}

/** The lead's chip reaching a person who moves here, and a tab already here. */
async function presence(
  board: Board,
  width: number,
  height: number,
  whiteboard: string,
): Promise<PresenceCase> {
  const B = `/workspaces/${board.ws}`;
  const anonId = `mover${width}`;
  const tab = await openPerson(width, height, {
    anonId,
    name: 'Alice',
    ws: board.ws,
    signIn: true,
  });
  await tracePage(tab);
  await board.point({ docId: board.docId });
  await navigate(tab, `${board.base}${B}/docs/${board.docId}`);
  await until('the person on the doc', () =>
    board.spotOf(personIdOf(anonId))?.docId === board.docId ? true : null,
  );
  await board.point({ docId: whiteboard, x: 400, y: 300 });
  const moved = navigate(tab, `${board.base}${B}/whiteboards/${whiteboard}`);
  await until('the person on the whiteboard', () =>
    board.spotOf(personIdOf(anonId))?.docId === whiteboard ? true : null,
  );
  const arrived = Date.now();
  await until(
    'the lead on the arrival',
    async () => ((await read<string | null>(tab, leadPlace)) === 'here' ? true : null),
    10_000,
  );
  const arrivalMs = Date.now() - arrived;
  await moved;
  // "A tab already here" is one whose canvas is up: the lead is drawn before
  // that, and mounting it holds the page.
  await until('the whiteboard ready', async () =>
    (await read<boolean>(tab, READY)) ? true : null,
  );

  await board.point({ docId: board.docId });
  await until('the lead away', async () =>
    (await read<string | null>(tab, leadPlace)) === 'away' ? true : null,
  );
  const pointed = Date.now();
  await board.point({ docId: whiteboard, x: 500, y: 300 });
  await until(
    'the lead back',
    async () => ((await read<string | null>(tab, leadPlace)) === 'here' ? true : null),
    10_000,
  );
  const liveMs = Date.now() - pointed;
  const late =
    Math.max(arrivalMs, liveMs) < LIVE_MS
      ? {}
      : {
          late: [
            `${arrived} the server heard the person`,
            `${arrived + arrivalMs} the lead drawn on arrival`,
            `${pointed} the lead pointed`,
            `${pointed + liveMs} the lead drawn again`,
            ...(await readTrace(tab)),
          ].sort(),
        };

  // The same arrival with the canvas's code held back. Mounting the canvas
  // holds the page's main thread, so whoever is here is drawn before it.
  // This browser has the chunk from the visit above, and answered by the
  // service worker or the cache it makes no request to hold.
  await tab.send('Network.setBypassServiceWorker', { bypass: true });
  await tab.send('Network.setCacheDisabled', { cacheDisabled: true });
  const canvas = await holdRequests(tab, '*/canvas-island-*');
  const again = navigate(tab, `${board.base}${B}/whiteboards/${whiteboard}`);
  await until('the canvas asked for', () => (canvas.waiting() > 0 ? true : null));
  const beforeCanvas = await until('the lead drawn before the canvas', async () =>
    (await read<string | null>(tab, leadPlace)) === 'here' ? true : null,
  ).catch(() => false);
  await canvas.release();
  await again;
  await closePerson(tab);
  return { arrivalMs, liveMs, beforeCanvas, ...late };
}

/** A question said on a whiteboard, and the answer reaching the open page. */
async function liveChat(
  board: Board,
  width: number,
  height: number,
  whiteboard: string,
): Promise<LiveCase> {
  const path = `/workspaces/${board.ws}/whiteboards/${whiteboard}`;
  const tab = await openPerson(width, height, {
    anonId: `live${width}`,
    name: 'Alice',
    ws: board.ws,
  });
  await openWhiteboard(tab, `${board.base}${path}`);
  const none: LiveCase = { link: null, surface: null, docId: null, answerShown: false };
  const since = board.opened.length;
  const chat = await chatAfterTap(tab);
  if (!chat.listening) {
    await closePerson(tab);
    return none;
  }
  await until('the listener opened', () => (board.opened.length > since ? true : null));
  await tab.evaluate('window.__stillThisPage = true');
  const text = `Is the Riverbend crossing on the board, at ${width}?`;
  const heard = await say(board, text);
  const answer = `Yes, it is drawn, at ${width}.`;
  await board.post(`/workspaces/${board.ws}/voice-queue/${heard.queueId}/answer`, {
    agentId: LEAD.agentId,
    text: answer,
  });
  const answerShown = await until('the answer in the open chat', async () => {
    const shown = await read<ChatRead>(tab, CHAT);
    return shown.voiceBubbles > 0 && (await tab.evaluate('window.__stillThisPage === true'))
      ? true
      : null;
  }).catch(() => false);
  await closePerson(tab);
  return {
    link: heard.context?.link ?? null,
    surface: heard.context?.surface ?? null,
    docId: heard.context?.docId ?? null,
    answerShown,
  };
}

/** A whiteboard link tapped in a spoken answer, voice on, from `start`. */
async function tapLink(
  board: Board,
  width: number,
  height: number,
  whiteboard: string,
  start: 'doc' | 'home',
): Promise<LinkCase> {
  const B = `/workspaces/${board.ws}`;
  const target = `${B}/whiteboards/${whiteboard}`;
  const tab = await openPerson(width, height, {
    anonId: `link-${start}${width}`,
    name: 'Alice',
    ws: board.ws,
  });
  await navigate(tab, `${board.base}${B}${start === 'doc' ? `/docs/${board.docId}` : '/home'}`);
  let since = board.opened.length;
  const opened = await chatAfterTap(tab);
  if (!opened.listening) throw new Error(`voice never started on ${start}`);
  await until('the listener opened', () => (board.opened.length > since ? true : null));
  const heard = await say(board, `Where is the ferry drawn, from ${start} at ${width}?`);
  // The chat keeps earlier replies, so "the newest" is only this answer once
  // the count has moved. Read too soon, it is a reply with no link in it.
  const earlier = await read<number>(tab, VOICE_BUBBLES);
  await board.post(`/workspaces/${board.ws}/voice-queue/${heard.queueId}/answer`, {
    agentId: LEAD.agentId,
    text: `It is on [Ferry flow](${board.base}${target}).`,
  });
  await until('this answer’s bubble', async () =>
    (await read<number>(tab, VOICE_BUBBLES)) > earlier ? true : null,
  );
  const link = await until('the link', () => read<LinkPoint | null>(tab, LINK));
  await shot(tab, `link-before-${start}-${width}`);
  const before = await read<ChatRead>(tab, CHAT);
  since = board.opened.length;
  const loaded = tab.once('Page.loadEventFired');
  await tap(tab, link);
  const left = await Promise.race([
    loaded.then(() => true),
    new Promise<boolean>((r) => setTimeout(() => r(false), 8_000)),
  ]);
  const address = (await read<string>(tab, ADDRESS)) as string;
  const ready = left
    ? await until(
        'the canvas',
        async () => ((await read<boolean>(tab, READY)) ? true : null),
        40_000,
      )
        .then(() => true)
        .catch(() => false)
    : false;
  // Voice comes back by itself on a browser that allows it, and takes a
  // listener the server opens for the new page.
  const listening = await until(
    'voice back',
    async () =>
      (await read<boolean>(tab, LISTENING)) && board.opened.length > since ? true : null,
    8_000,
  ).catch(() => false);
  const after = await read<ChatRead>(tab, CHAT);
  await shot(tab, `link-after-${start}-${width}`);
  const canvas = await read<CanvasRead>(tab, CANVAS);
  if (after.barAt) await tap(tab, after.barAt);
  const conversation = await until(
    'the conversation',
    async () => {
      const chat = await read<ChatRead>(tab, CHAT);
      return chat.pane && chat.messageIds.length > 0 ? chat : null;
    },
    5_000,
  ).catch(() => after);
  await closePerson(tab);
  return {
    start,
    href: link.href,
    target: link.target,
    address,
    expected: target,
    ready,
    listening,
    before,
    after,
    conversation,
    canvasCovered: canvas.centreCovered,
  };
}

type LinkPoint = Point & { href: string; target: string | null };

async function main(part: WhiteboardChatPart): Promise<void> {
  const phases: readonly WhiteboardChatPhase[] = WHITEBOARD_CHAT_PARTS[part];
  const plays = (phase: WhiteboardChatPhase): boolean => phases.includes(phase);
  deadline('whiteboard-chat', 370_000);
  const board = await bootBoard('whiteboard-chat', { spokenPauses: quickPauses() });
  const made = (await board.post(`/workspaces/${board.ws}/whiteboards`, {
    title: 'Ferry flow',
  })) as { url: string };
  const whiteboard = made.url.split('/').pop() ?? '';
  // A part fills only its own phases' fields; the cases for that part read
  // only those (`whiteboard-chat-cases.ts`), and the test casts the JSON.
  const sizes: Array<Partial<SizeRun> & { width: number }> = [];
  try {
    for (const [width, height] of SIZES) {
      const size: Partial<SizeRun> & { width: number } = { width };
      if (plays('compare')) {
        step(`compare at ${width}`);
        Object.assign(size, await comparePages(board, width, height, whiteboard));
      }
      if (plays('presence')) {
        step(`presence at ${width}`);
        size.presence = await presence(board, width, height, whiteboard).catch(
          (e): ArrivalCase => ({ error: String(e) }),
        );
      }
      if (plays('live chat')) {
        step(`live chat at ${width}`);
        size.live = await liveChat(board, width, height, whiteboard);
      }
      if (plays('links')) {
        const links: LinkCase[] = [];
        for (const start of ['doc', 'home'] as const) {
          step(`link from ${start} at ${width}`);
          links.push(await tapLink(board, width, height, whiteboard, start));
        }
        size.links = links;
      }
      if (plays('canvas')) {
        step(`canvas at ${width}`);
        size.canvas = await canvasStill(board, width, height, whiteboard);
      }
      if (plays('live draw')) {
        step(`live draw at ${width}`);
        size.liveDraw = await liveDraw(board, width, height);
      }
      if (plays('nav leave')) {
        size.navLeave =
          width > 1100
            ? null
            : {
                whiteboard: await leaveByNav(
                  board,
                  width,
                  height,
                  `${board.base}/workspaces/${board.ws}/whiteboards/${whiteboard}`,
                  'nav-whiteboard',
                ),
                mock: await leaveByNav(
                  board,
                  width,
                  height,
                  `${board.base}/workspaces/${board.ws}/mockups/${board.mockId}`,
                  'nav-mock',
                ),
              };
      }
      sizes.push(size);
    }
    const run = { workspaceId: board.ws, whiteboard, sizes };
    process.stdout.write(`\n${JSON.stringify(run)}\n`);
  } finally {
    board.lead.close();
    await shutdown();
  }
}

const part = process.argv[2];
if (!isWhiteboardChatPart(part)) {
  step(`name one part: ${WHITEBOARD_CHAT_PART_NAMES.join(', ')}; got ${part ?? 'none'}`);
  process.exit(2);
}
await main(part);
process.exit(0);
