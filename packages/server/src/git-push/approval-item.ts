/**
 * The review item a person answers before a held push is sent. Everything
 * the lead wrote (commit subjects, paths, the pull request's text) renders
 * as plain text inside a fenced block it cannot close.
 */
import type { PushRecord } from './records.ts';

export const PUSH_APPROVE = 'o-push';
export const PUSH_REJECT = 'o-no-push';

/** What the judge found, whichever machine judged it. */
export interface JudgedPush {
  sha: string;
  tip: string | null;
  subjects: string[];
  github: string[];
}

export function approvalItem(record: PushRecord, judged: JudgedPush, ownerOnly: boolean) {
  const { repo, branch, pr } = record;
  const commits = judged.subjects.length
    ? `Newest commits:\n\n${fenced(judged.subjects.map((s) => `- ${oneLine(s)}`).join('\n'))}`
    : '';
  const github = judged.github.length
    ? `**This push changes files under \`.github/\`**, which run with the repo's Actions secrets once they land:\n\n${fenced(judged.github.map((p) => `- ${oneLine(p)}`).join('\n'))}`
    : '';
  const pull = pr
    ? `It then opens this pull request, under the GitHub login the proxy holds, unless the branch already has one open:\n\n${fenced(`${oneLine(pr.title, 256)}\n\n${pr.body}`)}`
    : '';
  return {
    review_type: 'decision' as const,
    headline: pr
      ? `Push ${branch} to ${repo} and open a pull request?`
      : `Push ${branch} to ${repo}?`,
    detail: [
      `\`${record.requestedBy}\` asks this server to push \`${branch}\` to \`${repo}\` at \`${judged.sha.slice(0, 12)}\`, ${judged.tip ? `on top of \`${judged.tip.slice(0, 12)}\`` : 'as a new branch'}.`,
      commits,
      github,
      pull,
      'Only a person’s Push sends it. An agent’s answer sends nothing.',
    ]
      .filter(Boolean)
      .join('\n\n'),
    options: [
      {
        id: PUSH_APPROVE,
        label: 'Push',
        detail: pr
          ? 'The branch is pushed now and the pull request opened'
          : 'The server pushes this branch now',
      },
      { id: PUSH_REJECT, label: 'Don’t push', detail: 'Nothing is sent, and the lead is told' },
    ],
    step: 'push' as const,
    ...(ownerOnly ? { ownerOnly: true } : {}),
  };
}

/** `text` in a fence longer than any run of backticks in it, so it cannot end early. */
function fenced(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}text\n${text}\n${fence}`;
}

function oneLine(s: string, max = 120): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: commit subjects come from the lead
  return s.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, max);
}
