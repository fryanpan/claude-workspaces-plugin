/**
 * The owner answers, on the Mac's Home, an item a project server holds.
 *
 * Two real servers on loopback. The project server runs with no Access in
 * front (`better-auth`), as a project machine does, and holds the public half
 * of an Ed25519 pair. The Mac holds the private half and pulls the board's
 * feed with an `at2`, through a stand-in for the tunnel that sets `cf-ray`.
 *
 * What this proves: the Mac serves the item's whole content from what it
 * already holds; the owner's answer is recorded there as the owner's, wakes
 * the agent that asked, and takes the row off Home; and nobody else can do
 * it. An `at2`, a member, an agent on either machine and another page are each
 * refused, and so are a forged, altered, misdirected or repeated signature.
 *
 * All fixtures are synthetic. The repo is public.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { createPrivateKey } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HomeRemoteItem } from '@claude-workspaces/core';
import { resetOwnerIdentities } from '../src/actor-identity.ts';
import { generateAnswerKeys, signHomeAnswer } from '../src/auth/home-answer-signature.ts';
import { OWNER_SIGNIN_FILE } from '../src/auth/owner-signin-record.ts';
import type { HomeFeed } from '../src/home-feed.ts';
import { type FetchLike, parseHomeRemotesConfig } from '../src/home-remotes.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { type SignedInPerson, signedInPerson } from './signed-in-person.ts';
import { waitFor } from './wait-for.ts';

const OWNER = 'owner@harborlight.test';
const AGENT = { id: 'agent-riverbend', name: 'Riverbend Bot', kind: 'agent' };
const MAC_ORIGIN = 'mac-origin.harborlight.test';
const CLOUD_ORIGIN = 'riverbend-origin.harborlight.test';
const CLOUD_HOST = 'riverbend-workspaces.harborlight.test';
const CLOUD_ADDRESS = `https://${CLOUD_HOST}`;
const DECISION = {
  shape: 'decision',
  headline: 'Ship the Riverbend notes Friday or Monday?',
  detail: 'Friday reaches more readers. Monday leaves time for one more check.',
  options: [
    { id: 'fri', label: 'Ship on Friday' },
    { id: 'mon', label: 'Ship on Monday', detail: 'After the freeze' },
  ],
};
const SECRET = {
  shape: 'secret',
  headline: 'Paste the Riverbend relay account name',
  secrets: [{ label: 'Relay account name', service: 'riverbend-relay-account' }],
};

const keys = generateAnswerKeys();
const dirs: string[] = [];
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'home-answer-'));
  dirs.push(dir);
  return dir;
};

let cloud: ServerHandle;
let mac: ServerHandle;
let board: string;
let macBoard: string;
let owner: SignedInPerson;
let alice: SignedInPerson;
let cloudToken = '';
/** Each answer request the Mac sent out. */
const sentOut: string[] = [];

const call = (handle: ServerHandle, path: string, body?: unknown, headers = {}) =>
  fetch(`http://127.0.0.1:${handle.port}${path}`, {
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
    headers: {
      host: `localhost:${handle.port}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
  });
const ok = async <T>(pending: Promise<Response>): Promise<T> => {
  const res = await pending;
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
  return (await res.json()) as T;
};
/** Into the project server as the tunnel carries it. */
const tunnel = (path: string, init: RequestInit = {}) =>
  fetch(`http://127.0.0.1:${cloud.port}${path}`, {
    ...init,
    headers: {
      ...((init.headers as Record<string, string>) ?? {}),
      host: CLOUD_HOST,
      'cf-ray': '8a1b2c3d4e5f-SJC',
      'x-forwarded-proto': 'https',
    },
  });
const sendAnswer = (signed: unknown, token: string | null = cloudToken, ws = board) =>
  tunnel(`/workspaces/${ws}/home-feed/answer`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(signed),
  });

interface Filed {
  taskId: string;
  itemId: string;
  key: string;
  since: number;
}
/** File an item on the project server and wait for the Mac to hold it. */
async function file(review: unknown): Promise<Filed> {
  const { task } = await ok<{ task: { id: string } }>(
    call(cloud, `/workspaces/${board}/tasks`, {
      title: 'Agent can send the Riverbend notes so that readers hear in time',
      author: AGENT,
    }),
  );
  const { item } = await ok<{ item: { id: string } }>(
    call(cloud, `/workspaces/${board}/tasks/${task.id}/review-items`, { review, author: AGENT }),
  );
  const feed = await ok<HomeFeed>(call(cloud, `/workspaces/${board}/home-feed`));
  const row = feed.rows.find((r) => r.href?.includes(encodeURIComponent(task.id)));
  if (!row) throw new Error('the item is not in the feed');
  await waitFor(async () => (await read(row.key)).status === 200, {
    describe: 'the item on the Mac',
  });
  return { taskId: task.id, itemId: item.id, key: row.key, since: row.since };
}
const read = (key: string, headers = {}) =>
  call(mac, `/api/home-remote-item?key=${encodeURIComponent(key)}`, undefined, headers);
const press = (body: unknown, headers: Record<string, string>) =>
  call(mac, '/api/home-remote-item/answer', body, headers);
const recorded = ({ taskId, itemId }: Filed) =>
  cloud.tasks.listReviewItems(taskId).find((r) => r.id === itemId)?.answer;
const homeHas = async (key: string) =>
  (await (await call(mac, '/')).text()).includes(`data-remote-item="${key}"`);
const signed = (f: Filed, over: Record<string, unknown> = {}, now?: number) =>
  signHomeAnswer(
    createPrivateKey(keys.privateKey),
    {
      aud: CLOUD_ADDRESS,
      boardId: board,
      key: f.key,
      since: f.since,
      text: 'Ship on Friday',
      optionId: 'fri',
      ...over,
    },
    now,
  );

beforeAll(async () => {
  const cloudDir = tmp();
  writeFileSync(
    join(cloudDir, OWNER_SIGNIN_FILE),
    JSON.stringify({ email: OWNER, at: '2026-11-19T10:00:00.000Z' }),
    { mode: 0o600 },
  );
  cloud = createServer({
    port: 0,
    dataDir: cloudDir,
    ownerEmail: OWNER,
    publicBaseUrl: CLOUD_ADDRESS,
    proxiedTrustedHosts: [CLOUD_HOST],
    proxiedTrustedEmails: [OWNER],
    signIn: {
      mode: 'better-auth',
      origin: CLOUD_ADDRESS,
      google: { clientId: 'shared-client', clientSecret: 'stub-secret' },
    },
    answerCoverage: async () => null,
    homeAnswerPublicKey: keys.publicKey,
    // Long up, so the pause after a restart is not what these tests meet.
    homeAnswerStartedAt: Date.now() - 3_600_000,
  });
  board = (
    await ok<{ workspace: { id: string } }>(
      call(cloud, '/workspaces', { name: 'Riverbend board', author: AGENT }),
    )
  ).workspace.id;
  const mint = async (handle: ServerHandle, boardId: string) =>
    (
      await ok<{ token: string }>(
        call(handle, '/api/board-tokens', { agentId: AGENT.id, boardId, label: 'Riverbend' }),
      )
    ).token;
  cloudToken = await mint(cloud, board);

  const keyFile = join(tmp(), 'riverbend.pem');
  writeFileSync(keyFile, keys.privateKey, { mode: 0o600 });
  const config = parseHomeRemotesConfig(
    JSON.stringify({
      address: 'https://workspaces.harborlight.test',
      self: MAC_ORIGIN,
      boardOrigins: { [MAC_ORIGIN]: ['w-unused'], [CLOUD_ORIGIN]: [board] },
      boardTokens: { [board]: cloudToken },
      addresses: { [CLOUD_ORIGIN]: CLOUD_ADDRESS },
      answerKeys: { [CLOUD_ORIGIN]: keyFile },
    }),
  );
  if ('error' in config) throw new Error(config.error);
  const edge: FetchLike = async (input, init) => {
    const url = new URL(input);
    if (url.pathname.endsWith('/answer')) sentOut.push(String(init?.body));
    return tunnel(`${url.pathname}${url.search}`, init);
  };
  const macDir = tmp();
  mac = createServer({
    port: 0,
    dataDir: macDir,
    ownerEmail: OWNER,
    homeRemotes: { config, fetch: edge, retryMs: 50 },
  });
  macBoard = (
    await ok<{ workspace: { id: string } }>(call(mac, '/workspaces', { name: 'Harborlight' }))
  ).workspace.id;
  const at = `localhost:${mac.port}`;
  owner = signedInPerson(mac, macDir, at, { email: OWNER });
  alice = signedInPerson(mac, macDir, at, { name: 'Alice' });
});

afterAll(async () => {
  await mac?.stop();
  await cloud?.stop();
  resetOwnerIdentities();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

beforeEach(() => {
  sentOut.length = 0;
});

describe('an item another server holds, on Home', () => {
  it('is read whole from what the Mac already holds', async () => {
    const f = await file(DECISION);
    const item = await ok<HomeRemoteItem>(read(f.key));
    expect(item).toMatchObject({
      key: f.key,
      board: 'Riverbend board',
      ask: DECISION.headline,
      href: `${CLOUD_ADDRESS}/workspaces/${board}?task=${f.taskId}`,
      content: { shape: 'decision', detail: DECISION.detail, options: DECISION.options },
      reached: true,
      answering: 'here',
    });
    expect((await read(`${f.key}x`)).status).toBe(404);
    expect((await read('')).status).toBe(404);
  });

  it('is answered as the owner, wakes the agent that asked, and leaves Home', async () => {
    const f = await file(DECISION);
    expect(await homeHas(f.key)).toBe(true);
    const events = await fetch(
      `http://127.0.0.1:${cloud.port}/workspaces/${board}/events:stream?agentId=${AGENT.id}`,
      { headers: { accept: 'text/event-stream' } },
    );
    const reader = (events.body as ReadableStream<Uint8Array>).getReader();
    const heard = (async () => {
      const decoder = new TextDecoder();
      let text = '';
      while (!/event: (decision|review_item)\.answered/.test(text)) {
        const { done, value } = await reader.read();
        if (done) return 'the stream ended';
        text += decoder.decode(value, { stream: true });
      }
      return 'heard';
    })();
    const res = await press({ key: f.key, since: f.since, optionId: 'fri' }, owner.headers);
    expect(await ok<unknown>(Promise.resolve(res))).toEqual({ recorded: 'answered', open: false });
    expect(recorded(f)).toMatchObject({
      text: 'Ship on Friday',
      answeredWith: 'fri',
      answeredBy: { id: owner.user.id },
    });
    // Already gone: no wait for the next pull.
    expect(await homeHas(f.key)).toBe(false);
    expect(await heard).toBe('heard');
    await reader.cancel();
  });

  it('takes typed words, and an answer on a comment thread', async () => {
    const f = await file({ shape: 'review', headline: 'Read the Saltmarsh summary' });
    await ok(press({ key: f.key, since: f.since, text: '  Shorter, please. ' }, owner.headers));
    expect(recorded(f)?.text).toBe('Shorter, please.');

    const { thread } = await ok<{ thread: { id: string } }>(
      call(cloud, `/workspaces/${board}/docs/task:${f.taskId}/threads`, {
        text: DECISION.headline,
        anchor: { kind: 'subject' },
        review: DECISION,
        author: AGENT,
      }),
    );
    const row = await waitFor(
      async () => {
        const feed = await ok<HomeFeed>(call(cloud, `/workspaces/${board}/home-feed`));
        return feed.rows.find((r) => r.key.includes(thread.id));
      },
      { describe: 'the thread in the feed' },
    );
    await waitFor(async () => (await read(row.key)).status === 200, {
      describe: 'the thread on the Mac',
    });
    await ok(press({ key: row.key, since: row.since, optionId: 'mon' }, owner.headers));
    const after = await ok<{ thread: { comments: Array<{ review?: { answeredAt?: number } }> } }>(
      call(cloud, `/workspaces/${board}/docs/task:${f.taskId}/threads/${thread.id}`),
    );
    expect(typeof after.thread.comments[0]?.review?.answeredAt).toBe('number');
    expect(await homeHas(row.key)).toBe(false);
  });

  it('says so when it was already answered there', async () => {
    const f = await file(DECISION);
    expect((await sendAnswer(signed(f))).status).toBe(200);
    // The Mac may have heard already; either way nothing is recorded twice.
    const res = await press({ key: f.key, since: f.since, text: 'Monday' }, owner.headers);
    expect([404, 409]).toContain(res.status);
    expect(recorded(f)?.text).toBe('Ship on Friday');
  });
});

describe('who may answer from the Mac', () => {
  let f: Filed;
  beforeAll(async () => {
    f = await file(DECISION);
  });
  const body = () => ({ key: f.key, since: f.since, optionId: 'fri' });
  const refused = async (headers: Record<string, string>) => {
    const res = await press(body(), headers);
    expect(res.status).toBeGreaterThanOrEqual(401);
    expect(res.status).toBeLessThanOrEqual(403);
    expect(sentOut).toEqual([]);
    expect(recorded(f)).toBeUndefined();
  };

  it('refuses an agent: a bare request from this machine, and one naming the owner', async () => {
    await refused({});
    const res = await press({ ...body(), author: owner.user }, {});
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe('owner-proof-required');
    expect(recorded(f)).toBeUndefined();
  });

  it('refuses an at2 token, alone and beside the owner’s cookie', async () => {
    const { token } = await ok<{ token: string }>(
      call(mac, '/api/board-tokens', { agentId: AGENT.id, boardId: macBoard, label: 'Riverbend' }),
    );
    await refused({ authorization: `Bearer ${token}` });
    await refused({ authorization: `Bearer ${token}`, ...owner.headers });
  });

  it('refuses a signed-in member', async () => {
    await refused(alice.headers);
  });

  it('refuses the owner’s cookie sent from another page', async () => {
    await refused({ cookie: owner.headers.cookie ?? '' });
    await refused({ ...owner.headers, origin: 'http://localhost:1' });
    await refused({ ...owner.headers, 'sec-fetch-site': 'same-site' });
  });

  it('refuses what the Mac does not hold, and an option that was not offered', async () => {
    const status = async (over: Record<string, unknown>) =>
      (await press({ ...body(), ...over }, owner.headers)).status;
    expect(await status({ key: `${macBoard}:task-review:t-1:r-1` })).toBe(404);
    expect(await status({ key: 7 })).toBe(400);
    expect(await status({ since: f.since + 1 })).toBe(409);
    expect(await status({ optionId: 'sat' })).toBe(409);
    expect(await status({ optionId: undefined, text: ' ' })).toBe(400);
    expect(await status({ optionId: undefined, text: 'x'.repeat(20_001) })).toBe(400);
    expect(sentOut).toEqual([]);
  });

  it('takes the same request from the owner’s own page', async () => {
    // POSITIVE CONTROL for every refusal above.
    await ok(press(body(), owner.headers));
    expect(recorded(f)?.text).toBe('Ship on Friday');
  });
});

describe('who may answer on the project server', () => {
  let f: Filed;
  beforeAll(async () => {
    f = await file(DECISION);
  });
  const refused = async (res: Response, status = 403) => {
    expect(res.status).toBe(status);
    expect(recorded(f)).toBeUndefined();
  };

  it('refuses the board’s own at2 with no signature, and a caller on that machine', async () => {
    await refused(await sendAnswer({ key: f.key, text: 'Ship on Friday' }));
    await refused(
      await call(cloud, `/workspaces/${board}/home-feed/answer`, { key: f.key, text: 'Yes' }),
    );
  });

  it('refuses a signature that arrives with no token', async () => {
    await refused(await sendAnswer(signed(f), null));
  });

  it('refuses one made with another key, for another server, for another board, or late', async () => {
    const other = createPrivateKey(generateAnswerKeys().privateKey);
    const claims = { aud: CLOUD_ADDRESS, boardId: board, key: f.key, since: f.since, text: 'x' };
    await refused(await sendAnswer(signHomeAnswer(other, claims)));
    await refused(await sendAnswer(signed(f, { aud: 'https://saltmarsh.harborlight.test' })));
    await refused(await sendAnswer(signed(f, { boardId: 'w-saltmarsh' })));
    await refused(await sendAnswer(signed(f, {}, Date.now() - 61_000)));
    const s = signed(f);
    const claimed = JSON.parse(Buffer.from(s.claims, 'base64url').toString()) as object;
    const altered = Buffer.from(JSON.stringify({ ...claimed, text: 'Ship on Monday' }));
    await refused(await sendAnswer({ ...s, claims: altered.toString('base64url') }));
  });

  it('refuses a question that changed, an option reworded since, and an item it does not hold', async () => {
    await refused(await sendAnswer(signed(f, { since: f.since - 1 })), 409);
    await refused(await sendAnswer(signed(f, { text: 'Ship on Monday' })), 409);
    await refused(await sendAnswer(signed(f, { key: `${board}:task-review:t-none:r-1` })), 409);
  });

  it('refuses while external access is off', async () => {
    cloud.sharingGate.setEnabled(false);
    try {
      const res = await sendAnswer(signed(f));
      await refused(res);
    } finally {
      cloud.sharingGate.setEnabled(true);
    }
  });

  it('refuses a body too large to be an answer', async () => {
    await refused(await sendAnswer({ claims: 'A'.repeat(210_000), signature: 'x' }), 413);
  });

  it('records the genuine one once, and refuses it the second time', async () => {
    const s = signed(f);
    expect((await sendAnswer(s)).status).toBe(200);
    expect(recorded(f)?.text).toBe('Ship on Friday');
    expect((await sendAnswer(s)).status).toBe(403);
    // Signed afresh, the item is no longer open.
    const again = await sendAnswer(signed(f));
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: 'answered' });
  });
});

describe('an item that asks for a secret', () => {
  it('shows its question on Home and is answered nowhere but its own board', async () => {
    const f = await file(SECRET);
    const item = await ok<HomeRemoteItem>(read(f.key));
    expect(item.ask).toBe(SECRET.headline);
    expect(item.answering).toBe('on-its-board');
    const res = await press({ key: f.key, since: f.since, text: 'harborlight-ops' }, owner.headers);
    expect(res.status).toBe(403);
    expect(sentOut).toEqual([]);
    // Even signed, the project server refuses words for it.
    const direct = await sendAnswer(signed(f, { text: 'harborlight-ops', optionId: undefined }));
    expect(direct.status).toBe(403);
    expect(await direct.json()).toEqual({ error: 'answered-on-its-board' });
    expect(recorded(f)).toBeUndefined();
  });
});

describe('a server with no public key', () => {
  it('has no such address', async () => {
    const plain = createServer({ port: 0, dataDir: tmp(), ownerEmail: OWNER });
    try {
      const { workspace } = await ok<{ workspace: { id: string } }>(
        call(plain, '/workspaces', { name: 'Saltmarsh' }),
      );
      const at = `/workspaces/${workspace.id}/home-feed`;
      expect((await call(plain, at)).status).toBe(200);
      expect((await call(plain, `${at}/answer`, { claims: 'x', signature: 'y' })).status).toBe(404);
      // And a server that pulls no other board has no remote item to answer.
      const none = await call(plain, '/api/home-remote-item?key=w-riverbend%3Ax');
      expect(none.status).toBe(404);
    } finally {
      await plain.stop();
    }
  });
});
