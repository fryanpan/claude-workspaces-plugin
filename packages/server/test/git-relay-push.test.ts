/**
 * A project lead's push and fetch through the Mac, end to end
 * (`git-relay-fixture.ts`): the lead asks on its board's socket, the relay
 * takes the job over its long poll, judges it, and sends it through the real
 * GitHub proxy holding a fake login.
 *
 * Here: what goes through, every refusal, one approval covering a push and
 * its pull request, and the login appearing in no answer, log or file.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { registerOwnerIdentity, resetOwnerIdentities } from '../src/actor-identity.ts';
import type { PushRecord } from '../src/git-push/pusher.ts';
import type { Task } from '../src/tasks.ts';
import { PUSH_TEST_TIMEOUT_MS, git, pushPath } from './git-push-fixture.ts';
import {
  APPROVAL,
  LISTED,
  type RelayWorld,
  UNLISTED,
  hasLogin,
  startRelayWorld,
  withPull,
} from './git-relay-fixture.ts';
import { type SignedInPerson, signedInPerson } from './signed-in-person.ts';
import { waitFor } from './wait-for.ts';

setDefaultTimeout(PUSH_TEST_TIMEOUT_MS);

const SETTLE_MS = 20_000;
const LEAD = { id: 'agent-riverbend-lead', name: 'Riverbend Lead', kind: 'agent' };
const PULL = { title: 'Add the tide table', body: 'Two pages.\n\nCloses nothing.' };

describe('a project lead reaching GitHub through the Mac', () => {
  let r: RelayWorld;
  let person: SignedInPerson;
  let taskId: string;
  /** Every body the lead was answered with. */
  const answers: string[] = [];

  const json = (body: unknown, headers: Record<string, string> = {}) => ({
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

  async function push(
    repo: string,
    branch: string,
    opts: { body?: ArrayBuffer | Blob; task?: boolean; pull?: typeof PULL } = {},
  ): Promise<{ status: number; record: PushRecord }> {
    const bundle = opts.body ?? r.w.leadBundle(repo, branch);
    const path = pushPath(r.w.board, repo, branch, opts.task ? taskId : undefined);
    const res = await r.w.onSocket(opts.pull ? `${path}&pr=1` : path, {
      method: 'POST',
      body: opts.pull ? withPull(opts.pull, bundle as ArrayBuffer) : bundle,
    });
    const text = await res.text();
    answers.push(text);
    return { status: res.status, record: JSON.parse(text) as PushRecord };
  }
  const recordOf = async (id: string) => {
    const text = await (await r.w.onSocket(`/workspaces/${r.w.board}/git/pushes/${id}`)).text();
    answers.push(text);
    return JSON.parse(text) as PushRecord;
  };
  const itemOf = (rec: PushRecord) =>
    r.w.h.tasks.listReviewItems(taskId).find((i) => i.id === rec.reviewItemId);
  async function answer(rec: PushRecord, optionId: string, by: 'person' | 'agent' = 'person') {
    const body = { text: optionId, answeredWith: optionId };
    const res = await r.w.overTcp(
      `/workspaces/${r.w.board}/tasks/${taskId}/review-items/${rec.reviewItemId}/answer`,
      by === 'person'
        ? json({ ...body, author: person.user }, person.headers)
        : json({ ...body, author: LEAD }),
    );
    expect(res.status, await res.clone().text()).toBe(200);
  }
  const settled = (id: string) =>
    waitFor(
      async () => {
        const rec = await recordOf(id);
        return rec.state !== 'awaiting-approval' && rec.state !== 'approved' ? rec : null;
      },
      { timeout: SETTLE_MS, describe: `push ${id} is settled` },
    );
  const fetchRef = async (q: Record<string, string>) => {
    const res = await r.w.onSocket(`/workspaces/${r.w.board}/git/fetch?${new URLSearchParams(q)}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    answers.push(bytes.toString('latin1'));
    return { res, bytes };
  };

  beforeAll(async () => {
    r = await startRelayWorld();
    await r.startRelay();
    person = signedInPerson(r.w.h, r.w.dataDir, r.w.base, { name: 'Alice' });
    registerOwnerIdentity(person.user.id);
    const res = await r.w.overTcp(
      `/workspaces/${r.w.board}/tasks`,
      json({ title: 'Agent can ship the Riverbend tide table', author: LEAD }),
    );
    taskId = ((await res.json()) as { task: Task }).task.id;
  });
  afterAll(async () => {
    await r.stop();
    resetOwnerIdentities();
  });

  it('pushes a branch, then says it is up to date', async () => {
    const body = r.w.leadBundle(LISTED, 'tide-table');
    const first = await push(LISTED, 'tide-table', { body });
    expect(first.record).toMatchObject({ state: 'pushed', viaProxy: true });
    expect(first.status).toBe(200);
    expect(r.w.upstreamTip(LISTED, 'tide-table')).toBe(first.record.sha ?? 'none');
    const again = await push(LISTED, 'tide-table', { body });
    expect(again).toMatchObject({ status: 200, record: { state: 'up-to-date' } });
  });

  it('opens a pull request into the default branch once, and then names it', async () => {
    const before = r.pulls.length;
    const { record } = await push(LISTED, 'tide-pull', { pull: PULL });
    expect(record).toMatchObject({ state: 'pushed' });
    expect(r.pulls.slice(before)).toMatchObject([
      { repo: LISTED.toLowerCase(), head: 'tide-pull', base: 'main', ...PULL },
    ]);
    expect(record.prUrl).toBe(r.pulls[before]?.url);
    const more = r.w.leadBundle(LISTED, 'tide-pull', { from: 'origin/tide-pull' });
    const second = await push(LISTED, 'tide-pull', { body: more, pull: PULL });
    expect(second.record).toMatchObject({ state: 'pushed', prUrl: record.prUrl });
    expect(r.pulls).toHaveLength(before + 1);
  });

  it('keeps the push when GitHub will not open the pull request, and says why', async () => {
    r.refusePulls('Resource is archived');
    try {
      const { status, record } = await push(LISTED, 'tide-refused', { pull: PULL });
      expect(status).toBe(200);
      expect(record.state).toBe('pushed');
      expect(record.prUrl).toBeUndefined();
      expect(record.prError).toContain('Resource is archived');
    } finally {
      r.refusePulls(null);
    }
  });

  it('refuses a repo that is not on the project’s list', async () => {
    const { status, record } = await push(UNLISTED, 'sneak');
    expect(status).toBe(403);
    expect(record.error).toBe('repo-not-listed');
    expect(r.w.upstreamTip(UNLISTED, 'sneak')).toBe('');
    const got = await fetchRef({ repo: UNLISTED });
    expect(got.res.status).toBe(403);
  });

  it('refuses the default branch, a rewrite, and a bundle that deletes', async () => {
    const main = r.w.upstreamTip(LISTED, 'main');
    expect(await push(LISTED, 'main', { body: r.w.leadBundle(LISTED, 'tmp-main') })).toMatchObject({
      status: 403,
      record: { error: 'default-branch' },
    });
    expect(r.w.upstreamTip(LISTED, 'main')).toBe(main);

    await push(LISTED, 'tide-rewrite');
    const tip = r.w.upstreamTip(LISTED, 'tide-rewrite');
    const rewrite = r.w.leadBundle(LISTED, 'tide-rewrite', { rewrite: true });
    expect(await push(LISTED, 'tide-rewrite', { body: rewrite })).toMatchObject({
      status: 403,
      record: { error: 'not-fast-forward' },
    });
    expect(r.w.upstreamTip(LISTED, 'tide-rewrite')).toBe(tip);

    // A bundle cannot say "delete": one naming another ref is refused whole.
    const other = r.w.leadBundle(LISTED, 'tide-other');
    expect(await push(LISTED, 'tide-rewrite', { body: other })).toMatchObject({
      status: 400,
      record: { error: 'bundle-heads' },
    });
    expect(r.w.upstreamTip(LISTED, 'tide-rewrite')).toBe(tip);
  });

  it('holds a change under .github/ on a repo that needs no approval', async () => {
    const body = r.w.leadBundle(LISTED, 'tide-ci', {
      commits: [{ '.github/workflows/tide.yml': 'on: push\n' }],
    });
    expect(await push(LISTED, 'tide-ci', { body })).toMatchObject({
      status: 400,
      record: { error: 'task-required' },
    });
    const { status, record } = await push(LISTED, 'tide-ci', { body, task: true });
    expect(status).toBe(202);
    expect(record.github).toEqual(['.github/workflows/tide.yml']);
    expect(itemOf(record)?.review.ownerOnly).toBe(true);
    expect(r.w.upstreamTip(LISTED, 'tide-ci')).toBe('');
    await answer(record, 'o-push');
    expect(await settled(record.id)).toMatchObject({ state: 'pushed' });
    expect(r.w.upstreamTip(LISTED, 'tide-ci')).toBe(record.sha ?? 'none');
  });

  it('asks once for a push and its pull request, and sends both on a person’s Push', async () => {
    const before = r.pulls.length;
    const { status, record } = await push(APPROVAL, 'tide-approved', { task: true, pull: PULL });
    expect(status).toBe(202);
    expect(record.state).toBe('awaiting-approval');
    const item = itemOf(record);
    expect(item?.review.detail).toContain(PULL.title);
    expect(item?.review.detail).toContain('Two pages.');

    await answer(record, 'o-push', 'agent');
    expect((await recordOf(record.id)).state).toBe('awaiting-approval');
    expect(r.w.upstreamTip(APPROVAL, 'tide-approved')).toBe('');
    expect(r.pulls).toHaveLength(before);

    await answer(record, 'o-push');
    const done = await settled(record.id);
    expect(done).toMatchObject({ state: 'pushed', prUrl: r.pulls[before]?.url ?? 'none' });
    expect(r.w.upstreamTip(APPROVAL, 'tide-approved')).toBe(record.sha ?? 'none');
    expect(r.pulls.slice(before)).toMatchObject([{ head: 'tide-approved', ...PULL }]);
  });

  it('sends neither when a person says no', async () => {
    const before = r.pulls.length;
    const { record } = await push(APPROVAL, 'tide-rejected', { task: true, pull: PULL });
    await answer(record, 'o-no-push');
    expect(await settled(record.id)).toMatchObject({ state: 'rejected' });
    expect(r.w.upstreamTip(APPROVAL, 'tide-rejected')).toBe('');
    expect(r.pulls).toHaveLength(before);
  });

  it('asks before opening a pull request for a branch that is already there', async () => {
    const body = r.w.leadBundle(APPROVAL, 'tide-late');
    const { record } = await push(APPROVAL, 'tide-late', { body, task: true });
    await answer(record, 'o-push');
    await settled(record.id);
    const before = { pulls: r.pulls.length, sent: r.sentPushes().length };
    const held = await push(APPROVAL, 'tide-late', { body, task: true, pull: PULL });
    expect(held).toMatchObject({ status: 202, record: { state: 'awaiting-approval' } });
    expect(r.pulls).toHaveLength(before.pulls);
    await answer(held.record, 'o-push');
    expect(await settled(held.record.id)).toMatchObject({
      state: 'up-to-date',
      prUrl: r.pulls[before.pulls]?.url ?? 'none',
    });
    expect(r.pulls[before.pulls]).toMatchObject({ head: 'tide-late', ...PULL });
    expect(r.sentPushes()).toHaveLength(before.sent);
  });

  it('reads the Mac’s list for each job, so a repo taken off it is refused', async () => {
    r.setRepos([{ repo: APPROVAL, approval: true }]);
    try {
      expect((await push(LISTED, 'tide-gone')).record.error).toBe('repo-not-listed');
      writeFileSync(r.configPath, '{"projects": ');
      expect((await push(LISTED, 'tide-gone')).record.error).toBe('relay-config');
    } finally {
      r.setRepos([{ repo: LISTED }, { repo: APPROVAL, approval: true }]);
    }
    expect(r.w.upstreamTip(LISTED, 'tide-gone')).toBe('');
  });

  it('fetches a private repo: whole, then only what is new, then nothing', async () => {
    const whole = await fetchRef({ repo: LISTED });
    expect(whole.res.status).toBe(200);
    expect(whole.res.headers.get('x-cw-branch')).toBe('main');
    const sha = whole.res.headers.get('x-cw-sha') ?? '';
    const file = join(r.w.work, 'fetched.bundle');
    writeFileSync(file, whole.bytes);
    const clone = join(r.w.work, 'fetched');
    git(r.w.work, 'clone', '--quiet', '--branch', 'main', file, clone);
    expect(git(clone, 'rev-parse', 'HEAD')).toBe(sha);
    expect(sha).toBe(r.w.upstreamTip(LISTED, 'main'));

    const { record } = await push(LISTED, 'tide-fetch');
    const part = await fetchRef({ repo: LISTED, branch: 'tide-fetch', have: sha });
    expect(part.res.status).toBe(200);
    writeFileSync(file, part.bytes);
    git(clone, 'fetch', '--quiet', file, 'refs/heads/tide-fetch:refs/remotes/origin/tide-fetch');
    expect(git(clone, 'rev-parse', 'origin/tide-fetch')).toBe(record.sha ?? 'none');
    expect(git(clone, 'bundle', 'verify', file)).toContain('requires');

    const none = await fetchRef({ repo: LISTED, branch: 'tide-fetch', have: record.sha ?? '' });
    expect(none.res.status).toBe(204);
    expect(none.res.headers.get('x-cw-sha')).toBe(record.sha ?? 'none');
  });

  it('answers a fetch that names a commit it has never seen, or no such branch', async () => {
    const got = await fetchRef({ repo: LISTED, have: 'a'.repeat(40) });
    expect(got.res.status).toBe(200);
    const missing = await fetchRef({ repo: LISTED, branch: 'no-such-tide' });
    expect(missing.res.status).toBe(404);
    expect(missing.bytes.toString()).toContain('no-such-branch');
  });

  it('let the login into no answer, log or file, though GitHub saw it', () => {
    expect(r.github.seen.some((s) => hasLogin(String(s.headers.authorization)))).toBe(true);
    expect(answers.length).toBeGreaterThan(20);
    expect(answers.filter(hasLogin)).toEqual([]);
    expect(r.logs.length).toBeGreaterThan(20);
    expect(r.logs.filter(hasLogin)).toEqual([]);
    expect(r.filesWithLogin()).toEqual([]);
    // Nor the relay's two secrets: the server holds one's hash, the lead neither.
    for (const which of ['token', 'board-key'] as const) {
      const value = r.secret('riverbend', which);
      expect([...answers, ...r.logs].filter((t) => t.includes(value))).toEqual([]);
    }
  });
});
