/**
 * Which of its two addresses a mock's frame is asked for.
 *
 * On the frame-only hostname a frame proves itself with a ticket in its
 * address, which that hostname trades for a cookie of its own and a redirect
 * (`server/src/frame-ticket.ts`). The cookie lasts twelve hours and opens
 * every mock of the board, so a reader who opened one this morning holds it
 * already, and the trade is a round trip for nothing. It costs more than
 * that: Safari asks for a redirected page afresh, so a mock opened twice came
 * down whole both times, and asked for by its plain address the second answer
 * is a 304.
 *
 * This page cannot see that cookie, so it notes here, per board, that a frame
 * opened with a ticket did start, and for which kind of ticket. The next
 * mock's frame is asked for without one. The note opens nothing: the plain
 * address says what this page's ticket would grant, and the frame hostname
 * answers it only to a cookie that grants exactly that (`frame-host.ts`). When
 * the cookie has gone or grants something else, the frame loads the refusal,
 * says no `frame-start`, and is asked for again with this page's ticket.
 *
 * The server writes the plain address (`data-plain-src`) and the ticket's kind
 * (`data-ticket-kind`) only for a mock on that hostname (`mockup-frame.ts`).
 * An app's frame always takes the ticket, because it goes on loading its own
 * files with the cookie for as long as it is open. Every ticket replaces the
 * board's one cookie, so the note goes each time one is used and comes back
 * only when a mock's frame has started with it.
 */

import { keepFrameOrigin } from '@claude-workspaces/core/mock-tap';

/** Half the cookie's own twelve hours, so a frame opened on it can still be
 *  reloaded in place for at least the other half. */
const HELD_MS = 6 * 60 * 60_000;
/** A ticket in an address lives two minutes, less a margin. */
const TICKET_MS = 100_000;
/** How long after the frame's load a word it said before may still be on its way:
 *  the two can come from different processes. */
export const WORD_MS = 200;

type Keep = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** Set on the frame while it is asked for without a ticket and has not
 *  started, so the load report knows a load may be the refusal. */
export const UNPROVEN = 'cwUnproven';

export function heldKey(workspaceId: string): string {
  return `cw-frame-held:${workspaceId}`;
}

function holds(keep: Keep | undefined, key: string, kind: string, now: number): boolean {
  try {
    const note = JSON.parse(keep?.getItem(key) ?? 'null') as { kind?: unknown; until?: unknown };
    return note?.kind === kind && typeof note.until === 'number' && note.until > now;
  } catch {
    return false;
  }
}

/** Point `frame` at the mock. `started` is for the frame's first word. */
export function openFrame(
  frame: HTMLIFrameElement,
  workspaceId: string,
  /** The fragment never reaches a server, so the page adds it. */
  hash: string,
  storage: () => Keep | undefined,
  now: () => number = Date.now,
): { started(): void } {
  const withTicket = `${frame.dataset.src ?? '?cw-frame=1'}${hash}`;
  const plain = frame.dataset.plainSrc;
  const kind = frame.dataset.ticketKind;
  const key = heldKey(workspaceId);
  const openedAt = now();
  let keep: Keep | undefined;
  try {
    keep = storage();
  } catch {}
  const note = (value: string | null): void => {
    try {
      if (value === null) keep?.removeItem(key);
      else keep?.setItem(key, value);
    } catch {}
  };

  // For the next page with a link to a mock (`mock-ahead.ts` in the app).
  try {
    if (keep) keepFrameOrigin(keep, withTicket);
  } catch {}

  let start = false;
  if (plain && kind && holds(keep, key, kind, openedAt)) {
    frame.dataset[UNPROVEN] = '';
    frame.addEventListener(
      'load',
      () =>
        setTimeout(() => {
          if (start) return;
          note(null);
          if (now() - openedAt < TICKET_MS) {
            delete frame.dataset[UNPROVEN];
            // In place, so Back does not stop at the refusal.
            frame.contentWindow?.location.replace(withTicket);
            return;
          }
          // Its own ticket is spent, and a new page has a new one.
          frame.ownerDocument.defaultView?.location.reload();
        }, WORD_MS),
      { once: true },
    );
    frame.src = `${plain}${hash}`;
  } else {
    note(null);
    frame.src = withTicket;
  }
  return {
    started() {
      if (start) return;
      start = true;
      if (frame.dataset[UNPROVEN] !== undefined) delete frame.dataset[UNPROVEN];
      else if (kind) note(JSON.stringify({ kind, until: openedAt + HELD_MS }));
    },
  };
}
