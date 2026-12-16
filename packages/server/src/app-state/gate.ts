/**
 * Who may change an attached app's shared state, decided twice. Pure, so each
 * case is tested on its own.
 *
 * - **When the frame is served** (`appStateViewerRole`), every reader gets a
 *   token: the owner and an editor with `edit`, everyone else with `view`.
 *   A share visitor, a commenter and a read-only member see every change and
 *   can follow anyone, but write nothing (the design's decision 2). A
 *   commenter writes nothing here because a commenter's words reach no agent
 *   until an editor releases them, and app state is read by agents.
 * - **At the upgrade** (`refuseAppState`), the token is the credential: an
 *   opaque frame's socket carries no cookie of its own. `Origin` only refuses
 *   a page on another site that was handed a token. Whether the open socket
 *   may write is the token's role AND the reader's membership as it is now
 *   (`upgrade-stream.ts`), so a member demoted after the frame was served
 *   only reads.
 *
 * On the frame hostname the frame's document request carries the frame
 * cookie, not the board's session, so it proves nobody. The host page, which
 * did prove its reader, writes who they are into the frame ticket when they
 * may edit (`frame-ticket.ts`, the `a` field), and that is `frameGrant` here.
 */
import type { AppViewer } from '@claude-workspaces/core/app-state';
import { type AccessRole, type RolesMode, mayEditDocs } from '../share/board-access.ts';
import type { AppStateRole, AppStateTokenCheck } from './token.ts';

export interface AppStateReader {
  /** Admitted as a share or collaboration visitor, member or not. */
  visitor: boolean;
  /** A visitor admitted by a membership of this board. */
  member: boolean;
  /** A member below edit on a board that enforces roles. */
  belowEdit: boolean;
  /** This deployment asks a browser that proved nobody to sign in, and this
   *  one has not. */
  mustSignIn: boolean;
  /** The person this request proved, or null. */
  person: { id: string; name: string } | null;
  /** On the frame hostname, the editing reader the host page wrote into the
   *  frame ticket; null everywhere else. */
  frameGrant: { id: string; name: string } | null;
}

/** Whether a visitor's role keeps them from writing app state: below edit, on
 *  a board that enforces roles. The serve's `refuseBelow` (request-admission)
 *  is this same rule; on a report-only board a commenter edits doc text, and
 *  app state with it. */
export function appStateBelowEdit(role: AccessRole, mode: RolesMode): boolean {
  return !mayEditDocs(role) && mode === 'enforce';
}

/** The role written into the frame's token for this reader, and the one an
 *  open socket is held to at its upgrade. */
export function appStateViewerRole(r: Omit<AppStateReader, 'person'>): AppStateRole {
  if (!r.visitor) return r.mustSignIn && !r.frameGrant ? 'view' : 'edit';
  return r.member && !r.belowEdit ? 'edit' : 'view';
}

/**
 * Who the frame's viewer is: the proven person; the editor a frame ticket
 * names; the owner on this machine for a page that proved nobody where
 * nobody has to sign in; else a guest, read-only, with an id of its own.
 */
export function appStateViewer(
  r: AppStateReader,
  owner: () => { id: string; name: string },
  guestId: () => string,
): AppViewer {
  const role = appStateViewerRole(r);
  const who =
    r.person ??
    (r.visitor || (r.mustSignIn && !r.frameGrant)
      ? { id: guestId(), name: 'Guest' }
      : (r.frameGrant ?? owner()));
  return { id: who.id, name: who.name, role, canWrite: role === 'edit' };
}

/** What a host page writes into its frame ticket for this reader: who they
 *  are, when they may edit and are not a visitor (a member's frame is judged
 *  by the membership instead), else nothing. */
export function appStateFrameGrant(
  r: AppStateReader,
  owner: () => { id: string; name: string },
): { id: string; name: string } | undefined {
  if (r.visitor) return undefined;
  const v = appStateViewer(r, owner, () => '');
  return v.role === 'edit' ? { id: v.id, name: v.name } : undefined;
}

export interface AppStateUpgrade {
  /** The request's `Origin` header, or null when it has none. */
  origin: string | null;
  /** Whether the origin is one this server lets a browser write from. */
  originAllowed: boolean;
  /** The frame-only hostname's origin, when configured. */
  frameOrigin: string | null;
  token: AppStateTokenCheck;
}

/** Null when the socket may open, else why not. */
export function refuseAppState(u: AppStateUpgrade): { status: number; error: string } | null {
  const fromPage =
    u.origin === null ||
    u.origin === 'null' ||
    u.originAllowed ||
    (u.frameOrigin !== null && u.origin === u.frameOrigin);
  if (!fromPage) return { status: 403, error: 'origin_not_allowed' };
  if (!u.token.ok) return { status: 401, error: 'app_state_token_required' };
  return null;
}
