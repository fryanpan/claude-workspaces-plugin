import { readRenamedEnv } from '@claude-workspaces/core/env-names';
import { discoveryCandidates, resolveDiscoveryFile } from '@claude-workspaces/core/machine-paths';
/**
 * Where the feedback server is, how this process talks to it, and the two
 * result shapes every tool answers with.
 *
 * Lifted out of `mcp.ts` unchanged, which is what makes any of it assertable:
 * that file starts an MCP server on import, so the discovery fallback and the
 * status-before-parse order could only ever be read, never run.
 *
 * Both of those exist because of a specific failure. Discovery is resolved
 * PER REQUEST, not frozen at module load: the MCP stdio child runs for the
 * life of a session — sometimes days — and the supervisor may not be running
 * at child-start, may move ports on restart, or may not have written its
 * discovery file yet. And the status is checked BEFORE the body is parsed,
 * because the server's catch-all answers unmatched routes with the bare
 * string `not found`, which explodes `JSON.parse` and buries the HTTP error
 * that was the actual news.
 */
import { agentExcerptView } from '@claude-workspaces/core/review-item-excerpt';
import { readSmallFile } from '@claude-workspaces/core/safe-file';

/**
 * The real process's discovery read: never through a link, never blocking on
 * a FIFO, capped (`safe-file.ts`). A walled lead can write `~/.claude`; a
 * plain read of a FIFO there would hang this child and its session. A file
 * it refuses reads as empty, so discovery falls through to the "not found"
 * error.
 */
export function readDiscoveryText(path: string): string {
  return readSmallFile(path) ?? '';
}

/** The filesystem reads discovery needs, injectable for tests. */
export interface DiscoveryDeps {
  env: Record<string, string | undefined>;
  homedir: () => string;
  existsSync: (path: string) => boolean;
  readFileSync: (path: string, encoding: 'utf8') => string;
}

/**
 * The base URL of the running feedback server.
 *
 * No silent default: port 8787 used to be the fallback, but it is squatted by
 * another MCP server on developer machines and silently routed every call to
 * the wrong process. If discovery is unavailable this throws, and the message
 * names both places it looked.
 *
 * The discovered URL is IP-literal. Bun races `::1` against `127.0.0.1` for
 * "localhost" and abandons the loser mid-handshake; on macOS each abandoned
 * attempt that was still in SYN_SENT strands a kernel TCP control block
 * nothing can free short of a reboot. Measured through this function: +124
 * per 1000 new connections as `localhost`, 0 as `127.0.0.1`. The server binds
 * the wildcard, so the IPv4 loopback always reaches it.
 */
export function resolveBaseUrl(deps: DiscoveryDeps): string {
  const override = readRenamedEnv(deps.env, 'CW_BASE_URL');
  if (override) return override;
  const discovery = resolveDiscoveryFile(deps.homedir(), deps.existsSync);
  if (discovery) {
    try {
      const j = JSON.parse(deps.readFileSync(discovery, 'utf8')) as { port?: number };
      if (j.port) return `http://127.0.0.1:${j.port}`;
    } catch {
      // fall through to throw — corrupt discovery file
    }
  }
  throw new Error(
    'claude-workspaces server not found — start it with `bun run dev` (or set CW_BASE_URL). ' +
      `Looked for a discovery file at ${discoveryCandidates(deps.homedir()).join(' and ')}.`,
  );
}

export type Http = (method: string, path: string, body?: unknown) => Promise<unknown>;

/**
 * The server's own sentence, when a failure body says this client is behind.
 *
 * The server answers a pre-cutover address with 410 and a body carrying
 * `reason: 'stale-client'` (see `routes/stale-client.ts`). Pasting that JSON
 * into a tool error would bury the one sentence that stops the failure being
 * read as a deleted board, so the sentence is lifted out and everything else
 * dropped. `reason` is the discriminator rather than the status, so a body
 * that grows fields keeps working and a 410 from anything else does not get
 * this treatment.
 *
 * Returns undefined for every other failure, whose raw text is the news.
 */
export function staleClientMessage(text: string): string | undefined {
  try {
    const body = JSON.parse(text) as { reason?: unknown; message?: unknown };
    if (body.reason !== 'stale-client') return undefined;
    return typeof body.message === 'string' && body.message.trim() !== ''
      ? body.message
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The REST call every tool goes through; throws on a non-2xx.
 *
 * `authHeaders` is asked PER PATH, and answers `{}` for all but the one route
 * that reads this agent's own feed (see `pathNeedsAgentToken` in
 * agent-token.ts). Asked unconditionally, it would make the first tool call
 * of a session wait on a token mint that has nothing to do with it, coupling
 * every tool's availability to a request none of them need. It also resolves
 * to `{}` whenever no token could be had, which is exactly what this client
 * sent before the header existed.
 */
export function createHttp(
  resolve: () => string,
  fetchFn: (url: string, init?: RequestInit) => Promise<Response> = fetch,
  authHeaders: (path: string) => Promise<Record<string, string>> = async () => ({}),
): Http {
  const send = async (method: string, path: string, body: unknown) => {
    const res = await fetchFn(`${resolve()}${path}`, {
      method,
      headers: {
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...(await authHeaders(path)),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { res, text: await res.text() };
  };
  return async (method, path, body) => {
    let { res, text } = await send(method, path, body);
    if (res.status === 401 && text.includes('"agent-token-required"')) {
      // The call went out bare because this session's mint failed, and the
      // server requires the token. The refusal came before the route did
      // anything, so one retry is safe, and it re-asks for the token.
      ({ res, text } = await send(method, path, body));
    }
    // Check status before parsing — see the header.
    if (!res.ok) {
      // The stale-client verdict replaces the body it came in, and keeps the
      // method, path and status in front of it: the caller still needs to
      // know WHICH call failed, and the sentence is what says why.
      throw new Error(`${method} ${path} → ${res.status}: ${staleClientMessage(text) ?? text}`);
    }
    return text ? JSON.parse(text) : {};
  };
}

/**
 * A successful tool result: the data as compact JSON. The model reads every
 * byte of it on its next step, and indentation was 12–40% of a read's size
 * for no reader's benefit (server-edge.md, "What a tool call costs").
 */
export function ok(data: unknown) {
  return {
    // A review item's mock excerpt is HTML for a person's card; the agent
    // sees its size and height only (`agentExcerptView`).
    content: [{ type: 'text' as const, text: JSON.stringify(data, agentExcerptView) }],
  };
}

/** A failed tool result. `isError` is what the client branches on. */
export function err(message: string) {
  return {
    isError: true,
    content: [{ type: 'text' as const, text: message }],
  };
}
