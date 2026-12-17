/**
 * A mock's or an app's host page in the workspace's presence room, so a
 * follow does not end where one opens.
 *
 * The host page (`mockup-frame.ts` on the server) holds the mock in a
 * sandboxed frame it cannot reach into. So it says where its person is — on
 * this mock — and follows like a doc page does, but shows a followed spot
 * through the frame: a phrase or a scroll fraction is posted to the mock's
 * bridge (`packages/widget/src/mock-bridge.ts`, the `at` message), which
 * finds the words or scrolls there. A thread on the mock is opened the way
 * a link to it is, by loading the page at `?thread=`.
 *
 * The other way, the bridge reports what its person does inside the frame
 * (the `here` message): how far down, the section heading on screen, the
 * thread open. That is this person's spot, and a voice message's context.
 *
 * An attached app that loads `/widget/app-state.js` adds a view of its own
 * (`core/app-state.ts`): the frame says where its viewer looks (`app-view`),
 * which goes into this person's spot; a follower's host page hands a
 * leader's view back as `{cw:'at', view}`. The frame may start or stop a
 * follow (`app-follow`) and is told who else is on the app (`app-people`),
 * because its viewer cannot see the board's strip from inside the app; that
 * list goes only to a frame that said its app client runs (`app-ready`)
 * since the frame last loaded. That keeps names from a page that does not
 * ask; a page that posts `app-ready` itself is told, so the list holds
 * names, keys and follow state, never a view. Input inside the frame never reaches this window, so a
 * view marked `user` (a move the viewer made) is what ends a follow here.
 *
 * It draws no chips: the host page's bar has no room for them, and the
 * board's presence strip is where a follow is armed.
 */
import { type FeedbackClient, connect } from '@claude-workspaces/core';
import {
  APP_HOST,
  APP_READY,
  type AppPerson,
  parseAppFollowMessage,
  parseAppViewMessage,
} from '@claude-workspaces/core/app-state';
import type { PresenceSpot } from '@claude-workspaces/core/workspace-presence';
import { presenceIdentity } from '../board/board-presence-model.ts';
import { recorderToken } from '../lead-chat/recorder-token.ts';
import { peopleFromStates, spotHref } from './follow-model.ts';
import { type PagePresence, joinPagePresence } from './page-presence.ts';

/** What the frame's bridge reads. Ids and words only; no secret. */
export interface MockAt {
  cw: 'at';
  quote?: string;
  scroll?: number;
  /** A leader's view in an app (`app-state.js` raises it as `show`). */
  view?: unknown;
}

export interface MockPresenceDeps {
  workspaceId: string;
  docId: string;
  user: { id: string; name: string; color?: string };
  connect: (url: string) => FeedbackClient;
  win: Pick<Window, 'location' | 'sessionStorage' | 'addEventListener'>;
  /** The mock's frame, or null before the host page drew it. */
  frame: () => HTMLIFrameElement | null;
  /** An app's page, which the doc's id alone does not name. */
  path?: string;
}

/** What the bridge says about its page. Anything the frame wrote is checked. */
interface MockHere {
  scroll?: number;
  heading?: string;
  threadId?: string;
}

function parseMockHere(raw: unknown): MockHere | null {
  const m = raw as { cw?: unknown; scroll?: unknown; heading?: unknown; thread?: unknown } | null;
  if (m?.cw !== 'here') return null;
  const scroll = typeof m.scroll === 'number' && m.scroll >= 0 && m.scroll <= 1 ? m.scroll : null;
  return {
    ...(scroll === null ? {} : { scroll }),
    ...(typeof m.heading === 'string' && m.heading ? { heading: m.heading.slice(0, 200) } : {}),
    ...(typeof m.thread === 'string' && /^[A-Za-z0-9:_.~-]{1,200}$/.test(m.thread)
      ? { threadId: m.thread }
      : {}),
  };
}

/** The message a spot on this mock posts to its frame, or null for none. */
export function mockAtMessage(spot: PresenceSpot): MockAt | null {
  if (spot.view !== undefined) return { cw: 'at', view: spot.view };
  if (spot.quote) return { cw: 'at', quote: spot.quote };
  if (spot.scroll !== undefined) return { cw: 'at', scroll: spot.scroll };
  return null;
}

/** Everybody else whose spot is on this app, one entry per person. */
function appPeople(
  states: Map<number, unknown>,
  selfClientId: number,
  docId: string,
  selfId: string,
  followed: string | null,
): AppPerson[] {
  const byKey = new Map<string, { person: AppPerson; at: number }>();
  for (const p of peopleFromStates(states, selfClientId)) {
    if (p.self || p.userId === selfId || p.spot.docId !== docId) continue;
    const key = `p-${presenceIdentity(p)}`;
    const prev = byKey.get(key);
    if (prev && prev.at > p.lastActive) continue;
    // What the frame's follow picker needs, and nothing else.
    const person: AppPerson = { key, name: p.name, followed: key === followed };
    byKey.set(key, { person, at: p.lastActive });
  }
  return [...byKey.values()].map((e) => e.person).sort((a, b) => a.name.localeCompare(b.name));
}

/** The section and thread the person on a host page is at, as the frame last
 *  said. Read by the lead chat when a message is sent from this page. */
let inFrame: MockHere = {};
export const mockHere = (): Readonly<MockHere> => inFrame;

export function joinMockPresence(deps: MockPresenceDeps): PagePresence {
  const { location } = deps.win;
  const base: PresenceSpot = {
    surface: 'mock',
    docId: deps.docId,
    ...(deps.path ? { path: deps.path } : {}),
  };
  // The thread this page opened at; another one is a load.
  let shownThread = new URLSearchParams(location.search).get('thread');
  // The last spot shown, posted again when the frame (re)loads: a follow
  // that brought this page here applies before the mock has drawn.
  let pending: MockAt | null = null;
  const post = (): void => {
    const target = deps.frame()?.contentWindow;
    // The frame's origin is opaque, or the frame hostname's (mock-host.ts).
    if (pending && target) target.postMessage(pending, '*');
  };
  const frame = deps.frame();
  frame?.addEventListener('load', post);
  const presence = joinPagePresence({
    workspaceId: deps.workspaceId,
    user: deps.user,
    here: base,
    connect: deps.connect,
    origin: location,
    host: null,
    address: () => location.pathname + location.search,
    go: (href) => location.assign(href),
    show: (spot) => {
      if (spot.docId !== deps.docId) return;
      if (spot.threadId && spot.threadId !== shownThread) {
        shownThread = spot.threadId;
        location.assign(spotHref(deps.workspaceId, spot));
        return;
      }
      pending = mockAtMessage(spot);
      post();
    },
    storage: deps.win.sessionStorage,
    inputTarget: deps.win,
    // The host page mounts the lead chat (`lead-chat-page.ts`).
    recorder: recorderToken(deps.win.sessionStorage),
  });
  // The place the bridge last said and the view the app last said, kept
  // apart because each message carries only its own half.
  let place: Omit<MockHere, 'heading'> = {};
  let view: { view?: unknown } = {};
  deps.win.addEventListener('message', (ev) => {
    if (ev.source !== deps.frame()?.contentWindow) return;
    const shared = parseAppViewMessage(ev.data);
    if (shared) {
      view = { view: shared.view };
      if (shared.user && presence.follower.key()) {
        presence.follower.follow(null);
        tellPeople(false);
      }
      presence.moveTo({ ...base, ...place, ...view });
      return;
    }
    if ((ev.data as { cw?: unknown } | null)?.cw === APP_READY) {
      appReady = true;
      // A leader's view posted before the app listened is shown again.
      if (pending?.view !== undefined) post();
      tellPeople(true);
      return;
    }
    const follow = parseAppFollowMessage(ev.data);
    if (follow) {
      presence.follower.follow(follow.key);
      // A follow changes no awareness of others, so say it now.
      tellPeople(false);
      return;
    }
    const here = parseMockHere(ev.data);
    if (!here) return;
    inFrame = here;
    const { heading: _, ...rest } = here;
    place = rest;
    presence.moveTo({ ...base, ...place, ...view });
  });
  // Who else is on this app, posted when it changes, to an app that said it
  // runs in the frame since the frame last loaded.
  let appReady = false;
  let lastPeople = '';
  function tellPeople(force: boolean): void {
    if (!appReady) return;
    const { awareness } = presence.client;
    const people = appPeople(
      awareness.getStates(),
      awareness.clientID,
      deps.docId,
      deps.user.id,
      presence.follower.key(),
    );
    const json = JSON.stringify(people);
    if (!force && json === lastPeople) return;
    lastPeople = json;
    deps.frame()?.contentWindow?.postMessage({ cw: 'app-people', people }, '*');
  }
  presence.client.awareness.on('change', () => tellPeople(false));
  // A new page in the frame: its view and its app are unknown until it says.
  // An app whose socket opened before the load event answers the `app-host`.
  frame?.addEventListener('load', () => {
    appReady = false;
    askApp();
    if (view.view === undefined) return;
    view = {};
    presence.moveTo({ ...base, ...place });
  });
  // An app that connected before this page listened hears this and says so.
  function askApp(): void {
    deps.frame()?.contentWindow?.postMessage({ cw: APP_HOST }, '*');
  }
  askApp();
  return presence;
}

/** This host page in the presence room, with its own frame and address: the
 *  lead chat's page (`lead-chat-page.ts`) and a share visitor's, which loads
 *  nothing else (`presence-page.ts`). */
export function joinHostPagePresence(
  workspaceId: string,
  docId: string,
  user: { id: string; name: string; color?: string },
): PagePresence {
  return joinMockPresence({
    workspaceId,
    docId,
    user,
    connect,
    win: window,
    frame: () => document.querySelector<HTMLIFrameElement>('iframe[data-cw-mock-frame]'),
    ...(location.pathname.includes('/apps/') ? { path: location.pathname } : {}),
  });
}
