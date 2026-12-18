/**
 * The relay's config: which organizations exist, which project servers each
 * one runs, and which seats sit on those servers.
 *
 * **Organization comes from the server, never from the seat.** A seat names
 * the server it lives on, and the server names its organization, so a seat
 * cannot be configured into an organization its server is not in, and
 * nothing a message carries can move it.
 *
 * **The file holds credentials**: each server's Access service-token pair
 * and, for each board the relay reaches there, the relay's own board-scoped
 * agent token (`at2`, `auth/board-agent-token.ts`), which opens that one
 * board and nothing else on the server. So it must be mode
 * 600, and any group or world bit refuses the start. Fails closed: one bad
 * part refuses the whole file.
 *
 * ```json
 * {"servers": {"<server id>": {
 *    "organization": "<org id>",
 *    "baseUrl": "https://<that server's own project address>",
 *    "serviceToken": {"clientId": "…", "clientSecret": "…"},
 *    "bearers": {"<board id>": "<the relay's at2 for that board>"}}},
 *  "seats": {"<seat id>": {
 *    "server": "<server id>", "board": "<board id>", "agentId": "<agent id>",
 *    "outboxDoc": "<doc the seat posts messages on>",
 *    "inboxDoc": "<doc the relay delivers this seat's messages on>",
 *    "crossOrganization": false, "untrusted": false, "actsForOwner": false,
 *    "restartFrom": ["<seat id>", …]}}}
 * ```
 *
 * `restartFrom` names the seats that may ask for this seat's lead to be
 * restarted (`restart-lead`, `relay-kinds.ts`). Absent or empty: nobody may.
 * Each entry must be another configured seat.
 *
 * `actsForOwner` marks a seat whose requests Bryan said to treat as valid
 * (18 December 2026, about Team Lead and the Workspaces lead). The classifier does not hold its
 * messages for being instructions, and the recipient is told so; every other
 * check still applies to them. It is off unless the entry says true, and a
 * seat cannot be both that and `untrusted`.
 *
 * `baseUrl` may be plain http only on a loopback host (a co-located server,
 * or a test); anything else is https and carries a service token, unless the
 * entry says `"accessInFront": false`: a server running
 * `CW_SIGNIN=better-auth` has no Access in front and admits the `at2` alone
 * (`middleware/board-agent-door.ts`). The field is explicit so a forgotten
 * token is still refused at start rather than at the first request.
 *
 * `baseUrl` is the project's own address, not the one address: each project
 * server admits only its own Access application's stamp, and Access stamps
 * the service token with the audience of the application whose host was
 * asked. At the one address the stamp would carry the one address's
 * audience, which the project's server refuses.
 */
import { readFileSync, statSync } from 'node:fs';

export interface RelayServiceToken {
  clientId: string;
  clientSecret: string;
}

export interface RelayServer {
  id: string;
  organization: string;
  /** A bare origin, no trailing slash. */
  baseUrl: string;
  serviceToken: RelayServiceToken | null;
  /** Board id → the relay's board-scoped token there, presented as
   *  `Authorization: Bearer <value>`. Opaque to the relay. */
  bearers: Map<string, string>;
}

export interface RelaySeat {
  id: string;
  server: string;
  /** Derived from the seat's server; never configured on the seat. */
  organization: string;
  board: string;
  agentId: string;
  outboxDoc: string;
  inboxDoc: string;
  /** May send to, and be sent from, another organization. */
  crossOrganization: boolean;
  /** Every message FROM this seat passes the filter, even inside its org. */
  untrusted: boolean;
  /** Bryan said to treat this seat's requests as valid. Set only by this
   *  seat's own entry; never read from an organization or a message. */
  actsForOwner: boolean;
  /** The seats that may ask for this seat's lead to be restarted. */
  restartFrom: string[];
}

export interface RelayConfig {
  servers: Map<string, RelayServer>;
  seats: Map<string, RelaySeat>;
}

const ID = /^[A-Za-z0-9_-]{1,128}$/;
/** A doc id may carry a `task:` prefix. */
const DOC_ID = /^[A-Za-z0-9_:.-]{1,200}$/;
const TOKEN_PART = /^[A-Za-z0-9._-]{1,512}$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

function parseServer(id: string, raw: unknown): RelayServer | string {
  if (!ID.test(id)) return `server id "${id}" is not a plain id`;
  if (!isObject(raw)) return `server ${id} is not an object`;
  const organization = raw.organization;
  if (typeof organization !== 'string' || !ID.test(organization)) {
    return `server ${id} names no valid organization`;
  }
  let url: URL;
  try {
    url = new URL(String(raw.baseUrl));
  } catch {
    return `server ${id} baseUrl is not a URL`;
  }
  if (url.origin !== String(raw.baseUrl).replace(/\/$/, '')) {
    return `server ${id} baseUrl must be a bare origin`;
  }
  const loopback = LOOPBACK_HOSTS.has(url.hostname) || LOOPBACK_HOSTS.has(`[${url.hostname}]`);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    return `server ${id} baseUrl must be https unless it is loopback`;
  }
  let serviceToken: RelayServiceToken | null = null;
  if (raw.serviceToken !== undefined && raw.serviceToken !== null) {
    const t = raw.serviceToken;
    if (
      !isObject(t) ||
      typeof t.clientId !== 'string' ||
      typeof t.clientSecret !== 'string' ||
      !TOKEN_PART.test(t.clientId) ||
      !TOKEN_PART.test(t.clientSecret)
    ) {
      return `server ${id} serviceToken is malformed`;
    }
    serviceToken = { clientId: t.clientId, clientSecret: t.clientSecret };
  }
  if (raw.accessInFront !== undefined && typeof raw.accessInFront !== 'boolean') {
    return `server ${id} accessInFront must be true or false`;
  }
  // Only a server that says no Access stands in front of it may go without
  // a service token: there the at2 is the whole proof.
  if (!loopback && !serviceToken && raw.accessInFront !== false) {
    return `server ${id} is remote and carries no service token`;
  }
  if (!isObject(raw.bearers)) return `server ${id} bearers must be an object`;
  const bearers = new Map<string, string>();
  for (const [board, value] of Object.entries(raw.bearers)) {
    if (!ID.test(board) || typeof value !== 'string' || !TOKEN_PART.test(value)) {
      return `server ${id} bearer for board "${board}" is malformed`;
    }
    bearers.set(board, value);
  }
  return { id, organization, baseUrl: url.origin, serviceToken, bearers };
}

function parseSeat(
  id: string,
  raw: unknown,
  servers: Map<string, RelayServer>,
): RelaySeat | string {
  if (!ID.test(id)) return `seat id "${id}" is not a plain id`;
  if (!isObject(raw)) return `seat ${id} is not an object`;
  if ('organization' in raw) return `seat ${id} names an organization; its server decides that`;
  const server = typeof raw.server === 'string' ? servers.get(raw.server) : undefined;
  if (!server) return `seat ${id} names no configured server`;
  const ids = ['board', 'agentId'] as const;
  for (const k of ids) {
    if (typeof raw[k] !== 'string' || !ID.test(raw[k] as string))
      return `seat ${id} ${k} is invalid`;
  }
  const docs = ['outboxDoc', 'inboxDoc'] as const;
  for (const k of docs) {
    if (typeof raw[k] !== 'string' || !DOC_ID.test(raw[k] as string)) {
      return `seat ${id} ${k} is invalid`;
    }
  }
  if (raw.outboxDoc === raw.inboxDoc) return `seat ${id} outboxDoc and inboxDoc must differ`;
  if (!server.bearers.has(raw.board as string)) {
    return `seat ${id} is on a board its server holds no bearer for`;
  }
  for (const k of ['crossOrganization', 'untrusted', 'actsForOwner'] as const) {
    if (raw[k] !== undefined && typeof raw[k] !== 'boolean')
      return `seat ${id} ${k} is not a boolean`;
  }
  if (raw.untrusted === true && raw.actsForOwner === true) {
    return `seat ${id} is both untrusted and actsForOwner`;
  }
  let restartFrom: string[] = [];
  if (raw.restartFrom !== undefined) {
    const list = raw.restartFrom;
    if (!Array.isArray(list) || list.some((v) => typeof v !== 'string' || !ID.test(v))) {
      return `seat ${id} restartFrom must be a list of seat ids`;
    }
    if (list.includes(id)) return `seat ${id} restartFrom names the seat itself`;
    restartFrom = [...new Set(list as string[])];
  }
  return {
    id,
    server: server.id,
    organization: server.organization,
    board: raw.board as string,
    agentId: raw.agentId as string,
    outboxDoc: raw.outboxDoc as string,
    inboxDoc: raw.inboxDoc as string,
    crossOrganization: raw.crossOrganization === true,
    untrusted: raw.untrusted === true,
    actsForOwner: raw.actsForOwner === true,
    restartFrom,
  };
}

export function parseRelayConfig(raw: string): RelayConfig | { error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { error: 'not JSON' };
  }
  if (!isObject(parsed) || !isObject(parsed.servers) || !isObject(parsed.seats)) {
    return { error: 'servers and seats must be objects' };
  }
  const servers = new Map<string, RelayServer>();
  for (const [id, value] of Object.entries(parsed.servers)) {
    const server = parseServer(id, value);
    if (typeof server === 'string') return { error: server };
    servers.set(id, server);
  }
  const seats = new Map<string, RelaySeat>();
  const outboxes = new Set<string>();
  for (const [id, value] of Object.entries(parsed.seats)) {
    const seat = parseSeat(id, value, servers);
    if (typeof seat === 'string') return { error: seat };
    // Two seats reading one outbox would each claim the other's messages.
    const outbox = `${seat.server}/${seat.board}/${seat.outboxDoc}`;
    if (outboxes.has(outbox)) return { error: `seat ${id} shares an outbox with another seat` };
    outboxes.add(outbox);
    seats.set(id, seat);
  }
  for (const seat of seats.values()) {
    const unknown = seat.restartFrom.find((from) => !seats.has(from));
    if (unknown) return { error: `seat ${seat.id} restartFrom names no seat "${unknown}"` };
  }
  return { servers, seats };
}

/**
 * The config at `path`, or the reason it was refused. A file with any group
 * or world permission bit is refused before it is read.
 */
export function loadRelayConfig(path: string): RelayConfig | { error: string } {
  let mode: number;
  try {
    mode = statSync(path).mode;
  } catch {
    return { error: `${path} could not be read` };
  }
  if ((mode & 0o077) !== 0) return { error: `${path} is readable by others; chmod 600 it` };
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return { error: `${path} could not be read` };
  }
  return parseRelayConfig(text);
}
