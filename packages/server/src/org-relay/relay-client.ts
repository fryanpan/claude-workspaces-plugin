/**
 * The relay's calls to project servers. Four, each an existing board verb,
 * so no route was added for the relay:
 *
 *   GET  /workspaces/<board>/docs/<outbox>/threads           read a seat's outbox
 *   GET  /workspaces/<board>/docs/<inbox>/threads            read a seat's replies
 *   POST /workspaces/<board>/docs/<inbox>/threads            deliver (a subject thread)
 *   POST /workspaces/<board>/docs/<doc>/threads/<t>/comments tell the sender the verdict
 *
 * Every call carries the server's Access service-token pair (when the config
 * gives one) and the relay's board-scoped agent token for the board it names.
 * The token is opaque here; the server's own door decides what it opens (an
 * `at2` admits exactly the routes a member of its one board may reach) and
 * attributes every write to the token's agent, whatever author the body
 * names.
 */
import type { RelayServer } from './relay-config.ts';

export type RelayFetch = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * The author the relay's writes name in their body. Behind an `at2` the
 * server ignores it and records the token's agent; it is what a co-located
 * server reached from loopback without a token records.
 */
export const RELAY_AUTHOR = { id: 'agent-relay', name: 'Relay', kind: 'agent' } as const;

/** The agent and board whose own token posted a comment, as the server
 *  recorded it outside the doc (`thread-opener-proofs.ts`). */
export interface TokenProof {
  agentId: string;
  boardId: string;
}

export interface RelayComment {
  id: string;
  authorId: string;
  text: string;
  /** A reply's proof. Null on an opener, whose proof is the thread's. */
  authorProof: TokenProof | null;
}

export interface RelayThread {
  id: string;
  status: string;
  createdById: string;
  comments: RelayComment[];
  /**
   * The agent and board whose own token opened the thread (a board token,
   * or the agent's session token on that board's server), as the server
   * recorded it outside the doc (`thread-opener-proofs.ts`), or null. An
   * author id alone is not this: loopback and a writable socket can both
   * write one without a token.
   */
  openerProof: TokenProof | null;
}

const REQUEST_TIMEOUT_MS = 10_000;
/** The most characters one outbox read may be. */
const MAX_OUTBOX_CHARS = 2_000_000;
/** The same for an inbox, which is read with its resolved threads. */
const MAX_INBOX_CHARS = 16_000_000;

function headers(server: RelayServer, board: string, json: boolean): Record<string, string> {
  return {
    authorization: `Bearer ${server.bearers.get(board) ?? ''}`,
    ...(server.serviceToken
      ? {
          'cf-access-client-id': server.serviceToken.clientId,
          'cf-access-client-secret': server.serviceToken.clientSecret,
        }
      : {}),
    ...(json ? { 'content-type': 'application/json' } : {}),
  };
}

function docPathPrefix(board: string): string {
  return `/workspaces/${encodeURIComponent(board)}`;
}

function docPath(doc: string): string {
  return `/docs/${encodeURIComponent(doc)}`;
}

async function call(
  fetchFn: RelayFetch,
  server: RelayServer,
  board: string,
  path: string,
  init: { method: 'GET' | 'POST'; body?: unknown },
): Promise<Response> {
  return fetchFn(`${server.baseUrl}${docPathPrefix(board)}${path}`, {
    method: init.method,
    headers: headers(server, board, init.body !== undefined),
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    redirect: 'manual',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
}

function tokenProof(raw: unknown): TokenProof | null {
  const proof = raw as { kind?: unknown; agentId?: unknown; boardId?: unknown } | null | undefined;
  return (proof?.kind === 'board-token' || proof?.kind === 'agent-token') &&
    typeof proof.agentId === 'string' &&
    typeof proof.boardId === 'string'
    ? { agentId: proof.agentId, boardId: proof.boardId }
    : null;
}

/** A seat's open outbox threads; null on any failure. */
export function readOutbox(
  fetchFn: RelayFetch,
  server: RelayServer,
  board: string,
  doc: string,
): Promise<RelayThread[] | null> {
  return readThreads(fetchFn, server, board, `${docPath(doc)}/threads?status=open`, {
    maxChars: MAX_OUTBOX_CHARS,
  });
}

/** Every thread on a seat's inbox; null on any failure. Resolved ones too: a
 *  lead may reply and resolve the thread before the next pass. */
export function readInbox(
  fetchFn: RelayFetch,
  server: RelayServer,
  board: string,
  doc: string,
): Promise<RelayThread[] | null> {
  return readThreads(fetchFn, server, board, `${docPath(doc)}/threads`, {
    maxChars: MAX_INBOX_CHARS,
  });
}

/** A thread list, rebuilt field by field. */
async function readThreads(
  fetchFn: RelayFetch,
  server: RelayServer,
  board: string,
  path: string,
  { maxChars }: { maxChars: number },
): Promise<RelayThread[] | null> {
  let body: unknown;
  try {
    const res = await call(fetchFn, server, board, path, { method: 'GET' });
    if (!res.ok) return null;
    const text = await res.text();
    if (text.length > maxChars) return null;
    body = JSON.parse(text);
  } catch {
    return null;
  }
  const raw = (body as { threads?: unknown })?.threads;
  if (!Array.isArray(raw)) return null;
  const out: RelayThread[] = [];
  for (const t of raw) {
    if (!t || typeof t !== 'object') continue;
    const r = t as Record<string, unknown>;
    const createdBy = r.createdBy as { id?: unknown } | undefined;
    if (typeof r.id !== 'string' || typeof createdBy?.id !== 'string') continue;
    if (!Array.isArray(r.comments)) continue;
    const comments: RelayComment[] = [];
    for (const c of r.comments) {
      if (!c || typeof c !== 'object') continue;
      const raw = c as Record<string, unknown>;
      const author = raw.author as { id?: unknown } | undefined;
      if (typeof author?.id !== 'string' || typeof raw.text !== 'string') continue;
      comments.push({
        id: typeof raw.id === 'string' ? raw.id : '',
        authorId: author.id,
        text: raw.text,
        authorProof: tokenProof(raw.authorProof),
      });
    }
    out.push({
      id: r.id,
      status: typeof r.status === 'string' ? r.status : '',
      createdById: createdBy.id,
      comments,
      openerProof: tokenProof(r.openerProof),
    });
  }
  return out;
}

/**
 * Open a subject thread on the recipient's inbox doc, addressed to `agentId`
 * when one is given. Null when it did not land; otherwise the thread it
 * landed as, whose id is null when the answer named none.
 *
 * The board refuses an address naming an agent it does not list as attached
 * (`bad_addressee`, `addressees.ts`); that answer delivers again without the
 * address rather than failing, since an unaddressed comment still reaches
 * the board's lead and a refused one would be retried forever.
 */
export async function deliverToInbox(
  fetchFn: RelayFetch,
  server: RelayServer,
  board: string,
  doc: string,
  text: string,
  requestId: string,
  agentId?: string,
): Promise<{ threadId: string | null } | null> {
  const landed = async (res: Response) => {
    const body = (await res.json().catch(() => null)) as { thread?: { id?: unknown } } | null;
    return { threadId: typeof body?.thread?.id === 'string' ? body.thread.id : null };
  };
  const post = (to: string | undefined) =>
    call(fetchFn, server, board, `${docPath(doc)}/threads`, {
      method: 'POST',
      // requestId makes a retry after a lost answer land once, not twice.
      body: {
        author: RELAY_AUTHOR,
        text,
        anchor: { kind: 'subject' },
        requestId,
        ...(to ? { to: [to] } : {}),
      },
    });
  try {
    const res = await post(agentId);
    if (res.ok) return landed(res);
    if (res.status !== 400 || agentId === undefined) return null;
    const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
    if (body?.error !== 'bad_addressee') return null;
    const again = await post(undefined);
    return again.ok ? landed(again) : null;
  } catch {
    return null;
  }
}

/** Tell the sender the verdict, on the thread it sent from: its outbox
 *  thread, or the inbox thread it replied on. Best effort: the log is the
 *  record. */
export async function replyToSender(
  fetchFn: RelayFetch,
  server: RelayServer,
  board: string,
  doc: string,
  threadId: string,
  text: string,
): Promise<boolean> {
  try {
    const res = await call(
      fetchFn,
      server,
      board,
      `${docPath(doc)}/threads/${encodeURIComponent(threadId)}/comments`,
      { method: 'POST', body: { author: RELAY_AUTHOR, text } },
    );
    return res.ok;
  } catch {
    return false;
  }
}
