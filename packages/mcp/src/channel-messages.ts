import { isAddressedElsewhere } from './addressed-elsewhere.ts';
/**
 * The two renderers that turn a feedback-server event into the one line an
 * agent reads in its context, plus the receipt that follows a voice frame.
 *
 * Lifted out of `mcp.ts` unchanged. That file connects a stdio transport at
 * the bottom, so importing it starts an MCP server — which is why nothing
 * could import these and why the wording of every channel line went untested
 * except through a spawned bundle or a regex over the source. Everything the
 * renderers touch outside their own payload is passed in: the notification
 * sink, the HTTP client, this session's identity, and the clock.
 *
 * `emitChannelMessage` is the entry point. Board families (`task.`, `decision.`,
 * `workspace.`, `agent.`, `voice.`, `dispatch.`, `coach.`) go to
 * `emitBoardChannelMessage`; everything else keeps the doc-shaped path.
 */
import { appUnreachableLine } from './app-unreachable-line.ts';
import { type AsksPayload, asksLine } from './asks-line.ts';
import { isBookkeepingEvent } from './bookkeeping-events.ts';
import { type CoachPayload, coachLine } from './coach-line.ts';
import {
  decisionAnsweredLine,
  fromMockNote,
  infoRequestedLine,
  openPartsClause,
} from './decision-line.ts';
import { doneWhenReadyLine } from './done-when-ready-line.ts';
import { githubEventLine } from './github-event-line.ts';
import {
  type MeetingFeedPayload,
  meetingHeardLine,
  meetingStartedLine,
} from './meeting-feed-line.ts';
import {
  type HeldRowPayload,
  type StalledRowPayload,
  readyIdleLine,
  reviewAnsweredLine,
  reviewItemHeldLine,
  stalledLine,
} from './nudge-line.ts';
import { type PersonLandedLike, personLandedIds, personLandedLine } from './person-line.ts';
import { type PrivateMessageLike, privateMessageLine } from './private-message-line.ts';
import {
  type ReviewItemEventPayload,
  isTaskReviewItemEvent,
  readsThisReviewItemEvent,
  reviewItemTaskLine,
} from './review-item-line.ts';
import { type ReviewItemStalePayload, reviewItemStaleLine } from './review-stale-line.ts';
import { scheduledRunLine, spawnRequestedLine } from './scheduled-line.ts';
import { isSelfAuthoredEvent } from './self-authored.ts';
import { workspaceAgentsClient } from './server-client.ts';
import { type SlowCommentsPayload, slowCommentsLine } from './slow-comments-line.ts';
import {
  UNTRUSTED_LABEL,
  collapseLines,
  isTrustedStamp,
  quoteUntrusted,
  quoteUntrustedInline,
} from './untrusted-quote.ts';
import { voiceRequestLine } from './voice-line.ts';
import { type WhiteboardChangedLike, whiteboardChangedLine } from './whiteboard-line.ts';

/** One `notifications/claude/channel` frame, as the MCP server sends it. */
export interface ChannelNotification {
  method: 'notifications/claude/channel';
  params: {
    source: string;
    sent_at: string;
    content: string;
    meta: Record<string, unknown>;
  };
}

/** Everything the renderers need from the process around them. */
export interface ChannelDeps {
  /** Where a rendered line goes — `server.notification` in the real process. */
  notify: (n: ChannelNotification) => Promise<void>;
  /** The REST call to the feedback server; throws on a non-2xx. */
  http: (method: string, path: string, body?: unknown) => Promise<unknown>;
  /** This session's agent id, read only to suppress its own events. */
  authorId: string;
  /** The boards this session is attached to. A `member` stamp is trusted
   *  only on one of them; absent, no member is. */
  watchedBoards?: () => ReadonlySet<string>;
  /** Injectable so a test can assert a rendered `sent_at` without a race. */
  now?: () => number;
}

export interface ChannelMessages {
  emitChannelMessage(event: string, rawPayload: unknown): Promise<void>;
  emitBoardChannelMessage(event: string, rawPayload: unknown): Promise<void>;
}

/** Bind the renderers to one process's dependencies. */
export function createChannelMessages(deps: ChannelDeps): ChannelMessages {
  return {
    emitChannelMessage: (event, payload) => emitChannelMessage(deps, event, payload),
    emitBoardChannelMessage: (event, payload) => emitBoardChannelMessage(deps, event, payload),
  };
}

function nowMs(deps: ChannelDeps): number {
  return (deps.now ?? Date.now)();
}

function nowIso(deps: ChannelDeps): string {
  return new Date(nowMs(deps)).toISOString();
}

/** A comment as a doc-event frame carries it — the fields a line reads. */
interface ChannelComment {
  author?: { id?: string; name?: string };
  text?: string;
  ts?: number;
  via?: string;
  /** Text a reviewer changed on the page itself (`PageEdit` in core). */
  pageEdits?: Array<{ selector?: string; before?: string; after?: string }>;
}

export interface ChannelPayload {
  docId?: string;
  threadId?: string;
  /** A comment ON a review item: the item's id, stamped by the server at the
   *  top level (also on `thread.anchor` for a `review-item` anchor). */
  reviewItemId?: string;
  thread?: {
    anchor?: {
      kind?: string;
      reviewItemId?: string;
      snippet?: { text?: string };
      original?: { snippet?: { text?: string } };
    };
    status?: string;
    comments?: Array<ChannelComment>;
  };
  comment?: ChannelComment;
  /** What the thread is on, by name — a doc's title, or a task's for its own
   *  comments. Absent from servers older than the stamp. */
  docTitle?: string;
  /** On a reply: the comment it follows. Absent on a first comment and from
   *  servers older than the stamp. */
  inReplyTo?: { author?: string; authorId?: string; trust?: string; text?: string };
  /** `owner` when the comment the line quotes is the board owner's, `member`
   *  when its author is a member of the board; anything else, or absent, and
   *  the line quotes it as untrusted data. */
  commentTrust?: string;
  /** Beside a `member` stamp: the boards it was decided against. */
  trustBoards?: unknown;
  /** A reply that answered some of a review item's questions: the ones still open. */
  openParts?: unknown[];
  /** A resolve/reopen relayed from inside a mock page. A comment event's mark
   *  is on the comment. */
  via?: string;
  /** Who performed a resolve/reopen — the frame's own attribution, present
   *  on servers that stamp it. Comment events carry `comment.author`. */
  actor?: { name?: string };
  // Suggested edits (redline-suggestions phase 2): suggestion.created /
  // suggestion.accepted / suggestion.rejected carry `sid` + `suggestion`
  // instead of `threadId` + `thread`.
  sid?: string;
  suggestion?: { author?: { name?: string }; kind?: string; snippet?: string };
  // doc.sync_error: a disk↔doc sync failure on a bound file. `message` names
  // what happened and how to recover; `backupPath` is where the overwritten
  // external bytes were saved, when a backup applied.
  path?: string;
  backupPath?: string;
  message?: string;
}

/** Board/workspace event families formatted by emitBoardChannelMessage. Thread
 *  and suggestion events on the same workspace stream keep the doc-shaped
 *  path below. */
const BOARD_EVENT_RE = /^(task|decision|workspace|agent|voice|dispatch|coach|person|private)\./;

export interface BoardEventPayload {
  workspaceId?: string;
  /** On `private.message`: the person who wrote it. */
  personId?: string;
  /** On `voice.request`: the durable queue row this frame came from. Sending
   *  it back is what takes the row off the queue. Absent from a server older
   *  than the durable queue, in which case the frame is all there is and
   *  there is nothing to acknowledge. */
  queueId?: string;
  taskId?: string;
  /**
   * The event's subject when it names a DOC rather than a task. On
   * `workspace.stalled` that is the wake's anchor — a question on a doc
   * thread, or a review item filed on one; on `workspace.review_item_held` it
   * is the surface a doc-filed hold lives on. Carried into the channel meta
   * as `doc_id` for BOTH, deliberately: a doc id delivered as `task_id`
   * resolves to nothing and reads as a broken wake, and a doc id delivered as
   * nothing leaves the reader with a finding they cannot open. No other board
   * event carries a top-level `docId` — `voice.request` nests its under
   * `context`. See nudge-line.ts and stall-nudge.ts.
   */
  docId?: string;
  taskIds?: string[];
  task?: { title?: string };
  actor?: { id?: string; name?: string };
  goal?: string;
  assignee?: string;
  from?: string;
  to?: string;
  note?: string;
  fromGoal?: string;
  toGoal?: string;
  answer?: string;
  /** `decision.info_requested`: the person's question, verbatim. */
  question?: string;
  /** `decision.answered` and `workspace.review_answered`: the answered task's
   *  links, which decide whether the line offers a propagation checklist.
   *  See decision-line.ts and nudge-line.ts. */
  links?: unknown[];
  /** `decision.answered` only: the earlier answer a changed one replaces. */
  replaces?: { answer?: string; by?: string };
  newGoal?: string;
  kind?: string;
  movedToChores?: string[];
  agentId?: string;
  leadAgentId?: string;
  batchId?: string;
  riskTier?: string;
  reason?: string;
  titleFrom?: string;
  titleTo?: string;
  title?: string;
  /** `task.scheduled_run` / `task.spawn_requested`: the rule the instance
   *  came from, which wake this is, and the detached owner's name. */
  ruleId?: string;
  attempt?: number;
  attempts?: number;
  agentName?: string;
  /** `dispatch.reported` only: the build a builder just closed out. See
   *  `dispatchReportedLine`. */
  prNumber?: number;
  headCommit?: string;
  checksTotal?: number;
  checksFailed?: number;
  checksHeld?: number;
  doneWhenTotal?: number;
  doneWhenMet?: number;
  /** `workspace.ready_idle` only: how much was ready and how long the board
   *  had stood still when the wake fired. See ready-nudge.ts. */
  readyCount?: number;
  idleMs?: number;
  /** `workspace.ready_idle` only: the DENOMINATOR — how many open rows the
   *  pass examined — plus what it withheld and why, and the rows it could not
   *  evaluate at all. All three absent from a server older than the
   *  dependency-state gate, which is why the line renders without them. */
  consideredCount?: number;
  held?: Record<string, number>;
  undetermined?: { count?: number; reasons?: string[] };
  /** `workspace.ready_idle` only, and only on the RELEASE wake: the rows a
   *  person's single act just freed — a goal band agreed, a blocker closed.
   *  Its presence is what makes that a different line; absent on the timed
   *  pass and from a server older than the field. See nudge-line.ts. */
  freed?: { count?: number; rows?: Array<{ id?: string; title?: string }> };
  /** `workspace.stalled` only: how many rows have stopped moving, the rows
   *  themselves, and the rows waiting on a person nobody has actually asked.
   *  See stall-nudge.ts and nudge-line.ts. */
  stalledCount?: number;
  rows?: StalledRowPayload[];
  unfiled?: StalledRowPayload[];
  /** `workspace.stalled`: review items the quality gate is holding past the
   *  window. `workspace.review_item_held`: the one item this frame is about.
   *  See nudge-line.ts. */
  heldItems?: HeldRowPayload[];
  reviewItemId?: string;
  /** `workspace.done_when_ready`: the line waiting on the builder's ready. */
  lineId?: string;
  line?: string;
  url?: string;
  forAssignee?: string;
  headline?: string;
  overdue?: boolean;
  heldMs?: number;
  trigger?: string;
  transcript?: string;
  ack?: string;
  route?: string;
  context?: { surface?: string; docId?: string; taskId?: string; visibleHeading?: string };
}

/**
 * One line for a builder's closing report.
 *
 * It leads with what a lead decides on — a failing gate or an unmet line — and
 * ends with where to read the rest. `held` gates are named separately from
 * failures because they are neither: a browser-gated member that did not run
 * on the builder's machine is not a red, and folding it into one number would
 * turn every honest local run into a report that reads as broken.
 */
function dispatchReportedLine(p: BoardEventPayload): string {
  const who = p.agentName ?? p.actor?.name ?? 'a builder';
  const commit = (p.headCommit ?? '').slice(0, 7);
  const failed = p.checksFailed ?? 0;
  const held = p.checksHeld ?? 0;
  const gates =
    failed > 0
      ? `${failed} of ${p.checksTotal ?? 0} gates FAILED`
      : `${p.checksTotal ?? 0} gates passed${held > 0 ? ` (${held} held)` : ''}`;
  const met = p.doneWhenMet ?? 0;
  const total = p.doneWhenTotal ?? 0;
  return `[dispatch.reported] ${who} finished ${p.taskId ?? 'a task'}: PR #${p.prNumber ?? '?'} at ${commit} — ${gates}, ${met}/${total} done-when met. Read it with the task.`;
}

/**
 * Forward a workspace-board event as a compact channel message. Two §3.7-style
 * suppressions, both deliberate: `agent.heartbeat` never forwards (a
 * clock tick every few minutes is pure context noise), and an event this agent
 * itself caused never forwards.
 *
 * The second one used to be spelled here as `p.actor?.id === deps.authorId`,
 * which read the only attribution this file knew about. It now asks
 * `self-authored.ts`, the one module that holds the rule and every family's
 * attribution — including `agent.attached` / `agent.detached`, whose actor is
 * the `agentId` they name and which this inline check could not see.
 */
async function emitBoardChannelMessage(
  deps: ChannelDeps,
  event: string,
  rawPayload: unknown,
): Promise<void> {
  const p = (rawPayload ?? {}) as BoardEventPayload;
  if (event === 'agent.heartbeat') return;
  // A per-turn note from another agent's Stop hook. The server keeps it off
  // the workspace stream (server.ts, the broadcast listener); this is the
  // belt to that suspender, so a replayed or older-server frame still does
  // not cost this session a wake turn — and, relayed, its own Stop hook
  // would post a note that wakes the first agent back.
  if (event === 'task.noted') return;
  // The lead asking for a lane. Kept off the workspace stream by the server
  // for the same reason `task.noted` is; this is the belt to that suspender,
  // so a replayed or older-server frame still costs no session a turn. Its
  // twin `dispatch.reported` is deliberately NOT here — a builder's closing
  // report is the one event of the pair a person acts on.
  if (event === 'dispatch.requested') return;
  if (isSelfAuthoredEvent(event, rawPayload, deps.authorId)) return;
  // A comment addressed to somebody else wakes nobody here: addressed-elsewhere.ts.
  if (isAddressedElsewhere(event, rawPayload, deps.authorId)) return;

  const by = p.actor?.name ? ` by ${p.actor.name}` : '';
  let body: string;
  switch (event) {
    case 'task.created':
      body = `[task.created] "${truncate(p.task?.title ?? p.taskId ?? '', 60)}" → ${p.goal ?? '?'}${
        p.assignee ? ` (assignee ${p.assignee})` : ''
      }`;
      break;
    case 'task.transitioned':
      body = `[task.transitioned] ${p.taskId}: ${p.from} → ${p.to}${by}${
        p.note ? ` — ${truncate(p.note, 80)}` : ''
      }`;
      break;
    case 'task.assigned':
      body = `[task.assigned] ${p.taskId}: ${p.from} → ${p.to}${by}`;
      break;
    case 'task.regrouped':
      body = `[task.regrouped] ${p.taskId}: ${p.fromGoal} → ${p.toGoal}${by}`;
      break;
    // Both rewrite events lead with the OLD name when it moved — the only
    // name a reader who filed the row would recognise.
    case 'task.retitled':
      body = `[task.retitled] "${truncate(p.titleFrom ?? '', 60)}" → "${truncate(p.titleTo ?? '', 60)}"${by}${
        p.reason ? ` — ${truncate(p.reason, 80)}` : ''
      }`;
      break;
    case 'task.body_edited':
      body =
        p.titleFrom && p.titleTo
          ? `[task.body_edited] reshaped "${truncate(p.titleFrom, 60)}" → "${truncate(p.titleTo, 60)}"${by}${
              p.reason ? ` — ${truncate(p.reason, 80)}` : ''
            }`
          : `[task.body_edited] ${p.taskId}${by}${p.reason ? ` — ${truncate(p.reason, 80)}` : ''}`;
      break;
    // The scheduled-run wakes: an owner's, and a spawner's for a detached
    // owner. Wording in scheduled-line.ts.
    case 'task.scheduled_run':
      body = scheduledRunLine(p);
      break;
    case 'task.spawn_requested':
      body = spawnRequestedLine(p);
      break;
    // Nothing emits this since the risk gate was removed (2026-08-18). Kept
    // so a replayed or historical row still relays as a sentence rather than
    // falling through to the bare-slug default.
    case 'task.gate_refused':
      body = `[task.gate_refused] ${p.taskId}: ${p.riskTier}-tier ${p.reason}${by} — → ${p.to} did NOT happen`;
      break;
    // The propagation clause is conditional on the task having links, so the
    // wording is a decision that has to be assertable — see decision-line.ts.
    case 'decision.answered':
      body = decisionAnsweredLine(p);
      break;
    case 'decision.info_requested':
      body = infoRequestedLine(p);
      break;
    case 'workspace.lead_changed':
      // Worth forwarding even though it is not a task: it changes WHO the
      // board's lead-addressed asks go to, including when that is you.
      body =
        p.leadAgentId === deps.authorId
          ? `[workspace.lead_changed]${by}: you are now the lead agent — this board's asks are addressed to you`
          : `[workspace.lead_changed]${by}: lead agent is now ${p.leadAgentId ?? '?'}`;
      break;
    case 'workspace.goals_changed': {
      const moved = p.movedToChores?.length ?? 0;
      body = `[workspace.goals_changed] ${p.kind ?? 'edit'}${by}${
        moved > 0 ? ` — ${moved} task(s) moved to Backlog, re-place with set_task_goal` : ''
      }`;
      break;
    }
    // The board waking its lead. Addressed rather than broadcast, and it costs
    // the recipient a turn — so it must name what is waiting rather than fall
    // through to the bare-slug default, which is where both of these landed
    // until now. See nudge-line.ts.
    case 'workspace.ready_idle':
      body = readyIdleLine(p);
      break;
    case 'workspace.review_answered':
      body = reviewAnsweredLine(p);
      break;
    // The third wake, and the one that names work somebody said they were
    // doing. Its own case rather than a shape shared with ready_idle: the
    // reader's next act is to drive a named list of rows, not to take the top
    // of the queue.
    case 'workspace.stalled':
      body = stalledLine(p, p.workspaceId);
      break;
    // The quality gate holding one of THIS agent's items — addressed to the
    // filer, so it is always about the reader's own filing. Rendered with the
    // ids and the reason because the next act is one revise call.
    case 'workspace.review_item_held':
      body = reviewItemHeldLine(p);
      break;
    // A line written as needing a person, with the rest met: the builder is
    // the one who says it is ready, so the line names the call that does.
    case 'workspace.done_when_ready':
      body = doneWhenReadyLine(p);
      break;
    // One of THIS agent's open asks stopped applying — sent once, at the
    // moment it did, with the call that retires it.
    case 'workspace.review_item_stale':
      body = reviewItemStaleLine(rawPayload as ReviewItemStalePayload);
      break;
    // An attached app's dev server stopped answering, once per outage and
    // addressed to whoever can start it again.
    case 'workspace.app_unreachable':
      body = appUnreachableLine(rawPayload as Parameters<typeof appUnreachableLine>[0]);
      break;
    // People's mock and app comments on this board keep taking over two
    // minutes. Addressed to the lead, at most once an hour per board.
    case 'workspace.slow_comments':
      body = slowCommentsLine(rawPayload as SlowCommentsPayload);
      break;
    // A GitHub event the board subscribed to, pushed by the Mac's relay.
    case 'workspace.github_event':
      body = githubEventLine(rawPayload as Parameters<typeof githubEventLine>[0]);
      break;
    // A builder's closing report. Counts and ids only: the reader's next act
    // is to open the record, and the frame's job is to say that there is one
    // and whether it needs attention first.
    case 'dispatch.reported':
      body = dispatchReportedLine(p);
      break;
    case 'agent.attached':
    case 'agent.detached':
      body = `[${event}] ${p.agentId ?? '?'}`;
      break;
    // Three routes, three different things to say — and one of them is "say
    // nothing". An action the fast path already applied must NOT read as work
    // to do; see voice-line.ts.
    case 'voice.request': {
      const line = voiceRequestLine(p);
      if (line === null) return;
      body = line;
      break;
    }
    // Addressed to the board's lead alone: the meeting it sits in.
    case 'voice.meeting_started':
      body = meetingStartedLine(rawPayload as MeetingFeedPayload);
      break;
    case 'voice.meeting_heard': {
      const line = meetingHeardLine(rawPayload as MeetingFeedPayload);
      if (line === null) return;
      body = line;
      break;
    }
    // Addressed to the plan lead alone: the new asks on other boards.
    case 'workspace.new_asks': {
      const line = asksLine(rawPayload as AsksPayload);
      if (line === null) return;
      body = line;
      break;
    }
    // Addressed to the coach session alone: what the owner does, and says.
    case 'coach.digest':
    case 'coach.event':
    case 'coach.answer':
    case 'coach.morning':
    case 'coach.preference': {
      const line = coachLine(event, rawPayload as CoachPayload);
      if (line === null) return;
      body = line;
      break;
    }
    // Addressed to an agent that called watch_person: where the owner is.
    // The page's id rides in the meta under the name a reader feeds back
    // (`doc_id` or `task_id`), the same as every other board event.
    case 'person.landed':
      body = personLandedLine(rawPayload as PersonLandedLike);
      Object.assign(p, personLandedIds(rawPayload as PersonLandedLike));
      break;
    // Addressed to a person's own lead agent alone: private-message-line.ts.
    case 'private.message': {
      const line = privateMessageLine(rawPayload as PrivateMessageLike, deps.authorId);
      if (line === null) return;
      body = line;
      p.actor = (rawPayload as PrivateMessageLike).author as BoardEventPayload['actor'];
      break;
    }
    default:
      body = `[${event}]${p.taskId ? ` task ${p.taskId}` : ''}`;
  }

  await deps.notify({
    method: 'notifications/claude/channel',
    params: {
      source: 'claude-workspaces',
      sent_at: nowIso(deps),
      content: body,
      meta: {
        workspace_id: p.workspaceId ?? 'unknown',
        ...(p.taskId ? { task_id: p.taskId } : {}),
        // Under its own name, never `task_id`: the two id spaces are not
        // interchangeable and a reader that fed one to the other got a miss.
        // Not gated on the event — every board event with a top-level `docId`
        // means the same thing by it, and the one other that has one
        // (`workspace.review_item_held`, for a hold filed on a doc thread)
        // wants it delivered for the same reason.
        ...(p.docId ? { doc_id: p.docId } : {}),
        ...(p.reviewItemId ? { review_item_id: p.reviewItemId } : {}),
        ...(p.personId ? { person_id: p.personId } : {}),
        event,
        ...(p.actor?.name ? { author: p.actor.name } : {}),
      },
    },
  });

  // The frame is now in this session's hands, so tell the server it can stop
  // holding the row. Deliberately AFTER the notification and not before: an
  // ack sent first would clear the durable copy on the strength of an intent,
  // which is the same fire-and-forget the queue exists to replace.
  //
  // Never throws and never blocks the frame. A failed ack leaves the row on
  // the queue, so the cost is that the utterance is offered again once the
  // grace window lapses — late and duplicated beats silently dropped, and
  // that asymmetry is the whole reason the receipt is on this side.
  if (event === 'voice.request' && typeof p.queueId === 'string' && p.workspaceId) {
    try {
      await workspaceAgentsClient(deps.http).workspaces[':ws']['voice-queue'][':id'].ack.$post(
        { param: { ws: encodeURIComponent(p.workspaceId), id: encodeURIComponent(p.queueId) } },
        // The receipt has always carried an empty JSON body.
        { init: { body: '{}' } },
      );
    } catch {
      // Left on the queue on purpose — see above.
    }
  }
}

async function emitChannelMessage(
  deps: ChannelDeps,
  event: string,
  rawPayload: unknown,
): Promise<void> {
  // The first gate, and the only one that reads nothing but the event: an act
  // that asks the reader for nothing costs no reader a turn, whoever
  // performed it. ABOVE the board dispatch rather than inside either
  // renderer, because it is a property of the event and not of a family — a
  // member that moves between the two paths must not change whether it wakes
  // anybody. See bookkeeping-events.ts, which also says how a reader tells
  // this rule apart from the self-echo one below.
  if (isBookkeepingEvent(event, rawPayload)) return;
  if (BOARD_EVENT_RE.test(event)) {
    await emitBoardChannelMessage(deps, event, rawPayload);
    return;
  }
  // The same gate the board path runs, on the doc-shaped events: never
  // deliver an actor's own event back to them. The fan-out reaches the
  // actor's own watch stream by design (it is one subscriber among many), so
  // the suppression belongs at the render point, where it covers the doc
  // channel, every board channel, and the replay buffer with one gate — and
  // where it cannot affect a browser, which must still watch its own comment
  // appear. Fails OPEN on any ambiguity; see self-authored.ts.
  if (isSelfAuthoredEvent(event, rawPayload, deps.authorId)) return;
  // A comment addressed to somebody else wakes nobody here: addressed-elsewhere.ts.
  if (isAddressedElsewhere(event, rawPayload, deps.authorId)) return;
  // An answer's measurement row. The server keeps it off the stream
  // (`ANALYTICS_ONLY_EVENTS`); this is the belt to that suspender, so an
  // older server's frame still costs no turn. The filer hears of the answer
  // from `decision.answered`, or from the thread's reply on a doc thread.
  if (event === 'review_item.answered') return;
  // A review item on a TICKET, before anything reads `docId`. These events
  // carry `taskId` and no doc at all, so every field the doc-shaped tail
  // below reads is absent on them and the frame that reached a reader named
  // `doc_id: 'unknown'` and nothing else. Wording and the two-part test for
  // which items are ticket-borne are in review-item-line.ts. BELOW the
  // self-echo gate on purpose: a filer must not be handed its own ask back.
  if (isTaskReviewItemEvent(event, rawPayload)) {
    const r = rawPayload as ReviewItemEventPayload;
    // A withdrawal and an answer are addressed to the agent that raised the
    // ask and to nobody else; a filing and a revision are news to the board.
    // See `readsThisReviewItemEvent`.
    if (!readsThisReviewItemEvent(event, r, deps.authorId)) return;
    await deps.notify({
      method: 'notifications/claude/channel',
      params: {
        source: 'claude-workspaces',
        sent_at: nowIso(deps),
        content: reviewItemTaskLine(event, r),
        meta: {
          workspace_id: r.workspaceId ?? 'unknown',
          ...(r.taskId ? { task_id: r.taskId } : {}),
          ...(r.reviewItemId ? { review_item_id: r.reviewItemId } : {}),
          ...(r.shape ? { shape: r.shape } : {}),
          event,
          ...(r.actor?.name ? { author: r.actor.name } : {}),
        },
      },
    });
    return;
  }

  const p = (rawPayload ?? {}) as ChannelPayload;
  const docId = p.docId ?? 'unknown';

  // A recorded syncError means somebody's write into the bound file just
  // lost — rendered as a sentence naming the file, what happened, and where
  // the overwritten bytes went, because the bare-slug fallback below would
  // bury exactly the event whose whole point is being noticed.
  if (event === 'doc.sync_error') {
    const where = p.path ?? docId;
    const body = `[sync error] ${where}: ${p.message ?? 'disk↔doc sync failed — call get_doc for details'}`;
    await deps.notify({
      method: 'notifications/claude/channel',
      params: {
        source: 'claude-workspaces',
        sent_at: nowIso(deps),
        content: body,
        meta: {
          doc_id: docId,
          event,
          ...(p.path ? { path: p.path } : {}),
          ...(p.backupPath ? { backup_path: p.backupPath } : {}),
        },
      },
    });
    return;
  }

  if (event === 'whiteboard.changed') {
    const w = rawPayload as WhiteboardChangedLike;
    await deps.notify({
      method: 'notifications/claude/channel',
      params: {
        source: 'claude-workspaces',
        sent_at: nowIso(deps),
        content: whiteboardChangedLine(w),
        meta: { doc_id: docId, event, ...(w.actor?.name ? { author: w.actor.name } : {}) },
      },
    });
    return;
  }

  // An editor released comments a commenter's level held. The words are in
  // the doc's threads now; the frame names the doc and how many.
  if (event === 'comments.released') {
    const r = rawPayload as { count?: number; docTitle?: string; actor?: { name?: string } };
    const count = typeof r.count === 'number' ? r.count : 0;
    const who = r.actor?.name ?? 'An editor';
    const where = r.docTitle ?? docId;
    const body = `[comments released] ${who} released ${count} comment${count === 1 ? '' : 's'} on ${where} — read them with list_threads`;
    await deps.notify({
      method: 'notifications/claude/channel',
      params: {
        source: 'claude-workspaces',
        sent_at: nowIso(deps),
        content: body,
        meta: { doc_id: docId, event, ...(r.actor?.name ? { author: r.actor.name } : {}) },
      },
    });
    return;
  }

  if (event.startsWith('suggestion.')) {
    const sid = p.sid ?? '';
    const action = event.slice('suggestion.'.length); // created | accepted | rejected
    const author = p.suggestion?.author?.name ?? '';
    const snippet = p.suggestion?.snippet ?? '';
    const kind = p.suggestion?.kind ?? '';
    const header = snippet ? `"${truncate(snippet, 60)}"` : sid;
    // On a verdict, who decided is named apart from who proposed: the line
    // once read "[suggestion rejected] <suggester>: …", which a reader takes
    // as the suggester rejecting their own proposal.
    const decider = action === 'created' ? '' : (p.actor?.name ?? '');
    const verdict = decider ? `[suggestion ${action} by ${decider}]` : `[suggestion ${action}]`;
    const proposer = author ? (decider ? `proposed by ${author}: ` : `${author}: `) : '';
    const body = `${verdict} ${proposer}${kind} ${header}`.trim();
    await deps.notify({
      method: 'notifications/claude/channel',
      params: {
        source: 'claude-workspaces',
        sent_at: nowIso(deps),
        content: body,
        meta: {
          doc_id: docId,
          sid,
          event,
          // The tag's `author` is who acted, as on a resolve; on a verdict the
          // proposer moves to `suggested_by`.
          author: decider || author,
          ...(decider && author ? { suggested_by: author } : {}),
          anchor_text: snippet,
        },
      },
    });
    return;
  }

  const threadId = p.threadId ?? '';
  const snippet =
    p.thread?.anchor?.snippet?.text ?? p.thread?.anchor?.original?.snippet?.text ?? '';
  // A comment ON one of this agent's review items. The server stamps the id
  // at the top level; an older server sends only the anchor. Named in the
  // readable line, not just the meta, because the line is what the agent
  // reads — and "which item do they mean" is the lookup revise_review_item
  // should not need.
  const reviewItemId =
    p.reviewItemId ??
    (p.thread?.anchor?.kind === 'review-item' ? p.thread.anchor.reviewItemId : undefined);
  // Resolve/reopen are STATUS changes, not speech: the person who clicked is
  // `actor` on the frame, never any comment author. The old comments[0]
  // fallback named the thread's CREATOR as the resolver, and the
  // comments.at(-1) fallback put someone else's words in their mouth — 17
  // resolves in the field, every one misattributed. An older server sends no
  // actor; a blank author is honest there, a guessed one is the bug.
  const statusChange = event === 'thread.resolved' || event === 'thread.reopened';
  const author = statusChange
    ? (p.actor?.name ?? '')
    : (p.comment?.author?.name ?? p.thread?.comments?.[0]?.author?.name ?? '');
  const text = statusChange ? '' : (p.comment?.text ?? p.thread?.comments?.at(-1)?.text ?? '');
  // Sent from inside a served mock: the mock's own script could have written
  // it, so the line says so rather than presenting it as the reader's words.
  const fromMock = fromMockNote(
    statusChange ? p.via : (p.comment ?? p.thread?.comments?.at(-1))?.via,
  );
  const sentAt = new Date(p.comment?.ts ?? nowMs(deps)).toISOString();
  // A send from the widget's edit mode: the page's words, changed in place by
  // the reviewer and never written to its source. The line says what to do
  // with them; the meta carries each edit whole, since the line quotes short.
  const pageEdits = statusChange
    ? undefined
    : (p.comment ?? p.thread?.comments?.at(-1))?.pageEdits?.map(({ selector, before, after }) => ({
        selector,
        before,
        after,
      }));
  const editHint = pageEdits?.length
    ? '\n(Apply each edit to the page source, then resolve_thread. page_edits holds each edit whole; its after is markdown: a blank line between paragraphs, **bold**, *italic*, [text](url).)'
    : '';

  // Human-readable body — what the agent reads in their context.
  const action = event.startsWith('thread.') ? event.slice('thread.'.length) : event;
  const header = snippet ? `on "${truncate(snippet, 60)}"` : '';
  const onItem = reviewItemId
    ? ` on review item ${reviewItemId}${snippet ? ` "${truncate(snippet, 60)}"` : ''} —`
    : '';
  // Where the comment came from and what it answers, so "Go ahead" is never
  // read without knowing what it is permission for. Both absent from an
  // older server, which leaves the line as it was.
  const onDoc = text && p.docTitle ? ` on "${truncate(p.docTitle, 60)}"` : '';
  const parentText = event === 'thread.replied' ? oneLine(p.inReplyTo?.text ?? '') : '';
  // A comment that is not the owner's, a board member's, nor this agent's
  // own, is quoted as data — and so is the comment it replies to, by the same
  // rule. See untrusted-quote.ts.
  const spokenBy = (p.comment ?? p.thread?.comments?.at(-1))?.author?.id;
  const watched = deps.watchedBoards?.();
  const ownWords = !!spokenBy && spokenBy === deps.authorId;
  const asMember = !ownWords && p.commentTrust === 'member';
  const trusted = isTrustedStamp(p.commentTrust, p.trustBoards, watched) || ownWords;
  const parentTrusted =
    isTrustedStamp(p.inReplyTo?.trust, p.trustBoards, watched) ||
    (!!p.inReplyTo?.authorId && p.inReplyTo.authorId === deps.authorId);
  const toParent = !parentText
    ? ''
    : parentTrusted
      ? ` — to "${truncate(parentText, 100)}"`
      : ` — to ${quoteUntrustedInline(truncate(parentText, 100), p.inReplyTo?.author ?? '')}`;
  // A member's line names them as one, so it never reads as the owner's.
  const named = author && asMember ? `${author} (board member)` : author;
  const who = `${named ? `${named}${fromMock}` : fromMock.trim()}${onDoc}${toParent}`.trim();
  const said = trusted
    ? // All of a member's line, name and title included, so none of it can
      // start a forged line of its own.
      (asMember ? collapseLines : (line: string) => line)(`${who ? `${who}: ` : ''}${text}`)
    : `comment${fromMock}${onDoc}${toParent}, ${UNTRUSTED_LABEL}\n${quoteUntrusted(text, author)}`;
  const body = text
    ? `[${action}]${onItem} ${said}${openPartsClause(p.openParts)}${editHint}`
    : `[${action}]${onItem}${author ? ` by ${author}${fromMock} —` : fromMock} thread ${threadId} ${header}`.trim();

  await deps.notify({
    method: 'notifications/claude/channel',
    params: {
      source: 'claude-workspaces',
      sent_at: sentAt,
      content: body,
      meta: {
        doc_id: docId,
        thread_id: threadId,
        ...(reviewItemId ? { review_item_id: reviewItemId } : {}),
        event,
        author,
        anchor_text: snippet,
        ...(p.docTitle ? { doc_title: p.docTitle } : {}),
        ...(text && !trusted ? { trust: 'untrusted' } : {}),
        ...(text && trusted && asMember ? { trust: 'member' } : {}),
        // An untrusted parent is quoted in the line; the meta does not repeat
        // it bare.
        ...(parentText && parentTrusted ? { in_reply_to: parentText } : {}),
        ...(parentText && p.inReplyTo?.author ? { in_reply_to_author: p.inReplyTo.author } : {}),
        ...(pageEdits?.length ? { page_edits: JSON.stringify(pageEdits) } : {}),
      },
    },
  });
}

/** Newlines and runs of spaces as one space, so a quote stays on its line. */
function oneLine(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

export function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}
