/**
 * Who a board token caller is, and how the door judges one of its requests,
 * for `board-token-ceiling.test.ts`.
 *
 * `fixtures/board-token-ceiling.json` holds what each caller that is NOT the
 * board's lead was allowed before the lead's own routes were widened. Its
 * `paths` are frozen in the file: every front-door route's example at that
 * commit, on the token's own board, on another board, and with another
 * board's ids under the token's own board. A route added later is not judged
 * by this record, and does not change it.
 */
import { grantLimitRefusal } from '../src/middleware/agent-grant-limits.ts';
import { boardAgentScopeAllows } from '../src/middleware/board-agent-door.ts';
import type { AccessRole } from '../src/share/board-access.ts';

export const METHODS = ['GET', 'POST', 'PUT', 'DELETE'] as const;

/** The route table's own example ids (`exampleFor`): this board, this agent. */
export const BOARD = 'w-shared';
export const OTHER_BOARD = 'w-other';
const AGENT = 'a-1';

const OWNERS: Readonly<Record<string, string>> = {
  'doc-1': BOARD,
  'task:t-1': BOARD,
  'task:g-1': BOARD,
  'rev-1': BOARD,
  'doc-other': OTHER_BOARD,
  'task:t-other': OTHER_BOARD,
  'task:g-other': OTHER_BOARD,
  'rev-other': OTHER_BOARD,
};
export const workspacesOf = (id: string): string[] => {
  const owner = Object.hasOwn(OWNERS, id) ? OWNERS[id] : undefined;
  return owner === undefined ? [] : [owner];
};

/** The callers that are not the board's lead. `null` access is an `at2`. */
export const CALLERS: Readonly<Record<string, AccessRole | null>> = {
  'at2, no seat': null,
  'at3, edit': 'edit',
  'at3, comment': 'comment',
  'at3, view': 'view',
};

/** Whether the door lets a caller that is not the lead make this request. */
export function allowedFor(access: AccessRole | null, method: string, path: string): boolean {
  const grant = { tokenId: 'tok-1', agentId: AGENT, boardId: BOARD };
  if (access !== null) {
    const claims = { source: 'connect' as const, access, boardId: BOARD };
    if (grantLimitRefusal(path, method, new Headers(), claims)) return false;
  }
  return boardAgentScopeAllows(path, method, grant, workspacesOf, false, false);
}

/** Every `<method> <path>` a caller is allowed, in the paths' order. */
export function allowedSet(access: AccessRole | null, paths: readonly string[]): string[] {
  return paths.flatMap((path) =>
    METHODS.filter((m) => allowedFor(access, m, path)).map((m) => `${m} ${path}`),
  );
}
