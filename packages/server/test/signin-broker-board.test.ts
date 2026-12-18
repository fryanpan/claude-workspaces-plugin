/**
 * A board's real Better Auth (`auth/board-signin.ts`) signing people in
 * through the shared sign-in service, both real, with only Google faked.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type BoardSignIn,
  type BoardSignInOptions,
  createBoardSignIn,
} from '../src/auth/board-signin.ts';
import { brokerGoogleClient, brokerSecretFor } from '../src/auth/signin-broker-client.ts';
import { loadCookieKey } from '../src/share/link-session.ts';
import {
  CookieJar,
  type GoogleProfile,
  type GoogleStub,
  type Send,
  signInWithGoogle,
  startGoogleStub,
} from './google-stub.ts';
import {
  ALICE,
  type BrokerHarness,
  GOOGLE,
  MASTER,
  RIVERBEND,
  brokerHarness,
} from './signin-broker-harness.ts';

const ORIGIN = `https://${RIVERBEND}`;
const BOB: GoogleProfile = {
  sub: 'g-bob',
  email: 'bob@saltmarsh.test',
  email_verified: true,
  name: 'Bob',
};
const SESSION = '__Host-cw-ba.session_token';

describe('a board signing in through the shared service', () => {
  const dirs: string[] = [];
  const open: BoardSignIn[] = [];
  let h: BrokerHarness;
  let stopBroker: () => Promise<void>;
  let google: GoogleStub;

  beforeAll(() => {
    h = brokerHarness();
    stopBroker = h.serve();
    google = startGoogleStub();
  });
  afterAll(async () => {
    for (const s of open) await s.close();
    await stopBroker();
    google.stop();
    h.sqlite.close();
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  const dataDir = () => {
    const d = mkdtempSync(join(tmpdir(), 'signin-broker-board-'));
    dirs.push(d);
    return d;
  };
  const board = (dir: string, client: BoardSignInOptions['google']): BoardSignIn => {
    const s = createBoardSignIn({
      dataDir: dir,
      baseKey: loadCookieKey(dir),
      origin: ORIGIN,
      google: client,
      mayHaveAccount: (email, verified) => verified && email === ALICE.email,
    });
    open.push(s);
    return s;
  };
  const viaBroker = (brokerOrigin = h.origin()) =>
    brokerGoogleClient(RIVERBEND, brokerSecretFor(MASTER, RIVERBEND), brokerOrigin);
  /** Today's path: this machine's own Google client. */
  const direct = () => ({
    clientId: 'shared-client',
    clientSecret: 'stub-secret',
    endpoints: google.endpoints,
  });
  const sendTo =
    (s: BoardSignIn): Send =>
    async (path, init = {}) =>
      (await s.handle(new Request(`${ORIGIN}${path}`, init), new URL(path, ORIGIN).pathname)) ??
      new Response('not claimed', { status: 404 });
  const press = (s: BoardSignIn, jar: CookieJar, next = '/') =>
    sendTo(s)('/auth/sign-in/google', {
      method: 'POST',
      headers: {
        origin: ORIGIN,
        'content-type': 'application/x-www-form-urlencoded',
        'cf-connecting-ip': jar.ip,
        cookie: jar.header(),
      },
      body: new URLSearchParams({ next }).toString(),
    });

  /** Press the button, go through the service and Google, and land back on the board. */
  const signIn = async (s: BoardSignIn, jar: CookieJar, profile: GoogleProfile, next = '/') => {
    const start = await press(s, jar, next);
    jar.take(start);
    const authorize = new URL(start.headers.get('location') ?? '');
    expect(authorize.origin).toBe(h.origin());
    const trip = await h.throughGoogle(`${authorize.pathname}${authorize.search}`, { profile });
    const home = new URL(trip.back.headers.get('location') ?? '');
    expect(home.origin).toBe(ORIGIN);
    const landed = await sendTo(s)(`${home.pathname}${home.search}`, {
      headers: { cookie: jar.header(), 'cf-connecting-ip': jar.ip },
    });
    jar.take(landed);
    return { google: trip.google, home, landed };
  };
  const whoami = async (s: BoardSignIn, jar: CookieJar) => {
    const res = await sendTo(s)('/api/auth/get-session', { headers: { cookie: jar.header() } });
    return (await res.json()) as { user: { id: string; email: string } } | null;
  };

  it('signs a person in, and their code and session cannot be replayed', async () => {
    const s = board(dataDir(), viaBroker());
    const jar = new CookieJar();
    const { home, landed } = await signIn(s, jar, ALICE, '/workspaces');
    expect(landed.status).toBe(302);
    expect(landed.headers.get('location')).toBe('/workspaces');
    const person = await s.personOf(new Request(ORIGIN, { headers: { cookie: jar.header() } }));
    expect(person).toMatchObject({ email: ALICE.email, emailVerified: true, hd: ALICE.hd });

    const again = await sendTo(s)(`${home.pathname}${home.search}`, {
      headers: { 'cf-connecting-ip': jar.ip },
    });
    expect(again.headers.getSetCookie().some((c) => c.startsWith(`${SESSION}=`))).toBe(false);
  });

  it("an account made through this machine's own Google client is the same account through the service, and back", async () => {
    const dir = dataDir();
    const before = new CookieJar();
    const old = board(dir, direct());
    await signInWithGoogle(sendTo(old), ORIGIN, before, google, ALICE);
    const account = (await whoami(old, before))?.user.id;
    expect(account).toBeString();

    const through = new CookieJar();
    const switched = board(dir, viaBroker());
    await signIn(switched, through, ALICE);
    expect((await whoami(switched, through))?.user.id).toBe(account);
    // The session from before the switch still opens the board.
    expect((await whoami(switched, before))?.user.id).toBe(account);

    const after = new CookieJar();
    const restored = board(dir, direct());
    await signInWithGoogle(sendTo(restored), ORIGIN, after, google, ALICE);
    expect((await whoami(restored, after))?.user.id).toBe(account);
  });

  it('knows an account by Google’s id, so a changed address is still the same person', async () => {
    const s = board(dataDir(), viaBroker());
    const first = new CookieJar();
    await signIn(s, first, ALICE);
    const id = (await whoami(s, first))?.user.id;
    const renamed = new CookieJar();
    await signIn(s, renamed, { ...ALICE, email: 'alice@riverbend.test' });
    expect((await whoami(s, renamed))?.user.id).toBe(id);
  });

  it('"Sign in again" runs Google again with its account picker, and makes a new session', async () => {
    const s = board(dataDir(), viaBroker());
    const jar = new CookieJar();
    await signIn(s, jar, ALICE);
    const first = jar.cookies.get(SESSION);
    const req = new Request(ORIGIN, { headers: { cookie: jar.header() } });
    const path = await s.signInAgainPath?.(req, '/workspaces');
    expect(path).toContain('again=1');
    expect(await (await sendTo(s)(path ?? '')).text()).toContain('Sign in again to continue');

    const asked = h.exchanges.length;
    const { google: url } = await signIn(s, jar, ALICE);
    expect(url.href.startsWith(GOOGLE.authorize)).toBe(true);
    expect(url.searchParams.get('prompt')).toBe('select_account');
    expect(h.exchanges.length).toBe(asked + 1);
    expect(jar.cookies.get(SESSION)).not.toBe(first);
  });

  it('a person no board is shared with lands on the sign-in page with a reason', async () => {
    const s = board(dataDir(), viaBroker());
    const jar = new CookieJar();
    const { landed } = await signIn(s, jar, BOB, '/workspaces');
    expect(jar.cookies.has(SESSION)).toBe(false);
    const to = new URL(landed.headers.get('location') ?? '', ORIGIN);
    expect(to.pathname).toBe('/auth/sign-in');
    expect(to.searchParams.get('next')).toBe('/workspaces');
    const page = await (await sendTo(s)(`${to.pathname}${to.search}`)).text();
    expect(page).toContain('No board here is shared with that Google account.');
  });

  it('with the service down, the button comes back with a reason and a session keeps working', async () => {
    const dir = dataDir();
    const jar = new CookieJar();
    await signIn(board(dir, viaBroker()), jar, ALICE);
    // A port nothing listens on: bound once, then closed.
    const gone = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() });
    const dead = `http://127.0.0.1:${gone.port}`;
    await gone.stop(true);

    const s = board(dir, viaBroker(dead));
    const res = await press(s, new CookieJar(), '/workspaces');
    expect(res.status).toBe(303);
    const to = res.headers.get('location') ?? '';
    expect(to.startsWith('/auth/sign-in?next=%2Fworkspaces&error=')).toBe(true);
    expect(await (await sendTo(s)(to)).text()).toContain('Google sign-in is not working right now');
    expect((await whoami(s, jar))?.user.email).toBe(ALICE.email);
  });

  it("CONTROL: this machine's own client sends the browser to Google and says nothing new", async () => {
    const s = board(dataDir(), direct());
    expect(s.googleVia).toBe('client');
    const res = await press(s, new CookieJar());
    expect(res.headers.get('location')?.startsWith(google.endpoints.authorizationUrl)).toBe(true);
    const page = await (await sendTo(s)('/auth/sign-in?error=google_unavailable')).text();
    expect(page).not.toContain('role="status"');
  });
});
