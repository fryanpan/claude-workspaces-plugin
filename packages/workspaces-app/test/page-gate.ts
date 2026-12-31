/**
 * A TCP gate in front of a local server that can hold, delay or answer a
 * page's own HTML request while everything else goes through.
 *
 * Chrome writes one HTTP request head per socket write and does not pipeline,
 * so a chunk that starts with a request line is a request. A websocket's
 * frames never do. While one request of a connection waits, the ones behind
 * it on that connection wait too, as they would for a slow server.
 */
import { type Server, type Socket, connect, createServer } from 'node:net';

/** One request the gate saw. */
export interface GateRequest {
  path: string;
  /** The browser was opening the page itself, rather than a script asking. */
  navigation: boolean;
  /** When it reached the gate, ms since the last `use`. */
  at: number;
}

/** What to do with a request: null passes it on; a string is the whole HTTP
 *  answer, sent without asking the server; a promise is waited for first. */
export type GateRule = (req: GateRequest) => string | Promise<unknown> | null;

export interface PageGate {
  port: number;
  /** Every request seen since the last `use`. */
  seen: GateRequest[];
  /** Put a rule in place and forget what was seen. No rule passes everything. */
  use(rule?: GateRule): void;
  close(): Promise<void>;
}

const REQUEST = /^(GET|HEAD|POST|PUT|PATCH|DELETE) (\S+) HTTP\/1\.1\r\n/;

/** An HTML answer as bytes on the wire. */
export function htmlAnswer(status: string, body: string, headers: string[] = []): string {
  return [
    `HTTP/1.1 ${status}`,
    'content-type: text/html; charset=utf-8',
    'cache-control: no-store',
    `content-length: ${Buffer.byteLength(body)}`,
    ...headers,
    '',
    body,
  ].join('\r\n');
}

export async function startPageGate(target: () => number): Promise<PageGate> {
  const sockets = new Set<Socket>();
  let rule: GateRule = () => null;
  const seen: GateRequest[] = [];
  let since = performance.now();
  const server: Server = createServer((client) => {
    const upstream = connect(target(), '127.0.0.1');
    sockets.add(client);
    sockets.add(upstream);
    let queue: Promise<unknown> = Promise.resolve();
    const drop = (): void => {
      client.destroy();
      upstream.destroy();
    };
    client.on('data', (chunk: Buffer) => {
      const text = chunk.toString('latin1');
      const head = REQUEST.exec(text);
      const req: GateRequest | null = head?.[2]
        ? {
            path: head[2],
            navigation: /\r\nsec-fetch-mode: navigate\r\n/i.test(text),
            at: Math.round(performance.now() - since),
          }
        : null;
      if (req) seen.push(req);
      queue = queue.then(async () => {
        const verdict = req ? rule(req) : null;
        if (typeof verdict === 'string') {
          if (!client.destroyed) client.write(verdict);
          return;
        }
        if (verdict) await verdict;
        if (!upstream.destroyed) upstream.write(chunk);
      });
    });
    upstream.on('data', (b: Buffer) => {
      if (!client.destroyed) client.write(b);
    });
    client.on('error', drop);
    upstream.on('error', drop);
    client.on('close', () => {
      sockets.delete(client);
      upstream.destroy();
    });
    upstream.on('close', () => {
      sockets.delete(upstream);
      client.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the gate has no port');
  return {
    port: address.port,
    seen,
    use(next) {
      seen.length = 0;
      since = performance.now();
      rule = next ?? (() => null);
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}
