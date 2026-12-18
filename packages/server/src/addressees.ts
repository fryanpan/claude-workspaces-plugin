/**
 * Who a comment's `to` may name, resolved against the roster.
 *
 * A comment's addressees decide who is notified and who must answer, so the
 * server writes them, never the body. Each entry is an id, an email, or a
 * name, and it resolves only to somebody on the doc's board: the owner, a
 * person who is a member of a board the doc is on, or an agent attached to
 * one. The name written is the roster's. Anything else, including an archived
 * row, refuses the whole request (`bad_addressee`) rather than dropping the
 * entry, because a comment silently missing one of its addressees reads as
 * delivered to somebody who never hears it.
 *
 * `mentions` is the other door: the ids a person picked from a composer's @
 * list. Those were offered from the roster a moment ago, so one that no
 * longer resolves (a member removed while the composer was open) is DROPPED
 * and the comment still posts, rather than losing what they typed. `all`
 * names the whole team in both doors (`TEAM_ADDRESSEE`).
 */
import { type Addressee, TEAM_ADDRESSEE, TEAM_ID } from '@claude-workspaces/core';
import type { Identities, IdentityRecord } from './identities.ts';

/** The most addressees one comment may name. */
export const MAX_ADDRESSEES = 10;

export interface AddresseeRoster {
  identities: Pick<Identities, 'get' | 'byEmail' | 'list' | 'resolveAgentId'>;
  /** The owner's identity id and the name they go by. */
  owner: () => { id: string; name: string };
  /** Whether this person may open this board (owner role or member). */
  isMember: (boardId: string, person: IdentityRecord) => boolean;
  /** The agent ids attached to this board, as the attachments spell them. */
  attachedAgents: (boardId: string) => string[];
}

export type AddresseeResult =
  | { ok: true; addressedTo?: Addressee[] }
  | { ok: false; error: 'bad_addressee'; message: string };

/** Merge two resolved lists, first occurrence wins, capped. */
export function mergeAddressees(a: Addressee[] = [], b: Addressee[] = []): Addressee[] | undefined {
  const out: Addressee[] = [];
  const seen = new Set<string>();
  for (const x of [...a, ...b]) {
    if (seen.has(x.id) || out.length >= MAX_ADDRESSEES) continue;
    seen.add(x.id);
    out.push(x);
  }
  return out.length > 0 ? out : undefined;
}

/**
 * The ids a composer's @ list sent, each kept only when it is somebody on
 * this board now: a non-member, an archived row, a junk value is dropped.
 * Never refuses — see the note at the top of this file.
 */
export function resolveMentions(
  raw: unknown,
  boards: readonly string[],
  roster: AddresseeRoster,
): Addressee[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const kept: Addressee[] = [];
  for (const entry of raw.slice(0, MAX_ADDRESSEES * 2)) {
    if (typeof entry !== 'string' || entry.trim() === '') continue;
    // An email or a bare display name is the `to` door's; a picked tag is an id.
    if (entry.includes('@')) continue;
    const one = resolveAddressees([entry], boards, roster);
    if (one.ok && one.addressedTo?.[0]) kept.push(one.addressedTo[0]);
  }
  return mergeAddressees(kept);
}

export type AssigneeResult =
  | { ok: true; assignee?: Addressee }
  | { ok: false; error: 'bad_assignee'; message: string };

/**
 * A review item's one assignee, from the id, email or name its filer sent:
 * a person on the board, or `all` for the whole team. An agent is not an
 * assignee — a review item is an ask of a human. Absent answers nothing, and
 * the item reads as the team's (`reviewAssignee` in core).
 */
export function resolveAssignee(
  raw: unknown,
  boards: readonly string[],
  roster: AddresseeRoster,
): AssigneeResult {
  if (raw === undefined || raw === null) return { ok: true };
  const bad = (message: string): AssigneeResult => ({ ok: false, error: 'bad_assignee', message });
  // A peer echoing a stored assignee sends the whole `{ id, kind, name }`.
  if (typeof raw === 'object' && typeof (raw as { id?: unknown }).id === 'string') {
    return resolveAssignee((raw as { id: string }).id, boards, roster);
  }
  if (typeof raw !== 'string' || raw.trim() === '') {
    return bad('review.assignee is a person id, email or name on this board, or "all"');
  }
  const got = resolveAddressees([raw], boards, roster);
  const who = got.ok ? got.addressedTo?.[0] : undefined;
  if (!who || who.kind === 'agent') {
    return bad(`${JSON.stringify(raw)} is not a person on this board; use "all" for the team`);
  }
  return { ok: true, assignee: who };
}

const refuse = (message: string): AddresseeResult => ({
  ok: false,
  error: 'bad_addressee',
  message,
});

export function resolveAddressees(
  raw: unknown,
  boards: readonly string[],
  roster: AddresseeRoster,
): AddresseeResult {
  if (raw === undefined || raw === null) return { ok: true };
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_ADDRESSEES) {
    return refuse(`to must be a list of 1-${MAX_ADDRESSEES} ids or names`);
  }
  const owner = roster.owner();
  const memberHere = (rec: IdentityRecord) => boards.some((b) => roster.isMember(b, rec));
  const attached = new Set<string>();
  for (const b of boards) {
    for (const a of roster.attachedAgents(b))
      attached.add(roster.identities.resolveAgentId(a) ?? a);
  }
  const out: Addressee[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      return refuse('each entry in to is an id, an email or a name');
    }
    const found = resolveOne(entry.trim(), owner, memberHere, attached, roster.identities);
    if (!found) return refuse(`${JSON.stringify(entry)} is nobody on this board`);
    if (seen.has(found.id)) continue;
    seen.add(found.id);
    out.push(found);
  }
  return { ok: true, addressedTo: out };
}

function resolveOne(
  entry: string,
  owner: { id: string; name: string },
  memberHere: (rec: IdentityRecord) => boolean,
  attached: ReadonlySet<string>,
  identities: AddresseeRoster['identities'],
): Addressee | null {
  const lower = entry.toLowerCase();
  if (lower === TEAM_ID) return TEAM_ADDRESSEE;
  if (entry === owner.id || lower === owner.name.trim().toLowerCase()) {
    return { id: owner.id, kind: 'person', name: owner.name };
  }
  const person = (rec: IdentityRecord | null): Addressee | null =>
    rec && rec.kind === 'person' && rec.status === 'active' && memberHere(rec)
      ? { id: rec.id, kind: 'person', name: rec.displayName }
      : null;
  const direct = identities.get(entry);
  if (direct?.kind === 'person') return person(direct);
  if (entry.includes('@')) return person(identities.byEmail(entry));
  const agentId = identities.resolveAgentId(entry);
  if (agentId !== null) {
    const rec = identities.get(agentId);
    return rec && rec.status === 'active' && attached.has(agentId)
      ? { id: agentId, kind: 'agent', name: rec.displayName }
      : null;
  }
  // A display name: only a person on this board, and only when exactly one
  // goes by it, so a name two members share cannot pick one of them.
  const named = identities
    .list()
    .filter((r) => r.kind === 'person' && r.displayName.trim().toLowerCase() === lower);
  const here = named.map(person).filter((a): a is Addressee => a !== null);
  return here.length === 1 ? (here[0] ?? null) : null;
}

/** Whether a person on this board (the owner or an active member) goes by
 *  this id, email or display name. Two members sharing a name still count. */
export function isPersonOnBoard(board: string, who: string, roster: AddresseeRoster): boolean {
  const key = who.trim().toLowerCase();
  const rec = roster.identities.byEmail(who.trim());
  if (rec?.kind === 'person' && rec.status === 'active' && roster.isMember(board, rec)) return true;
  return mentionTargets(board, roster).some(
    (t) =>
      t.kind === 'person' && (t.id.toLowerCase() === key || t.name.trim().toLowerCase() === key),
  );
}

/** One row of a composer's @ list. */
export interface MentionTarget extends Addressee {
  /** The board's lead agent: the list offers it first among the agents. */
  lead?: true;
}

/**
 * Everybody a composer on this board may tag: the owner, every active member,
 * every agent attached here, and the team. The same people `resolveMentions`
 * keeps, so a pick from this list is never dropped on send.
 */
export function mentionTargets(
  board: string,
  roster: AddresseeRoster,
  leadAgentId?: string | null,
): MentionTarget[] {
  const owner = roster.owner();
  const out: MentionTarget[] = [{ id: owner.id, kind: 'person', name: owner.name }];
  const seen = new Set([owner.id]);
  for (const rec of roster.identities.list()) {
    if (rec.kind !== 'person' || rec.status !== 'active' || seen.has(rec.id)) continue;
    if (rec.mergedInto || !roster.isMember(board, rec)) continue;
    seen.add(rec.id);
    out.push({ id: rec.id, kind: 'person', name: rec.displayName });
  }
  const lead = leadAgentId ? (roster.identities.resolveAgentId(leadAgentId) ?? leadAgentId) : null;
  for (const a of roster.attachedAgents(board)) {
    const id = roster.identities.resolveAgentId(a) ?? a;
    const rec = roster.identities.get(id);
    if (!rec || rec.status !== 'active' || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, kind: 'agent', name: rec.displayName, ...(id === lead ? { lead: true } : {}) });
  }
  out.push({ ...TEAM_ADDRESSEE });
  return out;
}
