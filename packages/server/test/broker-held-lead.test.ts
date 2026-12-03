/**
 * `routes/broker.ts` on its own: what it checks of a board token after the
 * door let it in. The door is not run here, so these cases show the route
 * refuses on its own: a token the server does not hold, a token for another
 * board, and a call naming an agent other than the token's. A fake broker
 * records what reached it. Synthetic names.
 */
import { describe, expect, it } from 'bun:test';
import type { BoardAgentClaims } from '../src/auth/board-agent-token.ts';
import type { Broker, BrokerCaller } from '../src/broker/broker.ts';
import type { BrokerPolicyStore } from '../src/broker/policy-store.ts';
import { type BrokerRoutesContext, handleBrokerRoutes } from '../src/routes/broker.ts';

const LEAD: BoardAgentClaims = {
  tokenId: 'tok-harborlight',
  agentId: 'agent-harborlight',
  boardId: 'harborlight',
};

function setup(held: boolean) {
  const reached: BrokerCaller[] = [];
  const ctx: BrokerRoutesContext = {
    broker: {
      call: async (caller: BrokerCaller) => {
        reached.push(caller);
        return { status: 200, body: { ok: true } };
      },
    } as unknown as Broker,
    policies: {} as BrokerPolicyStore,
    ownerLabel: () => 'owner',
    refuseNonLocal: () => null,
    // An at1 check that would let anyone in: the board token must never
    // fall through to it.
    authorizeAgent: () => ({ ok: true, agentId: 'agent-harborlight', via: 'token' }) as never,
    boardTokenHeld: (id) => held && id === LEAD.tokenId,
    j: (status, body) => Response.json(body, { status }),
  };
  const call = (agentId: string, visitorBoard: string, lead: BoardAgentClaims = LEAD) =>
    handleBrokerRoutes(ctx, {
      req: new Request('http://127.0.0.1/broker/call', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agentId, verb: 'gmail.get_thread', args: { threadId: 'abc' } }),
      }),
      pathname: '/broker/call',
      visitor: { workspaceId: visitorBoard },
      boardAgent: lead,
      ownerProven: () => false,
      requestOrigin: () => undefined,
    });
  return { call, reached };
}

const errorOf = async (res: Response | undefined) =>
  ((await res?.json()) as { error?: string }).error;

describe('the broker route checks a board token itself', () => {
  it('positive control: a held token for its own board, naming its own agent, reaches the broker', async () => {
    const { call, reached } = setup(true);
    const res = await call(LEAD.agentId, LEAD.boardId);
    expect(res?.status).toBe(200);
    expect(reached).toEqual([{ agentId: LEAD.agentId, board: LEAD.boardId }]);
  });

  it('refuses a token the server does not hold, though the door let it through', async () => {
    const { call, reached } = setup(false);
    const res = await call(LEAD.agentId, LEAD.boardId);
    expect(res?.status).toBe(403);
    expect(reached).toEqual([]);
  });

  it('refuses a held token arriving on another board', async () => {
    const { call, reached } = setup(true);
    const res = await call(LEAD.agentId, 'riverbend');
    expect(res?.status).toBe(403);
    expect(reached).toEqual([]);
  });

  it('refuses a held token whose call names another agent', async () => {
    const { call, reached } = setup(true);
    const res = await call('agent-riverbend', LEAD.boardId);
    expect(res?.status).toBe(403);
    expect(await errorOf(res)).toBe('out_of_board_token_scope');
    expect(reached).toEqual([]);
  });
});
