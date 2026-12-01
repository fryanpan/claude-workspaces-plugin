/**
 * Who a `/mcp` request speaks for, read from its headers.
 *
 * A stdio connector learned its identity from the environment Claude Code
 * launched it with. An HTTP connection has no environment, so the plugin's
 * `.mcp.json` sends the same values as headers, expanded by Claude Code from
 * the session's own environment:
 *
 *   x-cw-agent         CW_AGENT_NAME
 *   x-cw-agent-legacy  FEEDBACK_AGENT_NAME, the pre-rename spelling
 *   x-cw-cwd           the session's working directory
 *   x-cw-workspace     CW_WORKSPACE_ID
 *   x-cw-plugin-root   CLAUDE_PLUGIN_ROOT, whose last segment is the version
 *
 * Claude Code sends a header whose variable is unset as the literal
 * placeholder (measured: `${CW_AGENT_NAME}` arrives as those characters), so
 * a value shaped like one means "not set".
 *
 * A header carries bytes, and a name or directory that is not ASCII does not
 * survive one (fetch refuses a character above U+00FF; Latin-1 below it). So a
 * relay whose identity is not printable ASCII percent-encodes the agent,
 * legacy agent, cwd and workspace values as UTF-8 and sends
 * `x-cw-identity-encoding: percent`; they are decoded here, before any check.
 * Without that header a value is read as it arrived, so a literal `%` in an
 * ASCII directory still means `%`.
 *
 * Every value is checked here, before anything is built from it, and none of
 * them grants anything: naming an agent is a claim, and the route
 * (routes/mcp-connector.ts) asks for that agent's token before the claim is
 * served. What the checks buy is that a malformed value is refused with a
 * sentence rather than carried into a session, a file path or a log line.
 */
import { resolveAgentAuthor } from '../../../mcp/src/author.ts';
import type { AgentAuthor } from '../../../mcp/src/author.ts';
import { isSharedIdentity } from '../../../mcp/src/watch-registry.ts';
import { isValidAgentId } from '../agent-watches.ts';

/** The header values an identity is resolved from, after validation. Also
 *  the shape the shutdown snapshot stores. */
export interface IdentityHeaders {
  agent?: string;
  agentLegacy?: string;
  cwd: string;
  workspace?: string;
  pluginVersion?: string;
}

export interface ConnectorIdentity {
  /** The table key: one hosted session per agent, working directory and default board. */
  key: string;
  author: AgentAuthor;
  /** True for the shared `agent` identity, which is never pooled. */
  shared: boolean;
  headers: IdentityHeaders;
  /**
   * The board whose socket the session was opened on (`board-sockets.ts`),
   * or undefined for one opened over TCP. Never read from a header.
   * Also set for a session opened with a board agent token, with `tokenId`.
   */
  boardId?: string;
  /** The board agent token a remote session was opened with (`ConnectorDoor`). */
  tokenId?: string;
}

export type IdentityRead = { ok: true; headers: IdentityHeaders } | { ok: false; message: string };

const NAME_MAX = 200;
const CWD_MAX = 4096;
const PLACEHOLDER = /^\$\{[^}]*\}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point.
const CONTROL = /[\u0000-\u001f\u007f]/;
const WORKSPACE_ID = /^[a-zA-Z0-9_.:~-]{1,100}$/;
const VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
/** Must match IDENTITY_ENCODING_HEADER in packages/mcp/src/relay/relay-wire.ts and relay.swift. */
const ENCODING_HEADER = 'x-cw-identity-encoding';
/** The headers that header covers. The plugin root is a version and never encoded. */
const ENCODED_NAMES = ['x-cw-agent', 'x-cw-agent-legacy', 'x-cw-cwd', 'x-cw-workspace'] as const;

type HeaderGet = (name: string) => string | null;

/** A header's value, or undefined when absent, empty or an unexpanded placeholder. */
function headerValue(get: HeaderGet, name: string): string | undefined {
  const raw = get(name)?.trim();
  if (!raw || PLACEHOLDER.test(raw)) return undefined;
  return raw;
}

/**
 * The headers with the encoded values decoded, or the name of the one that
 * would not decode. The checks below then run on the decoded text, so a `%0A`
 * is refused as the control character it is.
 */
function decodedHeaders(
  headers: Headers,
): { ok: true; get: HeaderGet } | { ok: false; name: string } {
  const get: HeaderGet = (name) => headers.get(name);
  if (headers.get(ENCODING_HEADER)?.trim() !== 'percent') return { ok: true, get };
  const decoded = new Map<string, string>();
  for (const name of ENCODED_NAMES) {
    const raw = headers.get(name);
    if (raw === null) continue;
    try {
      decoded.set(name, decodeURIComponent(raw));
    } catch {
      return { ok: false, name };
    }
  }
  return { ok: true, get: (name) => decoded.get(name) ?? headers.get(name) };
}

/** Validate the identity headers. Refuses with a sentence naming the header. */
export function readIdentityHeaders(received: Headers): IdentityRead {
  const decoded = decodedHeaders(received);
  if (!decoded.ok) {
    return { ok: false, message: `${decoded.name} is not valid percent-encoded UTF-8` };
  }
  const get = decoded.get;
  const agent = headerValue(get, 'x-cw-agent');
  const agentLegacy = headerValue(get, 'x-cw-agent-legacy');
  for (const [name, v] of [
    ['x-cw-agent', agent],
    ['x-cw-agent-legacy', agentLegacy],
  ] as const) {
    if (v !== undefined && (v.length > NAME_MAX || CONTROL.test(v))) {
      return {
        ok: false,
        message: `${name} must be a name of at most ${NAME_MAX} characters`,
      };
    }
  }
  const cwd = headerValue(get, 'x-cw-cwd');
  if (cwd === undefined) {
    return {
      ok: false,
      message: 'x-cw-cwd is required: the session’s working directory',
    };
  }
  if (!cwd.startsWith('/') || cwd.length > CWD_MAX || CONTROL.test(cwd)) {
    return {
      ok: false,
      message: `x-cw-cwd must be an absolute path of at most ${CWD_MAX} characters`,
    };
  }
  const workspace = headerValue(get, 'x-cw-workspace');
  if (workspace !== undefined && (!WORKSPACE_ID.test(workspace) || workspace.startsWith('.'))) {
    return { ok: false, message: 'x-cw-workspace is not a workspace id' };
  }
  // Only the version is kept, and only when the last path segment is one: the
  // path itself is never used, logged or stored.
  const root = headerValue(get, 'x-cw-plugin-root');
  const lastSegment = root?.split('/').filter(Boolean).pop();
  const pluginVersion = lastSegment && VERSION.test(lastSegment) ? lastSegment : undefined;
  return {
    ok: true,
    headers: {
      ...(agent !== undefined ? { agent } : {}),
      ...(agentLegacy !== undefined ? { agentLegacy } : {}),
      cwd,
      ...(workspace !== undefined ? { workspace } : {}),
      ...(pluginVersion !== undefined ? { pluginVersion } : {}),
    },
  };
}

/**
 * The identity those headers name, or a refusal.
 *
 * The author is resolved by the same function the stdio child runs over its
 * environment, so an agent is the same id on both transports. `CW_AUTHOR` is
 * the value the plugin pins for every peer.
 *
 * A shared identity — no agent name at all — is keyed per SESSION, never per
 * directory: every unnamed session would otherwise pool into one hosted
 * session and read each other's pushes.
 *
 * A named one is keyed by its default workspace as well as its directory. The
 * pooled connector reads that default on every write that names no board, so
 * two sessions pinned to different boards sharing one would each file into
 * whichever board initialized last.
 *
 * One opened on a board's socket is keyed by that board first, so it never
 * shares a hosted session with the same agent over TCP, and its default board
 * is the socket's whatever `x-cw-workspace` said. It must name its agent: the
 * board token its REST calls carry is minted for one.
 *
 * One opened with a board agent token (`token`) is keyed by that board and
 * that token, and must name the agent the token was minted for: the headers
 * cannot carry it into another agent's feed.
 */
export function resolveIdentity(
  headers: IdentityHeaders,
  sessionId: string,
  boardId?: string,
  token?: { tokenId: string; agentId: string },
): { ok: true; identity: ConnectorIdentity } | { ok: false; message: string } {
  const author = resolveAgentAuthor({
    ...(headers.agent !== undefined ? { CW_AGENT_NAME: headers.agent } : {}),
    ...(headers.agentLegacy !== undefined ? { FEEDBACK_AGENT_NAME: headers.agentLegacy } : {}),
    CW_AUTHOR: 'agent',
  });
  const shared = isSharedIdentity(author.id);
  if (!shared && !isValidAgentId(author.id)) {
    return {
      ok: false,
      message: 'x-cw-agent does not resolve to a valid agent id',
    };
  }
  if (boardId === undefined) {
    const key = shared
      ? `shared\n${sessionId}`
      : `${author.id}\n${headers.cwd}\n${headers.workspace ?? ''}`;
    return { ok: true, identity: { key, author, shared, headers } };
  }
  if (shared) {
    return { ok: false, message: 'a board socket session must name its agent (x-cw-agent)' };
  }
  const scoped = { ...headers, workspace: boardId };
  if (token !== undefined) {
    if (author.id !== token.agentId) {
      return {
        ok: false,
        message: `this board token was minted for the agent ${token.agentId}, and x-cw-agent names ${author.id}`,
      };
    }
    // An agent id has no colon, so this line never reads as a socket key's.
    const key = `board:${boardId}\ntoken:${token.tokenId}\n${author.id}\n${headers.cwd}`;
    const identity = { key, author, shared, headers: scoped, boardId, tokenId: token.tokenId };
    return { ok: true, identity };
  }
  const key = `board:${boardId}\n${author.id}\n${headers.cwd}`;
  return { ok: true, identity: { key, author, shared, headers: scoped, boardId } };
}

/** Snapshot values back into headers, so a restored identity passes exactly
 *  the checks a request's would. Encoded as a relay encodes them when any is
 *  not printable ASCII, which a Headers object would otherwise refuse. */
export function headersOf(saved: IdentityHeaders): Headers {
  const values = [saved.agent, saved.agentLegacy, saved.cwd, saved.workspace];
  const encode = values.some((v) => v !== undefined && !PRINTABLE_ASCII.test(v));
  const put = (v: string) => (encode ? encodeURIComponent(v) : v);
  const h = new Headers();
  if (encode) h.set(ENCODING_HEADER, 'percent');
  if (saved.agent) h.set('x-cw-agent', put(saved.agent));
  if (saved.agentLegacy) h.set('x-cw-agent-legacy', put(saved.agentLegacy));
  h.set('x-cw-cwd', put(saved.cwd));
  if (saved.workspace) h.set('x-cw-workspace', put(saved.workspace));
  if (saved.pluginVersion) h.set('x-cw-plugin-root', `/${saved.pluginVersion}`);
  return h;
}
