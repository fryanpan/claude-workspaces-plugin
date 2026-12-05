import type { Comment } from '@claude-workspaces/core';
import { announceCardGrew } from '../thread-morph.ts';

/**
 * A long thread shows its newest replies and folds the rest behind one
 * control, "N earlier replies", that opens them in place.
 *
 * Every card is drawn up to three times on the doc page (the drawer, the
 * margin and the inline card), with both faces built, folded or not. With
 * agents replying, a 40-thread doc reached 25 replies a thread: some 8,000
 * nodes per surface, and every agent edit laid all of them out again while
 * the reader typed. The rows nobody has asked to read are not built.
 */

/** How many of the newest replies a folded thread still shows. */
export const SHOWN_REPLIES = 2;

/** Threads whose earlier replies the reader opened. Held for the page's
 *  life, so a card rebuilt for a new reply does not fold them away again,
 *  and shared by every surface, because it is one thread. */
const opened = new Set<string>();

/** For tests: forget every thread opened so far. */
export function _resetEarlierRepliesForTest(): void {
  opened.clear();
}

/**
 * Append a thread's replies to `list`: all of them, or the newest
 * `SHOWN_REPLIES` under a control that builds the rest where it stood.
 *
 * Folding one or two rows would cost a row for the control and save little,
 * so a thread folds only when at least two replies would go behind it.
 */
export function appendReplies(
  list: HTMLElement,
  threadId: string,
  replies: ReadonlyArray<Comment>,
  row: (c: Comment) => HTMLElement,
): void {
  const hidden = opened.has(threadId) ? 0 : replies.length - SHOWN_REPLIES;
  if (hidden < 2) {
    for (const c of replies) list.appendChild(row(c));
    return;
  }
  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'thread-earlier-replies';
  more.textContent = `${hidden} earlier replies`;
  more.addEventListener('click', () => {
    opened.add(threadId);
    const rows = replies.slice(0, hidden).map(row);
    const hadFocus = document.activeElement === more;
    more.replaceWith(...rows);
    // The button is gone, so focus goes to the first row it opened rather
    // than falling to the page.
    const first = rows[0];
    if (hadFocus && first) {
      first.tabIndex = -1;
      first.focus({ preventScroll: true });
    }
    // The card's slots hold a height measured without these rows.
    announceCardGrew(list);
  });
  list.appendChild(more);
  for (const c of replies.slice(hidden)) list.appendChild(row(c));
}
