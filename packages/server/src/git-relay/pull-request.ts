/**
 * Opening a pull request through the gh proxy on this Mac
 * (`scripts/gh-proxy-server.ts`), which holds the GitHub login and checks
 * every call against the project's repo list. This process sends the
 * project's own proxy token.
 *
 * The base is always the repo's default branch and the head always a branch
 * of the same repo. A branch that already has an open pull request gets that
 * one's address and no second one, so asking twice is safe.
 */
import type { PullRequestText } from '../git-push/proxy-jobs.ts';

export type ApiFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface OpenInput {
  repo: string;
  branch: string;
  /** The project's proxy token. */
  token: string;
}

const API = 'https://api.github.com';
const TIMEOUT_MS = 30_000;
// The one mutation shape the gh proxy admits for this (`gh-proxy-policy.ts`).
const CREATE =
  'mutation PullRequestCreate($input: CreatePullRequestInput!) { createPullRequest(input: $input) { pullRequest { id url } } }';

async function call(api: ApiFetch, token: string, path: string, body?: unknown): Promise<unknown> {
  // http: the proxy speaks plain HTTP on its socket and TLS to GitHub.
  const res = await api(`${API.replace('https:', 'http:')}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      authorization: `token ${token}`,
      accept: 'application/vnd.github+json',
      'user-agent': 'claude-workspaces-git-relay',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const parsed = (await res.json().catch(() => null)) as { message?: unknown } | null;
  if (!res.ok) throw new Error(`GitHub answered ${res.status}: ${String(parsed?.message ?? '')}`);
  return parsed;
}

const prUrlOf = (v: unknown, repo: string): string | null => {
  const m =
    typeof v === 'string' ? /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/\d+$/.exec(v) : null;
  return m?.[1]?.toLowerCase() === repo.toLowerCase() ? (v as string) : null;
};

/** The branch's open pull request, or null. */
export async function findPullRequest(api: ApiFetch, i: OpenInput): Promise<string | null> {
  const head = encodeURIComponent(`${i.repo.split('/')[0]}:${i.branch}`);
  const open = await call(api, i.token, `/repos/${i.repo}/pulls?head=${head}&state=open`);
  for (const pr of Array.isArray(open) ? open : []) {
    const url = prUrlOf((pr as { html_url?: unknown } | null)?.html_url, i.repo);
    // GitHub ignores a `head` it cannot read and answers every pull request.
    if (url && (pr as { head?: { ref?: unknown } }).head?.ref === i.branch) return url;
  }
  return null;
}

/** The branch's open pull request, opened now if it has none. Throws with the reason. */
export async function openPullRequest(
  api: ApiFetch,
  i: OpenInput,
  text: PullRequestText,
): Promise<string> {
  const found = await findPullRequest(api, i);
  if (found) return found;
  const repo = (await call(api, i.token, `/repos/${i.repo}`)) as {
    node_id?: unknown;
    default_branch?: unknown;
  } | null;
  if (typeof repo?.node_id !== 'string' || typeof repo.default_branch !== 'string') {
    throw new Error(`GitHub did not describe ${i.repo}`);
  }
  const made = (await call(api, i.token, '/graphql', {
    query: CREATE,
    variables: {
      input: {
        repositoryId: repo.node_id,
        baseRefName: repo.default_branch,
        headRefName: i.branch,
        title: text.title,
        body: text.body,
        draft: false,
        maintainerCanModify: true,
      },
    },
  })) as {
    data?: { createPullRequest?: { pullRequest?: { url?: unknown } } };
    errors?: { message?: unknown }[];
  } | null;
  const url = prUrlOf(made?.data?.createPullRequest?.pullRequest?.url, i.repo);
  if (!url) throw new Error(String(made?.errors?.[0]?.message ?? 'GitHub opened no pull request'));
  return url;
}
