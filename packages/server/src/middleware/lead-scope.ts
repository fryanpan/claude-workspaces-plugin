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
 *   the roots registered for the board, as the folder bind below is held;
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
 *   proxy lists for that board, as a bundle (`routes/git-fetch.ts`).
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

/** Every board an id belongs to, as `collabScope` asks it. */
type WorkspacesOf = (id: string) => string[];

const FOLDER_BIND_PATH = '/workspaces';
const BOARD_PATH = /^\/workspaces\/([^/]+)\/(.+)$/;
/** What a lead's hooks post about its own session. */
const AGENT_VERBS: readonly string[] = ['notes', 'prompts', 'mirror'];
/** What a lead does with a spoken request queued for it. */
const VOICE_VERBS: readonly string[] = ['answer', 'ack'];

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
  if (rest === 'docs') return m === 'GET' || m === 'POST';
  if (rest === 'attachments') return m === 'POST';
  if (rest === 'agents') return m === 'POST';
  if (rest === 'git/push') return machineVerbs && m === 'POST';
  if (rest === 'git/fetch') return machineVerbs && m === 'GET';
  if (/^git\/pushes\/[a-f0-9]{24}$/.test(rest)) return machineVerbs && m === 'GET';
  if (/^lead-chat\/files\/[^/]+$/.test(rest)) return m === 'GET';
  if (rest === 'person/show' || rest === 'person/watch') return m === 'POST';
  const parts = rest.split('/').map(decoded);
  if (parts.length !== 3 || m !== 'POST') return false;
  const [collection, id = '', verb] = parts;
  if (collection === 'docs' && (verb === 'content' || verb === 'move-file'))
    return onBoard(workspacesOf, id, boardId);
  if (collection === 'tasks' && verb === 'notes')
    return onBoard(workspacesOf, `task:${id}`, boardId);
  if (collection === 'agents') return AGENT_VERBS.includes(verb ?? '') && id !== '';
  if (collection === 'voice-queue') return VOICE_VERBS.includes(verb ?? '') && id !== '';
  if (collection === 'comment-queue') return verb === 'ack' && id !== '';
  if (collection === 'lead-chat') return id === 'meeting' && (verb === 'say' || verb === 'start');
  return false;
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
