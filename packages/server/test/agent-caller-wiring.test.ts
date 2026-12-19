/**
 * `createAgentCaller` pairs a request's socket peer with the agent-token key
 * and the server-wide token setting. The checks have their own tests
 * (`agent-caller.test.ts`, `agent-token-mint.test.ts`); these cases hold what
 * the pairing adds: the peer is the one the socket reports, the key is one
 * key for the mint and every check, and each caller gets the setting it asked
 * for.
 */
import { describe, expect, it } from 'bun:test';
import { createAgentCaller } from '../src/agent-caller-wiring.ts';
import type { PeerSocket } from '../src/auth/agent-caller.ts';

const HARBORLIGHT = 'agent-harborlight';
const RIVERBEND = 'agent-riverbend';
const LOCAL: PeerSocket = { address: '127.0.0.1', port: 50_000 };
const REMOTE: PeerSocket = { address: '203.0.113.9', port: 50_000 };

function caller(opts: { peer?: PeerSocket | null; requireAgentToken?: boolean } = {}) {
  const keyReads: string[] = [];
  const identified: { peer: PeerSocket; serverPort: number }[] = [];
  const agentCaller = createAgentCaller({
    cookieKey: () => {
      keyReads.push('read');
      return 'k'.repeat(64);
    },
    peerOf: () => (opts.peer === undefined ? LOCAL : opts.peer),
    serverPort: () => 4321,
    requireAgentToken: opts.requireAgentToken ?? false,
    identify: async (peer, serverPort) => {
      identified.push({ peer, serverPort });
      return { ok: true, agentId: HARBORLIGHT, via: 'session' };
    },
  });
  return { agentCaller, keyReads, identified };
}

const request = (token?: string) =>
  new Request('http://127.0.0.1:4321/events/agent/x', {
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
  });

describe('createAgentCaller', () => {
  it('reads back its own minted token as that agent and no other', () => {
    const { agentCaller, keyReads } = caller({ requireAgentToken: true });
    expect(keyReads).toEqual([]);
    const token = agentCaller.mintAgentToken(HARBORLIGHT);
    expect(agentCaller.agentOfToken(token)).toBe(HARBORLIGHT);
    expect(agentCaller.localAgentOf(request(token))).toBe(HARBORLIGHT);
    expect(agentCaller.authorizeAgent(request(token), HARBORLIGHT)).toEqual({
      ok: true,
      proof: 'token',
    });
    expect(agentCaller.authorizeAgent(request(token), RIVERBEND)).toMatchObject({
      ok: false,
      status: 403,
    });
    expect(agentCaller.agentOfToken(token.replace(HARBORLIGHT, RIVERBEND))).toBeNull();
    // The cookie key is read once, on first use.
    expect(keyReads).toEqual(['read']);
  });

  it('refuses a good token from another machine, or from a socket already gone', () => {
    for (const peer of [REMOTE, null]) {
      const { agentCaller } = caller({ peer });
      const req = request(agentCaller.mintAgentToken(HARBORLIGHT));
      expect(agentCaller.refuseNonLocal(req)).toMatchObject({ ok: false, status: 403 });
      expect(agentCaller.localAgentOf(req)).toBeNull();
      expect(agentCaller.authorizeAgent(req, HARBORLIGHT)).toMatchObject({
        ok: false,
        status: 403,
      });
    }
    expect(caller().agentCaller.refuseNonLocal(request())).toBeNull();
  });

  it('takes the server-wide token setting unless the route names its own', () => {
    const lenient = caller().agentCaller;
    expect(lenient.authorizeAgent(request(), HARBORLIGHT)).toEqual({ ok: true, proof: 'legacy' });
    expect(lenient.authorizeAgent(request(), HARBORLIGHT, { requireToken: true })).toMatchObject({
      ok: false,
      status: 401,
    });

    const strict = caller({ requireAgentToken: true }).agentCaller;
    expect(strict.authorizeAgent(request(), HARBORLIGHT)).toMatchObject({ ok: false, status: 401 });
    expect(strict.authorizeAgent(request(), HARBORLIGHT, { requireToken: false })).toEqual({
      ok: true,
      proof: 'legacy',
    });
  });

  it('asks which process holds the socket, with the bound port, and not when there is no socket', async () => {
    const live = caller();
    expect(await live.agentCaller.identifyAgentCaller(request())).toMatchObject({
      ok: true,
      agentId: HARBORLIGHT,
    });
    expect(live.identified).toEqual([{ peer: LOCAL, serverPort: 4321 }]);

    const gone = caller({ peer: null });
    expect(await gone.agentCaller.identifyAgentCaller(request())).toEqual({
      ok: false,
      reason: 'no peer socket',
    });
    expect(gone.identified).toEqual([]);
  });
});
