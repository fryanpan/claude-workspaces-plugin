import { listThreads, prose } from '@claude-workspaces/core';
import * as Y from 'yjs';
import { BoardRowSync, type RowSyncStats, sameJson } from './board-row-sync.ts';
import { isWorkspaceProjectionDoc } from './doc-ids.ts';
import type { DocStore, LiveDoc } from './doc-store.ts';
import { BOARD_LOAD_ORIGIN } from './event-origin.ts';
import { tracked } from './held-sizes.ts';
import { slimTaskRow } from './task-row-slim.ts';
import {
  projectGoalMeta,
  projectTask,
  projectWorkspaceFields,
  taskBodyDocId,
  taskIdOfBodyDoc,
} from './task-row.ts';

export {
  BODY_PROJECTION_LIMIT,
  projectTask,
  taskBodyDocId,
  taskIdOfBodyDoc,
} from './task-row.ts';
import {
  type OwnerKind,
  attachedAgentResolver,
  attachedAgentTest,
  resolveOwnerKind,
} from './task-owner.ts';
import type { PremiseNote } from './task-staleness.ts';
import {
  type AttachmentState,
  type BoardWorkspace,
  type GoalRow,
  type Task,
  type TaskStore,
  type TaskStoreEvent,
} from './tasks.ts';

/**
 * The session behind a task's owner: which one, when it was last heard from,
 * when it was last seen working, and what bundle it runs.
 *
 * Deliberately NOT the whole attachment. `endpoint` is host-machine data that
 * never leaves REST unredacted, and the rest is noise for the question this
 * answers — so the shape is the answer rather than the record.
 */
export interface OwnerSession {
  agentId: string;
  /** Last time the session SAID it was alive. */
  lastHeartbeat: number;
  /** Last time the server SAW it do something. The pair disagreeing is the
   *  usage-limit outage signature — one field cannot show it. */
  lastToolCallAt: number;
  state: AttachmentState;
  stateLabel: string;
  pluginVersion?: string;
}

/**
 * The session that TOOK a row, and when — the question `OwnerSession` cannot
 * answer.
 *
 * `ownerSession` is keyed on the owner, and `task_transition` never touches
 * `assignee`: a session that pulls a row off the queue and works it for hours
 * leaves the owner field exactly as it found it. So on 2026-08-17 two sessions
 * built two complete answers to the same ticket while every owner-keyed read
 * of that row honestly answered "nobody". This reads the other half — the
 * actor on the row's most recent move INTO `in-progress`, matched against the
 * board's roster.
 *
 * Same shape as `OwnerSession` plus `at`, and named field by field for the
 * same reason: `endpoint` is host-machine data that a spread would carry onto
 * every queue row the moment somebody adds a field.
 *
 * What it does NOT claim: that the session is still working THIS row. It says
 * a named session took it at a known moment and how recently the server has
 * seen that session at all. The reader decides what to do about it — this is
 * one-directional by construction and nothing here refuses a second taker.
 */
export interface ClaimSession extends OwnerSession {
  /** When the claim was made — the row's latest transition into in-progress. */
  at: number;
}

/**
 * Ydoc projection of the board task store (plan §3.3).
 *
 * The sidecar-backed TaskStore is the source of truth for everything the
 * system is accountable for; the `ws:<workspaceId>` doc's `tasks` and
 * `workspace` Y.Maps are a PROJECTION of it so the board renders in
 * realtime. Two rules make "only the server writes" true rather than
 * aspirational (§3.3, ultrareview):
 *
 *  - The server observes both maps and REVERTS any transaction whose Yjs
 *    origin is not its own (`PROJECTION_ORIGIN`). A client write — buggy or
 *    malicious — is reasserted away, and NO task.* event fires for it:
 *    events originate exclusively from store mutations, never from map
 *    observation.
 *  - On hydrate the sidecar is authoritative: the ws doc's .ydoc persists
 *    like any live doc, and `init()` reasserts the projection from the
 *    store after load, so a crash can't leave forged or stale board state
 *    standing.
 *
 * Task BODIES are EDITED in a deliberate exception to "tasks live in the
 * store": each body is a live collaborative doc in its own `task:<taskId>`
 * doc (no file binding), which is what makes every existing edit tool,
 * thread store, REST route, and SSE event apply unchanged (they're all
 * keyed by docId). The store's `body` string is a debounced SNAPSHOT of
 * that doc — a snapshot never re-seeds a live fragment, so fragment
 * identity (and every thread anchor in it) survives projection refreshes
 * and restarts.
 *
 * That snapshot IS projected (capped, see BODY_PROJECTION_LIMIT). It was
 * not, originally, and the cost was that a task read as a bare title and
 * "what is this for" meant navigating to a second page — the
 * store-has-it/surface-can't-show-it failure this codebase has hit before.
 * Note what this widens: the ws doc syncs to workspace-share visitors, and
 * Yjs is a state exchange with no per-connection projection, so a
 * description is now readable by anyone holding a workspace share.
 *
 * What the ws doc syncs is otherwise the §3.3 visitor-contract list:
 * titles, status, order, transitions with actor DISPLAY names (no ids),
 * token usage, goal text, and verbatim quote/answer
 * fields. AgentAttachment records never enter any ydoc.
 */

/** Yjs transaction origin for every projection write but the one a board
 *  doc gets as it loads (`BOARD_LOAD_ORIGIN`). Anything else touching the
 *  projected maps is foreign and gets reverted. */
export const PROJECTION_ORIGIN = 'task-projection';

/** The workspace board doc's docId. */
export function workspaceDocId(workspaceId: string): string {
  return `ws:${workspaceId}`;
}

export class TaskProjection {
  private docStore: DocStore;
  private tasks: TaskStore;
  private snapshotDebounceMs: number;
  /**
   * The board docs whose revert guard is wired — keyed to the ydoc, not
   * to the workspaceId. `docStore.getOrCreate` hands back a NEW Y.Doc whenever
   * the doc is no longer in the map (a `DELETE /api/docs/ws:<id>` drops
   * it), and a workspaceId-keyed "already wired" set then skips observing
   * the replacement: from that moment the board accepts and KEEPS arbitrary
   * client writes, silently, until the process restarts. Weak, so a board
   * evicted while nobody works on it leaves memory.
   */
  private wired = new WeakSet<Y.Doc>();
  /** The same rule for body docs: the ydocs whose snapshot observer is wired.
   *  A recreated doc re-arms rather than going quiet. Weak for `wired`'s
   *  reason: held by docId, every body ever loaded stayed in memory. */
  private bodyWired = new WeakSet<Y.Doc>();
  private snapshotTimers = tracked(
    'task-projection.snapshotTimers',
    new Map<string, ReturnType<typeof setTimeout>>(),
  );
  private off: (() => void) | null = null;
  /** Which rows each board doc was last written against — keyed to the ydoc
   *  for the reasons `wired` is: a recreated doc starts with a full pass. */
  private rowSync = new WeakMap<Y.Doc, BoardRowSync<Task>>();
  /** The change a board doc is being loaded for, while it loads: the rows it
   *  names, or null when it cannot say. Unset when a reader loads it. */
  private loadingFor: { workspaceId: string; rows: readonly string[] | null } | null = null;
  private clock: () => number;
  /** How much projecting has happened. Read by tests to prove an event
   *  re-projected nothing, which a timing could only suggest. */
  readonly rowStats: RowSyncStats = { rowsProjected: 0, fullPasses: 0, scopedPasses: 0 };

  constructor(opts: {
    docStore: DocStore;
    tasks: TaskStore;
    snapshotDebounceMs?: number;
    /** The clock the notes trim window is read against. Tests step it. */
    now?: () => number;
  }) {
    this.docStore = opts.docStore;
    this.tasks = opts.tasks;
    this.snapshotDebounceMs = opts.snapshotDebounceMs ?? 300;
    this.clock = opts.now ?? Date.now;
  }

  /** Wire everything up. Order matters on hydrate: the docs have already
   *  loaded whatever the .ydoc files held, so reasserting from the store
   *  here is what makes the sidecar authoritative for gated fields. */
  init(): void {
    this.recoverInterruptedDeletes();
    this.off = this.tasks.onEvent((ev) => this.onEvent(ev));
    for (const ws of this.tasks.listWorkspaces()) this.ensureWorkspace(ws.id);
  }

  /**
   * Undo the staging half of a delete that the process didn't live to
   * finish.
   *
   * A workspace delete renames its doc files aside before committing, so a
   * crash in that window leaves the state in `<docId>.ydoc.deleting` — which
   * hydration deliberately skips. Left alone, the body doc would come back
   * EMPTY on the next `getOrCreate`, and the only copy of the task's
   * discussion would sit in a file nothing reads.
   *
   * The board's continued existence is the discriminator, and it is the
   * reason this lives here rather than in DocStore: a staged file whose board
   * is GONE is the opposite case — post-commit litter, where restoring
   * would resurrect a doc belonging to nothing. So this restores only for
   * boards the store still has, and it runs before anything opens a doc.
   */
  private recoverInterruptedDeletes(): void {
    for (const ws of this.tasks.listWorkspaces()) {
      // Archived rows included: an archived task still OWNS a doc file, and
      // a recovery that skipped it would leave that file staged forever with
      // nothing left to notice.
      const taskIds = this.tasks.listTasks(ws.id, { includeArchived: true }).map((t) => t.id);
      this.unstageWorkspaceFiles(ws.id, taskIds);
    }
  }

  /** Flush pending body snapshots and unsubscribe. Call before the store's
   *  own stop() so the last keystrokes reach the sidecar. */
  stop(): void {
    this.off?.();
    this.off = null;
    for (const [docId, timer] of this.snapshotTimers) {
      clearTimeout(timer);
      this.snapshotNow(docId);
    }
    this.snapshotTimers.clear();
  }

  private onEvent(ev: TaskStoreEvent): void {
    const rows = rowsNamedBy(ev);
    // Nothing but the roster can have moved, and whoever next loads the board
    // reads that (`docLoaded`). Loading it here cost every heartbeat that
    // came after an eviction a whole-board pass.
    if (rows?.length === 0 && this.boardIsCold(ev.workspaceId)) return;
    this.ensureWorkspace(ev.workspaceId, rows);
    if (ev.type === 'task.created') this.ensureTaskBody(ev.task);
  }

  /**
   * The owner-kind reader the BOARD uses, for a route that wants to answer
   * the same question over REST.
   *
   * Agents cannot read the ydoc projection, so without this the resolved
   * kind is visible only in a browser — and an agent that declares an owner
   * has no way to confirm the declaration landed, nor to ask which rows the
   * board is drawing as "not recorded". A success response means "the call
   * didn't error"; this is what makes it mean something.
   *
   * Returns a closure so the workspace's roster is read ONCE per request
   * rather than once per row.
   */
  ownerKindReader(
    workspaceId: string,
    ownerIdOf: (task: Task) => string | undefined = (task) => this.tasks.ownerIdOf(task),
  ): (task: Task) => OwnerKind {
    const attached = this.tasks.listAttachments(workspaceId).map((a) => a.agentId);
    const isAttachedAgent = attachedAgentTest(attached);
    // The same roster, read by ID: an owner typed under a spelling only the
    // identity roster knows (a merged-away name, a display name the
    // attachment id shares nothing with) is still the attached agent when
    // both resolve to one id.
    const attachedIds = new Set(attached.map((id) => this.tasks.resolveAgentId(id) ?? id));
    return (task) => {
      const ownerId = ownerIdOf(task);
      return resolveOwnerKind(
        task.assignee,
        task.assigneeKind,
        (name) => isAttachedAgent(name) || (ownerId !== undefined && attachedIds.has(ownerId)),
      );
    };
  }

  /** `ownerIdOf`, asking the roster once per distinct owner: one pass over a
   *  board asks it twice per row, and a miss scans every identity. */
  private ownerIdReader(): (task: Task) => string | undefined {
    const seen = new Map<string, string | undefined>();
    return (task) => {
      const key = JSON.stringify([task.assigneeId, task.assignee]);
      if (!seen.has(key)) seen.set(key, this.tasks.ownerIdOf(task));
      return seen.get(key);
    };
  }

  /**
   * WHICH session holds this task, and what is known about it right now.
   *
   * The sibling of `ownerKindReader` and built the same way — one roster read
   * per request, closed over. That one answers what an owner IS; this one
   * answers who they ARE, which is the question a "last seen" line needs and
   * the one the board could not previously reach: the owner is a display name
   * and the attachment is an identity id, so the two never met.
   *
   * Fields are named one at a time rather than spread from the attachment.
   * `endpoint` is a host-machine fact with its own redaction rule
   * (`publicAttachment`), and a spread would carry it into every board read
   * the moment somebody adds a field — the private-meta lesson. An explicit
   * allow-list cannot leak a field that did not exist when it was written.
   *
   * Returns undefined for an owner no attachment vouches for, which includes
   * every person and every reserved owner. Absent means "no session to
   * name" — never "away", and never a guess.
   */
  ownerSessionReader(workspaceId: string): (task: Task) => OwnerSession | undefined {
    const attachments = this.tasks.listAttachments(workspaceId);
    const resolve = attachedAgentResolver(attachments);
    const byId = new Map(
      attachments.map((a) => [this.tasks.resolveAgentId(a.agentId) ?? a.agentId, a] as const),
    );
    return (task) => {
      const ownerId = this.tasks.ownerIdOf(task);
      const att = resolve(task.assignee) ?? (ownerId !== undefined ? byId.get(ownerId) : undefined);
      if (!att) return undefined;
      return {
        agentId: att.agentId,
        lastHeartbeat: att.lastHeartbeat,
        lastToolCallAt: att.lastToolCallAt,
        state: att.state,
        stateLabel: att.stateLabel,
        ...(att.pluginVersion !== undefined ? { pluginVersion: att.pluginVersion } : {}),
      };
    };
  }

  /**
   * WHO TOOK this row, from the row's own history rather than from its owner.
   *
   * Built like its two siblings — one roster read per request, closed over —
   * and keyed on the identity id directly, because a transition actor IS an
   * agent id (the MCP child attaches and transitions under one identity).
   * No display-name reconciliation is needed or wanted here: matching a
   * transition actor loosely would attribute a claim to the wrong session,
   * and a confident wrong name is worse than silence.
   *
   * Only `in-progress` rows, and only the LATEST claim: a row handed back and
   * retaken belongs to whoever took it last. Returns undefined when no
   * attachment vouches for the claimant — an actor the board has no record of
   * is a name, not a session, and this may only ever report sessions.
   */
  claimSessionReader(workspaceId: string): (task: Task) => ClaimSession | undefined {
    const roster = new Map(
      this.tasks.listAttachments(workspaceId).map((att) => [att.agentId, att]),
    );
    return (task) => {
      if (task.status !== 'in-progress') return undefined;
      let claim: Task['transitions'][number] | undefined;
      for (const t of task.transitions) if (t.to === 'in-progress') claim = t;
      if (!claim) return undefined;
      const att = roster.get(claim.by.id);
      if (!att) return undefined;
      return {
        agentId: att.agentId,
        lastHeartbeat: att.lastHeartbeat,
        lastToolCallAt: att.lastToolCallAt,
        state: att.state,
        stateLabel: att.stateLabel,
        at: claim.ts,
        ...(att.pluginVersion !== undefined ? { pluginVersion: att.pluginVersion } : {}),
      };
    };
  }

  /**
   * Make the workspace's board doc exist, guarded, and current. Safe to
   * call repeatedly — server.ts calls it from the create/attach routes
   * (which mutate the store without emitting events) and `onEvent` calls it
   * for everything else.
   */
  ensureWorkspace(workspaceId: string, rows: readonly string[] | null = null): void {
    this.refresh(workspaceId, rows);
  }

  /** The board's doc, loaded and guarded, and whether this call loaded it.
   *  `rows` is what the caller is about to write (see `wireBoard`). */
  private boardDoc(
    ws: BoardWorkspace,
    rows: readonly string[] | null,
  ): { doc: LiveDoc; loaded: boolean } {
    const outer = this.loadingFor;
    this.loadingFor = { workspaceId: ws.id, rows };
    try {
      const before = this.docStore.peek(workspaceDocId(ws.id))?.ydoc;
      const doc = this.docStore.getOrCreate(
        workspaceDocId(ws.id),
        { type: 'workspace', title: ws.name },
        // The `ws:` namespace is the server's; the projection is the server.
        { authority: 'server' },
      );
      // Already done by `docLoaded` when the server's load hook is wired.
      this.wireBoard(ws, doc.ydoc);
      return { doc, loaded: before !== doc.ydoc };
    } finally {
      this.loadingFor = outer;
    }
  }

  /**
   * Guard a board doc that just came into memory and bring it up to date, as
   * the server's own write. What the change that loaded it is about to write
   * is left to that change, so the doc history credits each to its author.
   */
  private wireBoard(ws: BoardWorkspace, ydoc: Y.Doc): void {
    if (this.wired.has(ydoc)) return;
    this.wired.add(ydoc);
    const guard = (_events: Y.YEvent<Y.AbstractType<unknown>>[], tr: Y.Transaction) => {
      if (tr.origin === PROJECTION_ORIGIN || tr.origin === BOARD_LOAD_ORIGIN) return;
      // A foreign transaction touched server-owned state (client writes
      // arrive with their websocket as the origin). Revert by reasserting
      // from the store. No task.* event fires — events come from store
      // mutations only, so a forged write is invisible to subscribers.
      this.refresh(ws.id);
    };
    ydoc.getMap('tasks').observeDeep(guard);
    ydoc.getMap('workspace').observeDeep(guard);
    // Re-arm body docs after a restart: state hydration ≠ binding
    // hydration, and without this the snapshot observer would be silently
    // missing on every rehydrated task doc.
    // Archived rows included — an archived task's discussion is still
    // readable, and its body doc has to be armed to stay that way.
    //
    // Only the bodies in memory, and the ones that do not exist yet. A
    // cold body is armed when it loads (`armLoadedBody`), so loading it
    // here bought nothing — and this branch runs whenever the board doc
    // comes back into memory, so it loaded every task body on the board
    // for its thirty minutes each time somebody opened the board or any
    // task moved on it.
    for (const t of this.tasks.listTasks(ws.id, { includeArchived: true })) {
      if (this.bodyNeedsEnsure(t.id)) this.ensureTaskBody(t);
    }
    const change = this.loadingFor?.workspaceId === ws.id ? this.loadingFor : null;
    this.writeBoard(ws, ydoc, {
      rows: null,
      origin: BOARD_LOAD_ORIGIN,
      held: change?.rows ?? [],
      // The board's own fields too, unless the change is to task rows alone.
      holdFields: change !== null && !change.rows?.every((id) => this.tasks.getTask(id)),
    });
  }

  /** Is the board's doc on disk and out of memory? */
  private boardIsCold(workspaceId: string): boolean {
    const docId = workspaceDocId(workspaceId);
    return this.docStore.peek(docId) === undefined && this.docStore.docExists(docId);
  }

  /**
   * A doc just came into memory: arm a body, or guard a board doc and bring
   * it up to date. The server calls this from the doc store's wire hook, so
   * every way of loading a board doc, a page's socket included, hands back
   * the current board.
   */
  docLoaded(doc: Pick<LiveDoc, 'docId' | 'ydoc'>): void {
    if (!isWorkspaceProjectionDoc(doc.docId)) {
      this.armLoadedBody(doc);
      return;
    }
    const ws = this.tasks.getWorkspace(doc.docId.slice(workspaceDocId('').length));
    if (ws) this.wireBoard(ws, doc.ydoc);
  }

  /**
   * Re-project one task's row after a verb that changed that task and nothing
   * else — the scoped twin of `ensureWorkspace`. A caller whose verb can touch
   * other rows must call `ensureWorkspace` instead: see board-row-sync.ts for
   * what the scoped pass checks and the one thing it cannot.
   */
  refreshTask(task: Pick<Task, 'id' | 'workspaceId'>): void {
    this.ensureWorkspace(task.workspaceId, [task.id]);
  }

  /** Every doc this projection owns for a workspace: the board, plus one
   *  body doc per task. The caller passes the ids because after the board
   *  is deleted the store can no longer enumerate them. */
  private workspaceDocIds(workspaceId: string, taskIds: string[]): string[] {
    return [...taskIds.map(taskBodyDocId), workspaceDocId(workspaceId)];
  }

  /**
   * Move every doc file a workspace owns out of the way, reversibly, and
   * report whether they all moved.
   *
   * This is the pre-commit half of the teardown, and it is staged rather
   * than deleted because the two failure modes pull in opposite directions:
   *  - orphan `.ydoc`s must not outlive the board (once the store entry is
   *    gone the id no longer resolves as a board, so nothing can come back
   *    for them, and they reload on every restart);
   *  - but a body doc is NOT derived state — it holds the task's discussion
   *    threads, which live nowhere else — so a delete that goes on to FAIL
   *    must be able to give everything back, including after a restart that
   *    lands in the middle.
   * A rename satisfies both. Unlinking satisfies only the first: a live
   * doc's state re-reaches disk on its next write, which may never come.
   *
   * Ask about the FILE, not the doc: `deleteDoc` logs a failed unlink and
   * still returns ok, and on a retry it answers 'not-found' without going
   * near the disk, because the first attempt took the doc out of memory.
   */
  stageWorkspaceFiles(workspaceId: string, taskIds: string[]): { ok: boolean } {
    let ok = true;
    for (const docId of this.workspaceDocIds(workspaceId, taskIds)) {
      if (!this.docStore.stagePersisted(docId)) ok = false;
    }
    return { ok };
  }

  /** Put every staged doc file back — the delete didn't commit. Runs over
   *  the whole set, including ids that never staged, because a partial
   *  failure leaves a partial staging. */
  unstageWorkspaceFiles(workspaceId: string, taskIds: string[]): void {
    for (const docId of this.workspaceDocIds(workspaceId, taskIds)) {
      this.docStore.unstagePersisted(docId);
    }
  }

  /**
   * Tear the live docs down. DESTRUCTIVE — a body doc's threads are gone
   * after this — so call it only once the board is out of the store, i.e.
   * once the delete has actually committed and nothing can still refuse.
   *
   * Cancel each snapshot timer BEFORE its doc goes: a debounced snapshot
   * firing afterwards would try to write body text back into a task that no
   * longer exists. `deleteDoc` re-purges the persisted file, which covers
   * anything a live doc rewrote between the purge above and here.
   */
  dropWorkspaceDocs(workspaceId: string, taskIds: string[]): void {
    for (const taskId of taskIds) {
      const docId = taskBodyDocId(taskId);
      const timer = this.snapshotTimers.get(docId);
      if (timer) clearTimeout(timer);
      this.snapshotTimers.delete(docId);
    }
    for (const docId of this.workspaceDocIds(workspaceId, taskIds)) {
      // force: a task body's discussion threads are part of what's being
      // deleted, so open ones are not a reason to refuse here — the refusal
      // that matters (open TASKS) already happened, before any of this.
      this.docStore.deleteDoc(docId, { force: true });
      // deleteDoc unlinks the LIVE path, which covers anything a doc
      // rewrote between the staging and here; the staged copy is the one
      // holding the state, and this is the point of no return for it.
      this.docStore.dropStaged(docId);
    }
  }

  /**
   * Reassert the projection from the store — diff-aware, so an in-sync map
   * is a no-op transaction and a foreign write is surgically overwritten.
   * Never touches task body docs.
   *
   * `rows` names the only task rows that can have changed; null (the default)
   * re-projects every row. The board's own fields are recomputed either way —
   * a handful of goals, and a named row may be a goal.
   */
  refresh(workspaceId: string, rows: readonly string[] | null = null): void {
    const ws = this.tasks.getWorkspace(workspaceId);
    if (!ws) return;
    const { doc, loaded } = this.boardDoc(ws, rows);
    // A load just wrote every row but the named ones.
    this.writeBoard(ws, doc.ydoc, {
      rows: loaded ? (rows ?? []) : rows,
      origin: PROJECTION_ORIGIN,
    });
  }

  /** One pass over a board's doc, in one transaction under `origin`. */
  private writeBoard(
    ws: BoardWorkspace,
    ydoc: Y.Doc,
    pass: {
      rows: readonly string[] | null;
      origin: string;
      /** Rows, and the board's own fields, the caller writes next. */
      held?: readonly string[];
      holdFields?: boolean;
    },
  ): void {
    const workspaceId = ws.id;
    const tasksMap = ydoc.getMap('tasks');
    const wsMap = ydoc.getMap('workspace');
    // The workspace's own agent roster, read once per refresh. `onEvent`
    // funnels every store event through `ensureWorkspace`, and agent.attached
    // / agent.detached are store events — so the derived half of an owner's
    // kind re-projects the moment the roster moves, rather than going stale
    // until something unrelated touches a task.
    const ownerIdOf = this.ownerIdReader();
    const ownerKindOf = this.ownerKindReader(workspaceId, ownerIdOf);
    // ARCHIVED ROWS ARE PROJECTED, deliberately, and the browser is what
    // leaves them out of the lanes (`taskVisible`). The alternative — dropping
    // them here — would mean the restore list, the ten-second Undo and the
    // "N archived" count all needed a REST round trip to draw something the
    // board already holds, and an archive would visibly evict the row from
    // under the toast offering to put it back.
    // …and every row rides out as a LIST row: the fields no list surface
    // reads leave it whatever its status. The reason the two are separate
    // steps: WHICH rows the board carries is the decision above, and HOW MUCH
    // of a row it carries is `slimTaskRow`, which names the reader behind each
    // field it drops. Projecting an archived row is what keeps the Undo toast
    // honest; projecting its body, its notes, its review items and the prose
    // on every transition is what made opening this board a 1.6 MB download.
    // The panel refetches when a reader opens one — see
    // `routes/task-detail.ts`.
    const now = this.clock();
    const attached = this.tasks.listAttachments(workspaceId).map((a) => a.agentId);
    let rowSync = this.rowSync.get(ydoc);
    if (!rowSync) {
      rowSync = new BoardRowSync<Task>(this.rowStats);
      this.rowSync.set(ydoc, rowSync);
    }
    // Each band rides out decorated with its goal ROW's status (and done
    // attribution), read through the store's public API. The board renders
    // bands from this array and nothing else, so a status only the store can
    // see would be the store-has-it/surface-can't-show-it bug for the very
    // field goal rows exist to record. Additive: a client that predates the
    // fields reads exactly the goals it read before.
    //
    // The row's OWNER rides the same way. No verb sets `GoalRow.assignee`
    // yet, so today every band goes out unowned — but the schema carries the
    // field ("the absence has to be representable so the surfaces can render
    // a vacancy"), the client draws an avatar for it, and a projection that
    // dropped it would break silently the day the first verb lands: the
    // store would say who owns the goal while the board kept saying nobody.
    // `ownerKind` resolves through the same roster rules a task's does; a
    // goal row declares no kind, so the roster and the reserved words decide.
    const isAttachedAgent = attachedAgentTest(attached);
    const goalRows = this.tasks.listGoalRows(workspaceId);
    // A goal's DESCRIPTION and its discussion, projected the way a task's are.
    //
    // The doc is brought into existence here rather than on a store event,
    // because there is no `goal.created` event to hang it on the way
    // `task.created` carries `ensureTaskBody` — and every goal write (the four
    // goals routes, the transition gate, hydrate) reaches this refresh, so
    // this is the one place that sees every goal that has ever existed.
    // Idempotent and cheap on the repeat: an existing doc is a map hit and
    // an already-wired observer is a reference compare.
    //
    // `bodyDocId` is projected even when the body is empty, because it is the
    // ADDRESS — the panel mounts its editor on it and the discussion is
    // fetched from it, both of which have to work on a goal nobody has
    // described yet. That is the difference between a body and a body doc.
    for (const r of goalRows) if (this.bodyNeedsEnsure(r.id)) this.ensureGoalBody(r);
    const goalMeta = new Map(
      goalRows.map((r) => [r.id, projectGoalMeta(r, this.commentCount(r.id), isAttachedAgent)]),
    );
    // Both halves of the map go out through the same projectors — the rows
    // through `projectTask`, the board's own fields through this. That is
    // what lets the sync-payload budget in
    // `packages/server/test/board-payload-budget.test.ts` measure the whole
    // frame: a field added to either one lands in the measurement instead of
    // arriving unmeasured.
    const wsFields: Record<string, unknown> = projectWorkspaceFields(ws, goalMeta);
    ydoc.transact(() => {
      rowSync.sync({
        tasksMap,
        rows: this.tasks.listTasks(workspaceId, { includeArchived: true }),
        named: pass.rows,
        ...(pass.held ? { held: pass.held } : {}),
        // Everything a row reads from outside itself that no event names:
        // which agents are attached, and the identity roster they and every
        // owner resolve through.
        roster: rosterSignature(attached, this.tasks.rosterRevision()),
        now,
        project: (t) =>
          slimTaskRow(projectTask(t, this.commentCount(t.id), ownerKindOf(t), ownerIdOf(t)), now),
      });
      if (pass.holdFields) return;
      for (const key of Array.from(wsMap.keys())) {
        if (!(key in wsFields)) wsMap.delete(key);
      }
      for (const [key, value] of Object.entries(wsFields)) {
        if (!sameJson(wsMap.get(key), value)) wsMap.set(key, value);
      }
    }, pass.origin);
  }

  /**
   * Make a task's live body doc exist and keep the store snapshot fresh.
   * The doc seeds ONCE from the stored snapshot — only while the fragment
   * is empty — so a restart rehydrates the .ydoc and the seed path stays
   * cold, preserving fragment identity and every thread anchor in it.
   */
  ensureTaskBody(task: Task): void {
    this.ensureBody(taskBodyDocId(task.id), task.title, task.body);
  }

  /** A body doc's ensure, for a task or a goal row alike. The seed is the
   *  row's own text going in, not an edit, so it never reaches the
   *  snapshot: the observer is armed after it, or skips it when the doc
   *  came in through `armLoadedBody` and was armed first. */
  private ensureBody(docId: string, title: string, body: string | undefined): void {
    this.seeding.add(docId);
    let doc: LiveDoc;
    try {
      doc = this.docStore.getOrCreate(
        docId,
        { type: 'markdown', title },
        // Likewise `task:` — a body doc is minted here or nowhere.
        { authority: 'server' },
      );
      if (prose.getProseFragment(doc.ydoc).length === 0 && body?.trim()) {
        this.docStore.docEdits.setDocContent(docId, body);
      }
    } finally {
      this.seeding.delete(docId);
    }
    this.armBody(docId, doc.ydoc);
  }

  /** Body docs `ensureBody` is creating or seeding right now. */
  private readonly seeding = tracked('task-projection.seeding', new Set<string>());

  /** Arm the snapshot observer on this instance of a body doc, once. */
  private armBody(docId: string, ydoc: Y.Doc): void {
    if (this.bodyWired.has(ydoc)) return;
    this.bodyWired.add(ydoc);
    prose.getProseFragment(ydoc).observeDeep(() => {
      if (!this.seeding.has(docId)) this.scheduleSnapshot(docId);
    });
  }

  /**
   * The same, for a GOAL row — `task:<goalId>`, deliberately the same prefix.
   *
   * Settled in the approved design against the ticket's `goal:<goalId>`
   * proposal: goal ids are `g-…` and task ids are `t-…`, so one namespace
   * holds both without collision, and reusing the prefix is what makes every
   * piece of body machinery apply unchanged — `isBoardOwnedDoc`, the prose edit
   * tools, the thread store, the SSE redactors, the doc routes. A second
   * prefix would have been an edit to each of them buying nothing a reader
   * could see.
   *
   * Shares `bodyWired`, and correctly: it is keyed on the doc instance, not
   * the row's kind. Two rows cannot claim one docId, so there is nothing for
   * the two kinds to collide over.
   */
  ensureGoalBody(goal: GoalRow): void {
    this.ensureBody(taskBodyDocId(goal.id), goal.title, goal.body);
  }

  /**
   * Make a task's body doc exist and hand back its docId — the entry point
   * for anything that wants to WRITE a body rather than react to one.
   *
   * DocStore are created lazily and re-armed by `ensureWorkspace`, so on a
   * process that hasn't served this workspace yet (i.e. after every deploy)
   * the doc for a task nobody has opened does not exist, and a write aimed
   * straight at the doc comes back 'not-found' — which reads as "no such
   * task" to the caller.
   */
  ensureBodyDoc(task: Task): string {
    this.ensureTaskBody(task);
    return taskBodyDocId(task.id);
  }

  /**
   * Push the body doc's text into the store snapshot NOW, instead of on the
   * debounce. A caller that rewrote a body and immediately reads the task
   * back (the MCP round trip does exactly this) would otherwise be handed
   * the pre-rewrite text and conclude the write failed.
   */
  flushBodySnapshot(taskId: string): void {
    const prev = this.snapshotTimers.get(taskBodyDocId(taskId));
    if (prev) clearTimeout(prev);
    this.snapshotTimers.delete(taskBodyDocId(taskId));
    this.snapshotNow(taskBodyDocId(taskId));
  }

  /**
   * How many comments the task's discussion holds, read from the body doc
   * where they actually live. Zero when the doc doesn't exist yet — the
   * common case, since a doc is created lazily and an empty one has no
   * threads either way.
   */
  /**
   * One task's row, projected IN FULL — the shape the board's ydoc used to
   * carry for every row, before `slimTaskRow` started sending them out as
   * list rows.
   *
   * Public because the detail route is the other half of that trim: the board
   * drops the panel-only fields off a row on the way to every reader, and
   * gets them back for the one reader who opens it. Built from the same
   * `projectTask` call as `refresh`, deliberately — a second spelling of a
   * row's fields is how the panel and the list start disagreeing about what a
   * ticket says.
   */
  projectRowInFull(workspaceId: string, task: Task): Record<string, unknown> {
    const ownerKindOf = this.ownerKindReader(workspaceId);
    return projectTask(
      task,
      this.commentCount(task.id),
      ownerKindOf(task),
      this.tasks.ownerIdOf(task),
    );
  }

  /** Read without loading: `refresh` asks it of every row on the board,
   *  and through `get` each ask loaded, bound and touched the body doc. */
  private commentCount(rowId: string): number {
    return this.docStore.peekCommentCount(taskBodyDocId(rowId));
  }

  /** Whether a row's body must be ensured now: it is in memory (arm it, a
   *  map hit) or it does not exist (mint and seed it). A body on disk and
   *  out of memory is left there; `armLoadedBody` arms it when it loads. */
  private bodyNeedsEnsure(rowId: string): boolean {
    const docId = taskBodyDocId(rowId);
    return this.docStore.peek(docId) !== undefined || !this.docStore.docExists(docId);
  }

  /**
   * A task or goal body just came into memory: arm its snapshot observer,
   * as `ensureTaskBody` would have. `docLoaded` calls this, so a body loaded
   * by anything — an editor, an MCP edit, a thread read — keeps the row's
   * snapshot current without the projection loading every body to be sure. A
   * body whose fragment is empty while its row holds text is seeded once the
   * load returns.
   */
  armLoadedBody(doc: Pick<LiveDoc, 'docId' | 'ydoc'>): void {
    const rowId = taskIdOfBodyDoc(doc.docId);
    // `ensureBody` arms what it creates itself, after its seed.
    if (!rowId || this.seeding.has(doc.docId)) return;
    if (this.bodyWired.has(doc.ydoc)) return;
    const goal = this.tasks.getGoalRow(rowId);
    const task = goal ? undefined : this.tasks.getTask(rowId);
    if (!goal && !task) return;
    this.armBody(doc.docId, doc.ydoc);
    if (prose.getProseFragment(doc.ydoc).length > 0 || !(goal ?? task)?.body?.trim()) return;
    // After the load returns: seeding writes through the store, which must
    // not run inside the hydrate that is still wiring this doc.
    queueMicrotask(() => {
      if (goal) this.ensureGoalBody(goal);
      else if (task) this.ensureTaskBody(task);
    });
  }

  /**
   * Every comment on the task, flattened across threads — the discussion the
   * pickup path has always dropped.
   *
   * Reads from memory only, and that is sound rather than lucky: `DocStore`
   * hydrates every `.ydoc` under the data dir at construction, so a task
   * whose body doc has ever held content is loaded. A doc that genuinely
   * does not exist has no threads either, so the empty answer is the true
   * one rather than a miss.
   *
   * Resolved threads are included deliberately. "The premise moved, here is
   * what is actually true" is exactly the note somebody resolves after
   * acting on it, and dropping it would hide the corrections most likely to
   * have been confirmed.
   */
  discussionNotes(taskId: string): PremiseNote[] {
    const doc = this.docStore.get(taskBodyDocId(taskId));
    if (!doc) return [];
    const notes: PremiseNote[] = [];
    for (const thread of listThreads(doc.ydoc)) {
      for (const c of thread.comments) {
        notes.push({ ts: c.ts, by: c.author?.name ?? 'unknown', text: c.text });
      }
    }
    return notes.sort((a, b) => a.ts - b.ts);
  }

  private scheduleSnapshot(docId: string): void {
    const prev = this.snapshotTimers.get(docId);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.snapshotTimers.delete(docId);
      this.snapshotNow(docId);
    }, this.snapshotDebounceMs);
    timer.unref?.();
    this.snapshotTimers.set(docId, timer);
  }

  private snapshotNow(docId: string): void {
    const doc = this.docStore.get(docId);
    if (!doc) return;
    const rowId = taskIdOfBodyDoc(docId);
    if (!rowId) return;
    try {
      const md = prose.serializeFragmentToMarkdown(prose.getProseFragment(doc.ydoc));
      // A GOAL's body lands in its own row. Tried task-first and goal-second
      // rather than branching on a `kind` lookup because that is the order the
      // ids make true: the two `updateBody*` calls are each a miss on the
      // other kind, so whichever answers is the row that exists.
      const goal = this.tasks.getGoalRow(rowId);
      if (goal) {
        if (!this.tasks.updateGoalBodySnapshot(rowId, md)) return;
        this.refresh(goal.workspaceId, [rowId]);
        return;
      }
      if (!this.tasks.updateBodySnapshot(rowId, md)) return;
      // The board renders the description from the projection, and
      // `updateBodySnapshot` deliberately fires no task.* event (body typing
      // is not board activity) — so without this push nothing would ever
      // refresh it and every board would show the description as of task
      // creation, forever. `refresh` is diff-aware, so an unchanged body
      // costs an empty transaction.
      const workspaceId = this.tasks.getTask(rowId)?.workspaceId;
      if (workspaceId) this.refresh(workspaceId, [rowId]);
    } catch (err) {
      console.error(`[projection] body snapshot failed for ${docId}:`, err);
    }
  }
}

/** Null when the identity roster cannot say whether it moved. */
function rosterSignature(attached: readonly string[], revision: string | null): string | null {
  return revision === null ? null : `${revision}\n${attached.join('\n')}`;
}

/**
 * The task rows an event says moved, or null when it cannot say.
 *
 * `agent.*` events name no row: what they can change is the roster, which the
 * row sync compares for itself. A per-row event names its row — including the
 * per-row events a goal cascade or a band edit emits for each task it moved,
 * after the head event for the goal itself. Everything else re-projects the
 * board.
 */
export function rowsNamedBy(ev: TaskStoreEvent): readonly string[] | null {
  if (ev.type.startsWith('agent.')) return [];
  if (ev.type.startsWith('workspace.')) return null;
  const taskId = (ev as { taskId?: unknown }).taskId;
  return typeof taskId === 'string' ? [taskId] : null;
}
