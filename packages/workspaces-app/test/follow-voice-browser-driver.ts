#!/usr/bin/env bun
/**
 * What a voice message tells the lead about where it was said, and whether
 * a spoken answer survives a follow moving the page, in headless Chromium
 * against a real server and the real bundles, at 1180x820 and 430x932.
 *
 *  - Context: a question said on a board tab, on a task panel, and in a doc
 *    scrolled to a section. The lead's `voice.request` names the page (its
 *    link carries the tab and the `?task=`) and, in a doc, the section on
 *    screen.
 *  - Handover: a tab following the lead asks a question on the board; before
 *    the lead answers, it points at a doc, so the tab loads the doc. The
 *    answer is then said on the doc page's own voice socket.
 *
 * No real device and no billed engine: Chrome's fake microphone, muted
 * output, a listener the driver speaks through.
 *
 * Plays ONE part, named as its only argument (`bun <driver> exact`), at both
 * sizes; the parts are `follow-voice-parts.ts`. Spawned by
 * `follow-voice-{exact,pages,handover}-browser.test.ts` through
 * `follow-voice-cases.ts`, which read the JSON it prints.
 */
import { type Cdp, withTimeout } from '../../../scripts/headless-chrome.ts';
import { frameSessions, frameSurface } from '../../widget/test/frame-driver-kit.ts';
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
  personIdOf,
  phase,
  shutdown,
  tap,
  until,
} from './follow-browser-kit.ts';
import {
  FOLLOW_VOICE_PARTS,
  FOLLOW_VOICE_PART_NAMES,
  FOLLOW_VOICE_PLACES,
  type FollowVoicePart,
  type FollowVoicePlace,
  isFollowVoicePart,
} from './follow-voice-parts.ts';
import { quickPauses } from './quick-pauses.ts';

export interface ContextCase {
  width: number;
  where: string;
  /** The page's own address when the question was said. */
  address: string;
  link: string | null;
  surface: string | null;
  /** The thread on the task that was opened for 'task thread'. */
  threadId: string;
  visibleHeading: string | null;
}

export interface HandoverCase {
  width: number;
  /** The address the follow moved the tab to before the answer. */
  movedTo: string;
  /** What the answer route said: whether the answer reached a page. */
  delivered: boolean;
  /** Whether the answer arrived on a voice socket the new page opened. */
  heardOnNewPage: boolean;
  /** Whether the new page needed a tap to listen again. */
  tapped: boolean;
  /** Recorded only when the answer was not heard on the new page: what the
   *  route said, the sockets the tab opened and the last frames each got. */
  trace?: unknown;
}

export interface FollowVoiceRun {
  workspaceId: string;
  docId: string;
  taskId: string;
  goalId: string;
  mockId: string;
  contexts: ContextCase[];
  handovers: HandoverCase[];
}

const step = (what: string): void => phase('follow-voice-driver', what);

/** One evaluate, bounded and named, for a read outside `until`. */
const ASK_MS = 15_000;
const ask = (cdp: Cdp, what: string, expr: string): Promise<unknown> =>
  withTimeout(cdp.evaluate(expr), ASK_MS, `reading ${what}`);

const BUTTON = `(() => {
  const host = document.querySelector('[data-lead-chat="button"]');
  const b = host && host.shadowRoot && host.shadowRoot.querySelector('button');
  if (!b) return null;
  const r = b.getBoundingClientRect();
  return r.width > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
})()`;

const LISTENING = `(() => {
  const host = document.querySelector('[data-lead-chat="button"]');
  const b = host && host.shadowRoot && host.shadowRoot.querySelector('button');
  return !!b && b.dataset.listening === 'true';
})()`;

/** What `LISTENING` read, and what decides it, for a listen that never came. */
const VOICE_STATE = `(() => {
  const host = document.querySelector('[data-lead-chat="button"]');
  const b = host && host.shadowRoot && host.shadowRoot.querySelector('button');
  return {
    address: location.pathname + location.search,
    readyState: document.readyState,
    visible: document.visibilityState,
    host: !!host,
    button: b ? { ...b.dataset, label: b.getAttribute('aria-label'), pressed: b.getAttribute('aria-pressed') } : null,
    voiceOn: sessionStorage.getItem(${JSON.stringify(VOICE_ON_KEY)}),
  };
})()`;

/** Puts a heading of the doc in the middle of its scroller. */
const centre = (heading: string) => `(() => {
  const el = [...document.querySelectorAll('#editor h2')].find((e) => e.textContent.trim() === ${JSON.stringify(heading)});
  if (!el) return false;
  el.scrollIntoView({ block: 'center' });
  return true;
})()`;

/** What the doc page shows when its scroll was never read: where the
 *  heading is and how far each scrollable box above the editor has moved. */
const SCROLL_STATE = `(() => {
  const h = [...document.querySelectorAll('#editor h2')].find((e) => e.textContent.trim() === 'Tides');
  const r = h && h.getBoundingClientRect();
  const boxes = [];
  for (let el = document.getElementById('editor'); el; el = el.parentElement) {
    if (el.scrollHeight > el.clientHeight + 1) boxes.push((el.id || el.className || el.localName) + ' ' + Math.round(el.scrollTop) + '/' + (el.scrollHeight - el.clientHeight));
  }
  return { path: location.pathname + location.search, editor: !!document.getElementById('editor'), heading: r ? Math.round(r.top) : null, boxes, visible: document.visibilityState };
})()`;

/** The voice sockets a tab opened, and the text frames each received. */
interface Sockets {
  /** requestId → the order it was opened in. */
  opened: Map<string, number>;
  received: Array<{ socket: number; data: string }>;
}

function watchSockets(cdp: Cdp): Sockets {
  const s: Sockets = { opened: new Map(), received: [] };
  cdp.on('Network.webSocketCreated', (p) => {
    const e = p as unknown as { requestId: string; url: string };
    if (e.url.includes('/voice/converse')) s.opened.set(e.requestId, s.opened.size);
  });
  cdp.on('Network.webSocketFrameReceived', (p) => {
    const e = p as unknown as {
      requestId: string;
      response: { opcode: number; payloadData: string };
    };
    const socket = s.opened.get(e.requestId);
    if (socket !== undefined && e.response.opcode === 1) {
      s.received.push({ socket, data: e.response.payloadData });
    }
  });
  return s;
}

/**
 * Listening on the page now loaded, and a listener the server opened for it
 * since `since`. Taps the agent button only if the page will not bring voice
 * back by itself; returns whether it had to.
 */
async function listen(board: Board, cdp: Cdp, since: number): Promise<boolean> {
  step('waiting for the agent button');
  const btn = await until(
    'the agent button',
    async () => (await cdp.evaluate(BUTTON)) as { x: number; y: number } | null,
  );
  // The page brings voice back when the tab's session storage says the page
  // before it was listening, so ask the storage, not the clock. A tap while
  // voice is still starting turns it off: the driver used to wait 3s for
  // voice and then tap, and on a loaded runner a resume slower than that was
  // switched off by the tap meant to help it.
  const kept = (await ask(
    cdp,
    'whether voice was kept',
    `sessionStorage.getItem(${JSON.stringify(VOICE_ON_KEY)}) === '1'`,
  )) as boolean;
  if (!kept) {
    step('tapping the agent button');
    await tap(cdp, btn);
  }
  step(`waiting for listening (kept=${kept})`);
  await until('listening', async () => ((await cdp.evaluate(LISTENING)) ? true : null)).catch(
    async (e: Error) => {
      const page = await ask(cdp, 'the voice state', VOICE_STATE).catch((x: Error) => x.message);
      throw new Error(`${e.message} (kept ${kept}; page ${JSON.stringify(page)})`);
    },
  );
  step(`waiting for a listener past ${since}`);
  await until('the listener opened', () => (board.opened.length > since ? true : null)).catch(
    (e: Error) => {
      throw new Error(`${e.message} (listeners ${board.opened.length}, wanted more than ${since})`);
    },
  );
  return !kept;
}

/** Says `text` through the newest listener and returns what the lead heard. */
async function say(board: Board, text: string) {
  // Again after a while: a listener that has only just opened can miss a
  // turn, which is the fake listener's timing and not what this tests.
  let last = 0;
  let said = 0;
  step(`saying "${text}" through listener ${board.opened.length - 1}`);
  return until('the lead heard it', () => {
    if (Date.now() - last > SAY_AGAIN_MS) {
      last = Date.now();
      said++;
      board.opened.at(-1)?.onTurn({ turn: 0, text, final: true });
    }
    return board.lead.voice.find((v) => v.transcript === text) ?? null;
  }).catch((e: Error) => {
    const heard = board.lead.voice.slice(-3).map((v) => v.transcript);
    throw new Error(
      `${e.message} (said ${said} times; listeners ${board.opened.length}; the lead last heard ${JSON.stringify(heard)})`,
    );
  });
}

async function main(part: FollowVoicePart): Promise<void> {
  const plays = FOLLOW_VOICE_PARTS[part];
  deadline('follow-voice-driver', 200_000);
  const board = await bootBoard('follow-voice', { spokenPauses: quickPauses() });
  const { base, ws } = board;
  const B = `/workspaces/${ws}`;
  const contexts: ContextCase[] = [];
  const handovers: HandoverCase[] = [];
  try {
    for (const [width, height] of SIZES) {
      if (plays.places.length > 0) {
        step(`${part} context at ${width}`);
        const firstPerson = await openPerson(width, height, {
          anonId: `first-person-voice${width}`,
          name: 'Alice',
          signIn: 'owner',
          ws,
          voice: true,
        });
        await firstPerson.send('Network.enable');
        const sessions = await frameSessions(firstPerson);
        const taskThread = (
          await board.post(`${B}/docs/task:${board.taskId}/threads`, {
            author: { id: LEAD.agentId, name: LEAD.agentName, kind: 'agent' },
            text: `Are the tides right, at ${width}?`,
            anchor: { kind: 'subject' },
          })
        ).thread as { id: string };
        const pathOf: Record<FollowVoicePlace, string> = {
          'board tab': `${B}/library`,
          'task panel': `${B}?task=${board.taskId}`,
          'task activity tab': `${B}?task=${board.taskId}&tab=activity`,
          'task thread': `${B}?task=${board.taskId}&thread=${taskThread.id}`,
          'goal panel': `${B}?goal=${board.goalId}`,
          'settings pane': `${B}?settings=notifications`,
          'library list': `${B}/library?list=files`,
          'doc section': `${B}/docs/${board.docId}`,
          'mock section': `${B}/mockups/${board.mockId}`,
        };
        const wanted: readonly FollowVoicePlace[] = plays.places;
        const places = FOLLOW_VOICE_PLACES.filter((where) => wanted.includes(where)).map(
          (where) => [where, pathOf[where]] as const,
        );
        for (const [where, path] of places) {
          const since = board.opened.length;
          step(`${width} ${where}: loading ${path}`);
          await navigate(firstPerson, `${base}${path}`);
          step(`${width} ${where}: listening`);
          await listen(board, firstPerson, since);
          if (where === 'doc section') {
            // The doc reads its section when the scroll settles, in the same
            // callback that moves this person's spot: wait for the spot. A
            // scroll made while the doc is still drawing can be undone by it,
            // so centre the heading again until the spot shows it held.
            let last = 0;
            let centred: unknown = null;
            const who = personIdOf(`first-person-voice${width}`);
            step(`${width} ${where}: waiting for the scroll read`);
            await until('the scroll read', async () => {
              const spot = board.spotOf(who);
              if (spot?.docId === board.docId && (spot.scroll ?? 0) > 0.1) return true;
              if (Date.now() - last > 500) {
                last = Date.now();
                centred = await firstPerson.evaluate(centre('Tides'));
              }
              return null;
            }).catch(async (e: Error) => {
              const page = JSON.stringify(
                await ask(firstPerson, 'the scroll state', SCROLL_STATE).catch(
                  (x: Error) => x.message,
                ),
              );
              const spot = JSON.stringify(board.spotOf(who));
              throw new Error(`${e.message} (spot ${spot}; centred ${centred}; page ${page})`);
            });
          }
          if (where === 'mock section') {
            const frame = frameSurface(firstPerson, sessions, `!!document.getElementById('ferry')`);
            step(`${width} ${where}: waiting for the frame to say where`);
            await until('the frame said where', async () => {
              await frame.eval(
                `document.getElementById('ferry').scrollIntoView({ block: 'start' })`,
              );
              const spot = board.spotOf(personIdOf(`first-person-voice${width}`));
              return spot?.docId === board.mockId && (spot.scroll ?? 0) > 0.1 ? true : null;
            }).catch((e: Error) => {
              const spot = JSON.stringify(board.spotOf(personIdOf(`first-person-voice${width}`)));
              throw new Error(`${e.message} (spot ${spot})`);
            });
          }
          if (where === 'doc section' || where === 'mock section') {
            // The page says where it is before its next frame of sound, so the
            // words wait until some have come since the move.
            const from = board.micFrames();
            await until('mic frames after the move', () =>
              board.micFrames() - from >= 3 ? true : null,
            );
          }
          const address = (await ask(firstPerson, 'the address', ADDRESS)) as string;
          const heard = await say(board, `What is here, from the ${where} at ${width}?`);
          contexts.push({
            width,
            where,
            address,
            link: heard.context?.link ?? null,
            surface: heard.context?.surface ?? null,
            threadId: taskThread.id,
            visibleHeading: heard.context?.visibleHeading ?? null,
          });
        }
        await closePerson(firstPerson);
      }
      if (!plays.handover) continue;

      step(`handover at ${width}`);
      await board.point({ path: 'library' });
      const secondPerson = await openPerson(width, height, {
        anonId: `second-person-voice${width}`,
        name: 'Bob',
        signIn: 'owner',
        ws,
        voice: true,
        follow: 'a-agent-house-lead',
      });
      const sockets = watchSockets(secondPerson);
      await secondPerson.send('Network.enable');
      const since = board.opened.length;
      step(`handover at ${width}: loading the library`);
      await navigate(secondPerson, `${base}${B}/library`);
      await listen(board, secondPerson, since);
      const asked = await say(board, `Is the Riverbend ferry running, at ${width}?`);
      const firstSocket = Math.max(...sockets.opened.values());
      const beforeMove = board.opened.length;
      const moved = `${B}/docs/${board.docId}`;
      step(`handover at ${width}: pointing at the doc`);
      await board.point({ docId: board.docId, quote: DOC_PHRASE });
      step(`handover at ${width}: waiting for the follow to move the tab`);
      let at: unknown = null;
      await until('the follow moved the tab', async () => {
        at = await secondPerson.evaluate(ADDRESS).catch((x: Error) => `(${x.message})`);
        return at === moved ? true : null;
      }).catch((e: Error) => {
        throw new Error(`${e.message} (the tab is at ${JSON.stringify(at)})`);
      });
      step(`handover at ${width}: listening on the doc`);
      const tapped = await listen(board, secondPerson, beforeMove);
      const text = `It runs at noon, at ${width}.`;
      step(`handover at ${width}: answering ${asked.queueId}`);
      const res = await board.post(`/workspaces/${ws}/voice-queue/${asked.queueId}/answer`, {
        agentId: LEAD.agentId,
        text,
      });
      step(`handover at ${width}: answered, delivered=${res.delivered}; waiting on the new page`);
      const heardOnNewPage = await until('the answer on the new page', () =>
        sockets.received.some(
          (f) =>
            f.socket > firstSocket && f.data.includes('"lead-answer"') && f.data.includes(text),
        )
          ? true
          : null,
      ).catch(() => false);
      const delivered = res.delivered === true;
      handovers.push({
        width,
        movedTo: moved,
        delivered,
        heardOnNewPage,
        tapped,
        ...(heardOnNewPage && delivered && !tapped
          ? {}
          : {
              trace: {
                answer: res,
                firstSocket,
                sockets: sockets.opened.size,
                lastFrames: sockets.received.slice(-4).map((f) => ({
                  socket: f.socket,
                  data: f.data.slice(0, 200),
                })),
                page: await ask(secondPerson, 'the voice state', VOICE_STATE).catch(
                  (x: Error) => x.message,
                ),
              },
            }),
      });
      await closePerson(secondPerson);
    }
    const run: FollowVoiceRun = {
      workspaceId: ws,
      docId: board.docId,
      taskId: board.taskId,
      goalId: board.goalId,
      mockId: board.mockId,
      contexts,
      handovers,
    };
    process.stdout.write(`\n${JSON.stringify(run)}\n`);
  } finally {
    board.lead.close();
    await shutdown();
  }
}

const part = process.argv[2];
if (!isFollowVoicePart(part)) {
  step(`name one part: ${FOLLOW_VOICE_PART_NAMES.join(', ')}; got ${part ?? 'none'}`);
  process.exit(2);
}
await main(part);
process.exit(0);
