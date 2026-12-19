/**
 * Agent access: the stores that decide which agent may reach which board, and
 * the bring-your-own-agent service built on them, composed in one call from
 * `createServer` (docs/architecture/agent-connect.md).
 *
 *  - `personAgentLinks` (`person-agent-link.ts`): each person's one lead
 *    agent, linked when both sides agree.
 *  - `boardAgentTokens` (`at2`): board agent tokens and their revocation
 *    record.
 *  - `agentGrantTokens` (`at3`): one agent, one app, one board, capped by the
 *    agent's person, read per verify through `personAccessOn`.
 *  - `verifyBoardBearer`: the one place that picks which of the two a bearer
 *    is checked against.
 *  - `connectCodes` and `agentConnect` (`agent-connect/`): the banner's link,
 *    its redemption, and the connections it makes.
 *
 * They are one unit because each grant check reads the links and the
 * person's board access, and the connect service mints through the grants.
 * Lifted verbatim out of `createServer`; nothing is started here, and every
 * token key is derived from the cookie key on each use, as before.
 *
 * `closeConnections` is a function because the board-token routes that hang
 * a grant's connections up are built further down `createServer`. It is only
 * called during a request, after both exist.
 */
import { AGENT_CONNECT_EVENT } from '@claude-workspaces/core/agent-connect';
import { ConnectCodes } from './agent-connect/connect-codes.ts';
import { ConnectService } from './agent-connect/connect-service.ts';
import {
  AgentGrantTokens,
  type GrantVia,
  agentGrantTokenKey,
  agentGrantTokensPath,
  appIdFrom,
} from './auth/agent-grant-token.ts';
import {
  type BoardAgentClaims,
  BoardAgentTokens,
  boardAgentTokenKey,
  boardTokensPath,
} from './auth/board-agent-token.ts';
import type { Identities } from './identities.ts';
import { PersonAgentLinks } from './person-agent-link.ts';
import type { AccessRole } from './share/board-access.ts';
import type { SseBus } from './sse.ts';

export interface AgentAccessDeps {
  dataDir: string;
  /** The cookie key; every token key is derived from it per use. */
  cookieKey: () => string;
  identities: Identities;
  /** A person's level on a board, or null for no membership
   *  (`board-membership.ts`). */
  personAccessOn: (
    workspaceId: string,
    person: { id: string; email?: string },
  ) => AccessRole | null;
  boardName: (boardId: string) => string | null;
  /** Whether the board admits outside visitors right now. */
  boardOpen: (boardId: string) => boolean;
  /** Hang up everything a grant opened; the count. */
  closeConnections: (memberKey: string) => number;
  sse: Pick<SseBus, 'broadcastTransient'>;
}

export interface AgentAccess {
  personAgentLinks: PersonAgentLinks;
  boardAgentTokens: BoardAgentTokens;
  agentGrantTokens: AgentGrantTokens;
  /** What a bearer for one board grants, whichever of the two formats it is:
   *  an `at3` grant, else an `at2` board token. Null when it grants nothing. */
  verifyBoardBearer: (bearer: string, via?: GrantVia) => BoardAgentClaims | null;
  connectCodes: ConnectCodes;
  agentConnect: ConnectService;
}

export function createAgentAccess(deps: AgentAccessDeps): AgentAccess {
  const { dataDir, cookieKey, identities, personAccessOn, sse } = deps;
  const personAgentLinks = new PersonAgentLinks(dataDir, identities);
  const boardAgentTokens = new BoardAgentTokens(boardTokensPath(dataDir), () =>
    boardAgentTokenKey(cookieKey()),
  );
  const agentGrantTokens = new AgentGrantTokens(
    agentGrantTokensPath(dataDir),
    () => agentGrantTokenKey(cookieKey()),
    {
      appId: appIdFrom(process.env.CW_APP_ID),
      personOfAgent: (agentId) => personAgentLinks.personOfAgent(agentId),
      roleOf: (boardId, personId) => {
        const person = identities.get(personId);
        if (!person) return null;
        // A grant is edit-level at most, so a person whose access is comment
        // or view holds nothing grantable: the mint refuses and the sweep
        // hangs up a grant minted before the person was narrowed.
        const access = personAccessOn(boardId, person);
        return access === 'owner' ? 'owner' : access === 'edit' ? 'member' : null;
      },
      personActive: (personId) => identities.get(personId)?.status === 'active',
      // A connect grant's ceiling: any access at all, read per verify.
      accessOf: (boardId, personId) => {
        const person = identities.get(personId);
        return person ? personAccessOn(boardId, person) : null;
      },
    },
  );
  const verifyBoardBearer = (bearer: string, via?: GrantVia): BoardAgentClaims | null =>
    bearer.startsWith('at3.')
      ? agentGrantTokens.verify(bearer, via)
      : boardAgentTokens.verify(bearer);
  const connectCodes = new ConnectCodes();
  const agentConnect = new ConnectService({
    codes: connectCodes,
    grants: agentGrantTokens,
    links: personAgentLinks,
    identity: (id) => identities.get(id),
    upsertAgent: (agentId, name) => identities.upsertAgent(agentId, name),
    accessOf: (boardId, person) => personAccessOn(boardId, person),
    boardName: deps.boardName,
    boardOpen: deps.boardOpen,
    closeConnections: deps.closeConnections,
    announce: (boardId, personId) => {
      const frame = { event: AGENT_CONNECT_EVENT, workspaceId: boardId, personId };
      sse.broadcastTransient(`ws~${boardId}`, frame, { skipAgentStreams: true });
    },
  });
  return {
    personAgentLinks,
    boardAgentTokens,
    agentGrantTokens,
    verifyBoardBearer,
    connectCodes,
    agentConnect,
  };
}
