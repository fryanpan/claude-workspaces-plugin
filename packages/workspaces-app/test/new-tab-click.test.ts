import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { reviewItemHref } from '../src/board/board-queue-open.ts';
import type { ReviewItem, ReviewThreadItem } from '../src/board/board-review-model.ts';
import { boardPlaceHref } from '../src/board/board-url.ts';
import {
  installNewTabClicks,
  isPlainClick,
  newTabHrefOf,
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
  let opened: Array<{ href: string; newWindow: boolean }>;
  let rowClicks: number;
  let stop: () => void;

  beforeEach(() => {
    document.body.innerHTML =
      '<div class="row" data-href="/workspaces/w-1?task=t-1"><span class="words">Harborlight</span><button class="status">Todo</button></div>';
    opened = [];
    rowClicks = 0;
    document.querySelector('.row')?.addEventListener('click', () => {
      rowClicks += 1;
    });
    document.querySelector('.status')?.addEventListener('click', () => {
      rowClicks += 100;
    });
    stop = installNewTabClicks(document, (href, newWindow) => opened.push({ href, newWindow }));
  });
  afterEach(() => stop());

  const fire = (selector: string, type: 'click' | 'auxclick', init: MouseEventInit): MouseEvent => {
    const ev = new MouseEvent(type, { bubbles: true, cancelable: true, ...init });
    document.querySelector(selector)?.dispatchEvent(ev);
    return ev;
  };

  it('opens the row address in a new tab on Cmd/Ctrl-click, and the row handler never runs', () => {
    const ev = fire('.words', 'click', { button: 0, metaKey: true });
    fire('.words', 'click', { button: 0, ctrlKey: true });
    expect(opened).toEqual([
      { href: '/workspaces/w-1?task=t-1', newWindow: false },
      { href: '/workspaces/w-1?task=t-1', newWindow: false },
    ]);
    expect(ev.defaultPrevented).toBe(true);
    expect(rowClicks).toBe(0);
  });

  it('opens a window on Shift-click and a tab on a middle click', () => {
    fire('.words', 'click', { button: 0, shiftKey: true });
    fire('.words', 'auxclick', { button: 1 });
    expect(opened).toEqual([
      { href: '/workspaces/w-1?task=t-1', newWindow: true },
      { href: '/workspaces/w-1?task=t-1', newWindow: false },
    ]);
  });

  it('leaves a plain click to the row, and a modifier click on its control to the control', () => {
    fire('.words', 'click', { button: 0 });
    fire('.status', 'click', { button: 0, metaKey: true });
    expect(opened).toEqual([]);
    expect(rowClicks).toBe(1 + 101);
  });

  it('never answers a right-button auxclick', () => {
    fire('.words', 'auxclick', { button: 2 });
    expect(opened).toEqual([]);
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
