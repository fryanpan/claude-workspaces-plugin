import { COMMENTS_HELD_EVENT } from '@claude-workspaces/core';
import { authorFields, resolveIdentityId } from './actor-identity.ts';
/**
 * Whose comments are held until an editor releases them.
 *
 * A person whose level on a board is `comment` (or `view`, who cannot post at
 * all, but is held if anything lets them) has their comments on that board's
 * docs held (`@claude-workspaces/core` `held-threads.ts`): written where people
 * see them and agents do not. A doc on several boards holds the comment when
 * the author is below edit on ANY of them, because an agent leading any of
 * those boards would read it.
 *
 * Agents are never held: they act as an editor's delegate, capped at edit
 * (`AGENT_TOOL_NEED`). The owner, an editor, and a member who never had a
 * level (read as edit) are not held. Anything this cannot resolve — no
 * identity, no email, a doc on no board — is not held either, because those
 * authors are the trusted-local callers that have no membership to be
 * narrowed by.
 */
import type { AccessRole } from './share/board-access.ts';

export interface CommentHoldContext {
  /** The roster row an identity id names, or null. */
  identityOf: (id: string) => { id: string; kind: string; email?: string } | null;
  /** Every board a doc's discussion reaches (`board-membership.ts`). */
  boardsForDoc: (docId: string) => Set<string>;
  /** A person's level on a board, or null for no membership. */
  personAccessOn: (
    workspaceId: string,
    person: { id: string; email?: string },
  ) => AccessRole | null;
}

export type CommentHoldFor = (docId: string, author: unknown) => boolean;

export function createCommentHold(ctx: CommentHoldContext): CommentHoldFor {
  return (docId, author) => {
    const { id } = authorFields(author);
    if (!id) return false;
    const rec = ctx.identityOf(resolveIdentityId(id));
    if (!rec || rec.kind !== 'person' || !rec.email) return false;
    for (const board of ctx.boardsForDoc(docId)) {
      const level = ctx.personAccessOn(board, { id: rec.id, email: rec.email });
      if (level === 'comment' || level === 'view') return true;
    }
    return false;
  };
}

/**
 * Tell every board a doc's discussion reaches that it gained a held comment,
 * so an open Home re-reads its review rows and gains the doc's held row.
 *
 * For PAGES only: `send` must keep the frame off agent streams
 * (`skipAgentStreams`, exact on a board channel). An agent cannot read held
 * words and has nothing to act on, and each frame would cost it a turn. The
 * frame names the board and the doc and carries no words.
 */
export function createHeldAnnouncer(deps: {
  boardsForDoc: (docId: string) => Set<string>;
  send: (channel: string, frame: { event: string; workspaceId: string; docId: string }) => void;
}): (docId: string) => void {
  return (docId) => {
    for (const workspaceId of deps.boardsForDoc(docId)) {
      deps.send(`ws~${workspaceId}`, { event: COMMENTS_HELD_EVENT, workspaceId, docId });
    }
  };
}
