import type { AgentWatches } from './agent-watches.ts';
/**
 * What `createServer` hands back: the bound port, the stores a test reads
 * through, the real passes a test drives instead of re-implementing them, and
 * `stop`.
 *
 * Lifted verbatim out of `server.ts`, which re-exports it, so a reader of the
 * handle does not have to open the composition root to find its shape.
 */
import type { AppStateRole } from './app-state/token.ts';
import type { ChatAudit } from './chat-audit.ts';
import type { CollabCorePath } from './collab-core-path.ts';
import type { CollabCoreSwitch } from './collab-core-switch.ts';
import type { CollabRooms } from './collab-rooms.ts';
import type { ConnectorHost } from './connector/host.ts';
import type { DispatchRegistry } from './dispatch-registry.ts';
import type { DispatchReportStore } from './dispatch-reports.ts';
import type { DocHistory } from './doc-history/recorder.ts';
import type { DocStore } from './doc-store.ts';
import type { FolderWatches } from './folder-watch.ts';
import type { Identities } from './identities.ts';
import type { ParkMigrationResult } from './park-migration.ts';
import type { NudgeTally } from './ready-nudge.ts';
import type { ShareLinks } from './share/share-links.ts';
import type { Shares } from './share/shares.ts';
import type { SharingGate } from './share/sharing-gate.ts';
import type { TaskProjection } from './task-projection.ts';
import type { FiredOccurrence } from './task-scheduler.ts';
import type { TaskStore } from './tasks.ts';
import type { WebhookLogEntry } from './webhooks.ts';

export interface ServerHandle {
  port: number;
  /** The app voice socket's tokens (`app-voice/token.ts`). Exposed so a test
   *  can mint one at a chosen time — an expired one, or one for another doc. */
  appVoice: {
    mint(workspaceId: string, docId: string, at?: number): { token: string; expiresAt: number };
  };
  /** The app state socket's tokens (`app-state/token.ts`), for the same
   *  reason: a test mints a read-only one without a share visitor's page. */
  appState: {
    mint(
      workspaceId: string,
      docId: string,
      viewer: string,
      role: AppStateRole,
    ): { token: string; expiresAt: number };
  };
  /** The board agent tokens a board socket session holds. Exposed so a test
   *  can send a route the bearer a walled lead's calls carry, with no MCP
   *  call in between. Nothing outside this process can reach it. */
  boardTokens: {
    mintHeld(agentId: string, boardId: string): { token: string };
  };
  docStore: DocStore;
  /** The board task store — workspaces, tasks, the transition gate. */
  tasks: TaskStore;
  /** The ydoc projection of the task store (ws:<id> board docs + task
   *  body docs). Exposed so tests can force a reassert. */
  projection: TaskProjection;
  /** Per-agent durable watch sets (agent-watches.ts). Exposed so tests can
   *  read the store the route wrote, not only the route's answer. */
  agentWatches: AgentWatches;
  /** The hosted MCP connector behind `/mcp` (connector/host.ts). Exposed so
   *  tests can read its tables and run its sweep. */
  connector: ConnectorHost;
  /** The chat-audit log — the daily audit's published counts AND the rows the
   *  Stop-hook note route writes live. Exposed for the same reason
   *  `agentWatches` is: the count a board shows is a store read, and a test
   *  that re-implemented the window would not be testing the window. */
  chatAudit: ChatAudit;
  /** The fleet address book (identities.ts) — people and agents. Exposed
   *  for the same reason `agentWatches` is. */
  identities: Identities;
  /** Open builder dispatches and their worktree watchers
   *  (dispatch-registry.ts). Exposed for the same reason `agentWatches` is. */
  dispatches: DispatchRegistry;
  /** The builders' closing reports (dispatch-reports.ts). Exposed for the same
   *  reason `dispatches` is. */
  dispatchReports: DispatchReportStore;
  /** The folders open pages are watching (folder-watch.ts). Exposed so a
   *  test can count them after the last page leaves. */
  folderWatches: FolderWatches;
  shares: Shares | null;
  /** The share-link store: links, members and each board's audience.
   *  Exposed so a test can name who a board admits without a person's
   *  browser, which is the only other door that may (`board-audience.ts`). */
  shareLinks: ShareLinks;
  /** The core room hosts every revoke rechecks (`collab-rooms.ts`). */
  collabRooms: CollabRooms;
  /** Which boards the collab core serves, and its room host over the doc
   *  store's docs. Exposed so a test can read which path a socket took. */
  collabCore: { switch: CollabCoreSwitch; path: CollabCorePath };
  /** History for the docs of boards on the core (`doc-history/recorder.ts`).
   *  Exposed so a test can read and restore versions; no route serves it. */
  docHistory: DocHistory;
  /** Hang up every websocket and SSE stream whose share is no longer live,
   *  and every widget door socket whose board token is dead. Runs on a 60s
   *  interval; exposed so tests exercise the real sweep. */
  sweepDeadShares: () => void;
  /**
   * The startup pass that moves rows off the removed `parked` state onto
   * triage plus a comment (park-migration.ts).
   *
   * A promise rather than a function, because it is fired once at start and
   * the handle's job is to let a caller AWAIT it. Without that a test — or a
   * boot-time reader — races a write that is already in flight, and the flake
   * would look like a migration that sometimes does not run.
   */
  parkMigration: Promise<ParkMigrationResult>;
  /** One pass of the ready-work wake (ready-nudge.ts). Runs on a 60s
   *  interval; exposed so tests exercise the real pass. */
  nudgeReadyWork: () => void;
  /** One pass of the stall wake (stall-nudge.ts). Runs on a 60s interval;
   *  exposed so tests exercise the real pass. */
  nudgeStalls: () => void;
  /** The same pass as the timer runs it: the cold docs it reads are loaded
   *  first, in slices, then the pass itself. */
  nudgeStallsTimed: () => Promise<void>;
  /** One pass of the scheduled-task loop (task-scheduler.ts), returning the
   *  occurrences it fired. Runs on a 30s interval; exposed for the same
   *  reason the two wakes are — a test drives the real pass. */
  runScheduler: () => FiredOccurrence[];
  /** One pass of the done-task archive (task-auto-archive.ts), returning the
   *  ids it archived. Runs every ten minutes; exposed so a test drives it. */
  archiveDoneTasks: () => Promise<string[]>;
  /**
   * The wake's own falsifiability counter — what it suppressed, by condition,
   * against what it actually delivered.
   *
   * Exposed on the handle so the number has a destination besides the stamp
   * file it is persisted in. It does not need a reader to be USEFUL, which is
   * the design: the verdict fires itself through the nudger's reporter when
   * the seven-day window closes. See `NUDGE_TALLY_WINDOW_MS` in
   * ready-nudge.ts for the stopping rule and who acts on it.
   */
  readyNudgeTally: () => NudgeTally;
  /** The external-access master switch — read/flip it without HTTP. */
  sharingGate: SharingGate;
  webhookLog: WebhookLogEntry[];
  stop: () => Promise<void>;
}
