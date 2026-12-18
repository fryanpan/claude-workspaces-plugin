/**
 * The verdicts of `bun run machine:ready`, from what the probe
 * (`ready-probe.ts`) and the Mac (`ready-mac.ts`) read. Pure: no file, no
 * request, no clock but the time passed in.
 *
 * A check passes only when everything it needs was read and is right. A part
 * that could not be read makes it UNKNOWN, unless another part is already
 * wrong, which makes it FAIL. Lines name ids, repos, numbers and setting
 * names. They never hold a setting's value or a message's text.
 */
import type { ProbeFacts, ProbeMiss, Timing } from './ready-facts.ts';
import type { MacFacts } from './ready-mac.ts';

export type Verdict = 'PASS' | 'FAIL' | 'UNKNOWN';

export interface Check {
  name: string;
  verdict: Verdict;
  line: string;
}

export const MAX_WATCH_PERCENT = 0.5;
export const MAX_STEAL_PERCENT = 5;
export const MAX_PAGE_MS = 2000;
/** The supervisor takes the inbox within seconds, so minutes mean it is not running. */
const MAX_INBOX_MINUTES = 5;
/** An event waits while the lead works. Past this it is not only a busy turn. */
const MAX_WAIT_MINUTES = 15;
/** An event is filed and heard at nearly the same time, in either order. */
const SAME_EVENT_MS = 60_000;

interface Findings {
  /** What is wrong and what to do. */
  wrong: string[];
  /** What could not be read. */
  unread: string[];
  /** What is true when nothing is wrong. */
  fine: string[];
}

const findings = (): Findings => ({ wrong: [], unread: [], fine: [] });

function settle(name: string, f: Findings): Check {
  const unread = f.unread.length > 0 ? `Not read: ${f.unread.join(' ')}` : '';
  if (f.wrong.length > 0)
    return { name, verdict: 'FAIL', line: [...f.wrong, unread].filter(Boolean).join(' ') };
  if (unread) return { name, verdict: 'UNKNOWN', line: unread };
  return { name, verdict: 'PASS', line: f.fine.join(' ') };
}

const docs = (section: string) => `docs/process/project-machine.md, "${section}"`;
const minutesAgo = (at: number, now: number) => Math.max(0, Math.round((now - at) / 60_000));
const seconds = (ms: number) => `${(ms / 1000).toFixed(2)}s`;

export function judgeEvents(project: string, p: ProbeFacts, now: number): Check {
  const f = findings();
  const { session, lead, roster } = p;
  const restart = `bun run machine:lead restart --project ${project}`;
  if (session === null) f.unread.push("The lead session's process.");
  else if (!session.running)
    f.wrong.push(`No lead session is running, so nothing hears the board. Run ${restart}.`);
  else {
    if (session.forbiddenEnv.length > 0)
      f.wrong.push(
        `The lead runs with ${session.forbiddenEnv.join(', ')} set, which makes Claude Code drop board events. Remove it from the machine's settings, then run ${restart}.`,
      );
    if (!session.channelFlag)
      f.wrong.push(
        `The lead was started without the plugin's channel, so it hears no board events. Deploy the current image, then run ${restart}.`,
      );
  }
  if (lead === null) f.unread.push("The lead's own files.");
  else {
    if (lead.settingsEnv === null)
      f.unread.push(
        'A Claude Code settings file of the lead, which is unreadable or does not parse.',
      );
    else if (lead.settingsEnv.length > 0)
      f.wrong.push(
        `A Claude Code settings file of the lead sets ${lead.settingsEnv.join(', ')}, which drops board events. Remove it from that file, then run ${restart}.`,
      );
    if (lead.inboxMinutes !== null && lead.inboxMinutes > MAX_INBOX_MINUTES)
      f.wrong.push(
        `Board events have waited ${Math.round(lead.inboxMinutes)} minutes without being handed to the lead. Run ${restart}.`,
      );
    if (lead.health === null) f.unread.push("The lead's health file.");
    const { stalled, sent } = lead;
    const heard = Math.max(lead.channelAt ?? 0, lead.wakeAt ?? 0);
    // An event heard after the supervisor wrote this shows it no longer holds.
    if (stalled?.on === 'unknown')
      f.unread.push(
        "The supervisor's reason in lead-health.json, which this command does not know.",
      );
    else if (stalled && heard <= stalled.at) {
      const waited = minutesAgo(stalled.at, now);
      if (stalled.on === 'prompt')
        f.wrong.push(
          `The session waits on its development channel prompt and hears nothing. Run ${restart}.`,
        );
      else if (waited >= MAX_WAIT_MINUTES)
        f.wrong.push(
          `Board events have waited over ${waited} minutes because the session is never idle. See what it waits on, or run ${restart}.`,
        );
      else
        f.unread.push(
          `Whether the lead takes its waiting events: it has been busy for ${waited} minutes. Run the command again when its turn ends.`,
        );
    }
    if (lead.transcript === null)
      f.unread.push(
        "The lead's transcript, so no event was seen to arrive. Send it a message on its board, then run again.",
      );
    if (sent === null) f.unread.push('The folders of board events.');
    else if (
      sent.at !== null &&
      lead.transcript !== null &&
      sent.at >= (session?.startedAt ?? 0) &&
      sent.at > heard + SAME_EVENT_MS
    ) {
      const waited = minutesAgo(sent.at, now);
      if (lead.transcript === 'cut' && heard === 0)
        f.unread.push(
          'Whether the last event arrived: the end of the transcript that was read shows none.',
        );
      else if (waited >= MAX_WAIT_MINUTES)
        f.wrong.push(
          `A board event has waited at least ${waited} minutes and the transcript does not show it, by channel or typed line. Run ${restart}.`,
        );
      else
        f.unread.push(
          `Whether the lead hears its last event, which has waited at least ${waited} minutes and is not in its transcript yet. Run again in ${MAX_WAIT_MINUTES} minutes.`,
        );
    }
  }
  if (roster === null) f.unread.push("The board's list of connected agents.");
  else if (!roster.listening && session?.running !== false)
    f.wrong.push(`The lead's event stream to its board is not connected. Run ${restart}.`);

  f.fine.push('The lead listens on the channel and its event stream is connected.');
  const since = (at: number | null | undefined) =>
    at && session?.startedAt && at >= session.startedAt ? at : null;
  const channel = since(lead?.channelAt);
  const wake = since(lead?.wakeAt);
  if (session?.running && session.startedAt === null) f.unread.push('When the session started.');
  if (channel) f.fine.push(`The last event reached it ${minutesAgo(channel, now)} minutes ago.`);
  else if (wake)
    f.fine.push(
      `Its events came as a typed line, ${minutesAgo(wake, now)} minutes ago, and none by the channel.`,
    );
  else
    f.fine.push(
      'Its transcript shows no event since it started, in the part that was read, so delivery itself was not seen.',
    );
  return settle('Board events', f);
}

export function judgeCpu(p: ProbeFacts): Check {
  const f = findings();
  const c = p.cpu;
  if (c === null) f.unread.push('The CPU figures. Run the command again.');
  else {
    const over = `over ${Math.round(c.seconds)}s`;
    if (c.stealPercent >= MAX_STEAL_PERCENT)
      f.wrong.push(
        `${c.stealPercent.toFixed(1)}% of CPU time was withheld by the host ${over}; the limit is ${MAX_STEAL_PERCENT}%. Something on the machine uses more than its share: find it with top, or give the machine more CPU.`,
      );
    if (c.watchRunning && c.watchPercent === null)
      f.unread.push('The memory watch, which restarted during the window. Run the command again.');
    else if (c.watchPercent !== null && c.watchPercent >= MAX_WATCH_PERCENT)
      f.wrong.push(
        `The memory watch used ${c.watchPercent.toFixed(2)}% of one CPU ${over}; the limit is ${MAX_WATCH_PERCENT}%. Deploy an image with the current lead-memory.sh.`,
      );
    else if (!c.watchRunning && !c.cgroup)
      f.wrong.push(
        "Nothing limits the lead's memory: there is no memory watch and no cgroup. Restart the machine and read its boot log.",
      );
    const watch =
      c.watchPercent === null
        ? 'the kernel limits the lead, so there is no watch'
        : `the memory watch used ${c.watchPercent.toFixed(2)}% of one CPU`;
    f.fine.push(`Withheld CPU was ${c.stealPercent.toFixed(1)}% and ${watch}, ${over}.`);
  }
  return settle('Background CPU', f);
}

function speed(f: Findings, where: string, times: Timing[] | null): void {
  if (times === null || times.length === 0) {
    f.unread.push(`${where}: no timing.`);
    return;
  }
  const bad = times.find((t) => t.status !== 200);
  const slowest = Math.max(...times.map((t) => t.ms));
  if (bad && (bad.status === 0 || bad.status >= 500))
    f.wrong.push(
      `${where}: ${bad.status === 0 ? 'a request got no answer' : `a request was answered ${bad.status}`}. Check that the server and its tunnel are running.`,
    );
  // A refusal is fast and says nothing about the board.
  else if (bad)
    f.unread.push(`${where}: the request was refused with ${bad.status}, so it timed nothing.`);
  else if (slowest >= MAX_PAGE_MS)
    f.wrong.push(
      `${where}: the slowest of ${times.length} requests took ${seconds(slowest)}; the limit is ${seconds(MAX_PAGE_MS)}. Check the Background CPU line first.`,
    );
  else f.fine.push(`${where}: at most ${seconds(slowest)} over ${times.length} requests.`);
}

export function judgeSpeed(p: ProbeFacts, m: MacFacts): Check {
  const f = findings();
  speed(f, 'On the machine', p.page);
  speed(f, 'Through its public address', m.publicPage);
  return settle('Board speed', f);
}

export function judgeHome(p: ProbeFacts, m: MacFacts): Check {
  const f = findings();
  const keySteps = docs("Answering this machine's items from Home");
  if (p.board === null) f.wrong.push('The machine names no board for its lead (CW_LEAD_BOARD).');
  else if (m.boards === null)
    f.unread.push("Home's list of remote boards, from this Mac's server.");
  else {
    const row = m.boards.find((b) => b.boardId === p.board);
    if (!row)
      f.wrong.push(
        `Home does not list board ${p.board}. Add it to the file CW_HOME_REMOTES_FILE names, then restart the Mac's server.`,
      );
    else if (row.reached === false)
      f.wrong.push(
        `Home lists the board and cannot reach it. Check the machine's tunnel and the board's token in the file CW_HOME_REMOTES_FILE names.`,
      );
    else if (row.reached === null)
      f.unread.push('Home has not asked the board yet. Run again in a minute.');
    else f.fine.push('Home lists the project and reaches it.');
  }
  const c = m.homeConfig;
  if (c.state === 'unset')
    f.unread.push(
      'The Home config: pass --home-remotes <path>, the file CW_HOME_REMOTES_FILE names.',
    );
  else if (c.state === 'unread') f.unread.push('The Home config: the file could not be read.');
  else if (c.state === 'refused')
    f.wrong.push('The Home config is refused: it must parse and be mode 600.');
  else if (p.board !== null && !c.listed)
    f.wrong.push(`The Home config has no entry for board ${p.board} under boardOrigins.`);
  else if (c.key === 'none')
    f.wrong.push(`Home cannot answer its review items: no answerKeys entry. Follow ${keySteps}.`);
  else if (c.key === 'refused')
    f.wrong.push(
      `Home cannot answer its review items: the key file must be a private key at mode 600. Follow ${keySteps}.`,
    );
  else if (p.answer === null) f.unread.push("The machine's answer key.");
  else if (p.answer.keySha === null)
    f.wrong.push(`The machine has no CW_HOME_ANSWER_PUBLIC_KEY. Follow ${keySteps}, step 2.`);
  else if (p.answer.keySha !== c.keySha)
    f.wrong.push(`The machine's answer key is not the pair of the Mac's. Follow ${keySteps}.`);
  else if (!p.answer.owner || p.answer.addressSha === null)
    f.wrong.push(
      'The machine lacks CW_OWNER_EMAIL or CW_PUBLIC_BASE_URL, so it takes no answers. Run machine:deploy.',
    );
  else if (p.answer.addressSha !== c.addressSha)
    f.wrong.push(
      "The address in the Home config is not the machine's CW_PUBLIC_BASE_URL, so it refuses answers. Correct addresses in that config.",
    );
  else f.fine.push('Home can answer its review items.');
  return settle('Home', f);
}

/** Codes that say the fetch was not seen to end. */
const NOT_FETCHED = new Set(['not-read', 'not-tried', 'timeout']);

const FETCH_REMEDY: Record<string, string> = {
  'proxy-offline':
    "The Mac's git relay is not connected to this board. Run bun run git-relay:install.",
  'proxy-gone': "The Mac's git relay went away during the fetch. Run the command again.",
  'no-proxy': 'The board has no proxy in git-push.json.',
  'repo-not-listed': "Add the repo to this project in the Mac's git-relay.json.",
  'no-credential': "The Mac's git relay has no GitHub token. Run bun run git-relay:install.",
  refused: "GitHub refused the lead's deploy key.",
  'git-failed': 'GitHub gave no refusal: check the network wall and its proxy.',
  'no-answer': "The board's socket did not answer. Check the server.",
};

/** The clones of the project's own repos: whether each has commits and can be fetched. */
function judgeClones(f: Findings, p: ProbeFacts, m: MacFacts): void {
  const { git, clones } = p;
  if (clones === null) {
    f.unread.push("The lead's work folder.");
    return;
  }
  if (clones.length === 0) {
    f.wrong.push('The work folder holds no clone of the project. Have the lead clone it.');
    return;
  }
  if (git?.policy !== 'ok' || (git.repos.length === 0 && !git.proxy)) return;
  if (git.proxy && m.gitRepos === null) f.unread.push("The repos in the Mac's git-relay.json.");
  const own = [...git.repos, ...(git.proxy ? (m.gitRepos ?? []) : [])];
  if (own.length === 0) {
    if (m.gitRepos !== null)
      f.wrong.push(
        `The Mac's git-relay.json lists no repo for this project. Follow ${docs('Installing the git relay')}.`,
      );
    return;
  }
  const isOwn = (repo: string | null) =>
    repo !== null && own.some((r) => r.toLowerCase() === repo.toLowerCase());
  const mine = clones.filter((c) => isOwn(c.repo));
  if (mine.length === 0) {
    if (clones.some((c) => c.repo === null && c.empty === null))
      f.unread.push('A clone in the work folder, whose files the lead could not read.');
    else
      f.wrong.push(
        `The work folder holds no clone of ${[...new Set(own)].join(' or ')}. Have the lead clone it.`,
      );
  }
  for (const { repo, empty, fetch } of mine) {
    if (empty === null)
      f.unread.push(`The clone of ${repo}: git, run as the lead, would not read it.`);
    else if (empty) f.wrong.push(`The clone of ${repo} is empty. Have the lead fetch it.`);
    else if (fetch === null || NOT_FETCHED.has(fetch.code))
      f.unread.push(`A fetch of ${repo} (${fetch?.code ?? 'no route'}). Run the command again.`);
    else if (!fetch.ok)
      f.wrong.push(
        `The lead cannot fetch ${repo} (${fetch.code}). ${FETCH_REMEDY[fetch.code] ?? `Check ${docs('Installing the git relay')}.`}`,
      );
    else f.fine.push(`The lead can fetch ${repo}.`);
  }
  // Cloned to read. Whether these work is no part of being ready.
  const others = clones.length - mine.length;
  if (others > 0)
    f.fine.push(`${others} other clone(s) are not the project's and were not judged.`);
}

export function judgeGit(p: ProbeFacts, m: MacFacts): Check {
  const f = findings();
  const setup = docs('Installing the git relay');
  const { git } = p;
  if (git === null) f.unread.push("The machine's git settings.");
  else if (git.policy === 'unparseable')
    f.wrong.push('git-push.json does not parse, so the machine allows no push. Correct it.');
  else if (git.policy === 'absent' || (git.repos.length === 0 && !git.proxy))
    f.wrong.push(`The board may push to no repo and has no proxy to the Mac. Follow ${setup}.`);
  else if (git.repos.length > 0 && git.keys === null) f.unread.push("The server's push keys.");
  else if (git.repos.length > 0 && !git.keys)
    f.wrong.push(
      'git-push.json lists a repo that the server holds no usable push key for (CW_GITHUB_PUSH_KEYS). Run the push-keys step of fly-provision.yml.',
    );
  judgeClones(f, p, m);
  f.fine.push('The push path is set up; a push was not tried.');
  return settle('Git', f);
}

export function judgeRelay(project: string, p: ProbeFacts, m: MacFacts): Check {
  const f = findings();
  const r = m.relay;
  const install = docs('Installing the org relay');
  if (r.state === 'unread') {
    f.unread.push("The relay's files on this Mac.");
    return settle('Relay messages', f);
  }
  if (r.state !== 'ok') {
    const why = r.state === 'absent' ? 'is not there' : 'is refused: it must parse and be mode 600';
    f.wrong.push(`The relay config ${why}. Follow ${install}.`);
    return settle('Relay messages', f);
  }
  if (r.running === null) f.unread.push('Whether the relay runs under launchd.');
  else if (!r.running) f.wrong.push(`The relay is not running on this Mac. Follow ${install}.`);
  const seats = [
    [`a seat for ${project}`, r.project],
    ["the Workspaces lead's seat", r.workspaces],
  ] as const;
  for (const [what, seat] of seats) {
    if (seat === null) f.wrong.push(`The relay config lacks ${what}. Follow ${install}.`);
    else if (!seat.answered)
      f.wrong.push(
        `The relay's read of seat ${seat.id} gets no answer. Run bun run relay:install.`,
      );
  }
  if (r.project && p.board !== null && r.project.board !== p.board)
    f.wrong.push(
      `Seat ${r.project.id} is on board ${r.project.board}, and the lead is on ${p.board}.`,
    );
  if (r.project && p.agentId !== null && r.project.agentId !== p.agentId)
    f.wrong.push(`Seat ${r.project.id} is for ${r.project.agentId}, and the lead is ${p.agentId}.`);
  if (r.failing.length > 0)
    f.wrong.push(`${r.failing.length} message(s) could not be delivered: ${r.failing.join(', ')}.`);
  if (r.project && r.workspaces) {
    const ways = [
      ['to the project', r.toProject],
      ['to the Workspaces lead', r.toWorkspaces],
    ] as const;
    for (const [way, last] of ways) {
      if (last === null) f.unread.push(`No message has gone ${way} yet: send one, then run again.`);
      else if (last.verdict === 'held' || last.verdict === 'refused')
        f.wrong.push(`The last message ${way} was ${last.verdict} by the relay: ${last.id}.`);
    }
  }
  f.fine.push('Both seats answer and the last message each way was delivered.');
  const check = settle('Relay messages', f);
  if (r.held.length === 0) return check;
  const held = `The filter holds ${r.held.length} message(s): ${r.held.join(', ')}.`;
  return { ...check, line: `${check.line} ${held}` };
}

export function judgeRelease(p: ProbeFacts, m: MacFacts): Check {
  const f = findings();
  const { release: on } = p;
  const { release: newest } = m;
  if (on === null) f.unread.push('The release the machine runs.');
  if (newest === null) f.unread.push('The newest signed release.');
  if (on && newest) {
    const short = newest.commit.slice(0, 9);
    if (on.serial >= newest.serial)
      f.fine.push(`It runs the newest signed release (${on.serial}).`);
    else {
      const behind = `It runs release ${on.serial} and the newest is ${newest.serial} (${short}).`;
      if (on.failed.includes(newest.commit))
        f.wrong.push(`${behind} The newest failed to start there. Read the machine's log.`);
      else if (on.bun !== newest.bun || on.lock !== newest.lock)
        f.wrong.push(`${behind} The newest needs a new image. Run machine:deploy.`);
      else
        f.wrong.push(
          `${behind} The machine looks every 5 minutes: run again in 10, then read its log.`,
        );
    }
  }
  return settle('Release', f);
}

export function judgeLead(project: string, p: ProbeFacts): Check {
  const f = findings();
  const restart = `Run bun run machine:lead restart --project ${project}.`;
  if (p.lead === null) f.unread.push("The lead's health file.");
  else if (p.lead.health === null) f.unread.push("The lead's health file is missing or malformed.");
  else if (p.lead.health === 'down')
    f.wrong.push(`The lead's supervisor reports it down. ${restart}`);
  if (p.session === null) f.unread.push("The lead session's process.");
  else if (!p.session.running) f.wrong.push(`No lead session is running. ${restart}`);
  if (p.roster === null) f.unread.push("Who holds the board's lead seat.");
  else if (!p.roster.seat)
    f.wrong.push(
      `${p.agentId ?? 'The lead'} does not hold the lead seat on its board. Set it with set_workspace_lead.`,
    );
  f.fine.push('The session is running and holds the lead seat.');
  return settle('Lead session', f);
}

const MISSED: Record<ProbeMiss, string> = {
  'no-probe':
    "The machine's code has no matching probe. The probe comes with the image, not with a release: wait for the image deploy fly.yml runs on the merge, or run machine:deploy.",
  unreadable:
    'The machine did not answer, or its probe failed. Check that it is started and that this Mac has its Fly token.',
};

const ALL_UNREAD: ProbeFacts = {
  board: null,
  agentId: null,
  session: null,
  lead: null,
  roster: null,
  cpu: null,
  page: null,
  git: null,
  clones: null,
  answer: null,
  release: null,
};

/** Every check, in the order they are printed. */
export function judge(
  project: string,
  probe: ProbeFacts | ProbeMiss,
  mac: MacFacts,
  now: number,
): Check[] {
  const p = typeof probe === 'string' ? ALL_UNREAD : probe;
  const checks = [
    judgeEvents(project, p, now),
    judgeCpu(p),
    judgeSpeed(p, mac),
    judgeHome(p, mac),
    judgeGit(p, mac),
    judgeRelay(project, p, mac),
    judgeRelease(p, mac),
    judgeLead(project, p),
  ];
  if (typeof probe !== 'string') return checks;
  // With no report, only the relay's own faults on the Mac are known.
  return checks.map((c) =>
    c.name === 'Relay messages' && c.verdict === 'FAIL'
      ? c
      : { name: c.name, verdict: 'UNKNOWN', line: MISSED[probe] },
  );
}
