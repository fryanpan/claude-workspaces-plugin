/**
 * A commenter's held comments on a doc page: the plain label each one wears,
 * and the one control an editor releases them to agents with.
 *
 * A board member whose level is `comment` has their comments held
 * (`@claude-workspaces/core` `held-threads.ts`): every person's page draws
 * them, no agent reads them, until a person who may edit releases them
 * (`POST …/held/release`, `server/src/routes/doc-held-routes.ts`). This module
 * is the page's half of that: what a held comment says about itself, and the
 * button that ends the wait.
 *
 * Calm by default: the label is one steady line of plain text, no badge and
 * nothing that moves. The button is sized for its widest count, so it keeps
 * its size and place as comments arrive and leave.
 *
 * Who sees the button: a reader whose doc socket said `owner` or `edit`
 * (`doc-access.ts`), or whose socket has not said yet — the route is the
 * judge, and a refusal toasts rather than pretending. A reader who cannot
 * write (`canWrite` false) never sees it.
 */
import { HELD_LABEL, type User, heldCommentCount } from '@claude-workspaces/core';
import type * as Y from 'yjs';
import type { DocAccessTracker } from '../doc-access.ts';
import { api } from '../doc-path.ts';
import { showToast } from './chrome-dom.ts';

export interface HeldRelease {
  /** How many comments on this doc wait for an editor. */
  count(): number;
  /** Whether this reader is offered the release. */
  canRelease(): boolean;
  /** Release every held comment on the doc. Resolves whether it landed. */
  release(): Promise<boolean>;
}

export function createHeldRelease(deps: {
  docId: string;
  ydoc: Y.Doc;
  user: User;
  canWrite: boolean;
  access: () => DocAccessTracker | undefined;
}): HeldRelease {
  return {
    count: () => heldCommentCount(deps.ydoc),
    canRelease() {
      if (!deps.canWrite) return false;
      const role = deps.access()?.current()?.role;
      return role === undefined || role === 'owner' || role === 'edit';
    },
    async release() {
      try {
        const res = await fetch(api(`docs/${encodeURIComponent(deps.docId)}/held/release`), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ author: deps.user }),
        });
        if (res.ok) return true;
        showToast(
          res.status === 403
            ? 'Only an editor, from their own signed-in page, can release these.'
            : 'Releasing failed — try again',
        );
      } catch {
        showToast('Releasing failed — try again');
      }
      return false;
    },
  };
}

/** The label a held comment wears. */
export function heldLabel(): HTMLElement {
  const el = document.createElement('div');
  el.className = 'comment-held';
  el.textContent = HELD_LABEL;
  return el;
}

/** The button's words for `n` held comments. */
export function releaseText(n: number): string {
  return `Release ${n} ${n === 1 ? 'comment' : 'comments'} to agents`;
}

/**
 * The row under a card that holds a held comment: the release button, for a
 * reader who may release. Null for anyone else — the label on the comment
 * already says what is happening.
 */
export function heldReleaseRow(held: HeldRelease | undefined): HTMLElement | null {
  if (!held?.canRelease()) return null;
  const n = held.count();
  if (n === 0) return null;
  const row = document.createElement('div');
  row.className = 'thread-held-release';
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'held-release';
  b.textContent = releaseText(n);
  b.addEventListener('click', () => {
    b.disabled = true;
    // The repaint comes from the socket: the released comments move into the
    // doc's threads and this row goes with the label. Only a refusal needs
    // the button back.
    void held.release().then((ok) => {
      if (!ok) b.disabled = false;
    });
  });
  row.append(b);
  return row;
}
