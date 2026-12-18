/**
 * The route table is a claim about this server, and this is what checks it.
 *
 * Three properties, and each one is a different way the table could become a
 * lie: the rows could stop describing addresses the server has, the GATE a
 * row names could stop being the gate the guard applies, and the rendered
 * `docs/architecture/routes.md` could drift from the rows.
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { type ShareTarget, shareScopeAllows } from '../src/middleware/host-guard.ts';
import { ROUTE_TABLE } from '../src/route-table-rows.ts';
import {
  type RouteEntry,
  exampleFor,
  gated,
  mountRouteTable,
  patternMatches,
  renderRouteTable,
} from '../src/route-table.ts';

const SHARED_BOARD = 'w-shared';
const TARGET: ShareTarget = { workspaceId: SHARED_BOARD };

/**
 * Every id an example path can name belongs to the shared board.
 *
 * That is the generous case on purpose: it is the visitor with the widest
 * legitimate claim, so anything the guard still refuses is refused by the
 * rule and not by a bookkeeping accident in this test.
 */
const workspacesOf = (): string[] => [SHARED_BOARD];

/**
 * Does the HOST GUARD admit a share visitor to this address?
 *
 * `owner-in-handler` counts: the guard admits it and the route refuses the
 * visitor a layer lower, which is the whole reason that gate has a name.
 */
const guardAdmitsAVisitor = (entry: RouteEntry): boolean =>
  entry.gate === 'share-scope' ||
  entry.gate === 'collab-scope' ||
  entry.gate === 'owner-in-handler';

describe('gated()', () => {
  it('refuses an ungated route that does not say why reading it is free', () => {
    expect(() =>
      gated('open', { pattern: '/x', methods: ['GET'], module: 'm.ts', example: '/x' }),
    ).toThrow(/why reading it is free/);
    expect(() =>
      gated('open', {
        pattern: '/x',
        methods: ['GET'],
        module: 'm.ts',
        example: '/x',
        reason: '  ',
      }),
    ).toThrow(/why reading it is free/);
  });

  it('accepts an ungated route that does', () => {
    const entry = gated('open', {
      pattern: '/x',
      methods: ['GET'],
      module: 'm.ts',
      example: '/x',
      reason: 'answered above the host guard',
    });
    expect(entry.gate).toBe('open');
  });

  it('refuses an owner-in-handler route that does not name where the refusal lives', () => {
    expect(() =>
      gated('owner-in-handler', {
        pattern: '/x',
        methods: ['POST'],
        module: 'm.ts',
        example: '/x',
      }),
    ).toThrow(/must name the refusal/);
  });

  it('refuses a gated route that answers no method', () => {
    expect(() =>
      gated('trusted-local', { pattern: '/x', methods: [], module: 'm.ts', example: '/x' }),
    ).toThrow(/no methods/);
  });
});

describe('exampleFor()', () => {
  it('fills every parameter and keeps every literal segment', () => {
    expect(exampleFor('/workspaces/:ws/docs/:docId/threads/:threadId')).toBe(
      '/workspaces/w-shared/docs/doc-1/threads/th-1',
    );
    expect(exampleFor('/workspaces/:ws/docs:attach')).toBe('/workspaces/w-shared/docs:attach');
    expect(exampleFor('/app/*')).toBe('/app/asset.js');
  });

  it('refuses a parameter it has no value for, rather than inventing one', () => {
    expect(() => exampleFor('/x/:nothingKnowsThis')).toThrow(/no example value/);
  });
});

describe('the route table', () => {
  it('is not empty, and every row’s example is an address its own pattern matches', () => {
    expect(ROUTE_TABLE.length).toBeGreaterThan(100);
    for (const entry of ROUTE_TABLE) {
      expect(patternMatches(entry.pattern, entry.example), entry.pattern).toBe(true);
    }
  });

  it('names each pattern/method pair once', () => {
    const seen = new Map<string, string>();
    for (const entry of ROUTE_TABLE) {
      for (const method of entry.methods) {
        const key = `${method} ${entry.pattern}`;
        expect(seen.has(key) ? `${key} also in ${seen.get(key)}` : key, key).toBe(key);
        seen.set(key, entry.module);
      }
    }
  });

  it('names a module for every row', () => {
    for (const entry of ROUTE_TABLE) {
      expect(entry.module, entry.pattern).toMatch(/\.ts$/);
    }
  });
});

/**
 * The property the table exists for.
 *
 * `shareScopeAllows` is built from the share-visible rows, so for those this
 * is the guard reading its own source back: it fails when a row's parameters
 * stop resolving to the shared board. For every other row it is the real
 * check: a `trusted-local` row whose address a share row's pattern also
 * matches (a `*` tail, a parameter where a literal was meant) is admitted by
 * the guard and fails here. What the old hand-written allowlist admitted is
 * `share-scope-parity.test.ts`'s.
 */
describe('every row’s declared gate is the gate the guard applies', () => {
  for (const entry of ROUTE_TABLE) {
    if (entry.gate === 'open') continue;
    for (const method of entry.methods) {
      it(`${method} ${entry.pattern} — ${entry.gate}`, () => {
        expect(shareScopeAllows(entry.example, method, TARGET, workspacesOf)).toBe(
          guardAdmitsAVisitor(entry),
        );
      });
    }
  }

  it('grants a share visitor nothing at all on another board', () => {
    for (const entry of ROUTE_TABLE) {
      if (!entry.example.startsWith(`/workspaces/${SHARED_BOARD}/`)) continue;
      const elsewhere = entry.example.replace(
        `/workspaces/${SHARED_BOARD}/`,
        '/workspaces/w-other/',
      );
      for (const method of entry.methods) {
        expect(shareScopeAllows(elsewhere, method, TARGET, workspacesOf), elsewhere).toBe(false);
      }
    }
  });
});

describe('mountRouteTable()', () => {
  it('mounts every pattern on the caller’s own handler, and mounts the fallback on none', () => {
    const handler = (): string => 'front door';
    const mounted = mountRouteTable(ROUTE_TABLE, handler);
    const expected = new Set(ROUTE_TABLE.map((e) => e.pattern).filter((p) => p !== '*'));
    expect(new Set(Object.keys(mounted))).toEqual(expected);
    for (const value of Object.values(mounted)) expect(value).toBe(handler);
  });

  it('answers every address as a server with no table does', async () => {
    // `routesForServer` mounts the table on a process's first server only, so
    // the two kinds have to be one to a caller. Raw sockets, because `fetch`
    // would tidy the odd addresses before they were sent.
    const echo = (req: Request) => Response.json([req.method, req.url]);
    const servers = [{}, { routes: mountRouteTable(ROUTE_TABLE, echo) }].map((extra) =>
      Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: echo, ...extra }),
    );
    const ask = (port: number, method: string, path: string): Promise<string> =>
      new Promise((resolve, reject) => {
        let got = '';
        const socket = connect(port, '127.0.0.1', () =>
          socket.write(`${method} ${path} HTTP/1.1\r\nHost: h\r\nConnection: close\r\n\r\n`),
        );
        socket.on('data', (chunk) => {
          got += chunk;
        });
        socket.on('close', () => resolve(got.replace(/^Date:.*$/im, '')));
        socket.on('error', reject);
      });
    const rows = ['/', '/workspaces/:ws', '/workspaces/:ws/docs/:docId', '/recall/:token'];
    const odd = ['/workspaces/%zz/docs', '/workspaces/a%2Fb/docs/x', '//workspaces/a', '/nowhere'];
    try {
      for (const path of [...rows.map(exampleFor), ...odd]) {
        for (const method of ['GET', 'HEAD', 'POST', 'OPTIONS']) {
          const [bare, mounted] = await Promise.all(
            servers.map((s) => ask(s.port ?? 0, method, path)),
          );
          expect(bare, `${method} ${path}`).toStartWith('HTTP/1.1 200');
          expect(mounted, `${method} ${path}`).toBe(bare ?? '');
        }
      }
    } finally {
      for (const s of servers) await s.stop(true);
    }
  });

  it('hands on a body and opens a socket as a server with no table does', async () => {
    // Nearly every server of the suite has no table, and the product's always
    // has one, so a request body and an upgrade are proved through the table here.
    type SocketData = { url: string };
    const serve = (mount: boolean) => {
      const server: Bun.Server<SocketData> = Bun.serve<SocketData>({
        port: 0,
        hostname: '127.0.0.1',
        routes: mount ? mountRouteTable(ROUTE_TABLE, answer) : {},
        fetch: (req) => answer(req),
        websocket: {
          message(ws, message) {
            ws.send(`heard ${message}`);
          },
        },
      });
      async function answer(req: Request): Promise<Response | undefined> {
        await Promise.resolve();
        if (server.upgrade(req, { data: { url: req.url } })) return undefined;
        return new Response(`read ${await req.text()}`);
      }
      return server;
    };
    const talk = (port: number | undefined, path: string): Promise<unknown> =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
        ws.addEventListener('open', () => ws.send('Riverbend'));
        ws.addEventListener('message', (ev) => {
          ws.close();
          resolve(ev.data);
        });
        ws.addEventListener('error', () => reject(new Error(`${path} was not upgraded`)));
      });
    const paths = ['/workspaces/:ws', '/workspaces/:ws/docs/:docId'].map(exampleFor);
    for (const mount of [false, true]) {
      const server = serve(mount);
      try {
        for (const path of paths) {
          const url = `http://127.0.0.1:${server.port}${path}`;
          const res = await fetch(url, { method: 'POST', body: 'Saltmarsh' });
          expect(await res.text(), `${mount} ${path}`).toBe('read Saltmarsh');
          expect(await talk(server.port, path), `${mount} ${path}`).toBe('heard Riverbend');
        }
      } finally {
        await server.stop(true);
      }
    }
  });
});

describe('docs/architecture/routes.md', () => {
  it('is what the rows render to', () => {
    const checkedIn = readFileSync(
      join(import.meta.dir, '../../../docs/architecture/routes.md'),
      'utf8',
    );
    expect(renderRouteTable(ROUTE_TABLE)).toBe(checkedIn);
  });
});
