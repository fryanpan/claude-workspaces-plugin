/**
 * Who a request's people are, as presence and comment addressing read them:
 * the presence roster, the addressee roster, and the three resolvers a
 * comment's `to`, `mentions` and assignee go through. Also the warning a task
 * hand-over answers with, which reads the same roster.
 *
 * Lifted verbatim out of `createServer`, which composes it.
 */
import type { User } from '@claude-workspaces/core';
import { ownerDisplayNames, ownerIdentityIds } from './actor-identity.ts';
import {
  type AddresseeRoster,
  isPersonOnBoard,
  mergeAddressees,
  resolveAddressees,
  resolveAssignee,
  resolveMentions,
} from './addressees.ts';
import type { createBoardMembership } from './board-membership.ts';
import type { Identities } from './identities.ts';
import { isLoopbackAddress } from './middleware/host-guard.ts';
import { type PresenceRoster, presenceUserFor, resolveStamp } from './presence-identity.ts';
import { LEAD_SEAT_STALE_MS } from './task-agents.ts';
import { type AssigneeWarningFor, assigneeWarning } from './task-assignee-reach.ts';
import { taskIdOfBodyDoc } from './task-row.ts';
import type { TaskStore } from './tasks.ts';

type Membership = ReturnType<typeof createBoardMembership>;

export interface RosterWiringContext {
  identities: Identities;
  taskStore: TaskStore;
  personAccessOn: Membership['personAccessOn'];
  boardsForDoc: Membership['boardsForDoc'];
  /** The request's peer address; read only during a request. */
  requestAddress: (req: Request) => string | undefined;
}

export function wireRosters(ctx: RosterWiringContext) {
  const { identities, taskStore, personAccessOn, boardsForDoc, requestAddress } = ctx;
  // Every name a roster row or the owner goes by, lowercased: a guest may not
  // show one in presence. Rebuilt only when a row changes.
  let memberNameCache: { rev: number; names: Set<string> } | null = null;
  const memberNames = (): Set<string> => {
    const rev = identities.revision();
    if (memberNameCache?.rev !== rev) {
      const names = new Set(ownerDisplayNames().map((n) => n.trim().toLowerCase()));
      for (const r of identities.list()) names.add(r.displayName.trim().toLowerCase());
      memberNameCache = { rev, names };
    }
    return memberNameCache.names;
  };
  // Who an unproven writable loopback socket is (the owner), which proven ids
  // are agents, and which names a guest may not show (presence-identity.ts).
  // Presence and the unproven-browser rung of attribution read the same one.
  const presenceRoster: PresenceRoster = {
    owner: () => {
      const id = ownerIdentityIds().at(-1) ?? 'owner';
      return { id, name: identities.displayNameFor(id) ?? ownerDisplayNames()[0] ?? 'Owner' };
    },
    isAgent: (id) => identities.get(id)?.kind === 'agent',
    reservedName: (name) => memberNames().has(name.trim().toLowerCase()),
  };
  // Who a comment's `to` may name (`addressees.ts`): the owner, a member of a
  // board the doc is on, or an agent attached to one.
  const addresseeRoster: AddresseeRoster = {
    identities,
    owner: presenceRoster.owner,
    isMember: (board, person) => personAccessOn(board, person) !== null,
    attachedAgents: (board) => taskStore.listAttachments(board).map((a) => a.agentId),
  };
  const boardsOfDoc = (docId: string): string[] => {
    const row = taskIdOfBodyDoc(docId);
    const rowBoard = row
      ? (taskStore.getTask(row)?.workspaceId ?? taskStore.getGoalRow(row)?.workspaceId)
      : undefined;
    return row ? (rowBoard ? [rowBoard] : []) : [...boardsForDoc(docId)];
  };
  // `to` refuses an entry that is nobody here; `mentions` (a composer's @
  // picks) drops one. Both land in the comment's one `addressedTo`.
  const addresseesFor = (docId: string, to: unknown, mentions?: unknown) => {
    const boards = boardsOfDoc(docId);
    const named = resolveAddressees(to, boards, addresseeRoster);
    if (!named.ok) return named;
    const picked = resolveMentions(mentions, boards, addresseeRoster);
    const addressedTo = mergeAddressees(named.addressedTo, picked);
    return addressedTo ? { ok: true as const, addressedTo } : { ok: true as const };
  };
  const assigneeFor = (docId: string, raw: unknown) =>
    resolveAssignee(raw, boardsOfDoc(docId), addresseeRoster);
  // What a task hand-over or create answers when its new owner will not hear
  // of it (`task-assignee-reach.ts`).
  const assigneeWarningFor: AssigneeWarningFor = (task, author) => {
    const { workspaceId, assignee, assigneeKind, needs } = task;
    return assigneeWarning(
      { workspaceId, assignee, assigneeKind, needs, author },
      {
        attachments: (board) => taskStore.listAttachments(board),
        listening: (board, agentId) => taskStore.agentStreamProbe?.(board, agentId) ?? false,
        resolveAgentId: (idOrName) => taskStore.resolveAgentId(idOrName),
        isPerson: (board, name) =>
          ownerDisplayNames().some((n) => n.toLowerCase() === name.toLowerCase()) ||
          isPersonOnBoard(board, name, addresseeRoster),
        leadAgentId: (board) => taskStore.getWorkspace(board)?.leadAgentId,
        staleAfterMs: () => taskStore.attachmentThresholds.leadSeatStaleMs ?? LEAD_SEAT_STALE_MS,
        now: () => taskStore.now(),
      },
    );
  };
  const unprovenBrowserAuthor = (req: Request, claimed: unknown): User => {
    const u = resolveStamp(
      presenceUserFor({
        proven: null,
        isAgent: presenceRoster.isAgent,
        shareKey: null,
        readOnly: false,
        offBox: req.headers.has('cf-ray') || !isLoopbackAddress(requestAddress(req)),
        owner: presenceRoster.owner,
        ...(presenceRoster.reservedName ? { reservedName: presenceRoster.reservedName } : {}),
      }),
      claimed,
    );
    return { id: u.id, name: u.name, color: u.color, kind: u.kind === 'guest' ? 'anon' : 'known' };
  };

  return {
    presenceRoster,
    addresseeRoster,
    addresseesFor,
    assigneeFor,
    assigneeWarningFor,
    unprovenBrowserAuthor,
  };
}
