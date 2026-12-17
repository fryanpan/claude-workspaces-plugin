/**
 * The types `createStallWiring` is built from and hands back: its context
 * (the stores it reads and the knobs `ServerOptions` carries for it), the
 * cap shapes it shares with `dispatch-wiring.ts`, and the handle
 * `createServer` keeps. Apart from the factory so the modules the wiring is
 * composed of (`stall-verdict.ts`, `stall-snapshot.ts`,
 * `ready-work-snapshot.ts`, `comment-queue-bridge.ts`) can each name the
 * slice of the context they read without importing the factory.
 */

import { type WebhookPayload } from '@claude-workspaces/core';
import type { AgentWatches } from './agent-watches.ts';
import type { DispatchRegistry } from './dispatch-registry.ts';
import type { DocStore } from './doc-store.ts';
import type { HomeFeedEscalation } from './home-feed.ts';
import type { RemoteBoardView } from './home-remotes.ts';
import { KeepMovingRecorder } from './keep-moving-verdict.ts';
import { createLeadPresenceMonitor } from './lead-presence.ts';
import { ReadyWorkNudger } from './ready-nudge.ts';
import { type ReviewGateAddress } from './review-gate.ts';
import type { SseBus } from './sse.ts';

import { SlowCommentWatch } from './slow-comments.ts';
import { type HeldItemInput } from './stall-gate.ts';
import { StallNudger } from './stall-nudge.ts';
import { type TaskProjection } from './task-projection.ts';
import { type ParallelismCapChange, type TaskStore } from './tasks.ts';

/** The cap as a wake names it — `capSummary`'s answer, built in
 *  `createServer` so every reader of the number shares one spelling. */
export interface CapSummary {
  value: number;
  lastChange?: ParallelismCapChange;
}

/** The board's parallelism cap as `parallelismCapView` reports it. Only
 *  `free` and the fields `capSummary` reads are used here; the rest is passed
 *  straight through so the caller need not build a second, narrower view. */
export interface ParallelismCapRead {
  cap: number;
  isDefault: boolean;
  default: number;
  inUse: number;
  free: number;
  holders: Array<{ taskId: string; title?: string; agentName?: string }>;
  lastChange?: ParallelismCapChange;
}

/** The long-lived collaborators this subsystem reads, plus the tuning knobs
 *  `ServerOptions` carries for it. Built once per server. */
export interface StallWiringContext {
  /** The board task store — workspaces, rows, review state, the held items. */
  taskStore: TaskStore;
  /** The ydoc projection: the roster reader both snapshots ask who owns a
   *  row, and the refresh a task comment needs to move its count. */
  taskProjection: TaskProjection;
  /** Doc store — read for a row's discussion and for the docs it links. */
  docStore: DocStore;
  /** The stream board: who can be reached, and where a wake is sent. */
  sse: SseBus;
  /** Open builder dispatches — the witness that keeps the loop from waking a
   *  lead over a row whose builder is busy in a checkout the board cannot
   *  see. */
  dispatches: DispatchRegistry;
  /** Durable per-agent watch sets — the addressees of a queued comment. */
  agentWatches: AgentWatches;
  /** Where both nudgers' stamp files live. */
  dataDir: string;

  /** The board's cap, holders and free slots. `undefined` for a board that
   *  does not exist. */
  parallelismCapView: (
    workspaceId: string,
    excludeTaskId?: string,
  ) => ParallelismCapRead | undefined;
  /** The cap as a wake names it. */
  capSummary: (read: {
    cap?: number;
    value?: number;
    lastChange?: ParallelismCapChange;
  }) => CapSummary;

  /** Every board a doc's discussion actually reaches —
   *  `board-membership.ts`, composed above this wiring. */
  boardsForDoc: (docId: string) => Set<string>;
  /** The board that owns the shared product-feedback doc, if one matches
   *  (`feedback-owner.ts`). Its lead hears that doc's comments with no watch. */
  feedbackOwnerBoard: () => string | null;
  /** The board a doc belongs back to, for the lead-presence monitor. Same
   *  module, same reason it can be a value. */
  backTargetFor: (docId: string, attachmentId?: string) => { id: string; name: string } | null;
  /** The paste-ready call that ends a hold, per surface — the review gate's
   *  own spelling, so the lead's report cannot name a different verb from
   *  the one the filer was told to call. Same reason it is a function: the
   *  gate is built below this wiring. */
  reviseCallFor: (address: ReviewGateAddress) => string;
  /** Put a hold nobody revised on the reader's queue as filed — the gate's
   *  own write and announce, so a released item reaches the queue exactly as
   *  a passed one does. A function for the same reason as `reviseCallFor`.
   *  Returns whether it released the item. */
  releaseUnrevisedHold: (item: HeldItemInput) => boolean;
  /** The server's public base, so a done-when ready nudge carries a link the
   *  agent can hand on. Absent → the link is the board-relative path. */
  externalBaseUrl?: () => string;

  /** Idle time before the ready-work wake fires (ms). */
  readyNudgeIdleMs?: number;
  /** Quiet time before a row is a stall finding (ms). */
  stallNudgeQuietMs?: number;
  /** The clock the stall pass judges quiet against. Unset → `Date.now`. */
  stallNow?: () => number;
  /** How long a dispatched, in-progress row may go unreported before its
   *  lead is reminded to ask for a check-in, and how long that reminder
   *  silences the next one for that row (ms). */
  checkInMs?: number;
  /** How much longer a watched builder's silence may run (multiplier). */
  stallBuilderSilentMultiplier?: number;
  /** How often an unchanged bad board is re-said (ms). */
  stallNudgeRepeatMs?: number;
  /** How long a held review item may stand before it is a finding (ms). */
  heldReviewItemMs?: number;
  /** How long a hold may stand unrevised before the item goes to the reader
   *  as filed (ms). Default `REVIEW_GATE_RELEASE_MS`, one hour. */
  heldReleaseMs?: number;
  /** How long a PERSON's question on a doc thread may stand with no agent
   *  reply before the lead is told (ms). Default
   *  `UNANSWERED_THREAD_DEFAULT_MS`, a day. */
  unansweredThreadMs?: number;
  /** How long a board must be without any live session — no stream, no
   *  heartbeat, no agent write — before it files past its lead (ms). */
  stallEscalateMs?: number;
  /** `StallEscalationOptions.remoteAckGraceMs`. */
  stallRemoteAckGraceMs?: number;
  /** The fleet's spawner — Team Lead — by agent id: the first addressee when
   *  a board is dead. Absent → the reader is the only one. */
  spawnerAgentId?: string;
  /** How often each board's keep-moving verdict is recorded (ms). */
  keepMovingCadenceMs?: number;
  /** Tell Home, here and on every Mac pulling this server's feeds, that
   *  what it shows may have moved (`landing-changes.ts`). */
  notifyLanding?: () => void;
  /** Boards other servers hold, as their home feeds last said, and which
   *  origin holds each: a dead one there is told to Team Lead here
   *  (`remote-escalations.ts`). Absent → this server pulls no feeds. */
  remoteBoards?: {
    views: () => readonly RemoteBoardView[];
    originOf: (boardId: string) => string | undefined;
    /** Tell the board's server that Team Lead here holds its dead stretch. */
    acknowledge?: (boardId: string, deadSince: number) => Promise<boolean>;
  };
  /** Whether a Home on another machine follows this board's feed
   *  (`home-feed-followers.ts`). */
  feedFollowed?: (workspaceId: string) => boolean;
}

/** What `createServer` keeps a handle on. The two snapshots and
 *  `stallVerdict` are deliberately NOT returned: nothing outside this module
 *  called them, and a wider surface is a wider thing to keep true. */
export interface StallWiring {
  /** The meeting doc's "is anybody listening" monitor. Stopped on shutdown. */
  leadPresence: ReturnType<typeof createLeadPresenceMonitor>;
  /** The ready-work wake. Started by `createServer`, not here. */
  readyNudger: ReadyWorkNudger;
  /** The stall wake. Started by `createServer`, not here. */
  stallNudger: StallNudger;
  /** The comment-queue bridge, for the late-bound hook `DocStore` was built
   *  with — `DocStore` is constructed before the stores this needs. */
  onLiveDocEvent: (docId: string, payload: WebhookPayload) => void;
  /** How long a person's comment on a mock or app waits to be handled
   *  (`slow-comments.ts`). It hears doc events through `onLiveDocEvent` and
   *  ticks on the stall pass; the progress route tells it of a done mark. */
  slowComments: Pick<SlowCommentWatch, 'onProgress'>;
  /** The keep-moving verdicts, for the one route that reads them. Read-only
   *  by type: recording happens on the stall tick and nowhere else. */
  keepMoving: Pick<KeepMovingRecorder, 'latest' | 'history'>;
  /** Drop every held departure. Call it AFTER the sockets come down, never
   *  before: `server.stop(true)` fires each close handler synchronously, so
   *  stopping first would arm one timer per connected agent on the way out
   *  and leave them to outlive the bus they would broadcast on. */
  stopListeningAnnouncer: () => void;
  /** A board's escalation while nobody is on it, for its home feed. */
  deadBoard: (workspaceId: string) => HomeFeedEscalation | undefined;
  /** Team Lead on another server holds this board's dead stretch. */
  holdByRemoteTeamLead: (workspaceId: string, deadSince: number) => boolean;
}
