import { editDocAction } from '@claude-workspaces/app-kit/agent';
import {
  type AgentConnect,
  type CheckedAgent,
  askToConnect,
  createAgentConnect,
  refusalResponse,
  rightRefusal,
} from '@claude-workspaces/app-kit/agent-connect';
import {
  type DurableRoom,
  type HibernatingSocket,
  SERVER_PRINCIPAL,
  createDurableRoom,
  sqlCollabStorage,
} from '@claude-workspaces/app-kit/do';
/**
 * A Worker app outside this repo whose people have no login, as
 * `outside-app.test.ts` installs it: one group code lets everybody in, and
 * the Worker gives each browser a signed cookie with a random guest id and
 * whatever name they typed. A person connects their own agent with one link.
 * The agent reads the room and adds notes; it cannot edit or erase.
 *
 *   POST /join            the group code and a name, for the cookie
 *   GET  /room            the text and the notes (person or agent)
 *   PUT  /text            replace the text (person)
 *   POST /notes           add a note (person or agent)
 *   DELETE /notes/<id>    erase one (person)
 *   /my-agent             POST a link, GET the status, DELETE to disconnect
 *   /connect/<code>       the link itself, answered by the kit
 *   GET  /ws              watch the room (agent, over a WebSocket)
 */
import type { DurableObjectNamespace, DurableObjectState } from '@cloudflare/workers-types';

// The Workers runtime has this; the DOM types this repo checks with do not.
declare const WebSocketPair: { new (): { 0: WebSocket; 1: WebSocket } };

interface Env {
  ROOM: DurableObjectNamespace;
  APP_SECRET: string;
  GROUP_CODE: string;
  /** How long a guest stays, in milliseconds. */
  STAY_MS: string;
}

type Socket = HibernatingSocket & { readonly readyState: number };
interface Guest {
  id: string;
  name: string;
  endsAt: number;
}

const ROOM = 'harborlight';
const utf8 = new TextEncoder();
const json = (status: number, body: unknown): Response => Response.json(body, { status });
const refused = (status: number, error: string): Response => json(status, { error });

/** What cookies and agent keys are signed under. The group code is part of it,
 *  so changing the code ends every guest, link and agent at once. */
const signingSecret = (env: Env): string => `${env.APP_SECRET}:${env.GROUP_CODE}`;

async function cookieKey(env: Env): Promise<CryptoKey> {
  const algorithm = { name: 'HMAC', hash: 'SHA-256' };
  const raw = utf8.encode(`guest-cookie:${signingSecret(env)}`);
  return crypto.subtle.importKey('raw', raw, algorithm, false, ['sign', 'verify']);
}

const hex = (bytes: ArrayBuffer): string =>
  [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');

async function guestCookie(env: Env, guest: Guest): Promise<string> {
  const body = encodeURIComponent(JSON.stringify(guest));
  const mac = await crypto.subtle.sign('HMAC', await cookieKey(env), utf8.encode(body));
  return `guest=${body}.${hex(mac)}`;
}

async function guestOf(env: Env, req: Request): Promise<Guest | null> {
  const m = /(?:^|; )guest=([^;]*)\.([0-9a-f]{64})/.exec(req.headers.get('cookie') ?? '');
  if (!m?.[1] || !m[2]) return null;
  const mac = Uint8Array.from(m[2].match(/../g) ?? [], (h) => Number.parseInt(h, 16));
  if (!(await crypto.subtle.verify('HMAC', await cookieKey(env), mac, utf8.encode(m[1])))) {
    return null;
  }
  const guest = JSON.parse(decodeURIComponent(m[1])) as Guest;
  return guest.endsAt > Date.now() ? guest : null;
}

export class HarborlightRoom {
  private readonly room: DurableRoom<Socket>;
  private readonly connect: AgentConnect;

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: Env,
  ) {
    this.room = createDurableRoom({
      ctx: ctx as unknown as { acceptWebSocket(ws: Socket): void; getWebSockets(): Socket[] },
      storage: sqlCollabStorage(ctx.storage),
      actions: {
        editText: editDocAction(),
        addNote: ({ doc }, { id, by, text }) => doc.getMap('notes').set(String(id), { by, text }),
        eraseNote: ({ doc }, { id }) => doc.getMap('notes').delete(String(id)),
      },
    });
    this.connect = createAgentConnect({
      storage: ctx.storage,
      secret: signingSecret(env),
      app: { id: ROOM, name: 'Harborlight' },
      guide: () => ({
        about: 'You can read the shared text and notes, and add a note. You cannot edit or erase.',
        firstRead: { what: 'Read the room', url: '/room' },
        calls: [{ what: 'Add a note', method: 'POST', url: '/notes', body: { text: 'Hello' } }],
      }),
      onChange: (change) => {
        if (change.kind === 'ended') this.room.revoke(change.connection.principal.id);
      },
    });
    // Ends what an earlier secret made, and re-arms the alarm.
    void ctx.blockConcurrencyWhile(() => this.alarm());
  }

  /** Close an agent's sockets when its time is up. */
  async alarm(): Promise<void> {
    await this.connect.endExpired();
    await this.armExpiry();
  }

  private async armExpiry(): Promise<void> {
    const at = this.connect.nextExpiry();
    if (at !== null) await this.ctx.storage.setAlarm(at);
  }

  private read(): Response {
    const res = this.room.read(ROOM, (doc) => ({
      text: doc.getText('body').toString(),
      notes: doc.getMap('notes').toJSON(),
    }));
    return res.ok ? json(200, res.value) : refused(500, res.error);
  }

  /** Every write goes in as the server, after the checks in `fetch`, so no
   *  agent ever holds an edit role in the room. */
  private write(action: string, body: Record<string, unknown>): Response {
    const res = this.room.action(ROOM, SERVER_PRINCIPAL, action, body);
    return res.ok ? json(200, { ok: true, id: body.id }) : refused(400, res.error);
  }

  private note(body: string, by: string): Response {
    let text: unknown;
    try {
      ({ text } = JSON.parse(body) as { text?: unknown });
    } catch {
      return refused(400, 'bad_note');
    }
    if (typeof text !== 'string' || text.length > 2000) return refused(400, 'bad_note');
    return this.write('addNote', { id: crypto.randomUUID(), by, text });
  }

  async fetch(req: Request): Promise<Response> {
    const { pathname } = new URL(req.url);
    const code = /^\/connect\/([^/]+)$/.exec(pathname)?.[1];
    if (code) {
      const res = await this.connect.linkResponse(req, code);
      await this.armExpiry();
      return res;
    }
    // A request with a key is the agent's, whatever cookie came with it.
    if (req.headers.has('authorization')) {
      // The body first: a key checked before a slow body arrives may have
      // ended by the time the write runs.
      const body = await req.text();
      const agent = await this.connect.check(req);
      return agent
        ? this.asAgent(req, pathname, body, agent)
        : refusalResponse(this.connect.notConnected());
    }
    const guest = await guestOf(this.env, req);
    if (!guest) return refused(401, 'join_first');
    if (req.method !== 'GET' && req.headers.get('origin') !== new URL(req.url).origin) {
      return refused(403, 'wrong_origin');
    }
    return this.asGuest(req, pathname, guest);
  }

  webSocketMessage(ws: Socket, message: ArrayBuffer | string): void {
    this.room.message(ws, message);
  }

  webSocketClose(ws: Socket): void {
    this.room.close(ws);
  }

  private asAgent(req: Request, path: string, body: string, agent: CheckedAgent): Response {
    const route = `${req.method} ${path.replace(/^\/notes\/.+/, '/notes/:id')}`;
    const need = { 'GET /room': 'read', 'GET /ws': 'read', 'POST /notes': 'note' }[route] ?? 'edit';
    const refusal = rightRefusal(agent, need);
    if (refusal) return refusalResponse(refusal);
    if (route === 'POST /notes') return this.note(body, agent.name);
    if (route !== 'GET /ws') return this.read();
    const pair = new WebSocketPair();
    const res = this.room.accept(pair[1] as unknown as Socket, {
      roomId: ROOM,
      principal: agent.principal,
      role: 'view',
    });
    if (!res.ok) return refused(403, res.error);
    return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
  }

  private async asGuest(req: Request, path: string, guest: Guest): Promise<Response> {
    const route = `${req.method} ${path.replace(/^\/notes\/.+/, '/notes/:id')}`;
    switch (route) {
      case 'GET /room':
        return this.read();
      case 'PUT /text':
        return this.write('editText', { text: await req.text() });
      case 'POST /notes':
        return this.note(await req.text(), guest.name || 'A guest');
      case 'DELETE /notes/:id':
        return this.write('eraseNote', { id: path.slice('/notes/'.length) });
      case 'POST /my-agent': {
        const made = await this.connect.makeLink(guest, {
          rights: ['read', 'note'],
          endsAt: guest.endsAt,
        });
        if (!made.ok) return refusalResponse(made.refusal);
        const url = `${new URL(req.url).origin}/connect/${made.code}`;
        // The page's Copy button copies `paste`, not the bare link.
        return json(201, { url, paste: askToConnect(url, 'Harborlight') });
      }
      case 'GET /my-agent':
        return json(200, { state: (await this.connect.status(guest.id)).state });
      case 'DELETE /my-agent':
        return json(200, { ended: await this.connect.disconnect(guest.id) });
      default:
        return refused(404, 'not_found');
    }
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    if (new URL(req.url).pathname === '/join' && req.method === 'POST') {
      const { code, name } = (await req.json()) as { code?: unknown; name?: unknown };
      if (code !== env.GROUP_CODE) return refused(403, 'wrong_code');
      const guest = {
        id: crypto.randomUUID(),
        name: typeof name === 'string' ? name.slice(0, 60) : '',
        endsAt: Date.now() + Number(env.STAY_MS),
      };
      const cookie = `${await guestCookie(env, guest)}; Path=/; HttpOnly; Secure; SameSite=Lax`;
      return new Response(null, { status: 204, headers: { 'set-cookie': cookie } });
    }
    const room = env.ROOM.get(env.ROOM.idFromName(ROOM));
    return (await room.fetch(req as never)) as unknown as Response;
  },
};
