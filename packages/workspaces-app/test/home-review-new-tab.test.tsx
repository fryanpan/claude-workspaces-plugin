/**
 * Home's rows carry the address a Cmd/Ctrl, Shift or middle click opens in
 * another tab (`new-tab-click.ts`), and it must be where the row's plain
 * click goes: a held row opens its doc, every other ask opens in the queue,
 * and a For-you row opens its thread. A For-you row opened in another tab
 * was opened all the same, so it says which row it was.
 */
import { HELD_ROW_THREAD } from '@claude-workspaces/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReviewItem } from '../src/board/board-review-model.ts';
import { type ForYouRow, forYouRowKey } from '../src/board/for-you-rows.ts';
import {
  type ReviewStripHandlers,
  homeReviewData,
  mountHomeReviewIsland,
} from '../src/board/home-review-island.tsx';
import { OPENED_ELSEWHERE, installNewTabClicks } from '../src/new-tab-click.ts';

const NOW = 1_700_000_000_000;

function item(key: string, threadId: string): ReviewItem {
  return {
    key,
    kind: 'task-thread',
    title: `Chart the Riverbend channel ${key}`,
    ask: 'Which survey?',
    why: 'Harborlight asked you 2m ago',
    since: NOW - 60_000,
    thread: {
      kind: 'task-thread',
      band: 'declared',
      docId: 'task:t-x',
      threadId,
      taskId: 't-x',
      title: 'Chart the Riverbend channel',
      ask: 'Which survey?',
      askedBy: 'Harborlight',
      since: NOW - 60_000,
      direct: true,
    },
    review: { shape: 'review', headline: 'Which survey?' },
  };
}

const forYou: ForYouRow = {
  kind: 'tag',
  docId: 'task:t-x',
  threadId: 'th-tag',
  commentId: 'c-1',
  where: 'Chart the Riverbend channel',
  taskId: 't-x',
  by: 'Harborlight',
  at: NOW - 5 * 60_000,
  text: 'Can you confirm the buoy positions?',
};

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const f of cleanup.splice(0)) f();
  document.body.innerHTML = '';
});

function mount(): { host: HTMLElement; h: ReviewStripHandlers } {
  const h: ReviewStripHandlers = {
    onReview: vi.fn(),
    onOpen: vi.fn(),
    onOpenThread: vi.fn(),
    onWalkthrough: vi.fn(),
    onOpenForYou: vi.fn(),
    reviewHref: (it) => `/review/${it.key}`,
    openHref: (it) => `/open/${it.key}`,
    forYouHref: (row) => `/thread/${row.threadId}`,
  };
  const host = document.createElement('div');
  document.body.appendChild(host);
  homeReviewData.value = {
    queue: { items: [item('ask', 'th-ask'), item('held', HELD_ROW_THREAD)], total: 2, blocking: 0 },
    settled: [],
    forYou: [forYou],
    now: NOW,
  };
  cleanup.push(mountHomeReviewIsland(host, h));
  return { host, h };
}

describe('Home rows open elsewhere where their plain click goes', () => {
  it('a held row names its doc, every other ask its place in the queue, a tag its thread', () => {
    const { host } = mount();
    const rows = [...host.querySelectorAll<HTMLElement>('.board-review-row')];
    expect(rows.map((r) => r.dataset.href)).toEqual([
      '/review/ask',
      '/open/held',
      '/thread/th-tag',
    ]);
    expect(rows[2]?.dataset.forYouKey).toBe(forYouRowKey(forYou));
  });

  it('a Cmd-click on a For-you row opens its thread elsewhere and says which row it was', () => {
    const { host, h } = mount();
    const opened: string[] = [];
    cleanup.push(installNewTabClicks(document, (href) => opened.push(href)));
    const seen: Array<string | undefined> = [];
    host.addEventListener(OPENED_ELSEWHERE, (ev) =>
      seen.push((ev.target as HTMLElement).dataset.forYouKey),
    );
    const row = host.querySelector<HTMLElement>('[data-for-you]');
    row?.dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, metaKey: true }),
    );
    expect(opened).toEqual(['/thread/th-tag']);
    expect(seen).toEqual([forYouRowKey(forYou)]);
    // The page stays where it is: the row's own open never ran.
    expect(h.onOpenForYou).not.toHaveBeenCalled();
  });
});
