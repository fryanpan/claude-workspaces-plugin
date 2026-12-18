/**
 * What a lead may reach on its own board beyond what a board member may.
 *
 * A LEAD here is a caller the server has placed on one board itself, never a
 * person: a request on that board's own socket (`board-sockets.ts`), or the
 * board token the server holds for a session opened there
 * (`connector/board-token-lease.ts`, `BoardAgentTokens.isHeld`). Both are
 * processes of this user on this machine that the lead's sandbox profile let
 * reach one board. A share or collaboration visitor never reaches this file,
 * and `shareScopeAllows` is not widened by it.
 *
 * `collabScope` refuses these because a member is a reviewer, not an
 * operator; a lead is the board's operator, so on its own board it gets:
 *
 * - `GET /workspaces/<board>/docs` — the board's doc list (`list_docs`);
 * - `POST /workspaces/<board>/docs` — a markdown file bind
 *   (`attach_markdown`) onto that board. `routes/docs.ts` holds the file to
 *   the roots registered for the board, as the folder bind below is held. The
 *   same path takes a mock's HTML in the request (`attach_mockup`), kept in
 *   the server's own data directory; a path sent for a mock is refused and
 *   not read, and only a mock sent to this board is replaced
 *   (`routes/mockup-upload.ts`);
 * - `POST /workspaces/<board>/docs/<doc>/content` — a whole-doc rewrite
 *   (`set_doc_content`) of a doc on that board;
 * - `POST /workspaces/<board>/docs/<doc>/move-file` — `move_doc_file` on a
 *   doc on that board. A walled folder only takes `repoint`, and the new path
 *   must be one the lead may write (`routes/doc-file-move.ts`);
 * - `POST /workspaces` — a folder bind (`attach_folder`). The path names no
 *   board, so `routes/workspaces-create-read.ts` holds the body to it: the
 *   board must be the lead's, the folder one of the roots registered for it
 *   (`board-socket-roots.ts`), and a board create is refused;
 * - `POST /workspaces/<board>/attachments` — a diff review
 *   (`create_diff_review`) of a repository inside one of the board's roots;
 *   `routes/lead-diff-scope.ts` holds the body to it;
 * - `POST /workspaces/<board>/agents/<agent>/notes`, `…/prompts` and
 *   `…/mirror` — the plugin's Stop, PermissionDenied, UserPromptSubmit,
 *   MessageDisplay and PostToolBatch hooks, and `post_status`'s untargeted
 *   form;
 * - `POST /workspaces/<board>/voice-queue/<id>/answer` and `…/ack` —
 *   `answer_voice`, and the MCP child's receipt for a queued spoken request;
 *   the routes check the agent is on the board (`routes/workspace-attachments.ts`);
 * - `POST /workspaces/<board>/agents` — `attach_agent` and the MCP child's
 *   re-attach; the route attaches only the agent the board token names;
 * - `POST /workspaces/<board>/comment-queue/<id>/ack` — the MCP child's
 *   receipt for a queued comment; the route clears only a row addressed to
 *   the agent the board token names;
 * - `POST /workspaces/<board>/lead-chat/meeting/say` and `…/start` —
 *   `say_in_meeting` and `start_meeting`; both routes check the agent is the
 *   board's lead;
 * - `POST /workspaces/<board>/person/show` and `…/person/watch` —
 *   `show_person` and `watch_person`: take the owner's attended tab on that
 *   board somewhere, and hear where it lands. The room is the board's own,
 *   so neither reaches a tab on another board (`person-presence.ts`);
 * - `GET /workspaces/<board>/lead-chat/files/<id>` — `read_chat_attachment`:
 *   a photo or file a person sent this board's lead, which the lead's own
 *   walls keep it from reading on the server's disk;
 * - `POST /workspaces/<board>/tasks/<task>/notes` — `post_status` on a row
 *   of that board;
 * - `POST /workspaces/<board>/git/push` and `GET …/git/pushes/<id>` — a push
 *   of a bundle the lead made, through the server's credential, to a repo on
 *   that board's list (`routes/git-push.ts`). The lead sends objects, never
 *   a path, so the server reads nothing the lead can write;
 * - `GET /workspaces/<board>/git/fetch` — a branch of a repo the Mac's GitHub
 *   proxy lists for that board, as a bundle (`routes/git-fetch.ts`);
 * - `GET /workspaces/<board>/next` and `GET …/related-work` — `next_tasks` and
 *   `find_related_work`: what to work on, and what already covers a request.
 *   The second leaves out a doc's path on the server's disk;
 * - `POST /workspaces/<board>/agents/<agent>/heartbeat` and
 *   `DELETE …/agents/<agent>` — `heartbeat` and `leave_workspace`, for the
 *   agent the board token names and no other
 *   (`routes/workspace-attachments.ts`). Leaving does not move the lead seat;
 * - `PUT /workspaces/<board>/goals` — `set_goal_list`, the lead's own duty;
 * - `GET /workspaces/<board>/review-items/<item>` — where a review item lives.
 *   `revise_review_item`, `withdraw_review_item` and the thread verbs look
 *   their item up here first;
 * - `POST /workspaces/<board>/refs:backlinks` — `list_backlinks`, filtered to
 *   the board's own rows;
 * - `POST /workspaces/<board>/point` — `point_at`, for the agent the board
 *   token names: where this lead is working, shown to people on the board;
 * - `POST /workspaces/<board>/whiteboards` and `GET`/`POST …/docs/<doc>/whiteboard`
 *   — make, read and draw on a whiteboard. Board data; no file is named;
 * - `GET`/`POST /workspaces/<board>/library/folders`,
 *   `POST …/library/folders/<folder>/rename|move|archive|unarchive` and
 *   `PUT …/library/docs/<doc>/folder` — how the board sorts its own docs. No
 *   verb here touches a file;
 * - `PUT /workspaces/<board>/docs/<doc>/title`, `GET`/`PUT …/metadata` and
 *   `GET …/agent-components` — a doc's name, its front matter fields and the
 *   list of its components. The metadata write goes through the doc, as
 *   every doc edit a board token may make does;
 * - `GET /workspaces/<board>/attachments` — the archived list;
 *   `POST …/docs/<doc>/archive|unarchive` and
 *   `POST …/attachments/<set>/archive|unarchive` — retire finished work and
 *   bring it back. Nothing is deleted, and `routes/archive.ts` refuses
 *   anything that is also on another board, because archiving takes a doc off
 *   every board at once. An archived id is on no board until it is restored,
 *   so this file cannot check an unarchive; the workspace scope and the
 *   route do, from the record of where it was;
 * - `POST /workspaces/<board>/attachments/<set>/groups` —
 *   `set_attachment_groups`, the order a diff review is read in;
 * - `GET`/`POST /workspaces/<board>/dispatches/<task>/report` —
 *   `report_dispatch`, a builder's closing report on a row of that board. It
 *   names a PR and a commit and no path;
 * - `POST /workspaces/<board>/dispatches` and `DELETE …/dispatches/<task>` —
 *   `register_dispatch` and `close_dispatch`, for a row of that board. The
 *   builder is on the lead's machine, so a `worktreePath` is ignored and the
 *   server reads no folder for it (`routes/dispatch-and-notes.ts`). The list
 *   stays closed: it names every board's builders and their folders here.
 *
 * The binds and the rewrite have the server act on a file tree the lead
 * controls. That is safe because every read, listing and write under a
 * registered root goes through `tree-fs.ts`, which follows no link below the
 * root, takes a regular file with one name only, and writes through a temp
 * file renamed with no link allowed in either name.
 *
 * A LEAD BY THE SEAT is the third kind: a board token (`at2`/`at3`) whose
 * agent is the one holding the board's lead seat (`set_workspace_lead`,
 * `leadAgentId` on the workspace), presented through the edge or by the
 * hosted connector on an edge session's behalf, so a lead running off this
 * machine can work its board (`middleware/board-agent-door.ts`). Only a caller on this machine can move
 * the seat — a board token, edge or loopback, cannot reach `PUT …/lead` — so
 * the seat is the operator's word that this agent leads this board. It
 * reaches everything above EXCEPT the two verbs marked `machine`: the folder
 * bind `POST /workspaces` and `git/push` (with its status read and
 * `git/fetch`). Those routes themselves answer only a board's own socket, so opening it here would
 * reach a refusal. The folder bind is held to the board's roots exactly as
 * `attach_markdown` and the diff review are, so opening it would not widen
 * what the server reads; it stays closed as the conservative default until
 * a remote lead's flow needs it. Opening either is the `machineVerbs`
 * argument, not a second list. (`move-file` is listed above but its route
 * refuses any board token, so it stays closed to a lead by the seat too.)
 *
 * Each names its board in its first segment and is refused for any other.
 * The agent a notes path names is a claim, as it is over TCP: the hooks send
 * the session's display name, not the id a board token carries, and a note
 * lands only on this board. Anything not named here is refused, so a route
 * added later is closed to a lead until somebody decides otherwise.
 */

import type { ShareTarget } from './host-guard.ts';

/** Every board an id belongs to, as `collabScope` asks it. */
type WorkspacesOf = (id: string) => string[];

const FOLDER_BIND_PATH = '/workspaces';
const BOARD_PATH = /^\/workspaces\/([^/]+)\/(.+)$/;
/** What a lead and its hooks post about its own session. */
const AGENT_VERBS: readonly string[] = ['notes', 'prompts', 'mirror', 'heartbeat'];
/** What a lead does with a spoken request queued for it. */
const VOICE_VERBS: readonly string[] = ['answer', 'ack'];

/** Paths under the board that name no row, and the methods open on each. */
const BOARD_PATHS: ReadonlyMap<string, readonly string[]> = new Map([
  ['docs', ['GET', 'POST']],
  ['attachments', ['GET', 'POST']],
  ['agents', ['POST']],
  ['dispatches', ['POST']],
  ['person/show', ['POST']],
  ['person/watch', ['POST']],
  ['next', ['GET']],
  ['related-work', ['GET']],
  ['goals', ['PUT']],
  ['refs:backlinks', ['POST']],
  ['point', ['POST']],
  ['whiteboards', ['POST']],
  ['library/folders', ['GET', 'POST']],
]);

/** Verbs on one of the board's docs, and the methods open on each. */
const DOC_VERBS: ReadonlyMap<string, readonly string[]> = new Map([
  ['content', ['POST']],
  ['move-file', ['POST']],
  ['title', ['PUT']],
  ['metadata', ['GET', 'PUT']],
  ['whiteboard', ['GET', 'POST']],
  ['agent-components', ['GET']],
  ['archive', ['POST']],
]);

const FOLDER_VERB = /^library\/folders\/[^/]+\/(?:rename|move|archive|unarchive)$/;
const FOLDER_OF_DOC = /^library\/docs\/([^/]+)\/folder$/;

export function leadScopeAllows(
  pathname: string,
  method: string,
  boardId: string,
  workspacesOf: WorkspacesOf,
  /** False for a lead admitted through the edge: the folder bind and the
   *  push, which act on this machine's tree and credential, are refused. */
  machineVerbs = true,
): boolean {
  const m = method.toUpperCase();
  if (pathname === FOLDER_BIND_PATH) return machineVerbs && m === 'POST';
  const match = pathname.match(BOARD_PATH);
  if (!match || decoded(match[1] ?? '') !== boardId) return false;
  const rest = match[2] ?? '';
  const boardPath = BOARD_PATHS.get(rest);
  if (boardPath) return boardPath.includes(m);
  if (rest === 'git/push') return machineVerbs && m === 'POST';
  if (rest === 'git/fetch') return machineVerbs && m === 'GET';
  if (/^git\/pushes\/[a-f0-9]{24}$/.test(rest)) return machineVerbs && m === 'GET';
  if (/^lead-chat\/files\/[^/]+$/.test(rest)) return m === 'GET';
  if (/^review-items\/[^/]+$/.test(rest)) return m === 'GET';
  if (/^agents\/[^/]+$/.test(rest)) return m === 'DELETE';
  if (FOLDER_VERB.test(rest)) return m === 'POST';
  const closing = rest.match(/^dispatches\/([^/]+)$/);
  if (closing)
    return m === 'DELETE' && onBoard(workspacesOf, `task:${decoded(closing[1] ?? '')}`, boardId);
  const filed = rest.match(FOLDER_OF_DOC);
  if (filed) return m === 'PUT' && onBoard(workspacesOf, decoded(filed[1] ?? ''), boardId);
  const parts = rest.split('/').map(decoded);
  if (parts.length !== 3) return false;
  const [collection, id = '', verb = ''] = parts;
  if (collection === 'docs' && DOC_VERBS.has(verb))
    return DOC_VERBS.get(verb)?.includes(m) === true && onBoard(workspacesOf, id, boardId);
  if (collection === 'dispatches')
    return (
      verb === 'report' &&
      (m === 'GET' || m === 'POST') &&
      onBoard(workspacesOf, `task:${id}`, boardId)
    );
  if (m !== 'POST') return false;
  if (collection === 'docs') return verb === 'unarchive' && id !== '';
  if (collection === 'attachments') {
    if (verb === 'unarchive') return id !== '';
    return (verb === 'archive' || verb === 'groups') && onBoard(workspacesOf, id, boardId);
  }
  if (collection === 'tasks' && verb === 'notes')
    return onBoard(workspacesOf, `task:${id}`, boardId);
  if (collection === 'agents') return AGENT_VERBS.includes(verb) && id !== '';
  if (collection === 'voice-queue') return VOICE_VERBS.includes(verb) && id !== '';
  if (collection === 'comment-queue') return verb === 'ack' && id !== '';
  if (collection === 'lead-chat') return id === 'meeting' && (verb === 'say' || verb === 'start');
  return false;
}

/**
 * Whether a route must refuse this caller as a visitor: it is one, and it is
 * not the lead of `boardId`. A lead arrives as its board's visitor, so a
 * route opened above asks this in place of `if (visitor)`.
 */
export function isOutsider(
  visitor: ShareTarget | null,
  leadBoard: string | null | undefined,
  boardId: string | undefined,
): boolean {
  if (!visitor) return false;
  return boardId === undefined || leadBoard !== boardId;
}

function onBoard(workspacesOf: WorkspacesOf, id: string, boardId: string): boolean {
  const owners = workspacesOf(id);
  return Array.isArray(owners) && owners.includes(boardId);
}

function decoded(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}
