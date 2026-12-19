/**
 * `createAgentAccess` composes the agent-access stores and the connect service
 * against the server's roster and board access. These cases drive the
 * composed objects and check that each dependency reaches the one that reads
 * it: access level to grant role, the open-board switch, and the page-only
 * announce frame.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENT_CONNECT_EVENT } from '@claude-workspaces/core/agent-connect';
import { createAgentAccess } from '../src/agent-access-wiring.ts';
import { Identities } from '../src/identities.ts';
import type { AccessRole } from '../src/share/board-access.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const BOARD = 'harborlight';

function world(opts: { access: AccessRole | null; open?: boolean }) {
  const dataDir = mkdtempSync(join(tmpdir(), 'cw-agent-access-'));
  dirs.push(dataDir);
  const identities = new Identities({ dataDir });
  const alice = identities.upsertByEmail('alice@example.com', { displayName: 'Alice' });
  const sent: { channel: string; frame: unknown; skipAgentStreams: boolean | undefined }[] = [];
  const access = createAgentAccess({
    dataDir,
    cookieKey: () => 'k'.repeat(64),
    identities,
    personAccessOn: (boardId, person) =>
      boardId === BOARD && person.id === alice.id ? opts.access : null,
    boardName: (boardId) => (boardId === BOARD ? 'Harborlight' : null),
    boardOpen: () => opts.open ?? true,
    closeConnections: () => 0,
    sse: {
      broadcastTransient: (channel, frame, o = {}) => {
        sent.push({ channel, frame, skipAgentStreams: o.skipAgentStreams });
        return 1;
      },
    },
  });
  return { access, alice, sent };
}

describe('createAgentAccess', () => {
  it('redeems a connect code into a linked agent and tells only the board pages', () => {
    const { access, alice, sent } = world({ access: 'comment' });
    const { code } = access.connectCodes.mint(BOARD, alice.id);
    const res = access.agentConnect.redeem(code, BOARD);
    if (!res.ok) throw new Error(`redeem refused: ${res.error}`);
    expect(res.boardName).toBe('Harborlight');
    expect(access.personAgentLinks.personOfAgent(res.agentId)).toBe(alice.id);
    expect(access.agentConnect.connectionOf(BOARD, alice.id)?.agentId).toBe(res.agentId);
    expect(sent).toEqual([
      {
        channel: `ws~${BOARD}`,
        frame: { event: AGENT_CONNECT_EVENT, workspaceId: BOARD, personId: alice.id },
        skipAgentStreams: true,
      },
    ]);
  });

  it('refuses a redeem while the board is closed', () => {
    const { access, alice, sent } = world({ access: 'edit', open: false });
    const { code } = access.connectCodes.mint(BOARD, alice.id);
    expect(access.agentConnect.redeem(code, BOARD)).toEqual({ ok: false, error: 'board_closed' });
    expect(sent).toEqual([]);
  });

  it('maps owner and edit access to a grantable member role and comment access to none', () => {
    for (const [level, ok] of [
      ['owner', true],
      ['edit', true],
      ['comment', false],
    ] as const) {
      const { access, alice } = world({ access: level });
      const { code } = access.connectCodes.mint(BOARD, alice.id);
      const res = access.agentConnect.redeem(code, BOARD);
      if (!res.ok) throw new Error(`redeem refused: ${res.error}`);
      const minted = access.agentGrantTokens.mint(res.agentId, BOARD, 'Riverbend');
      expect(minted.ok).toBe(ok);
      if (!minted.ok) expect(minted.error).toBe('person_not_on_board');
    }
  });

  it('checks a bearer against the record of its own format, and says how a grant arrived', () => {
    const { access, alice } = world({ access: 'edit' });
    const { code } = access.connectCodes.mint(BOARD, alice.id);
    const res = access.agentConnect.redeem(code, BOARD);
    if (!res.ok) throw new Error(`redeem refused: ${res.error}`);
    const grant = access.agentGrantTokens.mint(res.agentId, BOARD, 'Riverbend');
    if (!grant.ok) throw new Error(`mint refused: ${grant.error}`);
    const board = access.boardAgentTokens.mint('agent-riverbend', BOARD, 'Riverbend');

    expect(access.verifyBoardBearer(grant.token, 'edge')).toMatchObject({
      agentId: res.agentId,
      boardId: BOARD,
    });
    const usedVia = () =>
      access.agentGrantTokens.list().find((r) => r.id === grant.record.id)?.lastUsedVia;
    expect(usedVia()).toBe('edge');
    access.verifyBoardBearer(grant.token);
    expect(usedVia()).toBe('loopback');

    expect(access.verifyBoardBearer(board.token)).toMatchObject({
      agentId: 'agent-riverbend',
      boardId: BOARD,
    });
    expect(access.verifyBoardBearer(grant.token.replace(BOARD, 'saltmarsh'))).toBeNull();
    expect(access.verifyBoardBearer(board.token.replace(BOARD, 'saltmarsh'))).toBeNull();
    expect(access.verifyBoardBearer('harborlight')).toBeNull();
  });
});
