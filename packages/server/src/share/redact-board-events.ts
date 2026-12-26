/**
 * Visitor redaction for board events riding the workspace SSE feed.
 *
 * The ws:<id> board doc enforces the §3.3 visitor contract via projectTask
 * (transition actors as display names only). The SSE feed
 * broadcasts the RAW store events — full Task objects and TaskActor records
 * with ids — so without this, granting a visitor the feed (§3.12 commit 8)
 * would leak through the second door exactly the way DocMeta once did
 * (redact the REST payload, forget the long-lived transport; see
 * docs/process/learnings.md, "Anything in the Yjs doc is readable...").
 *
 * Pure and total: unknown events pass through untouched, so this can sit in
 * every visitor stream's write path without a maintained event list. Only
 * board-shaped events (task.* / decision.* / review_item.* / workspace.* /
 * agent.* / triage.* / voice.* / dispatch.*) are rewritten. Two fields carry ids — `actor`
 * (TaskActor) and `task` (a full Task) — and `voice.request` carries the
 * one field the §3.3 enumeration never granted: the utterance itself.
 */
import type { DocMeta } from '@claude-workspaces/core';
import { isReviewItemMeasurementEvent } from '../review-items/analytics.ts';
import { projectTask } from '../task-projection.ts';
import type { Task } from '../tasks.ts';
import { visitorDocView } from './redact-meta.ts';

/**
 * The prefixes this rewrites. It is the whole of what `events.jsonl` holds —
 * `TaskEventBus.appendAudit` writes every `TaskStoreEvent` and nothing else —
 * so a prefix missing here is a row the Activity tab (`GET …/events`) and the
 * board's SSE feed both hand a visitor unredacted.
 *
 * `review_item` was the one that was missing. Its three events carry the
 * asker as a full `TaskActor`, whose `id` is derived from an email, and they
 * were passing through untouched while `decision.*` beside them — the answer
 * to the very same ask — was reduced to name and kind.
 */
const BOARD_EVENT = /^(task|decision|review_item|workspace|agent|triage|voice|dispatch)\./;

/**
 * Fields dropped outright from a visitor's copy of a `voice.*` event.
 *
 * §3.3's visitor enumeration is exhaustive by construction — task
 * titles/status/order, transitions with display names,
 * token usage, goal text, verbatim quote/answer fields — and voice arrived
 * after it. A transcript is unbounded free speech about whatever the
 * speaker is thinking ("hold the release until legal clears the
 * acquisition question"), which makes it the highest-variance field on the
 * feed and the last one to grant by default. What survives is enough for a
 * visitor to see that someone spoke and which route took it: event, route,
 * ts, and the display actor.
 */
const VOICE_PRIVATE_FIELDS = ['transcript', 'ack', 'context', 'meeting'] as const;

/**
 * Dropped from a visitor's copy of the two review-item MEASUREMENT rows.
 *
 * Those rows carry `actorId` as a bare string rather than the `TaskActor`
 * every other board event carries, because a subtraction has no use for a
 * name — so `displayActor` below never sees them and the id would ride
 * through untouched. These ids derive from an email address, which is the
 * exact disclosure this module was written to close on `review_item.*` the
 * first time.
 *
 * `isOwner` and the two item ids stay: a member of this board can already see
 * the item and who its owner is.
 */
const MEASUREMENT_PRIVATE_FIELDS = ['actorId'] as const;

/**
 * Dropped from a visitor's copy of EVERY `review_item.*` event.
 *
 * `filedById` names the agent that raised the ask, so that the MCP child can
 * address the withdrawal and the answer at that one agent rather than waking
 * the board. It is an id of exactly the kind this module exists to withhold —
 * these derive from an email address — and it rides two events, one of which
 * (`withdrawn`) is not a measurement row, so it needs a drop of its own
 * rather than an entry in the list above.
 */
const REVIEW_ITEM_PRIVATE_FIELDS = ['filedById'] as const;

/** `{id, name, kind}` → `{name, kind}` — the §3.3 display-only actor. */
function displayActor(actor: unknown): unknown {
  if (typeof actor !== 'object' || actor === null) return actor;
  const a = actor as Record<string, unknown>;
  return {
    ...(a.name !== undefined ? { name: a.name } : {}),
    ...(a.kind !== undefined ? { kind: a.kind } : {}),
  };
}

/** Does this look like a full Task (the one payload field that carries one)? */
function isTaskShape(value: unknown): value is Task {
  return (
    typeof value === 'object' &&
    value !== null &&
    Array.isArray((value as Record<string, unknown>).transitions) &&
    typeof (value as Record<string, unknown>).id === 'string'
  );
}

/**
 * The payload a share visitor's SSE stream may carry. Returns the input
 * object itself when nothing needs redacting, so owner streams (which never
 * call this) and untouched events pay nothing.
 */
export function redactBoardEventForVisitor<T extends { event: string }>(payload: T): T {
  // Location first and for EVERY row, not only the board prefixes below: a
  // log row caused by a person's browser carries where that browser was
  // (event-origin.ts), whatever family the event belongs to, and it is the
  // one field on this feed that must never leave the owner's server.
  if ('location' in payload) {
    const { location: _dropped, ...rest } = payload as T & { location?: unknown };
    return redactBoardEventForVisitor(rest as unknown as T);
  }
  if (!BOARD_EVENT.test(payload.event)) return payload;
  const p = payload as unknown as { event: string } & Record<string, unknown>;
  const out: { event: string } & Record<string, unknown> = { ...p };
  if (p.actor !== undefined) out.actor = displayActor(p.actor);
  if (isTaskShape(p.task)) out.task = projectTask(p.task);
  if (payload.event.startsWith('voice.')) {
    for (const key of VOICE_PRIVATE_FIELDS) delete out[key];
  }
  if (isReviewItemMeasurementEvent(payload.event)) {
    for (const key of MEASUREMENT_PRIVATE_FIELDS) delete out[key];
  }
  if (payload.event.startsWith('review_item.')) {
    for (const key of REVIEW_ITEM_PRIVATE_FIELDS) delete out[key];
  }
  return out as unknown as T;
}

/**
 * Event families a visitor's stream never carries, whatever their fields.
 *
 * `lead-chat.*` is the owner's conversation with the board's lead. Both of
 * its routes refuse a visitor, but its frames ride the board stream a visitor
 * may open, and the whole frame is the conversation, so there is nothing to
 * redact it down to.
 */
const VISITOR_DROPPED_EVENT = /^lead-chat\./;

/**
 * Doc events a visitor's stream carries under the `doc.` prefix: none today.
 * `doc.sync_error` is about the file behind a doc, which is the board agent's
 * to act on. A new `doc.*` event stays off visitor streams until named here.
 */
const VISITOR_DOC_EVENTS: ReadonlySet<string> = new Set<string>();

type FrameView = <T extends { event: string }>(payload: T) => T | undefined;

/**
 * The doc half of a visitor's frame, for a visitor to `workspaceId`: `doc` is
 * the view the REST route answers with (`visitorDocView`), whatever the event,
 * and a `doc.*` event not listed above is dropped with `undefined`.
 */
export function visitorDocFrame(workspaceId: string | undefined): FrameView {
  return <T extends { event: string }>(payload: T): T | undefined => {
    if (payload.event.startsWith('doc.') && !VISITOR_DOC_EVENTS.has(payload.event)) {
      return undefined;
    }
    if (!('doc' in payload)) return payload;
    const { doc, ...rest } = payload as T & { doc?: unknown };
    return {
      ...rest,
      ...(typeof doc === 'object' && doc !== null
        ? { doc: visitorDocView(doc as DocMeta, workspaceId) }
        : {}),
    } as unknown as T;
  };
}

/**
 * A visitor's copy of one frame, on a board's stream or a doc's: `undefined`
 * drops it, otherwise it is `visitorDocFrame` then `redactBoardEventForVisitor`.
 * `trustBoards` is read by an agent's session alone, so it stays off this one.
 */
export function visitorFrame(workspaceId: string | undefined): FrameView {
  const docFrame = visitorDocFrame(workspaceId);
  return (payload) => {
    if (VISITOR_DROPPED_EVENT.test(payload.event)) return undefined;
    const viewed = docFrame(payload);
    if (viewed === undefined) return undefined;
    const { trustBoards: _dropped, ...rest } = viewed as typeof payload & { trustBoards?: unknown };
    return redactBoardEventForVisitor(rest as unknown as typeof payload);
  };
}

/** The bare id fields a session compares with its own agent's id. */
const OWN_ID_FIELDS = [...MEASUREMENT_PRIVATE_FIELDS, ...REVIEW_ITEM_PRIVATE_FIELDS] as const;

/**
 * One frame as a board agent's MCP session hears it, when the agent does not
 * hold the board's lead seat: `visitorFrame`, plus what the session needs to
 * work the board.
 *
 * - A `voice.*` event is heard by the agent it names in `to`, whole, and by
 *   no other: a line with no words would still ask the session to act on it.
 *   A lead chat message (`leadChat`) is for the seat, even when it was queued
 *   for this agent while it held it.
 * - `actor`, `actorId` and `filedById` keep their id where it is the agent's
 *   own. The session drops its own events, and hears what happened to an item
 *   it filed, by that id (`packages/mcp/src/self-authored.ts`,
 *   `review-item-line.ts`).
 * - `trustBoards` keeps this board alone. The session reads it against the
 *   boards it is attached to (`packages/mcp/src/untrusted-quote.ts`).
 */
export function agentSessionFrame(workspaceId: string, agentId: string): FrameView {
  const frame = visitorFrame(workspaceId);
  const self = agentId.trim().toLowerCase();
  const own = (id: unknown) => typeof id === 'string' && id.trim().toLowerCase() === self;
  return <T extends { event: string }>(payload: T): T | undefined => {
    const p = payload as T & Record<string, unknown>;
    const voice = p.event.startsWith('voice.');
    if (voice && (!own(p.to) || p.leadChat === true)) return undefined;
    const viewed = frame(payload);
    if (viewed === undefined) return undefined;
    const out: Record<string, unknown> = { ...viewed };
    if (own((p.actor as { id?: unknown } | null | undefined)?.id)) out.actor = p.actor;
    for (const key of OWN_ID_FIELDS) if (own(p[key])) out[key] = p[key];
    if (voice) for (const key of VOICE_PRIVATE_FIELDS) if (key in p) out[key] = p[key];
    if (Array.isArray(p.trustBoards)) {
      out.trustBoards = p.trustBoards.filter((board) => board === workspaceId);
    }
    return out as unknown as T;
  };
}
