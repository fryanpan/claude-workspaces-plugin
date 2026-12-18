import type { DocType, User } from '@claude-workspaces/core';
import type { MentionTarget } from '../addressees.ts';
import type { AgentSpots } from '../agent-spots.ts';
import type { AgentWatches } from '../agent-watches.ts';
import type { AttachMountsBrief } from '../attach-mounts.ts';
import type { AttachmentPrivacyStore } from '../attachment-privacy.ts';
import type { AgentCallerVerdict } from '../auth/agent-token.ts';
import type { ChatAudit } from '../chat-audit.ts';
import type { CollabCoreSwitch } from '../collab-core-switch.ts';
import type { CollabRooms } from '../collab-rooms.ts';
import type { DocStore } from '../doc-store.ts';
import type { ForYouRow } from '../for-you.ts';
import type { HomeBriefStore } from '../home-brief.ts';
import type { IdentityRecord } from '../identities.ts';
import type { KeepMovingVerdict } from '../keep-moving-verdict.ts';
import type { LeadChatFiles } from '../lead-chat/files.ts';
import type { LeadChat } from '../lead-chat/lead-chat.ts';
import type { LeadLineHolds } from '../lead-chat/lead-line-holds.ts';
import type { LeadModels } from '../lead-chat/lead-model.ts';
import type { LeadMeetingFeed } from '../lead-chat/meeting-feed.ts';
import type { LeadChatMeetings } from '../lead-chat/meeting.ts';
import type { MeetingRetention } from '../meeting-home.ts';
import type { ShareTarget } from '../middleware/host-guard.ts';
import type { WorkspaceScope } from '../middleware/workspace-scope.ts';
import type { PageLoadLog } from '../page-loads.ts';
import type { ParkedComments } from '../parked-comments.ts';
import type { PersonPresence } from '../person-presence.ts';
import type { FeaturesOff } from '../project-profile.ts';
import type { AnswerProofInputs } from '../review-items/answer-proof.ts';
import type { ReviewItemRow } from '../review-queue.ts';
import type { AccessProposals } from '../share/access-proposals.ts';
import type { BoardRole } from '../share/board-role.ts';
import type { ShareLinks } from '../share/share-links.ts';
import type { SlowLoadAlarm } from '../slow-load-alarm.ts';
import type { SpokenReplyRelay } from '../spoken-reply/relay.ts';
import type { SpokenTimings } from '../spoken-reply/timings.ts';
import type { SpokenVoice } from '../spoken-reply/tts.ts';
import type { SseBus } from '../sse.ts';
import type { TaskProjection } from '../task-projection.ts';
import type { BoardWorkspace, TaskStore } from '../tasks.ts';
import type { ThreadSeenStore } from '../thread-seen.ts';
import type { VoiceLatency } from '../voice-latency.ts';
import type { VoiceRouter } from '../voice.ts';
import type { AgentConnectRoutesContext } from './agent-connect.ts';
import type { DirectMessageRoutesContext } from './direct-messages.ts';
import type { ParallelismCapView } from './task-routes-context.ts';

/**
 * What the workspace routes read instead of `createServer`'s closure.
 *
 * The split follows the one the task routes already use: everything here is
 * built once per server, and what only a request knows travels beside it in
 * `WorkspaceRouteRequest`. The difference from `TaskRoutesContext` is that a
 * board is where docs, agents and the client release meet, so this side
 * carries the doc store and the release directory the task side never needed.
 */
export interface WorkspaceRoutesContext {
  /** The board store — boards, their goals, their tasks and their agents. */
  taskStore: TaskStore;
  /** The registered root `folderPath` resolves to, when it is one of the
   *  board's (`board-socket-roots.ts`); else null. */
  leadBindRoot: (boardId: string, folderPath: string) => string | null;
  /** `repo` as the roots spell it, when the innermost root holding it is one
   *  of the board's; else null (`routes/lead-diff-scope.ts`). */
  leadDiffRepo: (boardId: string, repo: string) => string | null;
  /** The ydoc projection of the store, refreshed by hand after the writes
   *  that emit no store event (attach, unfile, archive-in-place). */
  taskProjection: TaskProjection;
  /** Doc store — a board's attached docs, its huddles and its diff reviews. */
  docStore: DocStore;
  /** The server-sent-event bus a voice frame is pushed down. */
  sse: SseBus;
  /** Per-person Home briefs and the read markers under them. */
  homeBriefs: HomeBriefStore;
  /** What each agent has asked to be told about. */
  agentWatches: AgentWatches;
  /** Share links and the board memberships redeeming one creates — who has
   *  access to a board, and at what level. */
  shareLinks: ShareLinks;
  /** The core room hosts, rechecked on every revoke (`collab-rooms.ts`). */
  collabRooms: CollabRooms;
  /** Which boards' sockets the collab core serves (`collab-core-switch.ts`). */
  collabCoreSwitch: CollabCoreSwitch;
  /** Files and applies access proposals (`share/access-proposals.ts`). */
  accessProposals: AccessProposals;
  /** Where a spoken request is routed and how its answer comes back. */
  voiceRouter: VoiceRouter;
  /** Request-to-answer times per board and agent (`voice-latency.ts`). */
  voiceLatency: VoiceLatency;
  /** The board mic's spoken reply: which setups run, and how long each
   *  made a person wait. */
  spokenRelay: SpokenReplyRelay;
  spokenTimings: SpokenTimings;
  /** The one-to-one messages between the board's people (`direct-messages.ts`). */
  directMessages: DirectMessageRoutesContext;
  /** A member's own agent: the banner's link and the revokes (`agent-connect.ts`). */
  agentConnect: AgentConnectRoutesContext;
  /** The board's chat with its lead: the log, and the answers it waits on. */
  leadChat: LeadChat;
  /** The photos and files people sent the board's lead. */
  leadChatFiles: LeadChatFiles;
  /** The lead's model and effort, and a person's pick of new ones. */
  leadModels: LeadModels;
  /** The meeting each board's lead chat is running. */
  leadChatMeetings: LeadChatMeetings;
  /** The board's lead in that meeting: its start and the room's lines. Null
   *  while the feed is off, which it is by default (`meetingLeadFeedEnabled`). */
  leadMeetingFeed: LeadMeetingFeed | null;
  /** The voice a line the lead says into a meeting is played in, or null
   *  when this server has none (the line still shows). */
  leadMeetingVoice: SpokenVoice | null;
  /** Holds a line the lead says into a meeting until the speaker finishes
   *  the thought (`lead-chat/lead-line-holds.ts`); null says it at once. */
  leadLineHolds?: LeadLineHolds | null;
  /** What the pages say about features this server's profile turned off. */
  featuresOff: FeaturesOff;
  /** Where each agent points, in its boards' presence rooms. */
  agentSpots: AgentSpots;
  /** Where the owner's attended tab is on each board, and moving it. */
  personPresence: PersonPresence;
  /** Whether this request speaks for `agentId`: on this machine, with its
   *  token (`auth/agent-token.ts`), the check the agent's own feed uses.
   *  `requireToken` holds a route to the token whatever the server's
   *  rollout flag says, for a route no tokenless client ever called. */
  authorizeAgent(
    req: Request,
    agentId: string,
    opts?: { requireToken?: boolean },
  ): AgentCallerVerdict;

  /** The data dir — load reports, the event log and huddle files hang off it. */
  dataDir: string;
  /** The published client's root, or null when this server publishes none.
   *  Only the attachments read touches it, to say which release is live. */
  clientReleaseRootDir: string | null;
  /** The unfiled-ask counters, read for the presence strip's per-agent
   *  number. Owner-only on the wire — see `handleWorkspaceAttachments`. */
  chatAudit: ChatAudit;

  /**
   * The two `ServerOptions` fields the routes below read, and no more.
   *
   * Structural on purpose: naming `ServerOptions` here would make routes/
   * import a type out of server.ts, which imports routes/ back. The fields
   * are copied rather than the object narrowed, so adding one is a decision
   * someone makes here.
   */
  opts: { premiseStaleAfterMs?: number; uptimeTickMs?: number };

  /** JSON response helper — status plus body, no CORS (the per-request
   *  wrapper in createServer adds that, because it knows the Origin). */
  j: (status: number, body: unknown) => Response;
  /** Parse a request body, answering null rather than throwing. */
  safeJson: (req: Request) => Promise<Record<string, unknown> | null>;
  /** Whether a string is shaped like a doc id at all. */
  isValidDocId: (s: string) => boolean;

  /** This server's externally reachable origin, as links are minted from. */
  externalBaseUrl: () => string;
  /** Decorate a doc's meta with the URL a person opens it at. */
  withReviewUrl: <T extends { docId: string; type: DocType; sourceUrl?: string }>(
    meta: T,
    precomputedHome?: string | null,
  ) => T & { reviewUrl?: string };
  /** One person's Home read: their brief, their queue and its coverage.
   *  Typed loosely because the routes only ever hand it straight to `j`. */
  /** `viewer`: the proven person reading, whose For you the brief's queue
   *  count must match. Absent counts the whole queue. */
  homePayload: (workspace: BoardWorkspace, person: string, now: number, viewer?: string) => unknown;
  /** The review items on a board, in the order Home shows them. */
  reviewItemsFor: (workspace: BoardWorkspace) => ReviewItemRow[];
  /** The board lead's rank on one of the board's rows, when one counts
   *  (`ReviewRanks.setBoard`). The board's queue puts ranked rows first. */
  boardRankOf?: (workspaceId: string, row: ReviewItemRow) => number | undefined;
  /** One person's "For you": the asks for them and their tag and reply
   *  rows (`home-pane.ts`, `for-you.ts`). */
  forYouFor: <T extends ReviewItemRow>(
    workspace: BoardWorkspace,
    viewer: string,
    items: T[],
  ) => { items: T[]; rows: ForYouRow[] };
  /** When each person last opened each thread (`thread-seen.ts`). */
  threadSeen: Pick<ThreadSeenStore, 'markSeen' | 'seenAt'>;
  /** Everybody a composer on this board may tag with @ (`addressees.ts`). */
  mentionTargetsFor: (boardId: string) => MentionTarget[];
  /**
   * The slow-load alarm every board load report is judged against.
   *
   * On the context rather than module state in the route, so a suite running
   * several servers in one process does not share one rate limiter — the
   * shape that makes a cooldown pass alone and fail in a suite.
   */
  slowLoadAlarm: SlowLoadAlarm;
  /** Every page's judged loads, server-wide, for the daily health check's
   *  slowest-per-page read (`page-loads.ts`). */
  pageLoads: PageLoadLog;
  /** Told when a board's own prompt words change, so an open prompts
   *  settings page re-reads (`page-nudges.ts`). */
  onBoardPromptsChanged?: (workspaceId: string) => void;
  /** How many builders the board may run, and who is holding the slots. */
  parallelismCapView: (
    workspaceId: string,
    excludeTaskId?: string,
  ) => ParallelismCapView | undefined;
  /** The board a doc belongs to, or null when none holds it. */
  resolveWorkspaceForDoc: (docId: string) => string | null;
  /**
   * EVERY board that holds a doc, set→board hop included — the same set the
   * live-doc events fan out over.
   *
   * Distinct from `resolveWorkspaceForDoc`, which answers ONE board and is
   * therefore the wrong question to ask about a doc two boards hold: a
   * request scoped to the second one is as legitimate as one scoped to the
   * first, and comparing against the single answer refuses it. Narrower than
   * `workspacesOfDoc` below, which is the SHARE-scoping resolver and includes
   * a member's grouping — that is who may reach the doc, not which boards
   * hold it.
   */
  boardsForDoc: (docId: string) => Set<string>;
  /** Sends an agent its queued comments (`parked-comments.ts`). */
  parkedComments: ParkedComments;
  /** File a doc under a board — the requested one, else the default — and
   *  answer which board it landed on. */
  fileUnderBoardWorkspace: (attachmentId: string, requested?: string) => string;
  /** Take a doc back off the default holding board once a real one has it. */
  unfileFromDefault: (attachmentId: string, keptBoardWorkspaceId: string) => void;
  /**
   * EVERY workspace an id belongs to, most specific first — the same resolver
   * the host guard's share scoping reads (`shareWorkspacesOf`).
   *
   * It is here so a route asking "may this member reach this doc?" asks the
   * question the GUARD would ask, rather than a second rule of its own. Two
   * rules that agree today drift apart later, and the one that drifts open is
   * a breach.
   */
  workspacesOfDoc: (docId: string) => string[];
  /**
   * Where this board's project files its meetings, or null when it has no
   * project or the project has not said.
   *
   * A function rather than the mount store itself, deliberately: the huddle
   * route needs exactly one fact — the folder, what it keeps, and the project
   * it belongs to — and handing it the whole mount table would put the host's
   * filesystem map inside a route whose other business is a doc.
   */
  meetingHomeFor: (workspaceId: string) => MeetingHomeResolution | null;
  /**
   * What this board's project has mounted, as the attaching session is told
   * it (`attach-mounts.ts`).
   *
   * Takes the request because a `local-only` project's folder NAMES stop at
   * the edge the same way its bytes do, and only the request says whether
   * this caller is on the box.
   */
  mountsBriefFor: (workspaceId: string, req: Request) => AttachMountsBrief;
  /** Whether this agent is confined (`middleware/confined-agent-door.ts`).
   *  The attach reads it: a confined agent claims no lead seat. */
  isConfinedAgent: (agentId: string) => boolean;
  /** Which attachment sets keep their files on this machine
   *  (`attachment-privacy.ts`). The folder bind writes it. */
  attachmentPrivacy: AttachmentPrivacyStore;
  /**
   * Is this doc withheld from THIS caller — a member of a local-only set,
   * asked for by a request that is not on the box? The review-item queue
   * reads it, so an ask on one of those files does not carry its name and
   * its quoted text off the machine by a door the path gate never sees.
   */
  docWithheldFrom: (req: Request, docId: string) => boolean;
  /** Whether a watch key still names something on this server. */
  watchKeyExists: (key: string) => boolean;
  /** The board's keep-moving verdicts (`keep-moving-verdict.ts`), read-only. */
  keepMovingVerdicts: {
    latest: (workspaceId: string) => KeepMovingVerdict | undefined;
    history: (workspaceId: string) => readonly KeepMovingVerdict[];
  };
}

/** A board's project, and what it decided about meetings. */
export interface MeetingHomeResolution {
  repoKey: string;
  /** POSIX, relative to the repo root. */
  relPath: string;
  /** The folder on disk, inside the checkout the project serves from. */
  abs: string;
  retention: MeetingRetention;
  gitignore: boolean;
}

/** What only this request knows. */
export interface WorkspaceRouteRequest {
  /**
   * The board this canonical path named, and the remainder under it —
   * resolved once by `middleware/workspace-scope.ts`, which has already
   * refused an unknown board and a member filed on a different one.
   *
   * `undefined` when the path is not under `/workspaces/<id>/…` at all, and
   * that is what makes the resolution structural rather than remembered: a
   * resource route matches through `matchRest`, so with no scope it has no
   * remainder to match and cannot answer. Read `scope.workspaceId` for the
   * board rather than a body field — the path is the argument now.
   */
  scope?: WorkspaceScope<BoardWorkspace>;

  req: Request;
  pathname: string;
  url: URL;
  /** The share target this request resolved to, or null for a member. Every
   *  route that refuses share visitors reads this and nothing else. */
  visitor: ShareTarget | null;
  /** The author this request is allowed to claim, from its body's `author`
   *  plus whatever the session, widget token or roster proves. */
  authorFor: (claimed: unknown) => User | undefined;
  /** The email Cloudflare Access verified for this request, or null when
   *  nothing proved one — the operator on their own machine, chiefly. */
  accessEmail: string | null;
  /** What this caller may DO on a board: `owner` or `member`. Resolved once
   *  by the admission gate; see `roleFor` there. */
  roleFor: (workspaceId: string) => BoardRole;
  /** The owner gate: `null` for the board's owner, the 403 for anyone else.
   *  `const denied = requireOwner(id); if (denied) return denied;` */
  requireOwner: (workspaceId: string) => Response | null;
  /** The PERSON this request proved, or null — read by the writes only the
   *  owner's own browser may make (`share/owner-proof.ts`). Optional so a
   *  caller that does not pass it fails closed. */
  provenIdentityFor?: () => IdentityRecord | null;
  /** The origin this request was served on; see `share/owner-proof.ts`. */
  requestOriginFor?: () => string;
  /** What this request proved about a person, for the spoken answer door
   *  (`review-items/answer-proof.ts`). Undefined proves nobody. */
  answerProof?: AnswerProofInputs;
  /** The board this request is that board's lead on (the admission gate's
   *  `leadBoard`, `middleware/lead-scope.ts`), or null/absent. */
  leadBoard?: string | null;
  /** The agent a board token or board socket proved (the admission gate's
   *  `boardAgent`), or null/absent. */
  boardAgent?: { agentId: string; boardId: string } | null;
}

/** Whether `rq` is the board's own lead and proved it is `agentId`: a board
 *  token names its agent, so no agent token is asked of it as well. */
export function leadProvedAs(rq: WorkspaceRouteRequest, boardId: string, agentId: string): boolean {
  return rq.leadBoard === boardId && rq.boardAgent?.agentId === agentId;
}

/**
 * The board delete's request. Nothing extra any more.
 *
 * It used to carry `deleteReview`, because the one DELETE fronted two stores
 * and needed the review destroy to fall through to. The canonical shape
 * addresses a review under the board that holds it, so that fall-through is
 * gone and so is the field — the alias stays as the name the chain calls.
 */
export type WorkspaceDeleteRequest = WorkspaceRouteRequest;
