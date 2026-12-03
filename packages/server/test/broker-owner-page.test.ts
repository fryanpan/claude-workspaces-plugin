/**
 * The broker's owner page (`routes/broker-owner.ts`): only the owner's own
 * browser reads it or starts the Google sign-in; the callback stores the
 * grant and shows it to nobody; and an open page hears a policy change or a
 * sign-in made elsewhere within the second.
 *
 * Fake Keychain, fake Google, fake transport. All names are fixtures.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { BROKER_GOOGLE_SCOPES } from '../src/broker/google-signin.ts';
import type { BrokerTransport } from '../src/broker/google.ts';
import { BROKER_CHANGED } from '../src/page-nudges.ts';
import { fakeCards } from './broker-fake-cards.ts';
import {
  type ShareProofServer,
  post,
  readJson,
  startShareProofServer,
} from './share-proof-harness.ts';
import { listenFrames } from './sse-frames.ts';
import { waitFor } from './wait-for.ts';

const ALICE = 'alice@harborlight.example';
const SECRET = 'fake-client-secret-riverbend';
const GRANT = 'fake-refresh-saltmarsh';
const STREAM = '/broker/events:stream';

const transport: BrokerTransport = {
  ready: () => true,
  perform: async () => ({ ok: true, result: {} }),
  secrets: () => [],
};

const cards = fakeCards({
  'broker-google-client-id': 'fake-client.apps.example',
  'broker-google-client-secret': SECRET,
});
const exchanged: string[] = [];

interface Status {
  clientSet: boolean;
  connected: boolean;
  verbs: string[];
  policies: Record<string, { policy: { enabled: boolean; boards?: string[] } }>;
  boards: Array<{ id: string; name: string }>;
}

let s: ShareProofServer;
const status = async () => readJson<Status>(await s.owner('/broker/status'));

async function startSignin(): Promise<string> {
  const res = await s.owner('/broker/google/start', post({}));
  expect(res.status).toBe(200);
  const { url } = (await res.json()) as { url: string };
  return new URL(url).searchParams.get('state') ?? '';
}

beforeAll(async () => {
  s = await startShareProofServer('Harborlight launch', {
    broker: {
      brokerTransport: transport,
      brokerSignin: {
        ...cards.deps,
        fetch: async (_url, init) => {
          exchanged.push(String(init.body));
          return Response.json({
            access_token: 'fake-access',
            refresh_token: GRANT,
            scope: BROKER_GOOGLE_SCOPES.join(' '),
          });
        },
      },
    },
  });
  s.handle.shareLinks.addToAudience(s.board, ['@harborlight.example'], 'Bryan');
  expect(await s.join(ALICE)).toBe(302);
});

afterAll(async () => {
  await s.stop();
});

describe('the owner’s alone', () => {
  it('refuses an agent, a share visitor and another site on every read and the start', async () => {
    for (const path of ['/broker/status', STREAM]) {
      expect((await s.local(path)).status).toBe(403);
      expect((await s.visitor(ALICE, path)).status).toBe(403);
      expect((await s.owner(path, {}, { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    }
    expect((await s.local('/broker/google/start', post({}))).status).toBe(403);
    expect((await s.visitor(ALICE, '/broker/google/start', post({}))).status).toBe(403);
    const elsewhere = await s.owner('/broker/google/start', post({}), {
      origin: 'https://riverbend.example',
      'sec-fetch-site': 'cross-site',
    });
    expect(elsewhere.status).toBe(403);
    expect((await s.visitor(ALICE, '/broker')).status).toBe(403);
  });

  it('serves the page to the owner, and the status names no credential', async () => {
    const page = await s.owner('/broker');
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('settings-root');
    const res = await s.owner('/broker/status');
    const text = await res.text();
    const body = JSON.parse(text) as Status;
    expect(body.clientSet).toBe(true);
    expect(body.verbs).toContain('gmail.get_thread');
    expect(body.boards.map((b) => b.id)).toContain(s.board);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain('fake-client.apps.example');
  });
});

describe('signing in to Google', () => {
  it('refuses a callback without the owner’s proof, or with a state nobody started', async () => {
    const state = await startSignin();
    const agent = await s.local(`/broker/google/callback?code=c&state=${state}`);
    expect(agent.status).toBe(403);
    const visitor = await s.visitor(ALICE, `/broker/google/callback?code=c&state=${state}`);
    expect(visitor.status).toBe(403);
    const forged = await s.owner(
      '/broker/google/callback?code=c&state=made-up',
      {},
      {
        'sec-fetch-site': 'cross-site',
      },
    );
    expect(forged.status).toBe(303);
    expect(forged.headers.get('location')).toBe('/broker?google=bad-state');
    expect(cards.stored).toEqual([]);
    expect(exchanged).toEqual([]);
  });

  it('stores the grant from Google’s redirect, shows it nowhere, and the open page hears it', async () => {
    const res = await s.owner(STREAM);
    expect(res.status).toBe(200);
    const page = listenFrames(res);
    try {
      const state = await startSignin();
      // Google's redirect is a top-level navigation from its own site.
      const back = await s.owner(
        `/broker/google/callback?code=c-1&state=${state}`,
        {},
        {
          'sec-fetch-site': 'cross-site',
        },
      );
      expect(back.status).toBe(303);
      expect(back.headers.get('location')).toBe('/broker?google=connected');
      expect(await back.text()).not.toContain(GRANT);
      expect(cards.stored).toEqual([{ service: 'broker-google-refresh-token', value: GRANT }]);
      const redirect = new URLSearchParams(exchanged[0] ?? '').get('redirect_uri');
      expect(redirect).toBe('https://workspaces.harborlight.test/broker/google/callback');
      await waitFor(() => page.frames.some((f) => f.event === BROKER_CHANGED), {
        timeout: 1000,
        describe: 'broker.changed within 1s',
      });
      const after = await s.owner('/broker/status');
      const text = await after.text();
      expect((JSON.parse(text) as Status).connected).toBe(true);
      expect(text).not.toContain(GRANT);
    } finally {
      await page.stop();
    }
  });
});

describe('a policy changed elsewhere reaches an open page', () => {
  it('sends broker.changed within the second, and the next read shows the switch', async () => {
    const res = await s.owner(STREAM);
    const page = listenFrames(res);
    const heard = () => page.frames.filter((f) => f.event === BROKER_CHANGED).length;
    try {
      const before = heard();
      const put = await s.owner(
        '/broker/policies/gmail.get_thread',
        post({ enabled: true, perHour: 60, boards: [s.board] }, 'PUT'),
      );
      expect(put.status).toBe(200);
      await waitFor(() => heard() > before, { timeout: 1000, describe: 'broker.changed' });
      const policy = (await status()).policies['gmail.get_thread']?.policy;
      expect(policy).toEqual(expect.objectContaining({ enabled: true, boards: [s.board] }));
    } finally {
      await page.stop();
    }
  });
});
