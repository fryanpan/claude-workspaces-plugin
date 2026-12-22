/**
 * `throttle-relay.ts` with one link under every connection: each direction has
 * one bandwidth, shared in turn by the connections with bytes waiting. The
 * relay it copies paces each connection by itself, which would give a page
 * that opens six connections for its pictures six times the bandwidth.
 */
import { type Server, type Socket, connect, createServer } from 'node:net';

const SLICE = 4 * 1024;

class Direction {
  private readonly waiting = new Map<Socket, Buffer[]>();
  private credit = 0;
  private last = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  constructor(
    private readonly bitsPerSecond: number,
    private readonly oneWayMs: number,
  ) {}

  send(to: Socket, chunk: Buffer): void {
    const queue = this.waiting.get(to) ?? [];
    for (let at = 0; at < chunk.length; at += SLICE) queue.push(chunk.subarray(at, at + SLICE));
    this.waiting.set(to, queue);
    if (this.timer === null) {
      this.last = performance.now();
      this.credit = 0;
      this.tick();
    }
  }

  /** End `to` once everything sent to it before now has arrived. */
  end(to: Socket): void {
    const poll = (): void => {
      if (this.waiting.has(to)) setTimeout(poll, 2);
      else setTimeout(() => to.end(), this.oneWayMs + 5);
    };
    poll();
  }

  private tick = (): void => {
    const now = performance.now();
    this.credit += ((now - this.last) * this.bitsPerSecond) / 8000;
    this.last = now;
    while (this.credit > 0 && this.waiting.size > 0) {
      const next = this.waiting.entries().next().value as [Socket, Buffer[]];
      const [to, queue] = next;
      const piece = queue.shift() as Buffer;
      this.waiting.delete(to);
      if (queue.length > 0) this.waiting.set(to, queue);
      this.credit -= piece.length;
      setTimeout(() => {
        if (!to.destroyed) to.write(piece);
      }, this.oneWayMs);
    }
    this.timer = this.waiting.size > 0 ? setTimeout(this.tick, 1) : null;
  };
}

export interface SharedLink {
  /** A loopback port relayed to `target` over this link. */
  relay(target: number): Promise<number>;
  close(): Promise<void>;
}

export function sharedLink(mbps: number, roundTripMs: number): SharedLink {
  const down = new Direction(mbps * 1_000_000, roundTripMs / 2);
  const up = new Direction(mbps * 500_000, roundTripMs / 2);
  const sockets = new Set<Socket>();
  const servers: Server[] = [];
  return {
    relay: async (target) => {
      const server = createServer((client) => {
        const upstream = connect(target, '127.0.0.1');
        for (const s of [client, upstream]) {
          s.setNoDelay(true);
          sockets.add(s);
          s.on('close', () => sockets.delete(s));
          s.on('error', () => {
            client.destroy();
            upstream.destroy();
          });
        }
        client.on('data', (b: Buffer) => up.send(upstream, b));
        upstream.on('data', (b: Buffer) => down.send(client, b));
        client.on('end', () => up.end(upstream));
        upstream.on('end', () => down.end(client));
      });
      servers.push(server);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      return (server.address() as { port: number }).port;
    },
    close: async () => {
      for (const s of sockets) s.destroy();
      await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
    },
  };
}
