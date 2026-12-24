/**
 * `createAgentConnect` in a Durable Object, driven one call at a time. The
 * clock and the secret are rows in the object's SQLite, so a test moves time
 * and changes the secret without waiting, and both outlive an eviction.
 *
 * One object holds two apps, `harborlight` and `riverbend`, over the same
 * storage and secret. `POST /rooms/<room>/<app>/op` runs one operation;
 * `/rooms/<room>/<app>/connect/<code>` is the link itself, answered by the
 * kit; `/rooms/<room>/<app>/whoami` checks a key.
 */
import type { DurableObjectNamespace, DurableObjectState } from '@cloudflare/workers-types';
import {
  type AgentConnect,
  type ConnectChange,
  createAgentConnect,
  refusalResponse,
  rightRefusal,
} from '../../src/agent-connect/index.ts';
import { type SqlStorageLike, sqlKeyValue } from '../../src/do/index.ts';

interface Env {
  ROOM: DurableObjectNamespace;
}

export interface Op {
  op:
    | 'clock'
    | 'secret'
    | 'max'
    | 'link'
    | 'status'
    | 'disconnect'
    | 'endExpired'
    | 'nextExpiry'
    | 'changes'
    | 'errors'
    | 'rows'
    | 'instance'
    | 'sign'
    | 'throws'
    | 'race'
    | 'raceDisconnect'
    | 'raceNewLink';
  value?: string;
  owner?: { id: string; name?: string };
  rights?: string[];
  endsAt?: number;
}

const APPS: Record<string, string> = { harborlight: 'Harborlight', riverbend: 'Riverbend' };
const PATH = /^\/rooms\/([a-z0-9-]+)\/(harborlight|riverbend)\/(op|whoami|connect)(?:\/([^/]*))?$/;

export class ConnectRoom {
  private readonly storage: SqlStorageLike;
  private readonly kv: ReturnType<typeof sqlKeyValue>;
  private readonly changes: ConnectChange[] = [];
  private errors = 0;
  /** Runs when the kit asks for the guide, which is between a redeem's look
   *  at its link and the moment it spends it. */
  private onGuide: () => void = () => {};
  private readonly instance = crypto.randomUUID();

  constructor(ctx: DurableObjectState) {
    this.storage = ctx.storage as unknown as SqlStorageLike;
    this.kv = sqlKeyValue(this.storage.sql, 'test');
  }

  private connect(app: string): AgentConnect {
    const max = this.kv.read('max');
    return createAgentConnect({
      storage: this.storage,
      secret: this.kv.read('secret') ?? 'harborlight test words, not a real secret',
      app: { id: app, name: APPS[app] ?? app },
      now: () => Number(this.kv.read('clock') ?? '0'),
      ...(max ? { maxAccessMs: Number(max) } : {}),
      guide: ({ rights }) => {
        this.onGuide();
        return {
          about: 'You can read the tide notes.',
          firstRead: { what: 'Read the notes', url: `/rooms/x/${app}/whoami` },
          calls: rights.includes('note')
            ? [{ what: 'Add a note', method: 'POST', url: '/notes', body: { text: "Tide's in" } }]
            : [],
        };
      },
      onChange: (change) => {
        this.changes.push(change);
        if (this.kv.read('throws')) throw new Error('the app failed to handle a change');
      },
      onError: () => this.errors++,
    });
  }

  private async op(app: string, body: Op): Promise<unknown> {
    const connect = this.connect(app);
    const owner = body.owner ?? { id: 'guest-1', name: 'Alice' };
    switch (body.op) {
      case 'clock':
      case 'secret':
      case 'max':
      case 'throws':
        this.kv.write(body.op, body.value ?? '');
        return true;
      case 'link':
        return connect.makeLink(owner, {
          rights: body.rights ?? ['read', 'note'],
          endsAt: body.endsAt ?? Number.MAX_SAFE_INTEGER,
        });
      case 'status':
        return connect.status(owner.id);
      case 'disconnect':
        return connect.disconnect(owner.id);
      case 'endExpired':
        return connect.endExpired();
      case 'nextExpiry':
        return connect.nextExpiry();
      case 'changes':
        return this.changes.splice(0);
      case 'errors':
        return this.errors;
      case 'rows':
        return ['cw_agent_links', 'cw_agent_grants'].map((t) =>
          this.storage.sql.exec(`SELECT * FROM ${t}`).toArray(),
        );
      case 'instance':
        return this.instance;
      case 'race':
      case 'raceDisconnect':
      case 'raceNewLink': {
        // Inside one request, so the calls really do overlap at each wait.
        const makeLink = () => connect.makeLink(owner, { rights: ['read'], endsAt: 9e15 });
        const made = await makeLink();
        if (!made.ok) return made;
        const post = () => new Request('https://harborlight.example/', { method: 'POST' });
        const redeem = () => connect.redeem(post(), made.code);
        if (body.op === 'raceDisconnect') {
          const ending: Promise<boolean>[] = [];
          this.onGuide = () => ending.push(connect.disconnect(owner.id));
          const res = await connect.linkResponse(post(), made.code);
          this.onGuide = () => {};
          await Promise.all(ending);
          const { error } = (await res.json()) as { error?: string };
          return { overlaps: ending.length, error, ...(await connect.status(owner.id)) };
        }
        const wordOf = (r: Awaited<ReturnType<typeof redeem>>) => (r.ok ? 'key' : r.refusal.error);
        if (body.op === 'raceNewLink') {
          const [first, , second] = await Promise.all([redeem(), makeLink(), redeem()]);
          return [first, second].map(wordOf);
        }
        return (await Promise.all(Array.from({ length: 6 }, redeem))).map(wordOf);
      }
      case 'sign': {
        // What an app might sign with the same secret for its own cookie.
        const text = new TextEncoder();
        const key = await crypto.subtle.importKey(
          'raw',
          text.encode(this.kv.read('secret') ?? 'harborlight test words, not a real secret'),
          { name: 'HMAC', hash: 'SHA-256' },
          false,
          ['sign'],
        );
        const mac = await crypto.subtle.sign('HMAC', key, text.encode(body.value ?? ''));
        return btoa(String.fromCharCode(...new Uint8Array(mac)))
          .replace(/\+/g, '-')
          .replace(/\//g, '_')
          .replace(/=+$/, '');
      }
    }
  }

  async fetch(req: Request): Promise<Response> {
    const match = PATH.exec(new URL(req.url).pathname);
    if (!match) return new Response('not found', { status: 404 });
    const [, , app = '', verb, code = ''] = match;
    const connect = this.connect(app);
    if (verb === 'connect') return connect.linkResponse(req, code);
    if (verb === 'whoami') {
      const agent = await connect.check(req);
      if (!agent) return refusalResponse(connect.notConnected());
      const need = new URL(req.url).searchParams.get('need');
      const refusal = need ? rightRefusal(agent, need) : null;
      return refusal ? refusalResponse(refusal) : Response.json(agent);
    }
    try {
      return Response.json(await this.op(app, (await req.json()) as Op));
    } catch (err) {
      return Response.json({ threw: String(err) }, { status: 500 });
    }
  }
}

export default {
  fetch(req: Request, env: Env): Promise<Response> | Response {
    const room = PATH.exec(new URL(req.url).pathname)?.[1];
    if (!room) return new Response('not found', { status: 404 });
    return env.ROOM.get(env.ROOM.idFromName(room)).fetch(req as never) as never;
  },
};
