/**
 * ── What each role may do at every address a board member can reach ──
 *
 * A board member is the owner, an editor, a commenter or a read-only member
 * (`share/board-access.ts`: `owner`, `edit`, `comment`, `view`). The route
 * table (`route-table-rows.ts`) says which addresses a member reaches at all:
 * the rows whose gate is share-visible. This file says, for each of those
 * rows and each method it answers, the lowest role that may make the request.
 *
 * - `view`: any member. Reads, and a member's own bookkeeping that reaches
 *   nobody else (marking an item seen, a read event, a page-load timing).
 * - `comment`: a commenter or above. Writing a comment, a reply or a message
 *   to another person.
 * - `edit`: an editor or above. Every change to a doc, task, goal or review
 *   item, and every message that reaches an agent.
 * - `owner`: the board's owner. The route also refuses a visitor itself; the
 *   rule here makes the refusal hold even if that check moved.
 *
 * DEFAULT DENY. `roleNeedFor` answers `deny` for an address no rule names,
 * and the admission gate refuses it (`request-admission.ts`). A row reaches a
 * member only through `shareScopeAllows`, which is built from the same table,
 * so a share-visible row added without a rule here is refused to every
 * member, and `test/role-rules-complete.test.ts` fails until it has one.
 *
 * Every other row (`trusted-local`, `loopback-only` and the rest) is the
 * owner's alone: the host guard refuses a member before any rule is read, and
 * `test/role-rules-enforced.test.ts` checks that it does.
 *
 * ADDING A ROUTE: give its row a rule here in the same commit, and answer the
 * "Roles respected" heading of `.claude/rules/security-review.md`.
 */
import { SHARE_VISIBLE_GATES } from './middleware/host-guard.ts';
import type { RouteEntry } from './route-table.ts';
import type { AccessRole } from './share/board-access.ts';

/** The lowest role a request needs. */
export type RoleNeed = 'view' | 'comment' | 'edit' | 'owner';

/** A rule per method, for one share-visible pattern. */
export type MethodRules = Readonly<Partial<Record<string, RoleNeed>>>;

const READ: MethodRules = { GET: 'view' };
const READ_HEAD: MethodRules = { GET: 'view', HEAD: 'view' };
const EDIT_POST: MethodRules = { POST: 'edit' };
const OWNER_POST: MethodRules = { POST: 'owner' };

/**
 * Every share-visible pattern, and its rule per method. Keyed by pattern, so
 * two rows naming one pattern with different methods (the threads GET and
 * POST) share one entry.
 */
export const ROUTE_ROLE_RULES: Readonly<Record<string, MethodRules>> = {
  // ── The signed-in person themselves ──
  '/api/auth/session': READ,
  // Ends the caller's own session and nobody else's.
  '/api/auth/logout': { POST: 'view' },
  // Names the person's own lead agent; reaches nobody else.
  '/api/auth/profile': { POST: 'view' },
  // A person's private conversation with their own lead agent: an agent reads it.
  '/api/me/messages': { GET: 'view', POST: 'edit' },
  '/api/meeting-engines': READ,

  // ── The app shell and its static files ──
  '/app/*': READ,
  '/apple-touch-icon.png': READ,
  '/favicon.ico': READ,
  '/icon-192.png': READ,
  '/icon-512.png': READ,
  '/icon.svg': READ,
  '/manifest.webmanifest': READ,
  '/widget.esm.js': READ,
  '/widget.iife.js': READ,
  '/widget.js': READ,
  '/widget/*': READ,

  // ── The board ──
  '/workspaces/:ws': READ,
  '/workspaces/:ws/activity': READ,
  '/workspaces/:ws/agents': READ,
  '/workspaces/:ws/embeds': READ,
  '/workspaces/:ws/events': READ,
  '/workspaces/:ws/events:stream': READ,
  '/workspaces/:ws/y': READ,
  '/workspaces/:ws/home': READ,
  // The board's Home instructions, which every member's Home reads.
  '/workspaces/:ws/home/instructions': { PUT: 'edit' },
  '/workspaces/:ws/home/read': { POST: 'view' },
  // The reader's own read marks for For you (`thread-seen.ts`).
  '/workspaces/:ws/home/seen': { POST: 'view' },
  '/workspaces/:ws/library': READ,
  '/workspaces/:ws/library/items': READ,
  // A page-load timing report about the member's own page.
  '/workspaces/:ws/load-reports': { GET: 'view', POST: 'view' },
  '/workspaces/:ws/manifest.webmanifest': READ,
  // Person-to-person messages; never queued for an agent (`direct-messages.ts`).
  '/workspaces/:ws/me/dm': { GET: 'view', POST: 'comment' },
  '/workspaces/:ws/me/events:stream': READ,
  // A member's own agent (`routes/agent-connect.ts`): making its link and
  // disconnecting it are the member's own, at any level; the agent's writes
  // are limited by the door (`middleware/agent-grant-limits.ts`).
  '/workspaces/:ws/me/agent-connect': { GET: 'view', POST: 'view', DELETE: 'view' },
  '/workspaces/:ws/agent-connections': READ,
  '/workspaces/:ws/agent-connections/:personId': { DELETE: 'owner' },
  '/workspaces/:ws/members': READ,
  // A composer's @ list: the board's members and agents (`addressees.ts`).
  '/workspaces/:ws/mentions': READ,
  '/workspaces/:ws/members/:email': { DELETE: 'owner' },
  '/workspaces/:ws/members/:email/role': OWNER_POST,
  '/workspaces/:ws/review-items': READ,
  '/workspaces/:ws/review-items/viewed': { POST: 'view' },
  '/workspaces/:ws/settings': { GET: 'view', PUT: 'owner' },
  '/workspaces/:ws/docs:attach': EDIT_POST,
  '/workspaces/:ws/huddles': EDIT_POST,
  '/workspaces/:ws/mockups/:docId': READ,
  '/workspaces/:ws/whiteboards/:docId': READ,

  // ── Apps: reading one is a view, anything sent to one is an edit ──
  '/workspaces/:ws/apps/:docId': { GET: 'view', HEAD: 'view', POST: 'edit' },
  '/workspaces/:ws/apps/:docId/*': {
    GET: 'view',
    HEAD: 'view',
    POST: 'edit',
    PUT: 'edit',
    PATCH: 'edit',
    DELETE: 'edit',
  },

  // ── Folder and diff reviews: every route here reads ──
  '/workspaces/:ws/attachments/:setId': READ,
  '/workspaces/:ws/attachments/:setId/context-file': { POST: 'view' },
  '/workspaces/:ws/attachments/:setId/editable-file': { POST: 'view' },
  '/workspaces/:ws/attachments/:setId/files': READ,
  '/workspaces/:ws/attachments/:setId/grouped': READ,
  '/workspaces/:ws/attachments/:setId/raw': READ_HEAD,
  '/workspaces/:ws/attachments/:setId/threads': READ,
  '/workspaces/:ws/attachments/:setId/tree': READ,

  // ── A doc ──
  '/workspaces/:ws/docs/:docId': READ,
  // A read event (`doc_open`, `read_session`) about the member's own reading.
  '/workspaces/:ws/docs/:docId/activity': { POST: 'view' },
  // An attached app's shared state. Any member, and a share visitor, may open
  // it and read; below edit it only listens (`socket-role-rules.ts`).
  '/workspaces/:ws/docs/:docId/app-state': READ,
  '/workspaces/:ws/docs/:docId/assets': EDIT_POST,
  '/workspaces/:ws/docs/:docId/assets/*': READ_HEAD,
  // A meeting's audio socket. Any member may open it; below edit it only
  // listens, because its frames are an edit (`socket-role-rules.ts`).
  '/workspaces/:ws/docs/:docId/audio': READ,
  '/workspaces/:ws/docs/:docId/components/*': READ_HEAD,
  '/workspaces/:ws/docs/:docId/content': READ,
  '/workspaces/:ws/docs/:docId/diff': READ,
  '/workspaces/:ws/docs/:docId/events:stream': READ,
  '/workspaces/:ws/docs/:docId/files/*': READ_HEAD,
  '/workspaces/:ws/docs/:docId/lead-presence': READ,
  '/workspaces/:ws/docs/:docId/map-key/*': READ,
  '/workspaces/:ws/docs/:docId/meeting-bot': READ,
  '/workspaces/:ws/docs/:docId/meetings': READ,
  '/workspaces/:ws/docs/:docId/meetings/:meetingId': READ,
  // Naming a voice in the notes: the audio socket's `name_speaker` needs edit too.
  '/workspaces/:ws/docs/:docId/meetings/:meetingId/speakers': EDIT_POST,
  // The invited names that menu offers: no wider than who may use them.
  '/workspaces/:ws/docs/:docId/meetings/:meetingId/attendees': { GET: 'edit' },
  '/workspaces/:ws/docs/:docId/status': READ,
  '/workspaces/:ws/docs/:docId/suggestions': READ,
  '/workspaces/:ws/docs/:docId/suggestions/:sid/accept': EDIT_POST,
  '/workspaces/:ws/docs/:docId/suggestions/:sid/reject': EDIT_POST,
  '/workspaces/:ws/docs/:docId/suggestions/resolve_all': EDIT_POST,
  '/workspaces/:ws/docs/:docId/tasks': READ,
  // The doc's socket. Which frames each role may send is `socket-role-rules.ts`.
  '/workspaces/:ws/docs/:docId/y': READ,

  // ── A doc's comment threads ──
  '/workspaces/:ws/docs/:docId/threads': { GET: 'view', POST: 'comment' },
  '/workspaces/:ws/docs/:docId/threads/by_find': { POST: 'comment' },
  '/workspaces/:ws/docs/:docId/threads/:threadId': READ,
  '/workspaces/:ws/docs/:docId/threads/:threadId/comments': { POST: 'comment' },
  '/workspaces/:ws/docs/:docId/threads/:threadId/edit-comment': { POST: 'comment' },
  '/workspaces/:ws/docs/:docId/threads/:threadId/reanchor': { POST: 'comment' },
  // Resolving retires the thread's review items and wakes the agents
  // watching it; reopening sends the work back. Both steer agents.
  '/workspaces/:ws/docs/:docId/threads/:threadId/resolve': EDIT_POST,
  '/workspaces/:ws/docs/:docId/threads/:threadId/reopen': EDIT_POST,
  // Releasing a commenter's held comments puts their words before agents.
  '/workspaces/:ws/docs/:docId/held/release': EDIT_POST,
  // Answering an ask is a decision an agent acts on, not a comment.
  '/workspaces/:ws/docs/:docId/threads/:threadId/answer': EDIT_POST,
  '/workspaces/:ws/docs/:docId/threads/:threadId/answer/undo': EDIT_POST,
  '/workspaces/:ws/docs/:docId/threads/:threadId/revise': EDIT_POST,
  '/workspaces/:ws/docs/:docId/threads/:threadId/promote': EDIT_POST,
  // The region verbs change the doc's text.
  '/workspaces/:ws/docs/:docId/threads/:threadId/insert_after': EDIT_POST,
  '/workspaces/:ws/docs/:docId/threads/:threadId/insert_blocks_after': EDIT_POST,
  '/workspaces/:ws/docs/:docId/threads/:threadId/rewrite_region': EDIT_POST,
  // An agent's own verbs; the thread routes refuse every visitor but a
  // board agent, which its own door scopes and which skips these rules.
  '/workspaces/:ws/docs/:docId/threads/:threadId/linked-items': OWNER_POST,
  '/workspaces/:ws/docs/:docId/threads/:threadId/progress': OWNER_POST,
  '/workspaces/:ws/docs/:docId/threads/:threadId/summary': OWNER_POST,
  '/workspaces/:ws/docs/:docId/threads/:threadId/withdraw': OWNER_POST,
  '/workspaces/:ws/docs/:docId/threads/:threadId/withdraw/undo': OWNER_POST,

  // ── Goals ──
  '/workspaces/:ws/goals/add': EDIT_POST,
  '/workspaces/:ws/goals/rename': EDIT_POST,
  '/workspaces/:ws/goals/reorder': EDIT_POST,
  '/workspaces/:ws/goals/:goalId/archive': EDIT_POST,
  '/workspaces/:ws/goals/:goalId/cascade': READ,
  '/workspaces/:ws/goals/:goalId/restore': EDIT_POST,

  // ── Tasks and their review items ──
  '/workspaces/:ws/tasks': { GET: 'view', POST: 'edit' },
  '/workspaces/:ws/tasks/:taskId/detail': READ,
  '/workspaces/:ws/tasks/:taskId/links': { GET: 'view', POST: 'edit', DELETE: 'edit' },
  '/workspaces/:ws/tasks/:taskId/after': EDIT_POST,
  '/workspaces/:ws/tasks/:taskId/answer': EDIT_POST,
  '/workspaces/:ws/tasks/:taskId/answer/undo': EDIT_POST,
  '/workspaces/:ws/tasks/:taskId/archive': EDIT_POST,
  '/workspaces/:ws/tasks/:taskId/assignee': EDIT_POST,
  '/workspaces/:ws/tasks/:taskId/body': EDIT_POST,
  '/workspaces/:ws/tasks/:taskId/due': EDIT_POST,
  '/workspaces/:ws/tasks/:taskId/evidence': EDIT_POST,
  '/workspaces/:ws/tasks/:taskId/goal': EDIT_POST,
  '/workspaces/:ws/tasks/:taskId/more-info': EDIT_POST,
  '/workspaces/:ws/tasks/:taskId/park': EDIT_POST,
  '/workspaces/:ws/tasks/:taskId/restore': EDIT_POST,
  '/workspaces/:ws/tasks/:taskId/title': EDIT_POST,
  '/workspaces/:ws/tasks/:taskId/transition': EDIT_POST,
  '/workspaces/:ws/tasks/:taskId/review-items': EDIT_POST,
  '/workspaces/:ws/tasks/:taskId/review-items/:itemId/answer': EDIT_POST,
  '/workspaces/:ws/tasks/:taskId/review-items/:itemId/more-info': EDIT_POST,
  '/workspaces/:ws/tasks/:taskId/review-items/:itemId/release': EDIT_POST,
  '/workspaces/:ws/tasks/:taskId/review-items/:itemId/revise': EDIT_POST,
  '/workspaces/:ws/tasks/:taskId/review-items/:itemId/withdraw': EDIT_POST,
  '/workspaces/:ws/tasks/:taskId/review-items/:itemId/withdraw/undo': EDIT_POST,
};

/**
 * The writes only a person makes, whatever their role: answering an ask, its
 * undo, and asking for more before answering. An agent acting for a member
 * (`middleware/agent-grant-limits.ts`) is refused every one of them, because
 * the agent that filed the ask would otherwise be answered by an agent.
 * Each is a row of the route table, which `test/agent-connect-hardening.test.ts`
 * checks; the review item's undo is trusted-local, so it has no rule above.
 */
export const PERSON_ONLY_ROUTES: readonly string[] = [
  '/workspaces/:ws/docs/:docId/threads/:threadId/answer',
  '/workspaces/:ws/docs/:docId/threads/:threadId/answer/undo',
  '/workspaces/:ws/tasks/:taskId/answer',
  '/workspaces/:ws/tasks/:taskId/answer/undo',
  '/workspaces/:ws/tasks/:taskId/more-info',
  '/workspaces/:ws/tasks/:taskId/review-items/:itemId/answer',
  '/workspaces/:ws/tasks/:taskId/review-items/:itemId/answer/undo',
  '/workspaces/:ws/tasks/:taskId/review-items/:itemId/more-info',
];

/**
 * Is this path one of `PERSON_ONLY_ROUTES`? Judged on the path's decoded
 * segments with empty ones dropped, so `answ%65r` or a doubled or trailing
 * slash is the same address as the plain spelling. A segment that decodes
 * to a slash stays one segment, as a router reading `:taskId` sees it.
 */
export function isPersonOnly(pathname: string): boolean {
  const got = pathname
    .split('/')
    .filter((s) => s !== '')
    .map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    });
  return PERSON_ONLY_ROUTES.some((pattern) => {
    const pat = pattern.split('/').filter((s) => s !== '');
    if (pat.length !== got.length) return false;
    return pat.every((seg, i) => (seg.startsWith(':') ? got[i] !== '' : seg === got[i]));
  });
}

/**
 * The widget door's own addresses (`middleware/widget-door.ts`) that no
 * share-visible row answers: the token probes, the voice recorder's socket and
 * one recording. The door admits only these and the doc and thread routes
 * above, so the two tables together rule every request the door lets in.
 */
export const WIDGET_DOOR_ROLE_RULES: Readonly<Record<string, MethodRules>> = {
  ...ROUTE_ROLE_RULES,
  '/api/auth/session': READ,
  '/api/auth/widget-session': READ,
  // Speaking to the page's agent: the words reach it as said, unheld.
  '/workspaces/:ws/docs/:docId/voice': { GET: 'edit' },
  '/workspaces/:ws/docs/:docId/voice-feedback/*': READ,
};

const RANK: Readonly<Record<AccessRole, number>> = { view: 0, comment: 1, edit: 2, owner: 3 };
const NEED_RANK: Readonly<Record<RoleNeed, number>> = { view: 0, comment: 1, edit: 2, owner: 3 };

/**
 * Whether `role` meets `need`. A role or a need this file does not know
 * meets nothing, so a value read off disk that is neither refuses.
 */
export function roleMeets(role: unknown, need: RoleNeed | 'deny'): boolean {
  if (need === 'deny') return false;
  if (typeof role !== 'string' || !Object.hasOwn(RANK, role)) return false;
  const want = NEED_RANK[need];
  if (want === undefined) return false;
  return RANK[role as AccessRole] >= want;
}

/**
 * Does this concrete path match this pattern? The host guard's shape
 * (`matchesInScope`): `:name` is one non-empty segment, and a trailing `*` is
 * one or more segments, an empty one included, so `/apps/<id>/` matches
 * `/apps/:docId/*` exactly as the guard admits it.
 */
function matches(pattern: string, path: string): boolean {
  const pat = pattern.split('/');
  const got = path.split('/');
  for (let i = 0; i < pat.length; i++) {
    const seg = pat[i] as string;
    if (seg === '*') return got.length > i;
    const here = got[i];
    if (here === undefined) return false;
    if (seg.startsWith(':')) {
      if (here === '') return false;
      continue;
    }
    if (seg !== here) return false;
  }
  return pat.length === got.length;
}

const NEED_ORDER: readonly RoleNeed[] = ['view', 'comment', 'edit', 'owner'];

/**
 * The role a member's request needs, or `deny` when no rule names it.
 *
 * Where two patterns match one path (a wildcard row and a literal one), the
 * stricter rule wins, so overlapping rows can only close.
 */
export function roleNeedFor(
  pathname: string,
  method: string,
  rules: Readonly<Record<string, MethodRules>> = ROUTE_ROLE_RULES,
): RoleNeed | 'deny' {
  let found: RoleNeed | null = null;
  for (const [pattern, byMethod] of Object.entries(rules)) {
    if (!matches(pattern, pathname)) continue;
    const need = byMethod[method];
    if (need === undefined) continue;
    if (!NEED_ORDER.includes(need)) return 'deny';
    if (found === null || NEED_RANK[need] > NEED_RANK[found]) found = need;
  }
  return found ?? 'deny';
}

/** Stamped on a refusal the admission gate gives, so a caller (and the
 *  enforcement test) can tell it from a handler's own check. */
export const ROLE_GATE = 'role-rules';

/** The refusal a member below `need` gets: the error code and a sentence. */
export function roleRefusalOf(
  role: unknown,
  need: RoleNeed | 'deny',
): {
  error: 'view_only' | 'comment_only' | 'owner_only' | 'no_role_rule';
  message: string;
} {
  if (need === 'deny') {
    return { error: 'no_role_rule', message: 'This address has no rule for board members.' };
  }
  // A narrow role hears about its own level first: that is what it can ask
  // the owner to change. An editor refused an owner-only route is told so.
  if (need === 'owner' && role !== 'view' && role !== 'comment') {
    return { error: 'owner_only', message: 'Only this board’s owner can do that.' };
  }
  if (role === 'comment') {
    return {
      error: 'comment_only',
      message: 'You can comment on this board. Ask its owner for edit access.',
    };
  }
  return {
    error: 'view_only',
    message: 'You can view this board. Ask its owner for more access.',
  };
}

/**
 * Every share-visible (method, pattern) pair with no rule, as `METHOD pattern`.
 * Empty when every address a member can reach says what each role may do.
 */
export function unruledRoutes(
  entries: readonly RouteEntry[],
  rules: Readonly<Record<string, MethodRules>> = ROUTE_ROLE_RULES,
): string[] {
  const missing: string[] = [];
  for (const entry of entries) {
    if (!SHARE_VISIBLE_GATES.has(entry.gate)) continue;
    for (const method of entry.methods) {
      const need = rules[entry.pattern]?.[method];
      if (need === undefined || !NEED_ORDER.includes(need)) {
        missing.push(`${method} ${entry.pattern}`);
      }
    }
  }
  return missing;
}

/** Every rule naming a (method, pattern) no share-visible row answers. */
export function staleRules(
  entries: readonly RouteEntry[],
  rules: Readonly<Record<string, MethodRules>> = ROUTE_ROLE_RULES,
): string[] {
  const answered = new Set<string>();
  for (const entry of entries) {
    if (!SHARE_VISIBLE_GATES.has(entry.gate)) continue;
    for (const method of entry.methods) answered.add(`${method} ${entry.pattern}`);
  }
  const stale: string[] = [];
  for (const [pattern, byMethod] of Object.entries(rules)) {
    for (const method of Object.keys(byMethod)) {
      if (!answered.has(`${method} ${pattern}`)) stale.push(`${method} ${pattern}`);
    }
  }
  return stale;
}
