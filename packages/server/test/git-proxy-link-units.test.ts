/**
 * The server's half of the git relay, module by module: the link's queue
 * (`git-push/proxy-link.ts`), the wire shapes both ends read
 * (`proxy-jobs.ts`), and the pieces the pusher is built from
 * (`body-file.ts`, `records.ts`, `approval-item.ts`, `approval-check.ts`).
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { approvalRefusal } from '../src/git-push/approval-check.ts';
import { PUSH_APPROVE, approvalItem } from '../src/git-push/approval-item.ts';
import { type Bytes, saveBody, takeFirstLine } from '../src/git-push/body-file.ts';
import { GIT_PUSH_POLICY_FILE, isProxyKey, proxyKeyHash } from '../src/git-push/policy.ts';
import {
  type FetchJob,
  MAX_PR_BODY,
  type PushJob,
  parseFetchAnswer,
  parseJob,
  parsePullRequestText,
  parsePushAnswer,
} from '../src/git-push/proxy-jobs.ts';
import { MAX_JOBS_PER_BOARD, ProxyGone, ProxyLink } from '../src/git-push/proxy-link.ts';
import { type PushRecord, PushRecords } from '../src/git-push/records.ts';
import { handleGitProxyLinkRoute, isProxyPoll } from '../src/routes/git-proxy-link.ts';

const BOARD = 'w-riverbend';
const id = (n: number) => n.toString(16).padStart(24, '0');
const SHA = 'a'.repeat(40);
const fetchJob = (n: number): FetchJob => ({
  id: id(n),
  kind: 'fetch',
  repo: 'Harborlight/notes',
  have: [],
});
const UP_TO_DATE = { ok: true, upToDate: true, sha: SHA, branch: 'main' } as const;

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'git-proxy-link-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('ProxyLink', () => {
  const never = new AbortController().signal;
  const none = new Set<string>();
  const link = (over = {}) =>
    new ProxyLink({ holdMs: 60_000, goneMs: 60_000, jobMs: 60_000, ...over });

  it('refuses at once when no relay has polled', async () => {
    const l = link();
    expect(l.online(BOARD)).toBe(false);
    await expect(l.request(BOARD, fetchJob(1))).rejects.toBeInstanceOf(ProxyGone);
    l.stop();
  });

  it('answers a waiting poll with a job, and the asker with its answer', async () => {
    const l = link();
    const poll = l.next(BOARD, none, never);
    const asked = l.request(BOARD, fetchJob(1));
    expect(await poll).toEqual(fetchJob(1));
    expect(l.settle(BOARD, id(1), UP_TO_DATE)).toBe(true);
    expect(await asked).toEqual(UP_TO_DATE);
    // Answered once; a second answer reaches nobody.
    expect(l.settle(BOARD, id(1), UP_TO_DATE)).toBe(false);
    l.stop();
  });

  it('offers a handed-over job again only when the next poll does not name it', async () => {
    const l = link();
    const first = l.next(BOARD, none, never);
    const a = l.request(BOARD, fetchJob(1));
    await first;
    const b = l.request(BOARD, fetchJob(2));
    expect((await l.next(BOARD, new Set([id(1)]), never))?.id).toBe(id(2));
    expect((await l.next(BOARD, new Set([id(2)]), never))?.id).toBe(id(1));
    l.stop();
    await expect(a).rejects.toBeInstanceOf(ProxyGone);
    await expect(b).rejects.toBeInstanceOf(ProxyGone);
  });

  it('fails every job when the polls stop, and says the relay came back once', async () => {
    const l = link({ goneMs: 1 });
    const back: string[] = [];
    l.onConnect((b) => back.push(b));
    const poll = l.next(BOARD, none, never);
    const asked = l.request(BOARD, fetchJob(1));
    await poll;
    await expect(asked).rejects.toBeInstanceOf(ProxyGone);
    expect(l.online(BOARD)).toBe(false);
    const again = l.next(BOARD, none, never);
    expect(back).toEqual([BOARD, BOARD]);
    l.stop();
    expect(await again).toBeNull();
  });

  it('fails a job past its time while the relay is still there', async () => {
    const l = link({ jobMs: 1 });
    const poll = l.next(BOARD, none, never);
    const asked = l.request(BOARD, fetchJob(1));
    await poll;
    await expect(asked).rejects.toBeInstanceOf(ProxyGone);
    expect(l.online(BOARD)).toBe(true);
    l.stop();
  });

  it('a second poll, or the caller hanging up, ends the first empty', async () => {
    const l = link();
    const first = l.next(BOARD, none, never);
    const caller = new AbortController();
    const second = l.next(BOARD, none, caller.signal);
    expect(await first).toBeNull();
    caller.abort();
    expect(await second).toBeNull();
    l.stop();
  });

  it('caps a board’s own jobs, and still takes what a person approved', async () => {
    const l = link();
    const poll = l.next(BOARD, none, never);
    const asked = Array.from({ length: MAX_JOBS_PER_BOARD }, (_, i) =>
      l.request(BOARD, fetchJob(i)).catch((e: unknown) => e),
    );
    expect(await l.request(BOARD, fetchJob(99))).toMatchObject({ ok: false, status: 429 });
    const approved: PushJob = {
      id: `${id(50)}-approved`,
      kind: 'push',
      repo: 'Harborlight/notes',
      branch: 'tide',
      approvedSha: SHA,
    };
    const held = l.request(BOARD, approved, '/a/bundle').catch((e: unknown) => e);
    expect(l.bundleOf(BOARD, approved.id)).toBe('/a/bundle');
    expect(l.bundleOf('w-saltmarsh', approved.id)).toBeNull();
    l.stop();
    await poll;
    for (const r of await Promise.all([...asked, held])) expect(r).toBeInstanceOf(ProxyGone);
  });
});

describe('the wire shapes', () => {
  const push = { id: id(1), kind: 'push', repo: 'Harborlight/notes', branch: 'tide' };

  it('reads a job, dropping what it does not know', () => {
    expect(parseJob({ ...push, approval: false, path: '/etc' })).toEqual(push as PushJob);
    expect(parseJob({ ...fetchJob(1), have: [SHA] })).toEqual({ ...fetchJob(1), have: [SHA] });
  });

  it.each([
    ['an id that climbs', { ...push, id: '../../x' }],
    ['a repo that is an option', { ...push, repo: '--upload-pack=x/y' }],
    ['a branch that climbs', { ...push, branch: '../main' }],
    ['no branch on a push', { ...push, branch: undefined }],
    ['a short approved sha', { ...push, approvedSha: 'abc' }],
    ['an empty title', { ...push, pr: { title: ' ', body: '' } }],
    ['a have that is an option', { ...fetchJob(1), have: ['--all'] }],
    ['another kind', { ...push, kind: 'delete' }],
    ['not an object', [push]],
  ])('refuses a job with %s', (_why, raw) => {
    expect(parseJob(raw)).toBeNull();
  });

  it('refuses pull request text a page should not show', () => {
    expect(parsePullRequestText({ title: 'One', body: 'a\n\tb' })).toEqual({
      title: 'One',
      body: 'a\n\tb',
    });
    expect(parsePullRequestText({ title: 'One\nTwo', body: '' })).toContain('one line');
    expect(parsePullRequestText({ title: 'One', body: 'x\u202ey' })).toContain('bidi');
    expect(parsePullRequestText({ title: 'One', body: 'x'.repeat(MAX_PR_BODY + 1) })).toContain(
      'over',
    );
  });

  it('reads an answer, and treats a missing approver rule as the owner’s', () => {
    expect(parsePushAnswer({ ok: true, sha: SHA, needsApproval: true })).toMatchObject({
      needsApproval: true,
      workflowApprovers: 'owner',
      upToDate: false,
    });
    expect(parsePushAnswer({ ok: true, sha: 'HEAD' })).toBeNull();
    expect(parsePushAnswer({ ok: false, status: 200, error: 'x' })).toMatchObject({ status: 502 });
    expect(parseFetchAnswer(UP_TO_DATE)).toEqual(UP_TO_DATE);
    expect(parseFetchAnswer({ ...UP_TO_DATE, upToDate: false })).toBeNull();
  });
});

describe('body-file', () => {
  const chunks = (...parts: string[]): Bytes =>
    new ReadableStream<Uint8Array<ArrayBuffer>>({
      start: (c) => {
        for (const p of parts) c.enqueue(new Uint8Array(Buffer.from(p)));
        c.close();
      },
    });

  it('splits the first line from the bytes after it, across chunks', async () => {
    const path = join(tmp(), 'rest');
    const split = await takeFirstLine(chunks('{"ti', 'tle"}\nPA', 'CK\n'), 100);
    expect(split?.line).toBe('{"title"}');
    expect(await saveBody(split?.rest ?? null, path, 100)).toBe(5);
    expect(readFileSync(path, 'utf8')).toBe('PACK\n');
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it('gives up on a line or a body over its limit', async () => {
    expect(await takeFirstLine(chunks('abcdef', 'g\n'), 5)).toBeNull();
    expect(await takeFirstLine(chunks('no newline'), 100)).toBeNull();
    expect(await saveBody(chunks('abc', 'def'), join(tmp(), 'big'), 5)).toBe('too-large');
  });
});

const record = (over: Partial<PushRecord> = {}): PushRecord => ({
  id: id(7),
  boardId: BOARD,
  repo: 'Harborlight/notes',
  branch: 'tide',
  state: 'approved',
  requestedBy: 'Riverbend Lead',
  at: 1,
  updatedAt: 1,
  ...over,
});

describe('PushRecords', () => {
  it('keeps a waiting push across a restart, and drops its bundle and text when over', () => {
    const root = join(tmp(), 'git-push');
    const before = new PushRecords(root);
    before.put(record({ pr: { title: 'Tide', body: 'Two pages' } }));
    writeFileSync(before.bundlePath(id(7)), 'PACK');
    const after = new PushRecords(root);
    const kept = after.get(id(7));
    expect(kept).toMatchObject({ state: 'approved', pr: { title: 'Tide' } });
    expect(readFileSync(after.bundlePath(id(7)), 'utf8')).toBe('PACK');
    if (kept) after.finish({ ...kept, state: 'pushed' });
    expect(() => statSync(after.bundlePath(id(7)))).toThrow();
    expect(new PushRecords(root).get(id(7))?.pr).toBeUndefined();
  });
});

describe('the approval item and its check', () => {
  const judged = { sha: SHA, tip: null, subjects: [], github: [] };

  it('fences the pull request’s text so it cannot end the fence', () => {
    const body = 'before\n````\n**after**';
    const item = approvalItem(record({ pr: { title: 'Tide', body } }), judged, false);
    expect(item.detail).toContain(`\`\`\`\`\`text\nTide\n\n${body}\n\`\`\`\`\``);
  });

  it('reads the Mac’s rule for who approves a workflow change', () => {
    const check = (over: Partial<PushRecord>, access: 'owner' | 'edit' | 'comment') =>
      approvalRefusal(
        {
          dataDir: tmp(),
          taskStore: { requireOwnerFor: () => [] },
          personAccessOn: () => access,
        },
        record({ viaProxy: true, github: ['.github/workflows/a.yml'], ...over }),
        { answeredWith: PUSH_APPROVE, answeredBy: { id: 'person-alice' } },
      );
    expect(check({}, 'edit')).toContain("only the board's owner");
    expect(check({ workflowApprovers: 'editors' }, 'edit')).toBeNull();
    expect(check({}, 'owner')).toBeNull();
    expect(check({ github: [] }, 'edit')).toBeNull();
    expect(check({ github: [] }, 'comment')).toContain('cannot approve');
  });
});

describe('the relay key', () => {
  const KEY = 'riverbend-fixture-relay-key';
  const keySha256 = new Bun.CryptoHasher('sha256').update(KEY).digest('hex');
  const dirWith = (policy: unknown) => {
    const dir = tmp();
    writeFileSync(join(dir, GIT_PUSH_POLICY_FILE), JSON.stringify(policy));
    return dir;
  };

  it('is this board’s only, and nothing when the file does not parse', () => {
    const dir = dirWith({ boards: { [BOARD]: { proxy: { keySha256 }, repos: [] } } });
    expect(isProxyKey(dir, BOARD, KEY)).toBe(true);
    expect(isProxyKey(dir, BOARD, `${KEY}x`)).toBe(false);
    expect(isProxyKey(dir, 'w-saltmarsh', KEY)).toBe(false);
    expect(proxyKeyHash(dirWith({ boards: { [BOARD]: { repos: [] } } }), BOARD)).toBeNull();
    expect(
      proxyKeyHash(dirWith({ boards: { [BOARD]: { proxy: { keySha256 }, repos: 'all' } } }), BOARD),
    ).toBeNull();
    expect(proxyKeyHash(tmp(), BOARD)).toBeNull();
  });

  it('is the whole proof through a tunnel with no Access in front', async () => {
    const dataDir = dirWith({ boards: { [BOARD]: { proxy: { keySha256 }, repos: [] } } });
    const j = (status: number, body: unknown) => Response.json(body, { status });
    const ask = async (accessInFront: boolean, key: string) => {
      const res = await handleGitProxyLinkRoute(
        {
          dataDir,
          proxy: new ProxyLink(),
          boardExists: () => true,
          caller: {
            verifier: null,
            clientId: undefined,
            peerAddress: () => '127.0.0.1',
            accessInFront: () => accessInFront,
            externalAccessOpen: () => true,
            j,
          },
          j,
        },
        new Request(`http://board/workspaces/${BOARD}/git-proxy/jobs/${id(1)}/bundle`, {
          headers: { 'cf-ray': '8a1b2c3d4e5f-SJC', authorization: `Bearer ${key}` },
        }),
        {
          pattern: '/workspaces/:ws/git-proxy/jobs/:id/bundle',
          params: { ws: BOARD, id: id(1) },
        },
      );
      return res?.status;
    };
    expect(await ask(false, KEY)).toBe(404);
    expect(await ask(false, 'another-fixture-relay-key')).toBe(401);
    expect(await ask(true, KEY)).toBe(403);
  });

  it('leaves only the held poll out of the slow-request log', () => {
    expect(isProxyPoll(`/workspaces/${BOARD}/git-proxy/next`)).toBe(true);
    expect(isProxyPoll(`/workspaces/${BOARD}/git-proxy/jobs/${id(1)}/bundle`)).toBe(false);
  });
});
