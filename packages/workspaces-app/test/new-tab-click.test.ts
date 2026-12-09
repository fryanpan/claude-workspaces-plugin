import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { reviewItemHref } from '../src/board/board-queue-open.ts';
import type { ReviewItem, ReviewThreadItem } from '../src/board/board-review-model.ts';
import { boardPlaceHref } from '../src/board/board-url.ts';
import {
  OPENED_ELSEWHERE,
  installNewTabClicks,
  isPlainClick,
  newTabHrefOf,
  openWithWindow,
  opensElsewhere,
} from '../src/new-tab-click.ts';

/**
 * Bryan, by voice: "when I command click on the library and other parts of
 * the workspace, it should go to a different tab and follow my browser's
 * conventions." These cases hold the one guard every in-app place uses;
 * `new-tab-click-browser.test.ts` drives the real surfaces in Chromium.
 */
const mouse = (init: MouseEventInit) => new MouseEvent('click', init);

describe('isPlainClick and opensElsewhere', () => {
  it('lets only a bare primary click move the page in place', () => {
    expect(isPlainClick(mouse({ button: 0 }))).toBe(true);
    for (const init of [
      { button: 0, metaKey: true },
      { button: 0, ctrlKey: true },
      { button: 0, shiftKey: true },
      { button: 0, altKey: true },
      { button: 1 },
    ]) {
      expect(isPlainClick(mouse(init)), JSON.stringify(init)).toBe(false);
    }
  });

  it('sends Cmd, Ctrl, Shift and the middle button elsewhere, and leaves Alt alone', () => {
    expect(opensElsewhere(mouse({ button: 0, metaKey: true }))).toBe(true);
    expect(opensElsewhere(mouse({ button: 0, ctrlKey: true }))).toBe(true);
    expect(opensElsewhere(mouse({ button: 0, shiftKey: true }))).toBe(true);
    expect(opensElsewhere(mouse({ button: 1 }))).toBe(true);
    expect(opensElsewhere(mouse({ button: 0 }))).toBe(false);
    expect(opensElsewhere(mouse({ button: 0, altKey: true }))).toBe(false);
    expect(opensElsewhere(mouse({ button: 2 }))).toBe(false);
  });
});

describe('newTabHrefOf', () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <div class="row" data-href="/workspaces/w-1?task=t-1">
        <span class="words">Harborlight tide table</span>
        <button class="status">Todo</button>
        <span contenteditable="true" class="renaming">Riverbend</span>
        <span contenteditable="false" class="chip">Saltmarsh</span>
      </div>
      <button class="nav" data-href="/workspaces/w-1/library">Library</button>
      <div class="plain"><span>nothing</span></div>`;
  });

  it('finds the row address from anywhere on the row, and from a data-href button itself', () => {
    expect(newTabHrefOf(document.querySelector('.words'))).toBe('/workspaces/w-1?task=t-1');
    expect(newTabHrefOf(document.querySelector('.chip'))).toBe('/workspaces/w-1?task=t-1');
    expect(newTabHrefOf(document.querySelector('.nav'))).toBe('/workspaces/w-1/library');
  });

  it('leaves a control inside the row, a title being renamed, and a bare element alone', () => {
    expect(newTabHrefOf(document.querySelector('.status'))).toBeNull();
    expect(newTabHrefOf(document.querySelector('.renaming'))).toBeNull();
    expect(newTabHrefOf(document.querySelector('.plain span'))).toBeNull();
  });
});

describe('installNewTabClicks', () => {
  type Opened = { href: string; shift: boolean; button: number };
  let opened: Opened[];
  let rowClicks: number;
  let stop: () => void;
  const HREF = '/workspaces/w-1?task=t-1';

  beforeEach(() => {
    document.body.innerHTML = `
      <div class="row" data-href="${HREF}" role="button" tabindex="0">
        <span class="words">Harborlight</span>
        <button class="status">Todo</button>
        <a class="doc" href="/workspaces/w-1/docs/survey">survey</a>
        <span class="menu" role="menuitem">Move</span>
        <span class="pick" tabindex="0">Riverbend</span>
      </div>
      <button class="nav" data-href="/workspaces/w-1/library">Library</button>`;
    opened = [];
    rowClicks = 0;
    document.querySelector('.row')?.addEventListener('click', () => {
      rowClicks += 1;
    });
    stop = installNewTabClicks(document, (href, g) =>
      opened.push({ href, shift: g.shiftKey, button: g.button }),
    );
  });
  afterEach(() => stop());

  const fire = (selector: string, type: string, init: MouseEventInit): MouseEvent => {
    const ev = new MouseEvent(type, { bubbles: true, cancelable: true, ...init });
    document.querySelector(selector)?.dispatchEvent(ev);
    return ev;
  };
  const key = (selector: string, init: KeyboardEventInit): KeyboardEvent => {
    const ev = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
    document.querySelector(selector)?.dispatchEvent(ev);
    return ev;
  };

  it('opens the row address in a new tab on Cmd/Ctrl-click, and the row handler never runs', () => {
    const ev = fire('.words', 'click', { button: 0, metaKey: true });
    fire('.words', 'click', { button: 0, ctrlKey: true });
    expect(opened).toEqual([
      { href: HREF, shift: false, button: 0 },
      { href: HREF, shift: false, button: 0 },
    ]);
    expect(ev.defaultPrevented).toBe(true);
    expect(rowClicks).toBe(0);
  });

  it('hands the opener a Shift-click and a middle click as they came', () => {
    fire('.words', 'click', { button: 0, shiftKey: true });
    fire('.words', 'auxclick', { button: 1 });
    expect(opened).toEqual([
      { href: HREF, shift: true, button: 0 },
      { href: HREF, shift: false, button: 1 },
    ]);
  });

  it('leaves a plain click to the row, and a modifier click on any control inside it alone', () => {
    fire('.words', 'click', { button: 0 });
    expect(rowClicks).toBe(1);
    for (const control of ['.status', '.doc', '.menu', '.pick']) {
      const ev = fire(control, 'click', { button: 0, metaKey: true });
      // A real link nested in the row keeps the browser's own handling.
      expect(ev.defaultPrevented, control).toBe(false);
    }
    expect(opened).toEqual([]);
  });

  it('never answers a right-button auxclick', () => {
    fire('.words', 'auxclick', { button: 2 });
    expect(opened).toEqual([]);
  });

  it('holds off the selection a Shift-mousedown would extend over a row, and only there', () => {
    expect(fire('.words', 'mousedown', { button: 0, shiftKey: true }).defaultPrevented).toBe(true);
    expect(fire('.words', 'mousedown', { button: 0 }).defaultPrevented).toBe(false);
    expect(fire('.status', 'mousedown', { button: 0, shiftKey: true }).defaultPrevented).toBe(
      false,
    );
  });

  it('treats a click that ends a drag-select as a selection, and an older selection as nothing', () => {
    const words = document.querySelector('.words')?.firstChild as Text;
    const select = (from: number, to: number) => {
      const sel = document.getSelection();
      sel?.removeAllRanges();
      const range = document.createRange();
      range.setStart(words, from);
      range.setEnd(words, to);
      sel?.addRange(range);
    };
    // The gesture made the selection: no tab.
    document.getSelection()?.removeAllRanges();
    fire('.words', 'mousedown', { button: 0, metaKey: true });
    select(0, 5);
    fire('.words', 'click', { button: 0, metaKey: true });
    expect(opened).toEqual([]);
    // The selection was there before the gesture: the click opens.
    fire('.words', 'mousedown', { button: 0, metaKey: true });
    fire('.words', 'click', { button: 0, metaKey: true });
    expect(opened).toEqual([{ href: HREF, shift: false, button: 0 }]);
    document.getSelection()?.removeAllRanges();
  });

  it('opens a focused row elsewhere on Cmd/Ctrl/Shift+Enter, and leaves a real button to its click', () => {
    const ev = key('.row', { key: 'Enter', metaKey: true });
    key('.row', { key: 'Enter', shiftKey: true });
    key('.row', { key: 'Enter' });
    key('.nav', { key: 'Enter', metaKey: true });
    key('.status', { key: 'Enter', metaKey: true });
    expect(ev.defaultPrevented).toBe(true);
    expect(opened).toEqual([
      { href: HREF, shift: false, button: 0 },
      { href: HREF, shift: true, button: 0 },
    ]);
  });

  it('tells the row it was opened elsewhere', () => {
    const told: string[] = [];
    document.addEventListener(OPENED_ELSEWHERE, (e) => told.push((e.target as Element).className));
    fire('.words', 'click', { button: 0, metaKey: true });
    expect(told).toEqual(['row']);
  });
});

describe('openWithWindow', () => {
  it('opens a blank-target tab with no opener, whatever the gesture', () => {
    const calls: unknown[][] = [];
    const open = openWithWindow({
      open: (...args: unknown[]) => {
        calls.push(args);
        return null;
      },
    });
    open('/workspaces/w-1/library', { button: 0, metaKey: true, ctrlKey: false, shiftKey: false });
    open('/workspaces/w-1/home', { button: 0, metaKey: false, ctrlKey: false, shiftKey: true });
    expect(calls).toEqual([
      ['/workspaces/w-1/library', '_blank', 'noopener'],
      ['/workspaces/w-1/home', '_blank', 'noopener'],
    ]);
  });
});

describe('the addresses a new tab opens', () => {
  const WS = 'w-board';
  const thread = (over: Partial<ReviewThreadItem>): ReviewItem => ({
    key: 'k',
    kind: 'doc-thread',
    title: 'Riverbend survey',
    ask: '',
    why: '',
    since: 0,
    thread: {
      kind: 'doc-thread',
      docId: 'survey',
      threadId: 'th-1',
      title: 'Riverbend survey',
      ask: '',
      askedBy: 'Alice',
      since: 0,
      ...over,
    },
  });
  const panel = (at: { task?: string; goal?: string; thread?: string }) =>
    boardPlaceHref(WS, { nav: 'tasks', ...at });

  it('names a task or goal panel over the page, carrying the session params', () => {
    expect(boardPlaceHref(WS, { nav: 'tasks', task: 't-1' })).toBe(`/workspaces/${WS}?task=t-1`);
    expect(boardPlaceHref(WS, { nav: 'home', task: 't-1', tab: 'activity' }, '?as=bob')).toBe(
      `/workspaces/${WS}/home?as=bob&task=t-1&tab=activity`,
    );
    expect(boardPlaceHref(WS, { nav: 'tasks', goal: 'g-1' })).toBe(`/workspaces/${WS}?goal=g-1`);
    // A nav item's address keeps the session identity a plain click keeps.
    expect(boardPlaceHref(WS, { nav: 'library' }, '?as=bob&task=t-9')).toBe(
      `/workspaces/${WS}/library?as=bob`,
    );
  });

  it('sends each kind of review item where its opener would', () => {
    expect(reviewItemHref(thread({ kind: 'task-review', taskId: 't-1' }), WS, panel)).toBe(
      `/workspaces/${WS}?task=t-1`,
    );
    expect(reviewItemHref(thread({ kind: 'task-thread', taskId: 't-1' }), WS, panel)).toBe(
      `/workspaces/${WS}?task=t-1&thread=th-1`,
    );
    expect(reviewItemHref(thread({ kind: 'goal-thread', taskId: 'g-1' }), WS, panel)).toBe(
      `/workspaces/${WS}?goal=g-1&thread=th-1`,
    );
    expect(reviewItemHref(thread({}), WS, panel)).toBe(`/workspaces/${WS}/docs/survey?thread=th-1`);
  });
});
