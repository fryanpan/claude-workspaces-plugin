/**
 * One job from a project server, done on this Mac.
 *
 * Everything in a job is the project machine's word, so the rules come from
 * here: the repo must be on the project's own list (`config.ts`, read again
 * for each job), the judging is the board server's (`git-push/run.ts`), and
 * a push that a person must approve is judged, reported and not sent. The
 * server files that approval and asks again with `approvedSha`; the bundle
 * is judged afresh and sent only at that commit.
 *
 * git runs in bare repositories under `<state>/<project>/`, so two projects
 * share no objects. It reaches GitHub only through the GitHub proxy on
 * loopback, with the project's token: the proxy holds the login, and refuses
 * a repo off the list, the default branch, a delete and a force-push on its
 * own account.
 */
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { type GitRunner, ScratchRepo, type Upstream, realGit, redact } from '../git-push/git.ts';
import type { RepoRule } from '../git-push/policy.ts';
import {
  type FetchJob,
  type FetchUpToDate,
  MAX_FETCH_BYTES,
  type PushJob,
  type PushVerdict,
  type Refusal,
} from '../git-push/proxy-jobs.ts';
import { runPush } from '../git-push/run.ts';
import { PushLedger } from './ledger.ts';
import { type ApiFetch, findPullRequest, openPullRequest } from './pull-request.ts';

export interface JobDeps {
  /** `<state>/<project>`: this project's repositories, bundles and ledger. */
  dir: string;
  /** The project's repo rules, read now; null when the config does not parse. */
  rules: () => RepoRule[] | null;
  /** The project's token for the GitHub proxy, read now. */
  token: () => string | null;
  /** The GitHub proxy's git half, `http://127.0.0.1:<port>`. */
  proxyUrl: string;
  /** GitHub's API through the proxy's gh half. */
  api: ApiFetch;
  runGit?: GitRunner;
}

export interface FetchedFile {
  ok: true;
  upToDate: false;
  path: string;
  sha: string;
  branch: string;
}

const refused = (status: number, error: string, message: string): Refusal => ({
  ok: false,
  status,
  error,
  message,
});

export class JobRunner {
  private readonly ledger: PushLedger;
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly runGit: GitRunner;

  constructor(private readonly d: JobDeps) {
    // A relay stopped mid-job leaves its bundle, work repo and the file git
    // reads the proxy token from. Nothing reads them again.
    for (const sub of ['bundles', 'work', 'auth'])
      rmSync(join(d.dir, sub), { recursive: true, force: true });
    for (const sub of ['bundles', 'mirrors', 'work'])
      mkdirSync(join(d.dir, sub), { recursive: true, mode: 0o700 });
    this.ledger = new PushLedger(d.dir);
    this.runGit = d.runGit ?? realGit;
  }

  /** Where a job's bundle goes, in either direction. */
  bundlePath(id: string): string {
    return join(this.d.dir, 'bundles', `${id}.bundle`);
  }

  /** `download` writes the lead's bundle to the path it is given, or says why not. */
  async push(
    job: PushJob,
    download: (path: string) => Promise<Refusal | null>,
  ): Promise<PushVerdict | Refusal> {
    const rule = this.ruleFor(job.repo);
    if ('ok' in rule) return rule;
    // The id alone is the project machine's word; with the rest, a repeated
    // job finds its answer and a reused id does not find another's.
    const key = [job.id, job.repo.toLowerCase(), job.branch, job.approvedSha ?? ''].join(' ');
    const done = this.ledger.get(key);
    if (done) return done;
    const bundle = this.bundlePath(job.id);
    try {
      const failed = await download(bundle);
      if (failed) return failed;
      return await this.locked(rule.repo, () => this.judge(job, rule, bundle, key));
    } finally {
      rmSync(bundle, { force: true });
    }
  }

  private async judge(
    job: PushJob,
    rule: RepoRule,
    bundle: string,
    key: string,
  ): Promise<PushVerdict | Refusal> {
    const approved = job.approvedSha !== undefined;
    const r = await runPush(
      {
        root: this.d.dir,
        credential: async () => {
          const token = this.d.token();
          return token ? { kind: 'token', token } : null;
        },
        remoteUrlFor: (repo) => this.urlOf(repo),
        runGit: this.runGit,
      },
      {
        id: job.id,
        repo: rule.repo,
        branch: job.branch,
        bundle,
        holdGithub: !approved,
        ...(job.approvedSha ? { expectSha: job.approvedSha } : {}),
      },
      approved || !rule.approval,
    );
    if (!r.ok) return { ...r, message: this.local(r.message) };
    const verdict: PushVerdict = {
      ...r,
      needsApproval: false,
      workflowApprovers: rule.workflowApprovers,
    };
    if (!r.pushed && !r.upToDate) return { ...verdict, needsApproval: true };
    if (job.pr) {
      try {
        const token = this.d.token();
        if (!token) throw new Error('the relay holds no proxy token for this project');
        const at = { repo: rule.repo, branch: job.branch, token };
        if (rule.approval && !approved) {
          // Up to date already, so only the pull request is left to ask about.
          const open = await findPullRequest(this.d.api, at);
          if (!open) return { ...verdict, needsApproval: true };
          verdict.prUrl = open;
        } else verdict.prUrl = await openPullRequest(this.d.api, at, job.pr);
      } catch (err) {
        verdict.prError = this.local(err instanceof Error ? err.message : String(err)).slice(
          0,
          500,
        );
      }
    }
    if (r.pushed) this.ledger.put(key, verdict);
    return verdict;
  }

  /** The caller removes the file once it has sent it. */
  async fetch(job: FetchJob): Promise<FetchedFile | FetchUpToDate | Refusal> {
    const rule = this.ruleFor(job.repo);
    if ('ok' in rule) return rule;
    const r = await this.locked(rule.repo, () => this.fetchIn(job, rule.repo));
    return r.ok ? r : { ...r, message: this.local(r.message) };
  }

  private async fetchIn(
    job: FetchJob,
    repo: string,
  ): Promise<FetchedFile | FetchUpToDate | Refusal> {
    const token = this.d.token();
    if (!token) return refused(503, 'no-credential', 'the relay holds no proxy token');
    const up: Upstream = { url: this.urlOf(repo), auth: { kind: 'token', token } };
    const auth = join(this.d.dir, 'auth');
    const mirror = new ScratchRepo(
      join(this.d.dir, 'mirrors', `${repo.replace('/', '__')}.git`),
      this.runGit,
      auth,
    );
    const workDir = join(this.d.dir, 'work', `${job.id}.git`);
    const work = new ScratchRepo(workDir, this.runGit, auth);
    try {
      if (!(await mirror.ensure()) || !(await work.ensure())) {
        return refused(500, 'scratch', 'could not prepare a repository');
      }
      work.borrowObjectsFrom(mirror);
      const state = await mirror.upstreamState(up, job.branch);
      if ('error' in state) {
        const why = redact(state.error, token);
        return refused(502, 'upstream-unreadable', `could not read ${repo}: ${why}`);
      }
      const branch = job.branch ?? state.defaultBranch;
      const { tip } = state;
      if (!tip) return refused(404, 'no-such-branch', `${repo} has no branch ${branch}`);
      if (job.have.includes(tip)) return { ok: true, upToDate: true, sha: tip, branch };
      const got = await mirror.fetchUpstream(up, branch);
      const sha = await mirror.revParse(`refs/up/${branch}`);
      if (got.code !== 0 || !sha) {
        const why = redact(got.stderr.trim().slice(-300), token);
        return refused(502, 'upstream-unreadable', `could not fetch ${repo}: ${why}`);
      }
      // A commit the lead made is not here, and says nothing about what it lacks.
      const known: string[] = [];
      for (const h of job.have) if (await work.revParse(h)) known.push(h);
      for (const h of known)
        if (await work.isAncestor(sha, h)) return { ok: true, upToDate: true, sha, branch };
      const path = this.bundlePath(job.id);
      if (!(await work.createBundle(path, branch, sha, known))) {
        return refused(500, 'bundle-failed', `could not bundle ${branch}`);
      }
      if (Bun.file(path).size > MAX_FETCH_BYTES) {
        rmSync(path, { force: true });
        return refused(
          413,
          'fetch-too-large',
          `${branch} is over ${MAX_FETCH_BYTES / 1024 / 1024} MiB as a bundle; name commits you have with have=`,
        );
      }
      return { ok: true, upToDate: false, path, sha, branch };
    } finally {
      // Transient by construction, so a hard delete.
      rmSync(workDir, { recursive: true, force: true });
    }
  }

  private urlOf(repo: string): string {
    return `${this.d.proxyUrl}/${repo}.git`;
  }

  /** The project's rule for `repo`, or the refusal. GitHub ignores case; so does the list. */
  private ruleFor(repo: string): RepoRule | Refusal {
    const rules = this.d.rules();
    if (!rules) {
      return refused(
        503,
        'relay-config',
        "the relay's config does not parse, so it allows nothing",
      );
    }
    return (
      rules.find((r) => r.repo.toLowerCase() === repo.toLowerCase()) ??
      refused(403, 'repo-not-listed', `${repo} is not on this project's list on the Mac`)
    );
  }

  /** git names the files it failed on; this Mac's folders are not the project's to read. */
  private local(text: string): string {
    return text.split(this.d.dir).join('<relay>');
  }

  private locked<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const k = key.toLowerCase();
    const run = (this.locks.get(k) ?? Promise.resolve()).then(fn, fn);
    this.locks.set(
      k,
      run.catch(() => undefined),
    );
    return run;
  }
}
