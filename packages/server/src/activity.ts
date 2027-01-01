import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { DocMeta } from '@claude-workspaces/core';
import type { ActorKind } from './actor-identity.ts';
import { type EventDevice, stampEventOrigin } from './event-origin.ts';
import { serverGit } from './git-binary.ts';
import {
  gitBarred,
  hardenedGitArgs,
  hardenedGitEnv,
  noRepositoryAbove,
  readLine,
  repoOf,
} from './git-hardening.ts';
import { heldDrives } from './held-drives.ts';
import { tracked } from './held-sizes.ts';
import { realpathSync } from './real-path.ts';
import { syncWaits } from './sync-waits.ts';

/**
 * The "hands-on activity" event stream. One JSON object per line, append-only,
 * at `<dataDir>/activity.jsonl`. The Weekly Review agent reads this file and
 * analyzes it — the schema below is Bryan-mandated and must be honored exactly.
 *
 * Key design points the WR agent depends on:
 *   - `ts` is ALWAYS ISO-8601 UTC with a trailing `Z`, millisecond precision.
 *   - `eventId` is a deterministic hash of the event's identity so re-running
 *     the backfill is idempotent (never double-counts).
 *   - `read_session` events are interaction-bounded: their `durationMs` is the
 *     SUM of active-interaction spans, NOT (endTs - startTs). Idle time is
 *     excluded so a tab left open doesn't inflate reading hours.
 */

/**
 * `archive` / `unarchive` are review-lifecycle rows: a review was retired
 * (soft — its ydocs moved to `_archive`) or brought back, by whom and why.
 * Like `read_session` and `doc_open` they are LIVE-CAPTURE ONLY — a backfill
 * reconstructs events from ydoc contents, and nothing in a moved file records
 * who moved it. A consumer that buckets by type should expect them the same
 * way it expects the read-family rows.
 *
 * `edit_session` is one person's (or one agent's) run of edits to one doc's
 * body, closed after a quiet window — `edit-sessions.ts` writes it. Also
 * live-capture only: the `.ydoc` keeps the edits, not who typed them when.
 * It carries sizes and times, never the edited text.
 */
export type ActivityType =
  | 'comment'
  | 'reply'
  | 'resolve'
  | 'reopen'
  | 'read_session'
  | 'doc_open'
  | 'archive'
  | 'unarchive'
  | 'edit_session';

/** Re-exported so `Event`'s own shape stays readable from one import. */
export type { ActorKind };

export type DocKind = 'markdown' | 'mockup' | 'code';

export interface EventDocRepo {
  owner: string;
  name: string;
}

export interface EventDocProducedBy {
  agentId: string | null;
  sessionId: string | null;
  cwd: string | null;
}

export interface EventDoc {
  docId: string;
  sourceUrl: string | null;
  relPath: string | null;
  title: string | null;
  kind: DocKind;
  repo: EventDocRepo;
  producedBy: EventDocProducedBy;
}

export interface EventPayload {
  text?: string;
  wordCount?: number;
  scrollDepthPct?: number;
  maxScrollDepthPct?: number;
  durationMs?: number;
  sessionId?: string;
  startTs?: string;
  endTs?: string;
  interactionBounded?: boolean;
  /** archive / unarchive: the review that was retired or restored. */
  reviewId?: string;
  /** archive / unarchive: how many member docs moved. */
  memberCount?: number;
  /** archive: why, in the operator's words. */
  reason?: string;
  /** edit_session: `editor` is a person typing over the doc's live socket;
   *  `mcp` is an agent's edit tool, over REST. Never mixed in one session. */
  source?: 'editor' | 'mcp';
  /** edit_session: how many transactions the session coalesced. */
  editCount?: number;
  /** edit_session: Yjs struct units inserted and deleted — characters, for
   *  text; a block or a formatting mark counts one. */
  charsInserted?: number;
  charsDeleted?: number;
  /** edit_session: distinct top-level blocks whose existing content changed.
   *  A block created inside the session counts once something is typed into
   *  it in a later transaction. Absent for code docs, which have no blocks. */
  blocksTouched?: number;
}

export interface Event {
  eventId: string;
  /** ISO-8601 UTC with trailing 'Z', millisecond precision. */
  ts: string;
  type: ActivityType;
  actor: ActorKind;
  /** Absent when the persisted author carried no readable id/name. These were
   *  typed as required `string` and were never guaranteed to be either: an
   *  author is whatever some writer put in the CRDT, so `JSON.stringify` has
   *  been omitting these keys for such rows since they were written. Making
   *  them optional emits not one different byte — it stops the type asserting
   *  something the file on disk already contradicts. */
  actorId?: string;
  actorName?: string;
  isOwner: boolean;
  threadId?: string;
  doc: EventDoc;
  payload: EventPayload;
  /** The browser that caused the row. Absent for agent, server and backfill
   *  rows — see event-origin.ts. */
  device?: EventDevice;
  /** Rounded to ~1 km, only when that browser allowed location. */
  location?: { lat: number; lng: number };
}

/**
 * Render an epoch-ms timestamp (or a Date) as ISO-8601 UTC with a trailing
 * `Z` at millisecond precision. `Date.prototype.toISOString()` already does
 * exactly this, but routing every timestamp through one helper keeps the
 * contract impossible to violate by accident.
 */
export function toUtcIso(tsMs: number | Date): string {
  const d = typeof tsMs === 'number' ? new Date(tsMs) : tsMs;
  return d.toISOString();
}

/**
 * Stable, deterministic event id: sha256 hex (first 24 chars) over the
 * event's identity tuple — ts + actor + docId + type + threadId +
 * payload-digest. Re-running the backfill over the same source data produces
 * the same id, so the WR agent can dedupe a re-run without double-counting.
 *
 * `ts` is normalized to its UTC-Z form before hashing so two timestamps that
 * represent the same instant always hash identically.
 */
export function eventId(parts: {
  ts: string;
  actor: ActorKind;
  docId: string;
  type: ActivityType;
  threadId?: string | null;
  payloadDigest?: string;
}): string {
  const h = createHash('sha256');
  h.update(
    [
      parts.ts,
      parts.actor,
      parts.docId,
      parts.type,
      parts.threadId ?? '',
      parts.payloadDigest ?? '',
    ].join('\x00'),
  );
  return h.digest('hex').slice(0, 24);
}

/** Deterministic digest of a payload's stable identity-bearing fields. Used
 *  as the `payloadDigest` input to `eventId` so two events that differ only
 *  in volatile fields still collide (e.g. comment text identifies a comment
 *  event uniquely within a thread + timestamp). */
export function payloadDigest(input: string | undefined | null): string {
  if (!input) return '';
  return createHash('sha256').update(input).digest('hex').slice(0, 16);
}

const repoCache = tracked('activity.repoCache', new Map<string, EventDocRepo | null>());

/** The work tree's top folder as git names it, or null outside one. */
function askWorkTreeTop(dir: string): string | null {
  const res = syncWaits.time('git rev-parse (activity)', () =>
    spawnSync(serverGit(), hardenedGitArgs(['-C', dir, 'rev-parse', '--show-toplevel']), {
      env: hardenedGitEnv(),
      encoding: 'utf8',
    }),
  );
  return (res.status === 0 && res.stdout?.trim()) || null;
}

/** The same answer read from the files, starting no process. Null where git
 *  could say something else: no readable repository, a folder inside `.git`,
 *  or a config that moves or removes the work tree. */
function workTreeTop(dir: string): string | null {
  const repo = repoOf(dir);
  if (repo === null || repo === 'refused') return null;
  const at = realpathSync(dir);
  if (repo.gitDirs.some((d) => at === d || at.startsWith(`${d}/`))) return null;
  const gitDir = repo.gitDirs[0] ?? '';
  const common = repo.gitDirs.at(-1) ?? '';
  // What git itself requires before it takes a folder for a repository.
  const parts = [join(gitDir, 'HEAD'), join(common, 'objects'), join(common, 'refs')];
  if (!parts.every((p) => existsSync(p))) return null;
  // `worktree` anywhere, or any `bare` but `bare = false`.
  if (readLine(join(common, 'config'), /(worktree|bare(?!\s*=\s*false\b))/i, 65_536)) return null;
  return repo.top;
}

/**
 * Derive `{owner, name}` for a doc from its bound file. Walks to the git repo
 * root of the file's directory, reads `origin`'s remote URL, and parses the
 * owner/name out of it. Results are cached per directory (git shells out).
 *
 * For docs with no file on disk (mockups, no-file docs), the caller should
 * fall back to the binding workspace/cwd as the owner — see `deriveRepo`.
 */
function gitRepoFor(dir: string): EventDocRepo | null {
  if (repoCache.has(dir)) return repoCache.get(dir) ?? null;
  let result: EventDocRepo | null = null;
  // Asked again next time: not knowing just now is not worth keeping.
  if (heldDrives.held(dir) || gitBarred(dir)) return null;
  // Most docs' files are in no repository: that answer starts no process.
  if (noRepositoryAbove(dir)) {
    repoCache.set(dir, null);
    return null;
  }
  try {
    const read = workTreeTop(dir);
    let top = read ?? askWorkTreeTop(dir);
    if (top !== null) {
      const remote = syncWaits.time('git remote (activity)', () =>
        spawnSync(serverGit(), hardenedGitArgs(['-C', dir, 'remote', 'get-url', 'origin']), {
          env: hardenedGitEnv(),
          encoding: 'utf8',
        }),
      );
      if (remote.status === 0 && typeof remote.stdout === 'string' && remote.stdout.trim()) {
        result = parseRemote(remote.stdout.trim());
      }
      // Git says 2 for "no such remote". Any other failure may mean it does
      // not take this for a repository, so it is asked.
      if (read !== null && remote.status !== 0 && remote.status !== 2) top = askWorkTreeTop(dir);
      // No origin remote — fall back to the repo-root basename as the name,
      // owner from the root's parent basename (best-effort).
      if (!result && top !== null) {
        result = { owner: basename(dirname(top)), name: basename(top) };
      }
    }
  } catch {
    result = null;
  }
  repoCache.set(dir, result);
  return result;
}

/** Parse owner/name out of a git remote URL (ssh or https forms). */
export function parseRemote(remote: string): EventDocRepo | null {
  // git@github.com:owner/name.git  OR  https://github.com/owner/name(.git)
  const ssh = remote.match(/[:/]([^/:]+)\/([^/]+?)(?:\.git)?$/);
  if (ssh) {
    const owner = ssh[1];
    const name = ssh[2];
    if (owner && name) return { owner, name };
  }
  return null;
}

/**
 * Resolve the `repo` + `producedBy.cwd` for a doc. Prefers the git repo of the
 * doc's bound file; for mockup / no-file docs falls back to the binding
 * workspace/cwd (`owner` field) as the repo owner.
 */
export function deriveRepo(meta: {
  sourceUrl?: string;
  owner?: string;
  workspaceRoot?: string;
}): EventDocRepo {
  const fileDir = meta.sourceUrl?.startsWith('/') ? dirname(meta.sourceUrl) : undefined;
  if (fileDir && existsSync(fileDir)) {
    const repo = gitRepoFor(fileDir);
    if (repo) return repo;
  }
  // Fall back to workspaceRoot's git repo when present.
  if (meta.workspaceRoot && existsSync(meta.workspaceRoot)) {
    const repo = gitRepoFor(meta.workspaceRoot);
    if (repo) return repo;
  }
  // No file / no git: owner = binding cwd basename, name = best-effort.
  const ownerPath = meta.owner ?? meta.workspaceRoot ?? '';
  const ownerBase = ownerPath ? basename(ownerPath) : 'unknown';
  return { owner: ownerBase, name: ownerBase };
}

/** Map a DocMeta `type` onto the activity stream's `kind`. The activity
 *  schema only has markdown / mockup / code; the legacy `dev` surface is
 *  recorded as `mockup` (both are widget-injected running surfaces). */
export function docKindFor(type: DocMeta['type']): DocKind {
  if (type === 'markdown') return 'markdown';
  if (type === 'code') return 'code';
  return 'mockup';
}

/**
 * Build the `doc` block of an event from a doc's persisted meta. `producedBy`
 * captures {agentId, sessionId, cwd}: cwd = the doc's `owner` (the creating
 * MCP child's cwd); agentId = owner basename; sessionId = the persisted
 * producedBy.sessionId, else null (see DocMeta.producedBy — only populated
 * when attach_markdown / bind_folder were called with producedBy).
 */
export function buildEventDoc(meta: DocMeta): EventDoc {
  const repo = deriveRepo(meta);
  const cwd = meta.owner ?? meta.workspaceRoot ?? null;
  const agentId = meta.producedBy?.agentId ?? (cwd ? basename(cwd) : null);
  const sessionId = meta.producedBy?.sessionId ?? null;
  return {
    docId: meta.docId,
    sourceUrl: meta.sourceUrl ?? null,
    relPath: meta.relPath ?? null,
    title: meta.title ?? null,
    kind: docKindFor(meta.type),
    repo,
    producedBy: { agentId, sessionId, cwd },
  };
}

/** Hard cap on a single read-session's reported active duration (20 min).
 *  Mirrors the client tracker's cap; re-clamped server-side so a buggy or
 *  spoofed POST can't write an inflated duration into the WR agent's data. */
export const MAX_READ_SESSION_MS = 20 * 60_000;

/**
 * Sanitize a browser-supplied read-session payload before it's persisted:
 * clamp `durationMs` / `maxScrollDepthPct` to sane ranges. Mutates and returns
 * the same object. Non-numeric/absent fields are left untouched.
 */
export function clampReadPayload(payload: Event['payload']): Event['payload'] {
  if (typeof payload.durationMs === 'number' && Number.isFinite(payload.durationMs)) {
    payload.durationMs = Math.max(0, Math.min(payload.durationMs, MAX_READ_SESSION_MS));
  }
  if (typeof payload.maxScrollDepthPct === 'number' && Number.isFinite(payload.maxScrollDepthPct)) {
    payload.maxScrollDepthPct = Math.max(0, Math.min(payload.maxScrollDepthPct, 100));
  }
  return payload;
}

/** Absolute path of the activity log inside a data dir. */
export function activityLogPath(dataDir: string): string {
  return join(dataDir, 'activity.jsonl');
}

/**
 * Append one event as a single JSON line to `<dataDir>/activity.jsonl`,
 * creating the file (and dataDir) if missing. Append-only — never rewrites or
 * truncates. Failures are logged, not thrown: activity capture must never
 * break the action it's recording (a comment post, a read session).
 */
export function appendActivity(dataDir: string, event: Event): void {
  // Listeners get the row as it was written, with the browser that caused it.
  const stamped = stampEventOrigin(event);
  try {
    if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true });
    appendFileSync(activityLogPath(dataDir), `${JSON.stringify(stamped)}\n`);
  } catch (err) {
    console.error('[activity] append failed:', err);
  }
  for (const fn of listeners) {
    try {
      fn(dataDir, stamped);
    } catch (err) {
      console.error('[activity] listener failed:', err);
    }
  }
}

type ActivityListener = (dataDir: string, event: Event) => void;
const listeners = new Set<ActivityListener>();

/**
 * Hear each row as it is appended, live — the coach's feed (`coach/
 * stream.ts`). Keyed by data dir because one process can hold several
 * servers (the test suites do). A listener that throws is logged, never
 * the action being recorded. Returns the unsubscribe.
 */
export function onActivity(fn: ActivityListener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
