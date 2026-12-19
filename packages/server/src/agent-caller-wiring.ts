/**
 * Which agent is calling: every question `createServer` asks about an agent's
 * own `at1` token or the process holding a socket, answered from one place
 * (the checks themselves are `auth/agent-token.ts` and
 * `auth/agent-caller.ts`).
 *
 * Each route family used to pair the peer address, the token key and the
 * check for itself, so a change to one of the three had to be made at every
 * pairing. Here they are paired once; a route context takes the answer it
 * needs.
 *
 * `peerOf` and `serverPort` are functions because `Bun.serve` returns after
 * this is built. Both are only called during a request.
 */
import { type CallerAgent, type PeerSocket, identifyCallerAgent } from './auth/agent-caller.ts';
import {
  type AgentCallerVerdict,
  authorizeAgentCaller,
  createLegacyAgentWarner,
  createRefusedMintWarner,
  agentTokenKey as deriveAgentTokenKey,
  mintAgentToken,
  refuseNonLocalAgentCaller,
  verifiedLocalAgent,
  verifyAgentToken,
} from './auth/agent-token.ts';

export interface AgentCallerDeps {
  cookieKey: () => string;
  /** The socket peer of a request, or null once the socket is gone. */
  peerOf: (req: Request) => PeerSocket | null;
  /** The port this server is bound to. */
  serverPort: () => number;
  /** `CW_REQUIRE_AGENT_TOKEN`: refuse a caller that presents no token. */
  requireAgentToken: boolean;
  /** The process check, replaced in tests. */
  identify?: (peer: PeerSocket, serverPort: number) => Promise<CallerAgent>;
}

export function createAgentCaller(deps: AgentCallerDeps) {
  const { cookieKey, peerOf, serverPort, requireAgentToken } = deps;
  const identify = deps.identify ?? identifyCallerAgent;
  // Derived on first use from the one key file, then kept.
  let keyCache: string | null = null;
  const agentTokenKey = (): string => {
    keyCache ??= deriveAgentTokenKey(cookieKey());
    return keyCache;
  };
  const addressOf = (req: Request): string | undefined => peerOf(req)?.address;

  return {
    agentTokenKey,
    requireAgentToken,
    /** One warning per agent id per route for the whole process life. */
    warnLegacyAgentCaller: createLegacyAgentWarner(),
    warnRefusedMint: createRefusedMintWarner(),
    mintAgentToken: (agentId: string): string => mintAgentToken(agentId, agentTokenKey()),
    /** The agent a token value speaks for, wherever it was presented. */
    agentOfToken: (bearer: string): string | null =>
      verifyAgentToken(bearer, agentTokenKey())?.agentId ?? null,
    /** The agent a request from this machine proves it is, or null. */
    localAgentOf: (req: Request): string | null =>
      verifiedLocalAgent(req, addressOf(req), agentTokenKey()),
    /** Refuses a caller that cannot be an agent's own process. */
    refuseNonLocal: (req: Request) => refuseNonLocalAgentCaller(req, addressOf(req)),
    /** Whether the caller may act as `agentId`. `requireToken` overrides the
     *  server-wide setting for a route that always needs the token. */
    authorizeAgent: (
      req: Request,
      agentId: string,
      o?: { requireToken?: boolean },
    ): AgentCallerVerdict =>
      authorizeAgentCaller({
        agentId,
        req,
        address: addressOf(req),
        key: agentTokenKey(),
        requireToken: o?.requireToken ?? requireAgentToken,
      }),
    /** Which agent the calling process was launched as (the mint's check). */
    identifyAgentCaller: (req: Request): Promise<CallerAgent> => {
      const peer = peerOf(req);
      if (!peer) return Promise.resolve({ ok: false, reason: 'no peer socket' });
      return identify(peer, serverPort());
    },
  };
}
