/**
 * Bring your own agent, for an app built on the kit.
 *
 * 1. The app calls `makeLink` for a person it already lets in, with the
 *    rights the agent gets and the latest moment it may have them. The code
 *    is 256 random bits, works once, for 15 minutes, and a newer link for
 *    the same person replaces it. Only its SHA-256 is stored.
 * 2. The person pastes `askToConnect(link, app)` to their agent. `linkResponse` answers a
 *    `GET` with instructions, which spends nothing, and a `POST` with a key,
 *    which spends the link.
 * 3. The agent sends the key as a bearer token. `check` says who it is and
 *    what it may do, or `null`. The first request it accepts is what turns
 *    the owner's `status` to connected.
 *
 * It runs inside the app's Durable Object and keeps its rows in that object's
 * SQLite, so a link and a connection outlive hibernation. A key is refused
 * once its connection is gone from there, once it expires, and once the
 * app's secret changes.
 *
 * The app owns the routes, what each right means, and the sockets: `onChange`
 * tells it when a connection ends, so it can close them.
 */
import { agentPrincipal } from '../agent/principal.ts';
import type { Principal } from '../collab/index.ts';
import type { SqlStorageLike } from '../do/sql-storage.ts';
import { asData } from '../text/name-as-data.ts';
import {
  CONNECT_CODE,
  type ConnectKeys,
  SECRET_MIN,
  connectKeys,
  hashCode,
  newCode,
} from './connect-keys.ts';
import { type ConnectGuide, connectPage, deadLinkPage, resolveCall } from './connect-page.ts';
import {
  type ConnectRefusal,
  PRIVATE_HEADERS,
  connectRefusal,
  refusalResponse,
} from './connect-refusals.ts';
import { type GrantRow, type LinkRow, connectStore } from './connect-store.ts';

/** How long a link works after it is made. */
export const LINK_TTL_MS = 15 * 60_000;
/** The longest a key can live, whatever `endsAt` says. */
export const MAX_ACCESS_MS = 90 * 24 * 60 * 60_000;

const ID = /^[\x21-\x7e]{1,256}$/;
const RIGHT = /^[a-z][a-z0-9_-]{0,31}$/;
const RIGHTS_MAX = 20;

export interface ConnectOwner {
  /** The app's id for the person: 1 to 256 visible ASCII characters. */
  id: string;
  /** What they call themselves. It may be blank, and nobody checked it. */
  name?: string;
}

/** One person's connected agent. */
export interface AgentConnection {
  owner: ConnectOwner;
  /** Who the agent is to a room: pass `principal.id` to `room.revoke`. The
   *  same agent id each time the same person connects. */
  principal: Principal;
  /** "Alice's agent". */
  name: string;
  rights: readonly string[];
  connectedAt: number;
  /** When its first request was checked; `null` until then. */
  provenAt: number | null;
  expiresAt: number;
}

/** `waiting`: a link was traded for a key that no request has used yet. */
export type AgentStatus =
  | { state: 'none' }
  | { state: 'waiting' | 'connected'; connection: AgentConnection };

/** Why a connection ended. */
export type ConnectionEnd = 'disconnected' | 'replaced' | 'expired' | 'secret_changed';

export type ConnectChange =
  | { kind: 'redeemed' | 'proven'; connection: AgentConnection }
  | { kind: 'ended'; reason: ConnectionEnd; connection: AgentConnection };

/** Who a checked request is from. */
export interface CheckedAgent {
  principal: Principal;
  /** "Alice's agent". */
  name: string;
  owner: ConnectOwner;
  rights: readonly string[];
  /** Milliseconds since the epoch. Close a socket opened with this by then. */
  expiresAt: number;
}

export type MakeLinkResult =
  | { ok: true; code: string; expiresAt: number }
  | { ok: false; refusal: ConnectRefusal };

export type RedeemResult =
  | { ok: true; key: string; connection: AgentConnection }
  | { ok: false; refusal: ConnectRefusal };

export interface AgentConnectOptions {
  /** `ctx.storage` of the Durable Object. */
  storage: SqlStorageLike;
  /** At least 32 characters, random, and never sent anywhere. Changing it
   *  ends every link and every key. */
  secret: string;
  /** This app, or this room of it. A key works only where `id` matches. */
  app: { id: string; name: string };
  /** What the agent is told it can do, given the rights its link carries. */
  guide: (link: { rights: readonly string[] }) => ConnectGuide;
  /** The longest a key may live. Default and most: `MAX_ACCESS_MS`. */
  maxAccessMs?: number;
  /** Milliseconds since the epoch. Default `Date.now`. */
  now?: () => number;
  /** Told of each change after it is stored. On `ended`, call
   *  `room.revoke(connection.principal.id)` and close what else is open.
   *  A replaced connection ends before its successor's key is handed out. */
  onChange?: (change: ConnectChange) => void;
  /** Told when `onChange` throws. The change is stored either way, so the
   *  agent still gets its key or its answer. Default `console.error`. */
  onError?: (err: unknown) => void;
}

export interface AgentConnect {
  /** A code for `owner`. The app puts it at the end of a path of its own,
   *  such as `/connect/<code>`, never in a query string. */
  makeLink(
    owner: ConnectOwner,
    grant: { rights: readonly string[]; endsAt: number },
  ): Promise<MakeLinkResult>;
  /** The whole answer for the link's address: `GET` and `HEAD` get the
   *  instructions, `POST` redeems. `publicUrl` is the link as the agent
   *  sees it, when `req.url` is not. */
  linkResponse(req: Request, code: string, opts?: { publicUrl?: string }): Promise<Response>;
  /** Spend a code. A refusal the person can fix spends nothing. */
  redeem(req: Request, code: string): Promise<RedeemResult>;
  /** Who a request's bearer key names, or `null`. */
  check(req: Request): Promise<CheckedAgent | null>;
  /** What to answer when `check` says `null`. */
  notConnected(): ConnectRefusal;
  status(ownerId: string): Promise<AgentStatus>;
  /** End the owner's connection and any unused link. True when a
   *  connection was there to end. */
  disconnect(ownerId: string): Promise<boolean>;
  /** End every connection past its time or made under an earlier secret.
   *  For the object's `alarm()`. */
  endExpired(): Promise<AgentConnection[]>;
  /** When the next connection expires, or `null` with nothing connected.
   *  It cannot see a changed secret: run `endExpired` when the object
   *  starts, too. */
  nextExpiry(): number | null;
}

/** Headers a browser sets itself and a page cannot remove. `Sec-Fetch-Mode`
 *  is not here: Node's `fetch` sends it too. */
const BROWSER_HEADERS = ['origin', 'sec-fetch-site', 'sec-fetch-dest'];

/** A typed name, without the characters nobody can see (zero-width, text
 *  direction and tag characters), which could carry words to the agent that
 *  its person cannot read. */
const cleanName = (name: string | undefined): string =>
  asData((name ?? '').replace(/\p{Cf}/gu, ''), '');

const agentName = (ownerName: string): string => `${ownerName.split(' ')[0] || 'A guest'}'s agent`;

function connectionOf(g: GrantRow): AgentConnection {
  const name = agentName(g.ownerName);
  return {
    owner: g.ownerName ? { id: g.owner, name: g.ownerName } : { id: g.owner },
    principal: agentPrincipal(g.agent, name),
    name,
    rights: g.rights,
    connectedAt: g.createdAt,
    provenAt: g.provenAt,
    expiresAt: g.expiresAt,
  };
}

export function createAgentConnect(opts: AgentConnectOptions): AgentConnect {
  const { app, secret } = opts;
  if (typeof secret !== 'string' || secret.length < SECRET_MIN) {
    throw new TypeError(`createAgentConnect: \`secret\` needs at least ${SECRET_MIN} characters`);
  }
  if (!ID.test(app.id)) {
    throw new TypeError('createAgentConnect: `app.id` is 1 to 256 visible ASCII characters');
  }
  const maxAccess = Math.min(opts.maxAccessMs ?? MAX_ACCESS_MS, MAX_ACCESS_MS);
  if (!(maxAccess > 0)) throw new TypeError('createAgentConnect: `maxAccessMs` must be over 0');
  const now = opts.now ?? Date.now;
  const store = connectStore(opts.storage);
  const appLabel = asData(app.name, 'the app');
  const refuse = (error: Parameters<typeof connectRefusal>[1]): ConnectRefusal =>
    connectRefusal(appLabel, error);

  let made: Promise<ConnectKeys> | undefined;
  const keys = (): Promise<ConnectKeys> => {
    made ??= connectKeys(secret);
    return made;
  };

  const onError = opts.onError ?? ((err) => console.error('agent-connect: onChange threw', err));
  /** Tell the app of every change, even when it throws on one: the rows are
   *  already written, so a change skipped here would never be told again. */
  const tell = (changes: ConnectChange[]): void => {
    for (const change of changes) {
      try {
        opts.onChange?.(change);
      } catch (err) {
        onError(err);
      }
    }
  };

  const endOf = (g: GrantRow, epoch: string, otherwise: ConnectionEnd): ConnectChange => ({
    kind: 'ended',
    reason: g.epoch !== epoch ? 'secret_changed' : g.expiresAt <= now() ? 'expired' : otherwise,
    connection: connectionOf(g),
  });

  /** Why a stored link cannot be used now, or `null` when it can. */
  const linkRefusal = (link: LinkRow | null, epoch: string): ConnectRefusal | null => {
    if (!link || link.epoch !== epoch) return refuse('link_unknown');
    if (link.app !== app.id) return refuse('wrong_app');
    if (link.dead) return refuse(`link_${link.dead}`);
    if (link.expiresAt <= now()) return refuse('link_expired');
    if (link.endsAt <= now()) return refuse('access_ended');
    return null;
  };

  const find = async (
    code: string,
  ): Promise<
    | { ok: true; hash: string; link: LinkRow; keys: ConnectKeys }
    | { ok: false; refusal: ConnectRefusal }
  > => {
    if (!CONNECT_CODE.test(code)) return { ok: false, refusal: refuse('link_unknown') };
    const [k, hash] = await Promise.all([keys(), hashCode(code)]);
    const link = store.link(hash);
    const refusal = linkRefusal(link, k.epoch);
    return refusal || !link
      ? { ok: false, refusal: refusal ?? refuse('link_unknown') }
      : { ok: true, hash, link, keys: k };
  };

  const accessEnd = (link: LinkRow): number => Math.min(link.endsAt, now() + maxAccess);

  /** The guide with its addresses made absolute. */
  const callsFor = (rights: readonly string[], linkUrl: string) => {
    const guide = opts.guide({ rights });
    return {
      firstRead: resolveCall(guide.firstRead, linkUrl),
      calls: (guide.calls ?? []).map((call) => resolveCall(call, linkUrl)),
    };
  };

  /** `prepare` is the app's code the reply needs. It runs before the link is
   *  spent, so if it throws, the link still works. */
  const redeemWith = async <T>(
    req: Request,
    code: string,
    prepare: (rights: readonly string[]) => T,
  ): Promise<(RedeemResult & { ok: false }) | (RedeemResult & { ok: true; prepared: T })> => {
    if (BROWSER_HEADERS.some((h) => req.headers.has(h))) {
      return { ok: false, refusal: refuse('browser_not_allowed') };
    }
    if (req.headers.has('cookie') || req.headers.has('authorization')) {
      return { ok: false, refusal: refuse('credentials_not_allowed') };
    }
    const found = await find(code);
    if (!found.ok) return found;
    const { hash, link, keys: k } = found;
    const prepared = prepare(link.rights);
    const grant: GrantRow = {
      app: app.id,
      owner: link.owner,
      ownerName: link.ownerName,
      grant: crypto.randomUUID(),
      agent: await k.agentId(app.id, link.owner),
      rights: link.rights,
      createdAt: now(),
      provenAt: null,
      expiresAt: accessEnd(link),
      epoch: k.epoch,
    };
    // Signed before the link is spent, so nothing after the spend waits.
    const key = await k.sign({
      app: grant.app,
      owner: grant.owner,
      agent: grant.agent,
      rights: grant.rights,
      grant: grant.grant,
      exp: grant.expiresAt,
    });
    // Another redeem may have run during the waits above, so the link is
    // judged again in the transaction that spends it.
    let refusal: ConnectRefusal | null = null;
    const spent = store.spend(hash, grant, (latest) => {
      refusal = linkRefusal(latest, k.epoch);
      return refusal === null;
    });
    if (!spent) return { ok: false, refusal: refusal ?? refuse('link_used') };
    const connection = connectionOf(grant);
    tell([
      ...(spent.replaced ? [endOf(spent.replaced, k.epoch, 'replaced')] : []),
      { kind: 'redeemed', connection },
    ]);
    return { ok: true, key, connection, prepared };
  };

  return {
    async redeem(req, code) {
      const res = await redeemWith(req, code, () => null);
      return res.ok ? { ok: true, key: res.key, connection: res.connection } : res;
    },
    async makeLink(owner, { rights, endsAt }) {
      if (!ID.test(owner.id)) {
        throw new TypeError('makeLink: `owner.id` is 1 to 256 visible ASCII characters');
      }
      const held = [...new Set(rights)];
      if (held.length === 0 || held.length > RIGHTS_MAX || !held.every((r) => RIGHT.test(r))) {
        throw new TypeError(
          `makeLink: \`rights\` is 1 to ${RIGHTS_MAX} lowercase words such as "read"`,
        );
      }
      if (!Number.isFinite(endsAt)) throw new TypeError('makeLink: `endsAt` is not a time');
      const code = newCode();
      const [k, hash] = await Promise.all([keys(), hashCode(code)]);
      const at = now();
      if (endsAt <= at) return { ok: false, refusal: refuse('access_ended') };
      const expiresAt = at + LINK_TTL_MS;
      store.addLink(
        hash,
        {
          app: app.id,
          owner: owner.id,
          ownerName: cleanName(owner.name),
          rights: held,
          endsAt: Math.floor(endsAt),
          expiresAt,
          epoch: k.epoch,
        },
        at,
      );
      return { ok: true, code, expiresAt };
    },
    async linkResponse(req, code, { publicUrl } = {}) {
      const url = new URL(publicUrl ?? req.url);
      const linkUrl = `${url.origin}${url.pathname}`;
      if (req.method === 'POST') {
        const res = await redeemWith(req, code, (rights) => callsFor(rights, linkUrl));
        if (!res.ok) return refusalResponse(res.refusal);
        const { connection: c, key, prepared } = res;
        return new Response(
          JSON.stringify({
            ok: true,
            key,
            expiresAt: new Date(c.expiresAt).toISOString(),
            app: { id: app.id, name: appLabel },
            agent: { id: c.principal.id, name: c.name },
            person: c.owner.name ?? null,
            rights: c.rights,
            ...prepared,
          }),
          { status: 201, headers: { 'content-type': 'application/json', ...PRIVATE_HEADERS } },
        );
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        const message = 'GET this link to read what to do, then POST it to connect.';
        return new Response(JSON.stringify({ error: 'method_not_allowed', message }), {
          status: 405,
          headers: { 'content-type': 'application/json', allow: 'GET, HEAD, POST' },
        });
      }
      const found = await find(code);
      const text = found.ok
        ? connectPage({
            linkUrl,
            appId: app.id,
            appName: app.name,
            ownerName: found.link.ownerName,
            rights: found.link.rights,
            linkExpiresAt: found.link.expiresAt,
            accessEndsAt: accessEnd(found.link),
            guide: opts.guide({ rights: found.link.rights }),
          })
        : deadLinkPage(found.refusal);
      // A browser shows text/plain; an agent reads markdown either way.
      const plain = (req.headers.get('accept') ?? '').includes('text/html');
      return new Response(req.method === 'HEAD' ? null : text, {
        status: found.ok ? 200 : found.refusal.status,
        headers: {
          'content-type': `text/${plain ? 'plain' : 'markdown'}; charset=utf-8`,
          ...PRIVATE_HEADERS,
        },
      });
    },
    async check(req) {
      const bearer = /^Bearer +(\S+)$/i.exec(req.headers.get('authorization') ?? '')?.[1];
      if (!bearer) return null;
      const k = await keys();
      const claims = await k.verify(bearer);
      if (!claims || claims.app !== app.id || claims.exp <= now()) return null;
      // The signature says the key was ours; the row says it still is.
      const grant = store.grant(app.id, claims.owner);
      if (!grant || grant.grant !== claims.grant) return null;
      const at = now();
      if (store.prove(grant.grant, at)) {
        tell([{ kind: 'proven', connection: connectionOf({ ...grant, provenAt: at }) }]);
      }
      const { owner, principal, name } = connectionOf(grant);
      return { principal, name, owner, rights: claims.rights, expiresAt: claims.exp };
    },
    notConnected: () => refuse('not_connected'),
    async status(ownerId) {
      const { epoch } = await keys();
      const grant = store.grant(app.id, ownerId);
      if (!grant || grant.epoch !== epoch || grant.expiresAt <= now()) return { state: 'none' };
      return {
        state: grant.provenAt === null ? 'waiting' : 'connected',
        connection: connectionOf(grant),
      };
    },
    async disconnect(ownerId) {
      const { epoch } = await keys();
      store.cancelLinks(app.id, ownerId);
      const grant = store.removeGrant(app.id, ownerId);
      if (!grant) return false;
      tell([endOf(grant, epoch, 'disconnected')]);
      return true;
    },
    async endExpired() {
      const { epoch } = await keys();
      const ended = store.sweep(app.id, epoch, now());
      tell(ended.map((g) => endOf(g, epoch, 'expired')));
      return ended.map(connectionOf);
    },
    nextExpiry: () => store.nextExpiry(app.id),
  };
}
