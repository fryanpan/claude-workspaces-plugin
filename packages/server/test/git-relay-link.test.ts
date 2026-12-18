/**
 * The link between a project's server and the Mac: who may hold it, and what
 * a lead is told when it is down (`git-push/proxy-link.ts`,
 * `routes/git-proxy-link.ts`, `routes/git-fetch.ts`).
 *
 * The relay is played by hand where a test needs it to vanish or lose an
 * answer, and is the real one (`git-relay-fixture.ts`) where it must not.
 * GitHub's own count of pushes is what says nothing was sent twice.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { registerOwnerIdentity, resetOwnerIdentities } from '../src/actor-identity.ts';
import type { PushRecord } from '../src/git-push/pusher.ts';
import type { Task } from '../src/tasks.ts';
import { PUSH_TEST_TIMEOUT_MS, pushPath } from './git-push-fixture.ts';
import { APPROVAL, LISTED, type RelayWorld, startRelayWorld } from './git-relay-fixture.ts';
import { signedInPerson } from './signed-in-person.ts';
import { waitFor } from './wait-for.ts';

setDefaultTimeout(PUSH_TEST_TIMEOUT_MS);

const SETTLE = { timeout: 20_000 };
const errorOf = async (res: Response) =>
  `${res.status} ${((await res.json()) as { error?: string }).error}`;

describe('who may hold the link', () => {
  let r: RelayWorld;
  beforeAll(async () => {
    r = await startRelayWorld();
  });
  afterAll(() => r.stop());
  const next = (headers: Record<string, string>, board = r.w.board) =>
    r.w.overTcp(`/workspaces/${board}/git-proxy/next`, { headers });

  it('asks loopback for the board’s key too, and takes no other project’s', async () => {
    expect(await errorOf(await next({}))).toBe('401 relay_key_required');
    const other = `Bearer ${r.secret('saltmarsh', 'board-key')}`;
    expect(await errorOf(await next({ authorization: other }))).toBe('401 relay_key_required');
    // The project's own proxy token is a different secret from its key.
    const token = `Bearer ${r.secret('riverbend', 'token')}`;
    expect(await errorOf(await next({ authorization: token }))).toBe('401 relay_key_required');
    // This board's key on a board it is not for.
    const own = `Bearer ${r.secret('riverbend', 'board-key')}`;
    expect(await errorOf(await next({ authorization: own }, 'w-saltmarsh'))).toBe(
      '401 relay_key_required',
    );
  });

  it('refuses a browser and a cookie, key or not', async () => {
    const authorization = `Bearer ${r.secret('riverbend', 'board-key')}`;
    expect((await next({ authorization, cookie: 'a=b' })).status).toBe(403);
    expect((await next({ authorization, origin: r.w.base })).status).toBe(403);
  });

  it('is not on the lead’s own socket', async () => {
    const res = await r.w.onSocket(`/workspaces/${r.w.board}/git-proxy/next`, {
      headers: { authorization: `Bearer ${r.secret('riverbend', 'board-key')}` },
    });
    expect(res.status).toBe(403);
  });

  it('answers a fetch on the board’s socket only', async () => {
    const path = `/workspaces/${r.w.board}/git/fetch?repo=${LISTED}`;
    expect(await errorOf(await r.w.overTcp(path))).toBe('403 push-socket-only');
    expect((await r.w.onSocket(`${path}&branch=..%2Fmain`)).status).toBe(400);
    expect((await r.w.onSocket(`${path}&have=HEAD`)).status).toBe(400);
    expect((await r.w.onSocket(`/workspaces/${r.w.board}/git/fetch?repo=--upload`)).status).toBe(
      400,
    );
  });

  it('one project’s proxy token reads and pushes nothing on another’s list', async () => {
    const as = (project: 'riverbend' | 'saltmarsh', repo: string) =>
      fetch(`${r.proxyUrl}/${repo}.git/info/refs?service=git-receive-pack`, {
        headers: {
          authorization: `Basic ${btoa(`x-access-token:${r.secret(project, 'token')}`)}`,
        },
      });
    expect((await as('riverbend', LISTED)).status).toBe(200);
    expect((await as('saltmarsh', 'Riverbend/notes')).status).toBe(200);
    expect((await as('saltmarsh', LISTED)).status).toBe(403);
    expect((await as('riverbend', 'Riverbend/notes')).status).toBe(403);
  });
});

describe('when the Mac is not there', () => {
  let r: RelayWorld;
  let taskId = '';
  let person: ReturnType<typeof signedInPerson>;
  const push = (repo: string, branch: string, body: ArrayBuffer, task = false) =>
    r.w.onSocket(pushPath(r.w.board, repo, branch, task ? taskId : undefined), {
      method: 'POST',
      body,
    });
  const recordOf = async (id: string) =>
    (await (await r.w.onSocket(`/workspaces/${r.w.board}/git/pushes/${id}`)).json()) as PushRecord;
  const jobOf = async (res: Response) => ((await res.json()) as { job: { id: string } }).job;
  /** Gone once the last poll's grace is over; a fetch is what a lead would see. */
  const offline = () =>
    waitFor(
      async () => {
        const res = await r.w.onSocket(`/workspaces/${r.w.board}/git/fetch?repo=${LISTED}`);
        return (await errorOf(res)) === '503 proxy-offline';
      },
      { ...SETTLE, describe: 'the server counts the Mac as gone' },
    );

  beforeAll(async () => {
    r = await startRelayWorld({
      proxyTimings: { holdMs: 25_000, goneMs: 300, jobMs: 600_000 },
      approvedRetryMs: 200,
    });
    person = signedInPerson(r.w.h, r.w.dataDir, r.w.base, { name: 'Alice' });
    registerOwnerIdentity(person.user.id);
    const res = await r.w.overTcp(`/workspaces/${r.w.board}/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'Agent can ship the Riverbend tide table',
        author: { id: 'agent-riverbend-lead', name: 'Riverbend Lead', kind: 'agent' },
      }),
    });
    taskId = ((await res.json()) as { task: Task }).task.id;
  });
  afterAll(async () => {
    await r.stop();
    resetOwnerIdentities();
  });

  it('says so at once, and sends nothing later', async () => {
    const res = await push(LISTED, 'calm', r.w.leadBundle(LISTED, 'calm'));
    expect(await errorOf(res)).toBe('503 proxy-offline');
    const got = await r.w.onSocket(`/workspaces/${r.w.board}/git/fetch?repo=${LISTED}`);
    expect(await errorOf(got)).toBe('503 proxy-offline');
    await r.startRelay();
    // The relay is live: a later push lands, and the refused one still has not.
    expect((await push(LISTED, 'breeze', r.w.leadBundle(LISTED, 'breeze'))).status).toBe(200);
    expect(r.w.upstreamTip(LISTED, 'calm')).toBe('');
    await r.stopRelay();
    await offline();
  });

  it('fails a push it took and never answered, and a resend is safe', async () => {
    const body = r.w.leadBundle(LISTED, 'squall');
    const poll = r.asRelay('next');
    const asked = waitFor(async () => {
      const res = await push(LISTED, 'squall', body);
      return res.status === 503 ? null : res;
    }, SETTLE);
    await jobOf(await poll);
    expect(await errorOf(await asked)).toBe('504 proxy-gone');
    await r.startRelay();
    expect(((await (await push(LISTED, 'squall', body)).json()) as PushRecord).state).toBe(
      'pushed',
    );
    expect(((await (await push(LISTED, 'squall', body)).json()) as PushRecord).state).toBe(
      'up-to-date',
    );
    await r.stopRelay();
    await offline();
  });

  it('offers a job again when the answer carrying it was lost', async () => {
    const poll = r.asRelay('next');
    const asked = waitFor(async () => {
      const res = await push(LISTED, 'ebb', r.w.leadBundle(LISTED, 'ebb'));
      return res.status === 503 ? null : res;
    }, SETTLE);
    const first = await jobOf(await poll);
    // The relay never saw that answer, so its next poll names no job.
    const again = await jobOf(await r.asRelay('next'));
    expect(again.id).toBe(first.id);
    const done = await r.asRelay(`jobs/${again.id}/result`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ok: false, status: 418, error: 'ebb', message: 'played by hand' }),
    });
    expect(done.status).toBe(200);
    expect(await errorOf(await asked)).toBe('418 ebb');
    await offline();
  });

  it('pushes once when the relay’s own answer is lost', async () => {
    const before = r.sentPushes().length;
    let drop = false;
    let dropped = 0;
    await r.startRelay((real) => (url, init) => {
      if (url.endsWith('/result') && drop) {
        drop = false;
        dropped += 1;
        return Promise.reject(new Error('the connection dropped'));
      }
      return real(url, init);
    });
    drop = true;
    const res = await push(LISTED, 'flood', r.w.leadBundle(LISTED, 'flood'));
    expect(((await res.json()) as PushRecord).state).toBe('pushed');
    expect(dropped).toBe(1);
    expect(r.sentPushes()).toHaveLength(before + 1);
    await r.stopRelay();
    await offline();
  });

  it('keeps what a person approved while the Mac was away, and sends it once', async () => {
    await r.startRelay();
    const body = r.w.leadBundle(APPROVAL, 'neap');
    const held = (await (await push(APPROVAL, 'neap', body, true)).json()) as PushRecord;
    expect(held.state).toBe('awaiting-approval');
    await r.stopRelay();
    await offline();
    const before = r.sentPushes().length;
    const res = await r.w.overTcp(
      `/workspaces/${r.w.board}/tasks/${taskId}/review-items/${held.reviewItemId}/answer`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...person.headers },
        body: JSON.stringify({ text: 'Push', answeredWith: 'o-push', author: person.user }),
      },
    );
    expect(res.status, await res.clone().text()).toBe(200);
    await waitFor(async () => (await recordOf(held.id)).state === 'approved', {
      ...SETTLE,
      describe: 'the approved push waits for the Mac',
    });
    expect(r.w.upstreamTip(APPROVAL, 'neap')).toBe('');
    await r.startRelay();
    await waitFor(async () => (await recordOf(held.id)).state === 'pushed', {
      ...SETTLE,
      describe: 'the approved push is sent when the Mac returns',
    });
    expect(r.w.upstreamTip(APPROVAL, 'neap')).toBe(held.sha ?? 'none');
    expect(r.sentPushes()).toHaveLength(before + 1);
  });

  it('keeps an approved push the Mac could not judge, and sends it once it can', async () => {
    const body = r.w.leadBundle(APPROVAL, 'spring');
    const held = (await (await push(APPROVAL, 'spring', body, true)).json()) as PushRecord;
    expect(held.state).toBe('awaiting-approval');
    const config = readFileSync(r.configPath, 'utf8');
    writeFileSync(r.configPath, '{"projects": ');
    const res = await r.w.overTcp(
      `/workspaces/${r.w.board}/tasks/${taskId}/review-items/${held.reviewItemId}/answer`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...person.headers },
        body: JSON.stringify({ text: 'Push', answeredWith: 'o-push', author: person.user }),
      },
    );
    expect(res.status, await res.clone().text()).toBe(200);
    await waitFor(async () => (await recordOf(held.id)).message?.includes('tried again'), {
      ...SETTLE,
      describe: 'the approved push waits to be tried again',
    });
    expect(r.w.upstreamTip(APPROVAL, 'spring')).toBe('');
    writeFileSync(r.configPath, config);
    await waitFor(async () => (await recordOf(held.id)).state === 'pushed', {
      ...SETTLE,
      describe: 'the approved push is sent once the config reads',
    });
    expect(r.w.upstreamTip(APPROVAL, 'spring')).toBe(held.sha ?? 'none');
  });
});
