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
const PATH = /^\/rooms\/([A-Za-z0-9_-]+)\/(ws|presence|instance|strokes|here)$/;

export class SketchRoom {
  private readonly room: DurableRoom<HibernatingWebSocket>;
  private readonly presence: DurablePresence<HibernatingWebSocket>;
  private readonly instance = crypto.randomUUID();

  constructor(ctx: DurableObjectState, _env: Env) {
    const state = ctx as unknown as {
      acceptWebSocket(ws: HibernatingWebSocket): void;
      getWebSockets(): HibernatingWebSocket[];
      storage: { sql: Parameters<typeof sqlCollabStorage>[0] };
    };
    this.room = createDurableRoom({ ctx: state, storage: sqlCollabStorage(state.storage.sql) });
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
