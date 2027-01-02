/**
 * Sign-out through the real server, for each way a person can be signed in:
 * it ends this device's own session and says where the page goes next, so
 * the person really can pick another account.
 *
 * Fixtures are synthetic; the repo is public.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resetOwnerIdentities } from '../src/actor-identity.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { type AccessHarness, accessHarness } from './access-share.ts';
import { CookieJar, type GoogleStub, signInWithGoogle, startGoogleStub } from './google-stub.ts';
import { signedInPerson } from './signed-in-person.ts';

const OWNER_AUD = 'aud-sign-out-owner';
const SHARE_AUD = 'aud-sign-out-share';
const OWNER_HOST = 'workspaces.example.test';
const SHARE_HOST = 'share.example.test';
const OWNER_EMAIL = 'owner@example.test';
const ALICE = 'alice@harborlight.example';
const CF_RAY = { 'cf-ray': '8a1b2c3d4e5f-SJC', 'x-forwarded-proto': 'https' };

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'sign-out-'));
  dirs.push(d);
  return d;
};
/** Cloudflare's logout address, coming back to `path` on `host`. */
const accessLogout = (host: string, path = '/') =>
  `/cdn-cgi/access/logout?returnTo=${encodeURIComponent(`https://${host}${path}`)}`;

afterAll(() => {
  resetOwnerIdentities();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe('signing out behind Cloudflare Access', () => {
  let handle: ServerHandle;
  let access: AccessHarness;
  let board: string;

  const send = (path: string, host: string, init: RequestInit = {}) =>
    fetch(`http://127.0.0.1:${handle.port}${path}`, {
      redirect: 'manual',
      ...init,
      headers: { host, ...((init.headers as Record<string, string>) ?? {}) },
    });
  const signOut = async (
    who: { host: string; aud: string; email: string },
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    send('/api/auth/logout', who.host, {
      method: 'POST',
      headers: {
        ...CF_RAY,
        origin: `https://${who.host}`,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        'cf-access-jwt-assertion': await access.signJwt(who.aud, who.email),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const owner = { host: OWNER_HOST, aud: OWNER_AUD, email: OWNER_EMAIL };
  const alice = { host: SHARE_HOST, aud: SHARE_AUD, email: ALICE };

  beforeAll(async () => {
    access = await accessHarness(ALICE);
    handle = createServer({
      port: 0,
      dataDir: tmp(),
      requireSignInToWrite: false,
      ...access.serverOptions,
      cfAccess: { ...access.serverOptions.cfAccess, audience: OWNER_AUD },
      shareLinkHosts: [SHARE_HOST],
      shareLinkAudience: SHARE_AUD,
      proxiedTrustedHosts: [OWNER_HOST],
      proxiedTrustedEmails: [OWNER_EMAIL],
      ownerEmail: OWNER_EMAIL,
    });
    const json = { 'content-type': 'application/json' };
    const localhost = `localhost:${handle.port}`;
    const made = await send('/workspaces', localhost, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ name: 'Harborlight' }),
    });
    board = ((await made.json()) as { workspace: { id: string } }).workspace.id;
    handle.shareLinks.addToAudience(board, [ALICE], 'Harborlight');
    const minted = await send('/api/share/workspace', localhost, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ workspaceId: board }),
    });
    const { link } = (await minted.json()) as { link: { linkId: string } };
    const redeemed = await send(`/s/${link.linkId}`, SHARE_HOST, {
      headers: { ...CF_RAY, 'cf-access-jwt-assertion': await access.signJwt(SHARE_AUD, ALICE) },
    });
    expect(redeemed.status).toBe(302);
  });
  afterAll(() => handle.stop());

  it('sends the owner through the Access logout and back to the list', async () => {
    const res = await signOut(owner);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, next: accessLogout(OWNER_HOST) });
  });

  it('lets a member of every level sign out, and comes back to their own hostname', async () => {
    for (const role of ['view', 'comment', 'edit']) {
      const set = await send(
        `/workspaces/${board}/members/${encodeURIComponent(ALICE)}/role`,
        OWNER_HOST,
        {
          method: 'POST',
          headers: {
            ...CF_RAY,
            'content-type': 'application/json',
            origin: `https://${OWNER_HOST}`,
            'sec-fetch-site': 'same-origin',
            'cf-access-jwt-assertion': await access.signJwt(OWNER_AUD, OWNER_EMAIL),
          },
          body: JSON.stringify({ role }),
        },
      );
      expect(set.status).toBe(200);
      const res = await signOut(alice);
      expect({ role, status: res.status }).toEqual({ role, status: 200 });
      expect(await res.json()).toEqual({ ok: true, next: accessLogout(SHARE_HOST) });
    }
  });

  it('lets an address with no board sign out, which is when it matters most', async () => {
    const res = await signOut({ ...alice, email: 'bob@riverbend.example' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, next: accessLogout(SHARE_HOST) });
  });

  it('comes back to the page that refused the person when the page asks to', async () => {
    const page = `/workspaces/${board}/home`;
    const res = await signOut(alice, { page, stay: true });
    expect(await res.json()).toEqual({ ok: true, next: accessLogout(SHARE_HOST, page) });
  });

  it('never returns to another site, whatever the page sends', async () => {
    for (const page of [
      'https://evil.example/',
      '//evil.example/',
      '/\\evil.example',
      '/\t/evil.example',
      42,
      { a: 1 },
    ]) {
      const res = await signOut(alice, { page, stay: true });
      expect({ page, body: await res.json() }).toEqual({
        page,
        body: { ok: true, next: accessLogout(SHARE_HOST) },
      });
    }
    const hostile = await signOut({ ...alice, host: 'evil.example' });
    expect(hostile.status).toBe(403);
    expect(await hostile.text()).not.toContain('access/logout');
    const forwarded = await signOut(alice, undefined, { 'x-forwarded-host': 'evil.example' });
    expect(await forwarded.json()).toEqual({ ok: true, next: accessLogout(SHARE_HOST) });
  });

  it('refuses a request another site started', async () => {
    for (const headers of [
      { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
      { origin: 'null', 'sec-fetch-site': 'cross-site' },
      { origin: `https://${OWNER_HOST}`, 'sec-fetch-site': 'same-site' },
    ]) {
      const res = await signOut(alice, undefined, headers);
      expect({ headers, status: res.status }).toEqual({ headers, status: 403 });
    }
  });

  it('tells a signed-in page its own address, and nobody else one', async () => {
    const mine = await send('/api/auth/session', SHARE_HOST, {
      headers: { ...CF_RAY, 'cf-access-jwt-assertion': await access.signJwt(SHARE_AUD, ALICE) },
    });
    expect(((await mine.json()) as { email?: string }).email).toBe(ALICE);
    const nobody = await send('/api/auth/session', `localhost:${handle.port}`);
    expect('email' in ((await nobody.json()) as object)).toBe(false);
  });
});

describe('signing out of the board’s own Google sign-in', () => {
  const origin = `https://${OWNER_HOST}`;
  let google: GoogleStub;
  let handle: ServerHandle;

  const send = (path: string, init: RequestInit = {}) =>
    fetch(`http://127.0.0.1:${handle.port}${path}`, {
      redirect: 'manual',
      ...init,
      headers: {
        host: OWNER_HOST,
        ...CF_RAY,
        ...((init.headers as Record<string, string>) ?? {}),
      },
    });
  const device = async () => {
    const jar = new CookieJar();
    const { callback } = await signInWithGoogle(send, origin, jar, google, {
      sub: 'g-owner',
      email: OWNER_EMAIL,
      email_verified: true,
      name: 'Alice',
    });
    expect(callback.status).toBe(302);
    return jar;
  };
  const list = async (cookie: string) =>
    (await send('/workspaces', { headers: { cookie } })).status;

  beforeAll(() => {
    google = startGoogleStub();
    handle = createServer({
      port: 0,
      dataDir: tmp(),
      proxiedTrustedHosts: [OWNER_HOST],
      proxiedTrustedEmails: [OWNER_EMAIL],
      signIn: {
        mode: 'better-auth',
        origin,
        google: {
          clientId: 'shared-client',
          clientSecret: 'stub-secret',
          endpoints: google.endpoints,
        },
      },
    });
  });
  afterAll(async () => {
    await handle.stop();
    google.stop();
  });

  it('ends this device’s session, leaves the other, and goes to the sign-in page', async () => {
    const laptop = await device();
    const phone = await device();
    const kept = laptop.header();
    expect(await list(kept)).toBe(200);

    const res = await send('/api/auth/logout', {
      method: 'POST',
      headers: { cookie: kept, origin, 'sec-fetch-site': 'same-origin' },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      next: `/auth/sign-in?next=${encodeURIComponent('/')}`,
    });
    laptop.take(res);
    expect(laptop.cookies.has('__Host-cw-ba.session_token')).toBe(false);
    // A copy of the cookie taken before sign-out is dead too.
    expect(await list(kept)).toBe(401);
    expect(await list(phone.header())).toBe(200);
  });

  it('a request another site started ends nothing', async () => {
    const jar = await device();
    const res = await send('/api/auth/logout', {
      method: 'POST',
      headers: {
        cookie: jar.header(),
        origin: 'https://evil.example',
        'sec-fetch-site': 'cross-site',
      },
    });
    expect(res.status).toBe(403);
    expect(await list(jar.header())).toBe(200);
  });
});

describe('signing out on this machine', () => {
  it('goes to the emailed-code page for a person on it, and nowhere for nobody', async () => {
    const dataDir = tmp();
    const handle = createServer({ port: 0, dataDir, emailCodeSignIn: true });
    try {
      const base = `http://127.0.0.1:${handle.port}`;
      const { headers } = signedInPerson(handle, dataDir, base);
      const post = (h: Record<string, string>) =>
        fetch(`${base}/api/auth/logout`, { method: 'POST', headers: h });
      const signedIn = async () =>
        (
          (await (await fetch(`${base}/api/auth/session`, { headers })).json()) as {
            authenticated: boolean;
          }
        ).authenticated;

      expect(await signedIn()).toBe(true);
      const res = await post(headers);
      expect(await res.json()).toEqual({
        ok: true,
        next: `/signin?next=${encodeURIComponent('/')}`,
      });
      expect(await signedIn()).toBe(false);
      expect(await (await post({})).json()).toEqual({ ok: true, next: null });
    } finally {
      await handle.stop();
    }
  });
});
