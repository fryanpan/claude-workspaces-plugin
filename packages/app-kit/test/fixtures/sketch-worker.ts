/**
 * One Durable Object per room holding both the room's doc sockets
 * (`createDurableRoom`) and its presence sockets (`createDurablePresence`),
 * the way a Worker app with a shared sketch mounts the kit. Every socket
 * event goes to both adapters; each ignores the other's sockets.
 *
 * `user` and `role` query parameters stand in for the app's sign-in check
 * (an app behind Cloudflare Access reads `accessPrincipal` here).
 */
import type { DurableObjectNamespace, DurableObjectState } from '@cloudflare/workers-types';
import type { CollabRole } from '../../src/collab/index.ts';
import {
  type DurablePresence,
  type DurableRoom,
  type SqlStorageLike,
  createDurablePresence,
  createDurableRoom,
  sqlCollabStorage,
} from '../../src/do/index.ts';

interface Env {
  ROOM: DurableObjectNamespace;
}

declare const WebSocketPair: { new (): { 0: WebSocket; 1: WebSocket } };

type HibernatingWebSocket = WebSocket & {
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
};

const ROLES = new Set(['owner', 'edit', 'comment', 'view']);
const PATH = /^\/rooms\/([A-Za-z0-9_-]+)\/(ws|presence|instance|strokes|here|bigstore|failstore)$/;

export class SketchRoom {
  private readonly room: DurableRoom<HibernatingWebSocket>;
  private readonly presence: DurablePresence<HibernatingWebSocket>;
  private readonly instance = crypto.randomUUID();
  private readonly storage: ReturnType<typeof sqlCollabStorage>;

  private readonly state: DurableObjectState;
  private readonly sqlStorage: SqlStorageLike;

  constructor(ctx: DurableObjectState, _env: Env) {
    this.state = ctx;
    const state = ctx as unknown as {
      acceptWebSocket(ws: HibernatingWebSocket): void;
      getWebSockets(): HibernatingWebSocket[];
      storage: SqlStorageLike;
    };
    this.sqlStorage = state.storage;
    this.storage = sqlCollabStorage(state.storage);
    this.room = createDurableRoom({ ctx: state, storage: this.storage });
    this.presence = createDurablePresence({ ctx: state });
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const match = PATH.exec(url.pathname);
    if (!match?.[1]) return new Response('not found', { status: 404 });
    const [, roomId, verb] = match;
    if (verb === 'instance') return new Response(this.instance);
    if (verb === 'strokes') {
      const res = this.room.read(roomId, (doc) => doc.getMap('sketch.strokes').size);
      return new Response(String(res.ok ? res.value : -1));
    }
    if (verb === 'here') return Response.json(this.presence.here(roomId));
    if (verb === 'bigstore') {
      // A doc state larger than one SQLite value may hold (2 MB), written
      // and read back through the storage the room uses.
      const size = Number(url.searchParams.get('bytes') ?? '0');
      const state = new Uint8Array(size);
      for (let i = 0; i < size; i++) state[i] = (i * 31 + 7) & 0xff;
      try {
        this.storage.write(`big-${roomId}`, state);
        const back = this.storage.read(`big-${roomId}`);
        const same = !!back && back.length === size && back.every((v, i) => v === state[i]);
        // Miniflare does not hold SQLite to the 2 MB value limit Cloudflare
        // does, so the largest stored value is checked here instead.
        const sql = (
          this.state.storage as unknown as {
            sql: { exec(q: string): { toArray(): Array<Record<string, unknown>> } };
          }
        ).sql;
        const largest = Number(
          sql
            .exec(
              'SELECT max(m) AS m FROM (SELECT max(length(part)) AS m FROM cw_collab_doc_parts UNION ALL SELECT max(length(state)) FROM cw_collab_docs)',
            )
            .toArray()[0]?.m ?? 0,
        );
        if (largest > 2_000_000)
          return Response.json({ error: `a stored value is ${largest} bytes` });
        // A smaller state then replaces it whole.
        this.storage.write(`big-${roomId}`, state.subarray(0, 10));
        const small = this.storage.read(`big-${roomId}`);
        return Response.json({ same, after: small?.length ?? -1 });
      } catch (e) {
        return Response.json({ error: String(e) }, { status: 500 });
      }
    }
    if (verb === 'failstore') {
      // A write whose second piece fails to insert, through storage whose
      // SQL throws then; the state it was replacing must still load.
      const before = new Uint8Array(10).fill(7);
      this.storage.write(`fail-${roomId}`, before);
      let inserts = 0;
      const real = this.sqlStorage;
      const failing = sqlCollabStorage({
        sql: {
          exec(q: string, ...b: unknown[]) {
            if (q.startsWith('INSERT INTO cw_collab_doc_parts') && ++inserts === 2) {
              throw new Error('disk full');
            }
            return real.sql.exec(q, ...b);
          },
        },
        transactionSync: (fn) => real.transactionSync(fn),
      });
      let threw = false;
      try {
        failing.write(`fail-${roomId}`, new Uint8Array(3 * 1024 * 1024).fill(9));
      } catch {
        threw = true;
      }
      const back = this.storage.read(`fail-${roomId}`);
      return Response.json({
        threw,
        length: back?.length ?? -1,
        same: !!back && back.every((v) => v === 7),
      });
    }
    const user = url.searchParams.get('user') ?? '';
    const role = url.searchParams.get('role') ?? 'edit';
    if (!user || !ROLES.has(role)) return new Response('sign in first', { status: 401 });
    const pair = new WebSocketPair();
    const grant = { roomId, principal: { id: user, name: user }, role: role as CollabRole };
    const ws = pair[1] as HibernatingWebSocket;
    const accepted =
      verb === 'presence' ? this.presence.accept(ws, grant) : this.room.accept(ws, grant);
    if (!accepted.ok) return new Response(accepted.error, { status: 403 });
    return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
  }

  webSocketMessage(ws: HibernatingWebSocket, message: ArrayBuffer | string): void {
    this.room.message(ws, message);
    this.presence.message(ws, message);
  }

  webSocketClose(ws: HibernatingWebSocket): void {
    this.room.close(ws);
    this.presence.close(ws);
  }

  webSocketError(ws: HibernatingWebSocket): void {
    this.room.close(ws);
    this.presence.close(ws);
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const match = PATH.exec(new URL(req.url).pathname);
    if (!match?.[1]) return new Response('not found', { status: 404 });
    const stub = env.ROOM.get(env.ROOM.idFromName(match[1]));
    return stub.fetch(req as never) as unknown as Response;
  },
};
