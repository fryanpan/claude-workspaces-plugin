/**
 * The broker's Google sign-in (`broker/google-signin.ts`): one consent URL
 * for the broker's scopes, a one-use state, and the grant stored under the
 * secret card's name and nowhere else. Fake Keychain, fake Google; every
 * value is synthetic.
 */
import { describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { BROKER_GOOGLE_SCOPES, createBrokerSignin } from '../src/broker/google-signin.ts';
import { fakeCards } from './broker-fake-cards.ts';

const REDIRECT = 'https://workspaces.harborlight.test/broker/google/callback';
const GRANT = 'fake-refresh-harborlight';

const CLIENT = {
  'broker-google-client-id': 'fake-client.apps.example',
  'broker-google-client-secret': 'fake-client-secret',
};

function setup(answer: () => Response = () => grantAnswer(BROKER_GOOGLE_SCOPES.join(' '))) {
  const { deps, stored } = fakeCards(CLIENT);
  const posted: Array<{ url: string; body: string }> = [];
  let clock = 1_000_000;
  const signin = createBrokerSignin({
    ...deps,
    fetch: async (url, init) => {
      posted.push({ url, body: String(init.body) });
      return answer();
    },
    now: () => clock,
  });
  return { signin, stored, posted, advance: (ms: number) => (clock += ms) };
}

const grantAnswer = (scope: string) =>
  Response.json({ access_token: 'fake-access', refresh_token: GRANT, scope });

const stateOf = (url: string) => new URL(url).searchParams.get('state') ?? '';

describe('start', () => {
  it('sends the owner to one consent screen for the broker scopes, offline', () => {
    const { signin } = setup();
    const started = signin.start(REDIRECT);
    if (!started.ok) throw new Error(started.error);
    const u = new URL(started.url);
    expect(u.origin + u.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(u.searchParams.get('client_id')).toBe(CLIENT['broker-google-client-id']);
    expect(u.searchParams.get('redirect_uri')).toBe(REDIRECT);
    expect(u.searchParams.get('scope')?.split(' ')).toEqual([...BROKER_GOOGLE_SCOPES]);
    expect(u.searchParams.get('access_type')).toBe('offline');
    expect(u.searchParams.get('prompt')).toBe('consent');
    expect(started.url).not.toContain(CLIENT['broker-google-client-secret']);
  });

  it('says the client is not set when a card is empty', () => {
    const { deps } = fakeCards({ 'broker-google-client-id': 'fake-client.apps.example' });
    const signin = createBrokerSignin({ ...deps, fetch: async () => grantAnswer('') });
    expect(signin.start(REDIRECT)).toEqual({ ok: false, error: 'client-not-set' });
    expect(signin.status()).toEqual({ clientSet: false, connected: false });
  });
});

describe('finish', () => {
  it('trades the code with the same redirect URI and stores the grant under its card', async () => {
    const { signin, stored, posted } = setup();
    expect(signin.status().connected).toBe(false);
    const started = signin.start(REDIRECT);
    if (!started.ok) throw new Error(started.error);
    const done = await signin.finish({ code: 'code-1', state: stateOf(started.url), error: null });
    expect(done).toEqual({ ok: true });
    expect(stored).toEqual([{ service: 'broker-google-refresh-token', value: GRANT }]);
    expect(posted[0]?.url).toBe('https://oauth2.googleapis.com/token');
    const body = new URLSearchParams(posted[0]?.body ?? '');
    expect(body.get('redirect_uri')).toBe(REDIRECT);
    expect(body.get('grant_type')).toBe('authorization_code');
    // PKCE: the verifier sent hashes to the challenge the consent URL carried.
    const challenge = new URL(started.url).searchParams.get('code_challenge') ?? '';
    expect(new URL(started.url).searchParams.get('code_challenge_method')).toBe('S256');
    const verifier = body.get('code_verifier') ?? '';
    expect(verifier.length).toBeGreaterThanOrEqual(43);
    expect(createHash('sha256').update(verifier).digest('base64url')).toBe(challenge);
    expect(signin.status()).toEqual({ clientSet: true, connected: true });
  });

  it('spends the state once: a second use is refused and stores nothing', async () => {
    const { signin, stored } = setup();
    const started = signin.start(REDIRECT);
    if (!started.ok) throw new Error(started.error);
    const state = stateOf(started.url);
    expect((await signin.finish({ code: 'code-1', state, error: null })).ok).toBe(true);
    expect(await signin.finish({ code: 'code-2', state, error: null })).toEqual({
      ok: false,
      error: 'bad-state',
    });
    expect(stored.length).toBe(1);
  });

  it('refuses a state it never handed out, and one older than ten minutes', async () => {
    const { signin, stored, posted, advance } = setup();
    expect(await signin.finish({ code: 'c', state: 'made-up', error: null })).toEqual({
      ok: false,
      error: 'bad-state',
    });
    const started = signin.start(REDIRECT);
    if (!started.ok) throw new Error(started.error);
    advance(10 * 60_000 + 1);
    const late = await signin.finish({ code: 'c', state: stateOf(started.url), error: null });
    expect(late).toEqual({ ok: false, error: 'bad-state' });
    expect(posted).toEqual([]);
    expect(stored).toEqual([]);
  });

  it('stores nothing when the owner declined, or unticked a scope', async () => {
    const declined = setup();
    const a = declined.signin.start(REDIRECT);
    if (!a.ok) throw new Error(a.error);
    const no = await declined.signin.finish({
      code: null,
      state: stateOf(a.url),
      error: 'access_denied',
    });
    expect(no).toEqual({ ok: false, error: 'denied' });
    expect(declined.stored).toEqual([]);

    const partial = setup(() => grantAnswer(BROKER_GOOGLE_SCOPES[0]));
    const b = partial.signin.start(REDIRECT);
    if (!b.ok) throw new Error(b.error);
    const some = await partial.signin.finish({ code: 'c', state: stateOf(b.url), error: null });
    expect(some).toEqual({ ok: false, error: 'scopes-missing' });
    expect(partial.stored).toEqual([]);
  });

  it('names a failed exchange by tag, never by what Google said', async () => {
    const { signin, stored } = setup(
      () =>
        new Response(JSON.stringify({ error: 'invalid_grant', secret: GRANT }), { status: 400 }),
    );
    const started = signin.start(REDIRECT);
    if (!started.ok) throw new Error(started.error);
    const done = await signin.finish({ code: 'c', state: stateOf(started.url), error: null });
    expect(done).toEqual({ ok: false, error: 'exchange-failed' });
    expect(JSON.stringify(done)).not.toContain(GRANT);
    expect(stored).toEqual([]);
  });
});
