/**
 * What a board server asks the git relay on the Mac to do, and what the
 * relay answers. Both ends read these shapes with the parsers here:
 * `proxy-link.ts` on the server, `git-relay/` on the Mac.
 *
 * The relay treats a job as hostile input, because the project machine is
 * the less trusted end: every name is checked against the same rules the
 * push route uses, and nothing in a job is a path or an option. A job never
 * says what the rules are. The relay reads those from its own config and
 * sends them back with its verdict, so the server can file the approval.
 */
import { type WorkflowApprovers, isBranchName, isRepoName } from './policy.ts';

export interface PullRequestText {
  title: string;
  body: string;
}

export interface PushJob {
  id: string;
  kind: 'push';
  repo: string;
  branch: string;
  /** Set once a person approved the push: the one commit they approved. */
  approvedSha?: string;
  /** Open a pull request for the branch once it is there. */
  pr?: PullRequestText;
}

export interface FetchJob {
  id: string;
  kind: 'fetch';
  repo: string;
  /** Absent: the default branch. */
  branch?: string;
  /** Commits the lead already has. */
  have: string[];
}

export type ProxyJob = PushJob | FetchJob;

export interface Refusal {
  ok: false;
  status: number;
  error: string;
  message: string;
}

/** Refusals that say the Mac could not look, not that the push is wrong. */
const PASSING = new Set([
  'proxy-busy',
  'relay-failed',
  'relay-config',
  'no-bundle',
  'no-credential',
  'scratch',
  'upstream-unreadable',
]);

/** Whether the same push may go through later, unchanged. */
export const isPassing = (r: Refusal): boolean => PASSING.has(r.error);

export interface PushVerdict {
  ok: true;
  sha: string;
  tip: string | null;
  subjects: string[];
  upToDate: boolean;
  github: string[];
  pushed?: true;
  /** A person must approve before anything is sent; nothing was. */
  needsApproval: boolean;
  workflowApprovers: WorkflowApprovers;
  prUrl?: string;
  /** The branch is on GitHub and the pull request is not open. */
  prError?: string;
}

export interface FetchUpToDate {
  ok: true;
  upToDate: true;
  sha: string;
  branch: string;
}

export const JOB_ID = /^[a-f0-9]{24}(?:-approved)?$/;
export const SHA = /^[0-9a-f]{40}$/;
export const MAX_HAVE = 50;
export const MAX_PR_TITLE = 256;
/** GitHub's own limit on a pull request body. */
export const MAX_PR_BODY = 65_536;
/**
 * The most a fetched bundle may weigh: the relay uploads it through the
 * tunnel, and Cloudflare refuses a request body over 100 MB.
 */
export const MAX_FETCH_BYTES = 95 * 1024 * 1024;
/** The most the JSON line ahead of a bundle may weigh: the text, escaped. */
export const MAX_PR_LINE_BYTES = 512 * 1024;
/** The header the fetch's bundle travels with, on both legs. */
export const FETCH_SHA_HEADER = 'x-cw-sha';
export const FETCH_BRANCH_HEADER = 'x-cw-branch';

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/** Control characters a title or body never needs: tab and newline pass in a body. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the class is the point
const UNSAFE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/;

/** A pull request's title and body, or the sentence refusing them. */
export function parsePullRequestText(raw: unknown): PullRequestText | string {
  if (!isObject(raw)) return 'the pull request must be { title, body }';
  const { title, body } = raw;
  if (typeof title !== 'string' || title.trim() === '') return 'the pull request needs a title';
  if (title.length > MAX_PR_TITLE || /[\r\n]/.test(title))
    return `the title must be one line of at most ${MAX_PR_TITLE} characters`;
  if (typeof body !== 'string') return 'the pull request needs a body (it may be empty)';
  if (body.length > MAX_PR_BODY) return `the body is over ${MAX_PR_BODY} characters`;
  if (UNSAFE.test(title) || UNSAFE.test(body))
    return 'the pull request text carries a control or bidi-override character';
  return { title, body };
}

/** A job off the wire, rebuilt field by field, or null. */
export function parseJob(raw: unknown): ProxyJob | null {
  if (!isObject(raw) || typeof raw.id !== 'string' || !JOB_ID.test(raw.id)) return null;
  if (typeof raw.repo !== 'string' || !isRepoName(raw.repo)) return null;
  const { id, repo, branch } = raw;
  if (raw.kind === 'push') {
    if (typeof branch !== 'string' || !isBranchName(branch)) return null;
    const { approvedSha } = raw;
    if (approvedSha !== undefined && !(typeof approvedSha === 'string' && SHA.test(approvedSha)))
      return null;
    const pr = raw.pr === undefined ? undefined : parsePullRequestText(raw.pr);
    if (typeof pr === 'string') return null;
    return {
      id,
      kind: 'push',
      repo,
      branch,
      ...(approvedSha ? { approvedSha } : {}),
      ...(pr ? { pr } : {}),
    };
  }
  if (raw.kind !== 'fetch') return null;
  if (branch !== undefined && !(typeof branch === 'string' && isBranchName(branch))) return null;
  const { have } = raw;
  if (!Array.isArray(have) || have.length > MAX_HAVE) return null;
  if (!have.every((h): h is string => typeof h === 'string' && SHA.test(h))) return null;
  return { id, kind: 'fetch', repo, have, ...(branch ? { branch } : {}) };
}

const text = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');
const texts = (v: unknown) =>
  Array.isArray(v) ? v.slice(0, 10).map((s) => text(s, 300)) : ([] as string[]);

function parseRefusal(raw: Record<string, unknown>): Refusal {
  const status = Number(raw.status);
  return {
    ok: false,
    status: Number.isInteger(status) && status >= 400 && status <= 599 ? status : 502,
    error: text(raw.error, 64) || 'proxy-refused',
    message: text(raw.message, 600),
  };
}

/** The relay's answer to a push, or null for a body that is not one. */
export function parsePushAnswer(raw: unknown): PushVerdict | Refusal | null {
  if (!isObject(raw)) return null;
  if (raw.ok === false) return parseRefusal(raw);
  if (raw.ok !== true || typeof raw.sha !== 'string' || !SHA.test(raw.sha)) return null;
  const prUrl = text(raw.prUrl, 300);
  const prError = text(raw.prError, 600);
  return {
    ok: true,
    sha: raw.sha,
    tip: typeof raw.tip === 'string' && SHA.test(raw.tip) ? raw.tip : null,
    subjects: texts(raw.subjects),
    upToDate: raw.upToDate === true,
    github: texts(raw.github),
    ...(raw.pushed === true ? { pushed: true as const } : {}),
    needsApproval: raw.needsApproval === true,
    workflowApprovers: raw.workflowApprovers === 'editors' ? 'editors' : 'owner',
    ...(prUrl ? { prUrl } : {}),
    ...(prError ? { prError } : {}),
  };
}

/** The relay's answer to a fetch that sent no bundle, or null. */
export function parseFetchAnswer(raw: unknown): FetchUpToDate | Refusal | null {
  if (!isObject(raw)) return null;
  if (raw.ok === false) return parseRefusal(raw);
  const { sha, branch } = raw;
  if (raw.ok !== true || raw.upToDate !== true) return null;
  if (typeof sha !== 'string' || !SHA.test(sha)) return null;
  if (typeof branch !== 'string' || !isBranchName(branch)) return null;
  return { ok: true, upToDate: true, sha, branch };
}
