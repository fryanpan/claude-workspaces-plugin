/**
 * The board's address, whole, in one place.
 *
 * Every openable thing on the board — a nav destination, a task or goal panel,
 * the thread a panel is aimed at, the walkthrough's current review item, the
 * archived filter — reads from and writes to the URL through this module, so
 * a copied address bar IS the deep link and a deep link IS the state it
 * names. `board-app.ts` owns WHEN history is written (its one `syncBoardUrl`
 * writer); this module owns WHAT the address says and which kind of history
 * write a state change deserves, because those are decisions a test can hold
 * still.
 *
 * Query params rather than new path segments, deliberately: the server
 * enumerates servable paths with no SPA fallback (`home-routes.test.ts`
 * pins that), so a param-shaped deep link reloads without a route addition —
 * which is why `?task=` already worked this way, and why `parseWorkspaceLink`
 * (the chip renderer's contract) recognizes params on the workspace path.
 */
import { REVIEW_FOCUS_PARAM } from '../link-titles.ts';
import { type BoardNav, navFromPath, navPath } from './board-presence-model.ts';

export interface BoardLocation {
  nav: BoardNav;
  /** The open task panel's task. */
  task: string | null;
  /** The open goal panel's goal. Never set alongside `task` — task wins,
   *  matching `renderDetail`'s rule for the two panels' shared screen. */
  goal: string | null;
  /** The thread the open panel is aimed at. Meaningless without a panel. */
  thread: string | null;
  /** The review item the Home walkthrough is on (`ReviewItem.key`). The
   *  walkthrough is a page inside Home, so the param only means anything
   *  there. */
  item: string | null;
  /** The board's restore-list filter (`?view=archived`). */
  archived: boolean;
  /** The open task panel's tab, when it is not the default Comments. */
  tab: 'activity' | null;
  /** The settings page and its pane, or the phone's list of panes (`list`). */
  settings: BoardSettingsPlace | null;
}

/** What `?settings=` may say. */
export type BoardSettingsPlace = 'board' | 'notifications' | 'prompts' | 'list';
const SETTINGS_PLACES = new Set<string>(['board', 'notifications', 'prompts', 'list']);

/** Params that belong to the reader's session rather than to the place, so
 *  every URL this module builds carries them forward. `walk`/`then` are
 *  deliberately NOT here: the handoff is one-shot, and reasserting it would
 *  re-open a walkthrough the reader closed on the next reload. */
const CARRIED_PARAMS = ['as'];

/** The Library's inner pages (`library-page.ts`), which it writes itself.
 *  They mean something on the Library alone, so they ride along there only. */
const LIBRARY_PARAMS = ['list', 'place', 'sort'];

export function parseBoardLocation(pathname: string, search: string): BoardLocation {
  const nav = navFromPath(pathname);
  const params = new URLSearchParams(search);
  const task = params.get('task');
  const goal = task ? null : params.get('goal');
  const thread = task || goal ? params.get('thread') : null;
  const item = nav === 'home' ? params.get('item') : null;
  const settings = params.get('settings');
  return {
    nav,
    task,
    goal,
    thread,
    item,
    archived: params.get('view') === 'archived',
    tab: task && params.get('tab') === 'activity' ? 'activity' : null,
    settings:
      settings !== null && SETTINGS_PLACES.has(settings) ? (settings as BoardSettingsPlace) : null,
  };
}

/**
 * The address (path + query) for a board state. `carryFrom` is the current
 * `location.search`, from which session params ride along.
 */
export function buildBoardUrl(workspaceId: string, loc: BoardLocation, carryFrom = ''): string {
  const params = new URLSearchParams();
  const current = new URLSearchParams(carryFrom);
  for (const name of CARRIED_PARAMS) {
    const v = current.get(name);
    if (v !== null) params.set(name, v);
  }
  if (loc.nav === 'library') {
    for (const name of LIBRARY_PARAMS) {
      const v = current.get(name);
      if (v !== null) params.set(name, v);
    }
  }
  if (loc.task) params.set('task', loc.task);
  else if (loc.goal) params.set('goal', loc.goal);
  if ((loc.task || loc.goal) && loc.thread) params.set('thread', loc.thread);
  if (loc.task && loc.tab) params.set('tab', loc.tab);
  if (loc.nav === 'home' && loc.item) params.set('item', loc.item);
  if (loc.archived) params.set('view', 'archived');
  if (loc.settings) params.set('settings', loc.settings);
  const q = params.toString();
  return `${navPath(workspaceId, loc.nav)}${q ? `?${q}` : ''}`;
}

/**
 * The address of one place on the board, named by the parts that differ from
 * a bare page: what a modifier click on a row opens in a new tab
 * (`new-tab-click.ts`). Session params ride along from `carryFrom`.
 */
export function boardPlaceHref(
  workspaceId: string,
  at: Partial<BoardLocation> & Pick<BoardLocation, 'nav'>,
  carryFrom = '',
): string {
  return buildBoardUrl(
    workspaceId,
    {
      task: null,
      goal: null,
      thread: null,
      item: null,
      archived: false,
      tab: null,
      settings: null,
      ...at,
    },
    carryFrom,
  );
}

/**
 * The identity of the OPENED thing, for history granularity: one entry per
 * opened resource. The walkthrough is one resource however many items it
 * advances through — stepping is reading, not navigating — and a panel opened
 * over it takes over as the thing Back should close first.
 */
export function resourceOf(loc: BoardLocation): string | null {
  if (loc.settings) return 'settings';
  if (loc.task) return `task:${loc.task}`;
  if (loc.goal) return `goal:${loc.goal}`;
  if (loc.nav === 'home' && loc.item) return 'walk';
  return null;
}

export type HistoryStep = 'push' | 'replace' | 'close';

/**
 * Which history write a state change deserves.
 *
 * `push` makes a place Back can return to: a nav change, or a resource
 * opening or swapping. `replace` rewrites the current place: aiming at a
 * thread, the walkthrough advancing, the archived filter — refinements of
 * where the reader already is. `close` is the resource going away with the
 * nav unchanged; the caller unwinds it (Back when this document pushed the
 * entry, a clean rewrite when the entry arrived from outside).
 */
export function historyStep(prev: BoardLocation, next: BoardLocation): HistoryStep {
  if (prev.nav !== next.nav) return 'push';
  // Settings covers whatever was open; leaving it uncovers that, as Back does.
  if (prev.settings && !next.settings) return 'close';
  const from = resourceOf(prev);
  const to = resourceOf(next);
  if (from === to) return 'replace';
  if (to === null) return 'close';
  return 'push';
}

/** The Library's address at one of its inner pages: a full list, or the docs
 *  in one location. `here` is the page's current address; `sort` names a full
 *  list's clock when it is not the default. */
export function libraryHref(
  here: string,
  list: string | null,
  place: string | null,
  sort: string | null = null,
): string {
  const url = new URL(here, 'https://board.invalid');
  for (const name of LIBRARY_PARAMS) url.searchParams.delete(name);
  if (list) url.searchParams.set('list', list);
  if (place) url.searchParams.set('place', place);
  if (sort) url.searchParams.set('sort', sort);
  return `${url.pathname}${url.search}`;
}

/** The inner page an address names: `list` or `place`, or neither. */
export function libraryPlaceOf(search: string): {
  list: string | null;
  place: string | null;
  sort: string | null;
} {
  const params = new URLSearchParams(search);
  return { list: params.get('list'), place: params.get('place'), sort: params.get('sort') };
}

/**
 * The shareable address of one task: the BARE board path plus `?task=`,
 * whatever page it is copied from. The bare path is the shape
 * `parseWorkspaceLink` resolves to a title chip, and it says which workspace
 * the task belongs to on its face rather than being an opaque id.
 */
export function taskShareUrl(origin: string, workspaceId: string, taskId: string): string {
  return `${origin}/workspaces/${encodeURIComponent(workspaceId)}?task=${encodeURIComponent(taskId)}`;
}

/** The shareable address of one goal — the task link's shape, `?goal=`. */
export function goalShareUrl(origin: string, workspaceId: string, goalId: string): string {
  return `${origin}/workspaces/${encodeURIComponent(workspaceId)}?goal=${encodeURIComponent(goalId)}`;
}

/**
 * Whether this address asks the panel for `taskId` to land on its open review
 * items: `?focus=review`, which a needs-review task link adds when it is
 * followed (`reviewLandingHref`, link-titles.ts). Read once, by the panel, as
 * it opens; `buildBoardUrl` never writes it back, so the next address the
 * board writes drops it and a later reopen lands where it always did.
 */
export function reviewFocusOf(search: string, taskId: string): boolean {
  const params = new URLSearchParams(search);
  return params.get('task') === taskId && params.get(REVIEW_FOCUS_PARAM) === 'review';
}

/** The address this page was opened at. The board rewrites the bar to its
 *  clean form before the panel mounts, so the panel cannot read it there. */
let arrivedAt = typeof window === 'undefined' ? '' : window.location.search;

/**
 * Whether the panel opening `taskId` should land on its review items: the
 * address the page arrived at asks for it, or the current one does. True at
 * most once per arrival, so closing and reopening the task opens it as usual.
 */
export function takeReviewFocus(taskId: string): boolean {
  const arrived = reviewFocusOf(arrivedAt, taskId);
  if (arrived) arrivedAt = '';
  return arrived || reviewFocusOf(window.location.search, taskId);
}

/**
 * The task a Home item key belongs to, with the thread it names — or null for
 * a key on no task. `task-review:<taskId>:<itemId>` and `decision:<taskId>`
 * are items filed on a ticket; `task-thread:task:<taskId>:<threadId>` is an
 * ask on a task's own thread (`threadReviewItemKey` on the server). A doc's
 * thread is on no task.
 */
export function taskOfItemKey(key: string): { taskId: string; threadId: string | null } | null {
  const parts = key.split(':');
  if (parts[0] === 'task-review' && parts.length === 3 && parts[1]) {
    return { taskId: parts[1], threadId: null };
  }
  if (parts[0] === 'decision' && parts.length === 2 && parts[1]) {
    return { taskId: parts[1], threadId: null };
  }
  if (parts[0] === 'task-thread' && parts[1] === 'task' && parts.length === 4 && parts[2]) {
    return { taskId: parts[2], threadId: parts[3] || null };
  }
  return null;
}
