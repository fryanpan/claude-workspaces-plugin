/**
 * One review item another server holds, opened and answered on Home.
 *
 * The card is the board's own (`board/walkthrough-island.tsx`). It stands in
 * `#remote-item`, outside every part of the page the live redraw replaces, so
 * a redraw of the list leaves the card and what is typed in it alone. While
 * it is up the page wears the board's stylesheets and the rest of Home is
 * hidden; closing puts Home back where the reader left it.
 *
 * Everything shown is what this server already holds
 * (`GET /api/home-remote-item`), so opening waits on no other server. The item
 * is read again whenever the list is redrawn, which is when its state there
 * may have changed. An answer is called sent only when the other server has
 * confirmed it; until then the box keeps the words.
 */
import type {
  HomeRemoteAnswerError,
  HomeRemoteAnswered,
  HomeRemoteItem,
} from '@claude-workspaces/core';
import {
  IDLE_HANDLERS,
  mountWalkthroughIsland,
  walkthroughData,
} from '../board/walkthrough-island.tsx';
import {
  ANSWER_SAID,
  type RemoteState,
  SAID_CHANGED,
  SAID_GONE,
  SAID_STILL_OPEN,
  answerableHere,
  recordedSaid,
  remoteReviewItem,
  walkRemote,
} from './remote-item-model.ts';

const OPEN_CLASS = 'remote-item-open';
const BOARD_BODY = ['board-body', 'reviews-body'];

const hostEl = (): HTMLElement | null => document.getElementById('remote-item');

// ── The board's stylesheets on Home ────────────────────────────────────────

interface Sheet {
  link: HTMLLinkElement;
  ready: Promise<void>;
}
let sheets: Sheet[] | null = null;

/** Fetch the board's stylesheets without applying them. */
export function preloadStyles(): void {
  if (sheets) return;
  const hrefs = (hostEl()?.dataset.css ?? '').split(' ').filter(Boolean);
  sheets = hrefs.map((href) => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    link.media = 'not all';
    const ready = new Promise<void>((resolve) => {
      link.addEventListener('load', () => resolve(), { once: true });
      link.addEventListener('error', () => resolve(), { once: true });
    });
    document.head.append(link);
    return { link, ready };
  });
}

/** The board's stylesheets on and Home's own off, or the reverse. */
function wearBoard(on: boolean): void {
  for (const { link } of sheets ?? []) link.media = on ? 'all' : 'not all';
  const own = document.getElementById('landing-css');
  if (own instanceof HTMLStyleElement) own.disabled = on;
  document.documentElement.classList.toggle(OPEN_CLASS, on);
  document.body.classList.toggle(BOARD_BODY[0] ?? '', on);
  document.body.classList.toggle(BOARD_BODY[1] ?? '', on);
}

// ── The item ───────────────────────────────────────────────────────────────

/** The item as this server holds it; null when it lists no such item. Throws
 *  when the read failed, which says nothing about the item. */
async function readItem(key: string): Promise<HomeRemoteItem | null> {
  const res = await fetch(`/api/home-remote-item?key=${encodeURIComponent(key)}`, {
    credentials: 'same-origin',
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`home-remote-item: ${res.status}`);
  return (await res.json()) as HomeRemoteItem;
}

let closeOpen: (() => void) | null = null;
let rereadOpen: (() => Promise<void>) | null = null;
/** Counts opens, so an earlier press whose read is slower does not win. */
let opens = 0;

/** The list was redrawn: read the open card's item again, if one is open. */
export async function rereadOpenItem(): Promise<void> {
  await rereadOpen?.();
}

/** Open the item's card. False when there is nothing to show. */
export async function openRemoteItem(key: string): Promise<boolean> {
  const host = hostEl();
  if (!host) return false;
  const mine = ++opens;
  preloadStyles();
  const [item] = await Promise.all([readItem(key), ...(sheets ?? []).map((s) => s.ready)]);
  if (mine !== opens) return true;
  if (!item) return false;
  closeOpen?.();
  closeOpen = showItem(host, item);
  return true;
}

function showItem(host: HTMLElement, first: HomeRemoteItem): () => void {
  const { key } = first;
  let item = first;
  let closed = false;
  let reads = 0;
  const state: RemoteState = {
    sending: false,
    gone: false,
    boxShown: answerableHere(first),
    said: '',
  };

  const paint = (): void => {
    if (closed) return;
    state.boxShown ||= answerableHere(item);
    walkthroughData.value = {
      queue: { items: [remoteReviewItem(item)], total: 1, blocking: 0 },
      index: 0,
      progress: { cleared: 0, last: null },
      now: Date.now(),
      handlers: {
        ...IDLE_HANDLERS,
        onReply: (_item, text, optionId) => answer(text, optionId),
        onClose: close,
      },
      secretsGate: 'off-machine',
      chrome: {
        backLabel: '‹ Back to Home',
        heading: item.board,
        doneLabel: 'Back to Home',
        tally: false,
        remote: walkRemote(item, state),
      },
    };
  };

  /** Read the item again and say what changed. */
  const reread = async (): Promise<void> => {
    const mine = ++reads;
    let next: HomeRemoteItem | null;
    try {
      next = await readItem(key);
    } catch {
      return;
    }
    if (closed || mine !== reads) return;
    if (!next) {
      // What a refused answer said about why stays.
      if (!state.gone && !state.sending) state.said = SAID_GONE;
      state.gone = true;
    } else {
      state.gone = false;
      if (next.since !== item.since) state.said = SAID_CHANGED;
      else if (item.answering === 'unconfirmed' && next.answering === 'here') {
        state.said = SAID_STILL_OPEN;
      }
      item = next;
    }
    paint();
  };

  const answer = async (text: string, optionId?: string): Promise<boolean> => {
    if (state.sending || state.gone) return false;
    state.sending = true;
    state.said = '';
    paint();
    const result = await send(item, text, optionId);
    state.sending = false;
    if (closed) return result.ok;
    if (result.ok) {
      if (!result.open) {
        dropRows(key);
        close();
        return true;
      }
      state.said = recordedSaid(result.recorded);
      paint();
      void reread();
      return true;
    }
    state.said = ANSWER_SAID[result.error];
    if (result.error === 'answered' || result.error === 'closed' || result.error === 'not-found') {
      state.gone = true;
    }
    if (result.error === 'unconfirmed') {
      // No second try until this server has read that board's items again.
      item = { ...item, answering: 'unconfirmed' };
      state.said = '';
    }
    paint();
    if (result.error === 'changed' || result.error === 'unconfirmed') void reread();
    return false;
  };

  const scrolledTo = window.scrollY;
  const unmount: Array<() => void> = [];
  const teardown = (): void => {
    if (closed) return;
    closed = true;
    closeOpen = null;
    rereadOpen = null;
    for (const undo of unmount) undo();
    walkthroughData.value = { ...walkthroughData.value, index: -1, handlers: IDLE_HANDLERS };
    host.hidden = true;
    host.replaceChildren();
    wearBoard(false);
    window.scrollTo(0, scrolledTo);
    document.querySelector<HTMLElement>(`[data-remote-item="${CSS.escape(key)}"]`)?.focus({
      preventScroll: true,
    });
  };
  const close = (): void => {
    teardown();
    // Take back the entry opening added, unless the browser's Back just did.
    if ((history.state as { remoteItem?: string } | null)?.remoteItem === key) history.back();
  };

  // The frame `/review` draws the card in, without its rail.
  const root = document.createElement('div');
  root.id = 'board-root';
  const home = document.createElement('div');
  home.className = 'board-home';
  const walk = document.createElement('div');
  walk.className = 'board-walkthrough';
  home.append(walk);
  root.append(home);
  host.replaceChildren(root);
  paint();
  unmount.push(mountWalkthroughIsland(walk));
  rereadOpen = reread;
  window.addEventListener('popstate', teardown);
  unmount.push(() => window.removeEventListener('popstate', teardown));
  wearBoard(true);
  host.hidden = false;
  window.scrollTo(0, 0);
  history.pushState({ remoteItem: key }, '');
  host.querySelector<HTMLElement>('.board-walk-home')?.focus({ preventScroll: true });
  return teardown;
}

/** Take the answered row off the list now; the redraw that follows brings
 *  the counts. */
function dropRows(key: string): void {
  for (const el of document.querySelectorAll(`[data-remote-item="${CSS.escape(key)}"]`)) {
    (el.closest('li') ?? el).remove();
  }
}

type Sent =
  | ({ ok: true } & HomeRemoteAnswered)
  | { ok: false; error: HomeRemoteAnswerError | 'refused' };

async function send(item: HomeRemoteItem, text: string, optionId?: string): Promise<Sent> {
  let res: Response;
  try {
    res = await fetch('/api/home-remote-item/answer', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        key: item.key,
        since: item.since,
        ...(optionId !== undefined ? { optionId } : { text }),
      }),
    });
  } catch {
    // This server may have taken it before the connection broke.
    return { ok: false, error: 'unconfirmed' };
  }
  const body = (await res.json().catch(() => null)) as
    | (Partial<HomeRemoteAnswered> & { error?: string })
    | null;
  if (res.ok) {
    return body?.recorded !== undefined && typeof body.open === 'boolean'
      ? { ok: true, recorded: body.recorded, open: body.open }
      : { ok: false, error: 'unconfirmed' };
  }
  const error = body?.error;
  if (error !== undefined && error !== 'refused' && Object.hasOwn(ANSWER_SAID, error)) {
    return { ok: false, error: error as HomeRemoteAnswerError };
  }
  return { ok: false, error: res.status >= 500 ? 'unconfirmed' : 'refused' };
}
