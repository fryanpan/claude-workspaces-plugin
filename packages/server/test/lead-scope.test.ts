/**
 * `middleware/lead-scope.ts` on its own: what a lead on Harborlight reaches
 * beyond a member's scope, and that each of those is refused for Riverbend.
 * The server-level cases, over a real socket and a held token, are
 * `board-socket-lead.test.ts`.
 */
import { describe, expect, it } from 'bun:test';
import { boardAgentScopeAllows } from '../src/middleware/board-agent-door.ts';
import { boardSocketScopeAllows } from '../src/middleware/board-socket-door.ts';
import { leadScopeAllows } from '../src/middleware/lead-scope.ts';

const HARBORLIGHT = 'w-harbor';
const RIVERBEND = 'w-river';
/** Docs and rows: one on each board. */
const owners: Record<string, string[]> = {
  'harbor-plan': [HARBORLIGHT],
  'river-plan': [RIVERBEND],
  'task:t-harbor': [HARBORLIGHT],
  'task:t-river': [RIVERBEND],
  'harbor-set': [HARBORLIGHT],
  'river-set': [RIVERBEND],
};
const workspacesOf = (id: string) => owners[id] ?? [];
const allows = (path: string, method: string) =>
  leadScopeAllows(path, method, HARBORLIGHT, workspacesOf);

/** One path under the board, on each of the two. */
const bothBoards = (method: string, rest: string): Array<[string, string, string]> => [
  [method, `/workspaces/${HARBORLIGHT}/${rest}`, `/workspaces/${RIVERBEND}/${rest}`],
];

/** Each new path, on Harborlight and the same path on Riverbend. */
const CASES: Array<[string, string, string]> = [
  [
    'GET',
    `/workspaces/${HARBORLIGHT}/lead-chat/files/lf-AAAAaaaaBBBB`,
    `/workspaces/${RIVERBEND}/lead-chat/files/lf-AAAAaaaaBBBB`,
  ],
  ['GET', `/workspaces/${HARBORLIGHT}/docs`, `/workspaces/${RIVERBEND}/docs`],
  // A file bind; `routes/docs.ts` holds the file to the board's roots.
  ['POST', `/workspaces/${HARBORLIGHT}/docs`, `/workspaces/${RIVERBEND}/docs`],
  [
    'POST',
    `/workspaces/${HARBORLIGHT}/docs/harbor-plan/content`,
    `/workspaces/${RIVERBEND}/docs/river-plan/content`,
  ],
  // `move_doc_file`; `routes/doc-file-move.ts` holds the new path to the board's roots.
  [
    'POST',
    `/workspaces/${HARBORLIGHT}/docs/harbor-plan/move-file`,
    `/workspaces/${RIVERBEND}/docs/river-plan/move-file`,
  ],
  [
    'POST',
    `/workspaces/${HARBORLIGHT}/agents/Harborlight%20Lead/notes`,
    `/workspaces/${RIVERBEND}/agents/Harborlight%20Lead/notes`,
  ],
  [
    'POST',
    `/workspaces/${HARBORLIGHT}/agents/Harborlight%20Lead/prompts`,
    `/workspaces/${RIVERBEND}/agents/Harborlight%20Lead/prompts`,
  ],
  [
    'POST',
    `/workspaces/${HARBORLIGHT}/agents/Harborlight%20Lead/mirror`,
    `/workspaces/${RIVERBEND}/agents/Harborlight%20Lead/mirror`,
  ],
  [
    'POST',
    `/workspaces/${HARBORLIGHT}/tasks/t-harbor/notes`,
    `/workspaces/${RIVERBEND}/tasks/t-river/notes`,
  ],
  ['POST', `/workspaces/${HARBORLIGHT}/git/push`, `/workspaces/${RIVERBEND}/git/push`],
  ['GET', `/workspaces/${HARBORLIGHT}/git/fetch`, `/workspaces/${RIVERBEND}/git/fetch`],
  // The voice verbs: `answer_voice`, the queued request's receipt, `say_in_meeting`.
  [
    'POST',
    `/workspaces/${HARBORLIGHT}/voice-queue/lc-1/answer`,
    `/workspaces/${RIVERBEND}/voice-queue/lc-1/answer`,
  ],
  [
    'POST',
    `/workspaces/${HARBORLIGHT}/voice-queue/lc-1/ack`,
    `/workspaces/${RIVERBEND}/voice-queue/lc-1/ack`,
  ],
  [
    'POST',
    `/workspaces/${HARBORLIGHT}/lead-chat/meeting/say`,
    `/workspaces/${RIVERBEND}/lead-chat/meeting/say`,
  ],
  // The lead starts its board's meeting (`start_meeting`), and moves and hears
  // the owner's attended tab there (`show_person`, `watch_person`).
  [
    'POST',
    `/workspaces/${HARBORLIGHT}/lead-chat/meeting/start`,
    `/workspaces/${RIVERBEND}/lead-chat/meeting/start`,
  ],
  ['POST', `/workspaces/${HARBORLIGHT}/person/show`, `/workspaces/${RIVERBEND}/person/show`],
  ['POST', `/workspaces/${HARBORLIGHT}/person/watch`, `/workspaces/${RIVERBEND}/person/watch`],
  // `attach_agent`, and the receipt for a comment queued for the lead; the
  // routes hold both to the agent the board token names.
  ['POST', `/workspaces/${HARBORLIGHT}/agents`, `/workspaces/${RIVERBEND}/agents`],
  [
    'POST',
    `/workspaces/${HARBORLIGHT}/comment-queue/cq-1/ack`,
    `/workspaces/${RIVERBEND}/comment-queue/cq-1/ack`,
  ],
  // A diff review; `routes/lead-diff-scope.ts` holds the repo to the board's roots.
  ['POST', `/workspaces/${HARBORLIGHT}/attachments`, `/workspaces/${RIVERBEND}/attachments`],
  [
    'GET',
    `/workspaces/${HARBORLIGHT}/git/pushes/${'a'.repeat(24)}`,
    `/workspaces/${RIVERBEND}/git/pushes/${'a'.repeat(24)}`,
  ],
  // The rest of the board's tools; `seat-lead-every-tool.test.ts` names each.
  ...bothBoards('GET', 'next'),
  ...bothBoards('GET', 'related-work'),
  ...bothBoards('PUT', 'goals'),
  ...bothBoards('POST', 'refs:backlinks'),
  ...bothBoards('POST', 'point'),
  ...bothBoards('POST', 'whiteboards'),
  ...bothBoards('GET', 'library/folders'),
  ...bothBoards('POST', 'library/folders'),
  ...bothBoards('POST', 'library/folders/f-1/rename'),
  ...bothBoards('POST', 'library/folders/f-1/unarchive'),
  ...bothBoards('GET', 'attachments'),
  ...bothBoards('GET', 'review-items/r-1'),
  ...bothBoards('POST', 'agents/agent-alice/heartbeat'),
  ...bothBoards('DELETE', 'agents/agent-alice'),
  [
    'PUT',
    `/workspaces/${HARBORLIGHT}/docs/harbor-plan/title`,
    `/workspaces/${RIVERBEND}/docs/river-plan/title`,
  ],
  [
    'GET',
    `/workspaces/${HARBORLIGHT}/docs/harbor-plan/metadata`,
    `/workspaces/${RIVERBEND}/docs/river-plan/metadata`,
  ],
  [
    'PUT',
    `/workspaces/${HARBORLIGHT}/docs/harbor-plan/metadata`,
    `/workspaces/${RIVERBEND}/docs/river-plan/metadata`,
  ],
  [
    'GET',
    `/workspaces/${HARBORLIGHT}/docs/harbor-plan/whiteboard`,
    `/workspaces/${RIVERBEND}/docs/river-plan/whiteboard`,
  ],
  [
    'POST',
    `/workspaces/${HARBORLIGHT}/docs/harbor-plan/whiteboard`,
    `/workspaces/${RIVERBEND}/docs/river-plan/whiteboard`,
  ],
  [
    'GET',
    `/workspaces/${HARBORLIGHT}/docs/harbor-plan/agent-components`,
    `/workspaces/${RIVERBEND}/docs/river-plan/agent-components`,
  ],
  [
    'POST',
    `/workspaces/${HARBORLIGHT}/docs/harbor-plan/archive`,
    `/workspaces/${RIVERBEND}/docs/river-plan/archive`,
  ],
  [
    'POST',
    `/workspaces/${HARBORLIGHT}/docs/harbor-plan/unarchive`,
    `/workspaces/${RIVERBEND}/docs/river-plan/unarchive`,
  ],
  [
    'POST',
    `/workspaces/${HARBORLIGHT}/attachments/harbor-set/archive`,
    `/workspaces/${RIVERBEND}/attachments/river-set/archive`,
  ],
  [
    'POST',
    `/workspaces/${HARBORLIGHT}/attachments/harbor-set/unarchive`,
    `/workspaces/${RIVERBEND}/attachments/river-set/unarchive`,
  ],
  [
    'POST',
    `/workspaces/${HARBORLIGHT}/attachments/harbor-set/groups`,
    `/workspaces/${RIVERBEND}/attachments/river-set/groups`,
  ],
  [
    'GET',
    `/workspaces/${HARBORLIGHT}/dispatches/t-harbor/report`,
    `/workspaces/${RIVERBEND}/dispatches/t-river/report`,
  ],
  [
    'POST',
    `/workspaces/${HARBORLIGHT}/dispatches/t-harbor/report`,
    `/workspaces/${RIVERBEND}/dispatches/t-river/report`,
  ],
  ...bothBoards('POST', 'dispatches'),
  [
    'DELETE',
    `/workspaces/${HARBORLIGHT}/dispatches/t-harbor`,
    `/workspaces/${RIVERBEND}/dispatches/t-river`,
  ],
  [
    'PUT',
    `/workspaces/${HARBORLIGHT}/library/docs/harbor-plan/folder`,
    `/workspaces/${RIVERBEND}/library/docs/river-plan/folder`,
  ],
];

describe('leadScopeAllows', () => {
  it('reaches each lead path on its own board, and none of them on another', () => {
    for (const [method, own, other] of CASES) {
      expect(allows(own, method), own).toBe(true);
      expect(allows(other, method), other).toBe(false);
    }
  });

  it('refuses another board’s row spelled under its own board', () => {
    expect(allows(`/workspaces/${HARBORLIGHT}/tasks/t-river/notes`, 'POST')).toBe(false);
  });

  it('reaches the folder bind path, which names no board; the route holds its body', () => {
    expect(allows('/workspaces', 'POST')).toBe(true);
    expect(allows('/workspaces', 'GET')).toBe(false);
  });

  it('refuses a rewrite of another board’s doc spelled under its own board', () => {
    expect(allows(`/workspaces/${HARBORLIGHT}/docs/river-plan/content`, 'POST')).toBe(false);
    expect(allows(`/workspaces/${HARBORLIGHT}/docs/harbor-plan/content`, 'GET')).toBe(false);
    expect(allows(`/workspaces/${HARBORLIGHT}/docs/river-plan/move-file`, 'POST')).toBe(false);
    for (const [method, rest] of [
      ['PUT', 'docs/river-plan/title'],
      ['PUT', 'docs/river-plan/metadata'],
      ['POST', 'docs/river-plan/archive'],
      ['POST', 'attachments/river-set/archive'],
      ['POST', 'attachments/river-set/groups'],
      ['POST', 'dispatches/t-river/report'],
      ['DELETE', 'dispatches/t-river'],
      ['PUT', 'library/docs/river-plan/folder'],
    ] as const)
      expect(allows(`/workspaces/${HARBORLIGHT}/${rest}`, method), rest).toBe(false);
  });

  it('without the machine verbs, refuses the folder bind and the push, and keeps the rest', () => {
    const machine = new Set([
      '/workspaces',
      `/workspaces/${HARBORLIGHT}/git/push`,
      `/workspaces/${HARBORLIGHT}/git/pushes/${'a'.repeat(24)}`,
      `/workspaces/${HARBORLIGHT}/git/fetch`,
    ]);
    const edge = (path: string, method: string) =>
      leadScopeAllows(path, method, HARBORLIGHT, workspacesOf, false);
    expect(edge('/workspaces', 'POST')).toBe(false);
    for (const [method, own, other] of CASES) {
      expect(edge(own, method), own).toBe(!machine.has(own));
      expect(edge(other, method), other).toBe(false);
    }
    // The control: the same calls with the machine verbs reach all four.
    for (const path of machine) {
      expect(allows(path, /pushes|fetch/.test(path) ? 'GET' : 'POST'), path).toBe(true);
    }
  });

  it('names its verbs, and nothing else', () => {
    for (const [method, path] of [
      ['PUT', `/workspaces/${HARBORLIGHT}/docs`],
      ['DELETE', `/workspaces/${HARBORLIGHT}/docs/harbor-plan`],
      ['POST', `/workspaces/${HARBORLIGHT}/docs/harbor-plan/reparse_from_disk`],
      ['GET', `/workspaces/${HARBORLIGHT}/docs/harbor-plan/content/extra`],
      ['GET', `/workspaces/${HARBORLIGHT}/agents/Harborlight%20Lead/notes`],
      ['POST', `/workspaces/${HARBORLIGHT}/mounts`],
      ['PUT', `/workspaces/${HARBORLIGHT}/lead`],
      ['DELETE', `/workspaces/${HARBORLIGHT}`],
      ['DELETE', `/workspaces/${HARBORLIGHT}/attachments/harbor-set`],
      ['POST', `/workspaces/${HARBORLIGHT}/attachments/harbor-set/refresh`],
      ['GET', `/workspaces/${HARBORLIGHT}/dispatches`],
      ['POST', `/workspaces/${HARBORLIGHT}/dispatches/t-harbor`],
      ['DELETE', `/workspaces/${HARBORLIGHT}/dispatches`],
      ['POST', `/workspaces/${HARBORLIGHT}/docs/harbor-plan/agent-components/place`],
      ['POST', `/workspaces/${HARBORLIGHT}/docs/harbor-plan/component-grants`],
      ['POST', `/workspaces/${HARBORLIGHT}/library/open`],
      ['POST', `/workspaces/${HARBORLIGHT}/goals`],
      // A verb that is a name every object has, not one of the list's.
      ['POST', `/workspaces/${HARBORLIGHT}/docs/harbor-plan/constructor`],
      ['GET', `/workspaces/${HARBORLIGHT}/voice-queue/lc-1/answer`],
      ['POST', `/workspaces/${HARBORLIGHT}/lead-chat/meeting`],
      ['DELETE', `/workspaces/${HARBORLIGHT}/agents`],
      ['GET', `/workspaces/${HARBORLIGHT}/comment-queue/cq-1/ack`],
      ['POST', `/workspaces/${HARBORLIGHT}/comment-queue/cq-1/drain`],
      ['POST', '/api/board-tokens'],
      ['GET', `/workspaces/${HARBORLIGHT}/git/push`],
      ['POST', `/workspaces/${HARBORLIGHT}/git/fetch`],
      ['GET', `/workspaces/${HARBORLIGHT}/git-proxy/next`],
      ['POST', `/workspaces/${HARBORLIGHT}/git/pushes/${'a'.repeat(24)}`],
      ['GET', `/workspaces/${HARBORLIGHT}/git/pushes/../push`],
    ] as const)
      expect(allows(path, method), `${method} ${path}`).toBe(false);
  });
});

describe('the two doors that use it', () => {
  const grant = { tokenId: 't-held', agentId: 'agent-alice', boardId: HARBORLIGHT };

  it('a held board token reaches the lead paths on its board, and an ordinary one does not', () => {
    for (const [method, own, other] of CASES) {
      expect(boardAgentScopeAllows(own, method, grant, workspacesOf, true), own).toBe(true);
      expect(boardAgentScopeAllows(other, method, grant, workspacesOf, true), other).toBe(false);
      // The control: a token an operator minted is a member, and is refused.
      expect(boardAgentScopeAllows(own, method, grant, workspacesOf, false), own).toBe(false);
    }
  });

  it('a request on the board’s socket reaches them on its board alone', () => {
    for (const [method, own, other] of CASES) {
      expect(boardSocketScopeAllows(own, method, HARBORLIGHT, null, workspacesOf), own).toBe(true);
      expect(boardSocketScopeAllows(other, method, HARBORLIGHT, null, workspacesOf), other).toBe(
        false,
      );
    }
  });
});
