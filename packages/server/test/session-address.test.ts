/**
 * `GET /api/auth/session` includes the caller's address for a page of this
 * server's own, and for nobody else. Everyone else still reads the rest of
 * the answer, `user` included.
 *
 * Fixtures are synthetic; the repo is public.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type RelayScope, relayHeaders, relayTarget } from '../../widget/src/mock-relay-policy.ts';
import { resetOwnerIdentities } from '../src/actor-identity.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { type DevServerFixture, startDevServer } from './app-dev-server-fixture.ts';
import { signedInPerson } from './signed-in-person.ts';

const ALICE = 'alice@harborlight.example';

describe('the address in the session answer', () => {
  let handle: ServerHandle;
  let dev: DevServerFixture;
  let dataDir: string;
  let base: string;
  let ws: string;
  let mockPage: string;
  let appPage: string;
  /** What the browser sends with a page's own same-origin GET: no Origin. */
  let own: Record<string, string>;

  const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    expect({ path, status: res.status }).toEqual({ path, status: 200 });
    return (await res.json()) as Record<string, unknown>;
  };
  const session = async (headers: Record<string, string>, url = `${base}/api/auth/session`) => {
    const res = await fetch(url, { headers });
    expect(res.status).toBe(200);
    return (await res.json()) as { authenticated: boolean; user?: { id: string }; email?: string };
  };
  /** Signed in, `user` and all, with no address anywhere in the answer. */
  const expectNoAddress = (answer: Awaited<ReturnType<typeof session>>) => {
    expect(answer.authenticated).toBe(true);
    expect(answer.user?.id).toBeTruthy();
    expect(JSON.stringify(answer)).not.toContain(ALICE);
  };
  /** The request a host page makes for the frame it holds: the scope is read
   *  off the served page, the address and headers come from the relay's rules. */
  const relayed = async (path: string) => {
    const page = await (await fetch(`${base}${path}`, { headers: own })).text();
    const ids = page.match(/data-workspace-id="([^"]+)" data-doc-id="([^"]+)" data-items=/);
    if (!ids?.[1] || !ids[2]) throw new Error(`no host page at ${path}`);
    const scope: RelayScope = {
      host: new URL(base).host,
      workspaceId: ids[1],
      docId: ids[2],
      items: [],
    };
    const url = relayTarget(scope, 'fetch', 'GET', '/api/auth/session');
    if (!url) throw new Error('the relay refused the call');
    const asked: [string, string][] = [['accept', 'application/json']];
    return session({ ...own, ...Object.fromEntries(relayHeaders(asked)) }, url.href);
  };

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'session-address-'));
    dev = startDevServer();
    handle = createServer({
      port: 0,
      dataDir,
      emailCodeSignIn: true,
      requireSignInToWrite: false,
    });
    base = `http://127.0.0.1:${handle.port}`;
    const { cookie } = signedInPerson(handle, dataDir, base, { email: ALICE }).headers;
    own = { cookie: cookie ?? '', 'sec-fetch-site': 'same-origin' };

    const made = (await post('/workspaces', { name: 'Harborlight' })) as {
      workspace: { id: string };
    };
    ws = made.workspace.id;
    const file = join(dataDir, 'moorings.html');
    writeFileSync(file, '<!doctype html><title>Moorings</title><h1>Moorings</h1>');
    const mock = await post(`/workspaces/${ws}/docs`, {
      docId: 'moorings',
      type: 'mockup',
      sourceUrl: file,
    });
    await post(`/workspaces/${ws}/docs:attach`, { docId: mock.docId });
    mockPage = `/workspaces/${ws}/mockups/${String(mock.docId)}`;
    const app = await post(`/workspaces/${ws}/apps`, { docId: 'tides-site', origin: dev.origin });
    appPage = String(app.prefix);
  });
  afterAll(async () => {
    await handle.stop();
    await dev.stop();
    resetOwnerIdentities();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('is there for a page of this server’s own', async () => {
    expect((await session(own)).email).toBe(ALICE);
    expect((await session({ ...own, origin: base })).email).toBe(ALICE);
  });

  it('is not there for a call relayed out of a mock', async () => {
    expectNoAddress(await relayed(mockPage));
  });

  it('is not there for a call relayed out of an attached app', async () => {
    expectNoAddress(await relayed(appPage));
  });

  it('is not there for a request carrying a widget token', async () => {
    // The token is for this same origin, so only the token sets it apart.
    const { token } = await post(
      '/api/auth/widget-token',
      { origin: base, workspaceId: ws },
      { ...own, origin: base },
    );
    expectNoAddress(
      await session({ ...own, origin: base, authorization: `Bearer ${String(token)}` }),
    );
  });

  it('is not there for another origin', async () => {
    const others: Record<string, string>[] = [
      { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
      { origin: 'https://evil.example' },
      { origin: 'null' },
      { origin: 'http://127.0.0.1:5173', 'sec-fetch-site': 'same-site' },
      { 'sec-fetch-site': 'same-site' },
    ];
    for (const theirs of others) {
      expectNoAddress(await session({ cookie: own.cookie ?? '', ...theirs }));
    }
  });
});
