/**
 * The words "Who has access" says, and what a write's reply means to the Add
 * form: pure functions of their inputs, out of `board-members.ts` so the list
 * that draws them stays under the file-size bar. That module re-exports each.
 */
import type { BoardRole } from './board-access-rows.ts';

/** What a write came back with. `message` is the server's, when it said one. */
export interface AccessWriteResult {
  ok: boolean;
  /** 202: filed for the owner's approval rather than applied. */
  proposed?: boolean;
  message?: string;
}

/**
 * What an applied add still needs. The board admits the person from their
 * next request, but a server behind Cloudflare Access lets nobody reach it
 * whom the Access policy does not name, and that policy is Terraform's.
 */
export function cloudflareStep(match: string): string {
  return `One more step if this board is behind Cloudflare Access: add ${match} to its Access policy, or they are stopped at sign-in.`;
}

/** Bryan's words for the two levels, and the only place they are spelled. */
export function roleLabel(role: BoardRole): string {
  return role === 'owner' ? 'Owner' : 'Regular User';
}

/** What a write's reply means for the Add form. */
export function accessWriteOf(res: {
  ok: boolean;
  status?: number;
  data?: Record<string, unknown> | null;
}): AccessWriteResult {
  if (res.ok) return res.status === 202 ? { ok: true, proposed: true } : { ok: true };
  // An add from a browser that proved nobody is refused as if it were an
  // agent's call, and that reply is written for an agent.
  if (res.data?.error === 'task-required') {
    return { ok: false, message: 'Only the board’s owner, signed in, can let someone new in.' };
  }
  const message = res.data?.message ?? res.data?.error;
  return typeof message === 'string' ? { ok: false, message } : { ok: false };
}

/** The link's words: the board's waiting changes, or the page itself. */
export function accessLinkLabel(openProposals: number): string {
  if (openProposals <= 0) return 'Everyone with access, on every board';
  return openProposals === 1
    ? '1 change an agent proposed for this board'
    : `${openProposals} changes an agent proposed for this board`;
}
