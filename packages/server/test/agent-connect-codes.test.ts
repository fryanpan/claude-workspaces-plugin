/**
 * The connect link's one-time code, the grant limits a connected agent runs
 * under, and the instructions page, each driven directly with an injected
 * clock. The full flow over a real server is `agent-connect.test.ts`.
 */
import { describe, expect, it } from 'bun:test';
import {
  CONNECT_CODE,
  CONNECT_CODE_TTL_MS,
  ConnectCodes,
} from '../src/agent-connect/connect-codes.ts';
import {
  NEXT_STEP,
  addCommandFor,
  connectMarkdown,
  deadLinkMarkdown,
  serverNameFor,
} from '../src/agent-connect/connect-markdown.ts';
import {
  agentHeaderNameFor,
  agentIdFor,
  agentNameFor,
  headerNameForAgentId,
} from '../src/agent-connect/connect-service.ts';
import { grantLimitRefusal } from '../src/middleware/agent-grant-limits.ts';

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe('the connect code', () => {
  it('works once, for its board and person', () => {
    const c = clock();
    const codes = new ConnectCodes(c.now);
    const { code, expiresAt } = codes.mint('w-harbor', 'user-alice');
    expect(CONNECT_CODE.test(code)).toBe(true);
    expect(expiresAt).toBe(c.now() + CONNECT_CODE_TTL_MS);
    expect(codes.peek(code)).toMatchObject({
      ok: true,
      boardId: 'w-harbor',
      personId: 'user-alice',
    });
    expect(codes.redeem(code)).toMatchObject({ ok: true });
    expect(codes.redeem(code)).toEqual({ ok: false, error: 'link_used' });
  });

  it('expires 15 minutes after it is made', () => {
    const c = clock();
    const codes = new ConnectCodes(c.now);
    const { code } = codes.mint('w-harbor', 'user-alice');
    c.advance(CONNECT_CODE_TTL_MS - 1);
    expect(codes.peek(code).ok).toBe(true);
    c.advance(1);
    expect(codes.redeem(code)).toEqual({ ok: false, error: 'link_expired' });
  });

  it('a newer link for the same person and board replaces the older one', () => {
    const codes = new ConnectCodes(clock().now);
    const first = codes.mint('w-harbor', 'user-alice').code;
    const other = codes.mint('w-harbor', 'user-bob').code;
    const second = codes.mint('w-harbor', 'user-alice').code;
    expect(codes.redeem(first)).toEqual({ ok: false, error: 'link_replaced' });
    expect(codes.peek(other).ok).toBe(true);
    expect(codes.peek(second).ok).toBe(true);
  });

  it('an unknown or malformed code says so, and a dead one is forgotten after an hour', () => {
    const c = clock();
    const codes = new ConnectCodes(c.now);
    expect(codes.peek('cc1_nope')).toEqual({ ok: false, error: 'link_unknown' });
    expect(codes.peek(`cc1_${'A'.repeat(43)}`)).toEqual({ ok: false, error: 'link_unknown' });
    const { code } = codes.mint('w-harbor', 'user-alice');
    c.advance(61 * 60_000);
    expect(codes.peek(code)).toEqual({ ok: false, error: 'link_unknown' });
  });
});

describe('what a connected agent may not do', () => {
  const h = (extra: Record<string, string> = {}) => new Headers(extra);
  const claims = (access: 'owner' | 'edit' | 'comment' | 'view') => ({
    source: 'connect' as const,
    access,
    boardId: 'w-harbor',
  });

  it('a view or comment member’s agent reads and makes no write', () => {
    for (const access of ['view', 'comment'] as const) {
      expect(
        grantLimitRefusal('/workspaces/w-harbor/tasks', 'GET', h(), claims(access)),
      ).toBeNull();
      expect(
        grantLimitRefusal('/workspaces/w-harbor/tasks', 'POST', h(), claims(access))?.error,
      ).toBe(access === 'view' ? 'view_only' : 'comment_only');
      // A socket's frames are writes this door never sees.
      expect(
        grantLimitRefusal(
          '/workspaces/w-harbor/docs/d-1/y',
          'GET',
          h({ upgrade: 'websocket' }),
          claims(access),
        )?.error,
      ).toBe(access === 'view' ? 'view_only' : 'comment_only');
    }
  });

  it('a comment member’s agent comments and replies, and a view member’s does not', () => {
    for (const path of [
      '/workspaces/w-harbor/docs/d-1/threads',
      '/workspaces/w-harbor/docs/d-1/threads/th-1/comments',
    ]) {
      expect(grantLimitRefusal(path, 'POST', h(), claims('comment'))).toBeNull();
      expect(grantLimitRefusal(path, 'POST', h(), claims('view'))?.error).toBe('view_only');
    }
  });

  it('an edit member’s agent writes, but answers no ask that is a person’s', () => {
    expect(grantLimitRefusal('/workspaces/w-harbor/tasks', 'POST', h(), claims('edit'))).toBeNull();
    for (const path of [
      '/workspaces/w-harbor/tasks/t-1/answer',
      '/workspaces/w-harbor/tasks/t-1/answer/undo',
      '/workspaces/w-harbor/tasks/t-1/review-items/ri-1/answer',
      '/workspaces/w-harbor/docs/d-1/threads/th-1/answer',
    ]) {
      expect(grantLimitRefusal(path, 'POST', h(), claims('edit'))?.error).toBe('people_only');
    }
  });

  it('its own writes pass at every level, and a grant that is not a connect grant is untouched', () => {
    for (const path of ['/api/board-tokens/refresh', '/mcp', '/workspaces/w-harbor/mcp']) {
      expect(grantLimitRefusal(path, 'POST', h(), claims('view'))).toBeNull();
    }
    expect(
      grantLimitRefusal('/workspaces/w-harbor/tasks', 'POST', h(), { boardId: 'w-harbor' }),
    ).toBeNull();
  });
});

describe('the instructions an agent reads', () => {
  it('names the board, the person and every step, and gives each failure its next step', () => {
    const md = connectMarkdown({
      linkUrl: 'https://board.example/workspaces/w-harbor/connect/cc1_x',
      boardName: 'Harborlight',
      personName: 'Alice',
      expiresAt: Date.UTC(2026, 11, 3, 9, 15),
    });
    expect(md).toContain('The board is named "Harborlight"');
    expect(md).toContain(
      "curl -sS -X POST 'https://board.example/workspaces/w-harbor/connect/cc1_x'",
    );
    expect(md).toContain('until 09:15 UTC');
    expect(md).toContain('your person is named "Alice"');
    expect(md).toContain('the board now shows your person that their agent is connected');
    for (const [error, sentence] of Object.entries(NEXT_STEP)) {
      expect(deadLinkMarkdown(error as keyof typeof NEXT_STEP)).toContain(sentence);
    }
    expect(NEXT_STEP.link_expired).toContain('Press Connect your agent on the board again');
  });

  it('builds one MCP server name per board and a command that names the agent', () => {
    expect(serverNameFor('Riverbend Tide Tables!', 'w-x')).toBe('board-riverbend-tide-tables');
    expect(serverNameFor('', 'w-AB')).toBe('board-w-ab');
    expect(
      addCommandFor({
        serverName: 'board-h',
        mcpUrl: 'https://h/workspaces/w/mcp',
        token: 'at3.t',
        agentId: 'alice-agent-1',
      }),
    ).toBe(
      "claude mcp add --scope user --transport http board-h 'https://h/workspaces/w/mcp' --header 'Authorization: Bearer at3.t' --header 'X-CW-Agent: alice-agent-1' --header 'X-CW-Cwd: /'",
    );
  });

  it('gives a person one stable agent id and a name in their words', () => {
    const alice = {
      id: 'user-1',
      displayName: 'Alice Harborlight',
      email: 'alice@harborlight.test',
    };
    expect(agentIdFor(alice)).toBe(agentIdFor(alice));
    expect(agentHeaderNameFor(alice)).toMatch(/^alice-agent-[0-9a-f]{8}$/);
    expect(agentIdFor(alice)).toBe(`agent-${agentHeaderNameFor(alice)}`);
    expect(headerNameForAgentId(agentIdFor(alice))).toBe(agentHeaderNameFor(alice));
    expect(headerNameForAgentId('Not An Id')).toBeNull();
    expect(agentIdFor({ ...alice, id: 'user-2' })).not.toBe(agentIdFor(alice));
    expect(agentNameFor(alice)).toBe("Alice's agent");
  });
});
