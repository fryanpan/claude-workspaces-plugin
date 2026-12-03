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
 * its size and place as comments arrive and leave. It is on ONE card — the
 * one `withHeld` names (`Thread.heldRelease`) — not repeated down the column.
 *
 * Who sees the button: a reader whose doc socket said `owner` or `edit`
 * (`doc-access.ts`). Until the socket says, nobody: the level arrives a beat
 * after the page, and `syncHeldRelease` shows the button then. A reader who
 * cannot write (`canWrite` false) never gets it.
 */
import { HELD_LABEL, type User } from '@claude-workspaces/core';
import type { DocAccessTracker } from '../doc-access.ts';
import { api } from '../doc-path.ts';
import { showToast } from './chrome-dom.ts';

export interface HeldRelease {
  /** Whether this reader is offered the release. */
  canRelease(): boolean;
  /** Release every held comment on the doc. Resolves whether it landed. */
  release(): Promise<boolean>;
}

export function createHeldRelease(deps: {
  docId: string;
  user: User;
  canWrite: boolean;
  access: () => DocAccessTracker | undefined;
}): HeldRelease {
  return {
    canRelease() {
      if (!deps.canWrite) return false;
      const role = deps.access()?.current()?.role;
      return role === 'owner' || role === 'edit';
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
 * The doc's release control, for the card that carries it: `n` is the
 * doc-wide count. Null for a reader who cannot write. Drawn hidden until this
 * reader's level says they may release — `syncHeldRelease` shows it then.
 */
export function heldReleaseRow(held: HeldRelease | undefined, n: number): HTMLElement | null {
  if (!held || n === 0) return null;
  const row = document.createElement('div');
  row.className = 'thread-held-release';
  row.hidden = !held.canRelease();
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

/** Show or hide every drawn release control for this reader's level, in
 *  place: the cards are memoized on what they display, and a level arriving
 *  changes none of that. */
export function syncHeldRelease(root: ParentNode, held: HeldRelease): void {
  const show = held.canRelease();
  for (const row of root.querySelectorAll<HTMLElement>('.thread-held-release')) row.hidden = !show;
}
