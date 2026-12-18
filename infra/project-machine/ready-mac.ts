/**
 * What `bun run machine:ready` reads on the Mac: Home's list of remote
 * boards, the Home config, the org relay's config and logs, and the newest
 * signed release.
 *
 * These files hold tokens, and the relay's hold queue holds message text. A
 * token goes into a request header and nowhere else; from a log or the queue
 * only ids, seats and verdicts are kept. Nothing here writes a file, and the
 * requests are the ones Home and the relay make themselves.
 */
import { createPublicKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ORG_RELAY_LABEL } from '../../packages/server/src/deploy-relays.ts';
import {
  GIT_RELAY_CONFIG,
  loadGitRelayConfig,
} from '../../packages/server/src/git-relay/config.ts';
import { createHomeRemoteTokens } from '../../packages/server/src/home-remote-tokens.ts';
import {
  type HomeRemotesConfig,
  homeRemotesFromEnv,
  readAnswerKey,
} from '../../packages/server/src/home-remotes-config.ts';
import { applySavedBearers } from '../../packages/server/src/org-relay/relay-bearers.ts';
import { readOutbox } from '../../packages/server/src/org-relay/relay-client.ts';
import {
  type RelayConfig,
  type RelaySeat,
  loadRelayConfig,
} from '../../packages/server/src/org-relay/relay-config.ts';
import type { RelayVerdict } from '../../packages/server/src/org-relay/relay-log.ts';
import { MAC_BASE_URL } from '../org-relay/install-plan.ts';
import { relayPaths } from '../org-relay/install.ts';
import type { Timing } from './ready-facts.ts';
import { BAKED_KEY, DEFAULT_CHANNEL_URL } from './release-cli.ts';
import { verifyChannel } from './release-manifest.ts';
import { sha256Hex } from './release-store.ts';

/** The seat the Workspaces lead reads its messages on (`org-relay/seats.json`). */
const WORKSPACES_SEAT = 'workspaces';
const REQUEST_MS = 15_000;
const LOG_TAIL = 256 * 1024;

export interface SeatFacts {
  id: string;
  board: string;
  agentId: string;
  /** Whether its outbox answered the relay's token. */
  answered: boolean;
}

export interface LastMessage {
  id: string;
  verdict: RelayVerdict;
}

export type HomeConfigFacts =
  | { state: 'unset' }
  | { state: 'refused' }
  | { state: 'unread' }
  | {
      state: 'ok';
      /** The config routes the lead's board to another server. */
      listed: boolean;
      key: 'ok' | 'none' | 'refused';
      /** SHA-256 of the public half of the Mac's key, and of the address it signs for. */
      keySha: string | null;
      addressSha: string | null;
    };

export type RelayFacts =
  | { state: 'absent' | 'refused' | 'unread' }
  | {
      state: 'ok';
      running: boolean | null;
      project: SeatFacts | null;
      workspaces: SeatFacts | null;
      toProject: LastMessage | null;
      toWorkspaces: LastMessage | null;
      /** Ids the filter holds, and ids the relay could not deliver yet. */
      held: string[];
      failing: string[];
    };

export interface MacFacts {
  boards: Array<{ boardId: string; reached: boolean | null }> | null;
  homeConfig: HomeConfigFacts;
  publicPage: Timing[] | null;
  relay: RelayFacts;
  /** The repos the Mac's git relay lets the project reach; null when not read. */
  gitRepos: string[] | null;
  release: { commit: string; serial: number; bun: string; lock: string } | null;
}

export interface MacIo {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  home: string;
  /** The file `CW_HOME_REMOTES_FILE` names, when given. */
  homeRemotes: string | undefined;
  clock: () => number;
  /** Whether launchd runs the relay; null when it could not be asked. */
  relayRunning: () => boolean | null;
  publicKey: () => string;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

async function readBoards(io: MacIo): Promise<MacFacts['boards']> {
  try {
    const res = await io.fetch(`${MAC_BASE_URL}/api/home-remotes`, {
      signal: AbortSignal.timeout(REQUEST_MS),
    });
    const body = (await res.json()) as { boards?: unknown };
    if (res.status !== 200 || !Array.isArray(body.boards)) return null;
    return body.boards.flatMap((b) =>
      isObj(b) && typeof b.boardId === 'string'
        ? [{ boardId: b.boardId, reached: typeof b.reached === 'boolean' ? b.reached : null }]
        : [],
    );
  } catch {
    return null;
  }
}

const addressOf = (c: HomeRemotesConfig, board: string): string =>
  c.addresses.get(c.table.get(board) ?? '') ?? c.address;

function homeConfigFacts(c: HomeRemotesConfig, board: string | null): HomeConfigFacts {
  const origin = board === null ? undefined : c.table.get(board);
  const listed = origin !== undefined && origin !== c.self;
  const path = listed ? c.answerKeys.get(origin) : undefined;
  const base = {
    state: 'ok' as const,
    listed,
    addressSha: listed && board ? sha256Hex(addressOf(c, board)) : null,
  };
  if (path === undefined) return { ...base, key: 'none', keySha: null };
  const key = readAnswerKey(path);
  if ('error' in key) return { ...base, key: 'refused', keySha: null };
  // The public half, spelled the way home-answer:keygen prints it.
  const { x } = createPublicKey(key).export({ format: 'jwk' });
  return { ...base, key: 'ok', keySha: x ? sha256Hex(x) : null };
}

/** The board's home feed three times, with the token Home reads it with. */
async function timePublic(
  io: MacIo,
  c: HomeRemotesConfig,
  board: string,
): Promise<Timing[] | null> {
  const origin = c.table.get(board);
  if (origin === undefined || origin === c.self) return null;
  const access = c.tokens.get(origin);
  // Home's renewed value, when it has one. Read only: renewing is Home's.
  const bearer = createHomeRemoteTokens({
    tokens: c.boardTokens,
    stateFile: relayPaths(io.home).homeRenewed,
  }).get(board);
  const out: Timing[] = [];
  for (let i = 0; i < 3; i++) {
    const from = io.clock();
    let status = 0;
    try {
      const res = await io.fetch(
        `${addressOf(c, board)}/workspaces/${encodeURIComponent(board)}/home-feed`,
        {
          headers: {
            accept: 'application/json',
            ...(access
              ? {
                  'cf-access-client-id': access.clientId,
                  'cf-access-client-secret': access.clientSecret,
                }
              : {}),
            ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
          },
          redirect: 'manual',
          signal: AbortSignal.timeout(REQUEST_MS),
        },
      );
      await res.arrayBuffer();
      status = res.status;
    } catch {
      status = 0;
    }
    out.push({ status, ms: io.clock() - from });
  }
  return out;
}

/** A message id safe to print, or a stand-in for one that is not. */
const idText = (id: unknown): string =>
  typeof id === 'string' && /^[A-Za-z0-9_:.-]{1,300}$/.test(id) ? id : '(an id that is not one)';

/** A file's text, or null when there is none. Throws when it is there and cannot be read. */
function textIfAny(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as { code?: unknown }).code === 'ENOENT') return null;
    throw err;
  }
}

function jsonLines(path: string): Array<Record<string, unknown>> {
  return (textIfAny(path) ?? '').split('\n').flatMap((line) => {
    try {
      const o = JSON.parse(line) as unknown;
      return isObj(o) ? [o] : [];
    } catch {
      return [];
    }
  });
}

const VERDICTS: readonly RelayVerdict[] = ['delivered', 'refused', 'held', 'released'];

/** What the relay's own files say about the messages between two seats. */
export function messagesBetween(
  project: string,
  workspaces: string,
  files: {
    log: Array<Record<string, unknown>>;
    held: Array<Record<string, unknown>>;
    /** The relay process's own log. */
    output: string;
  },
): Pick<Extract<RelayFacts, { state: 'ok' }>, 'toProject' | 'toWorkspaces' | 'held' | 'failing'> {
  const between = (e: Record<string, unknown>) =>
    (e.from === project && e.to === workspaces) || (e.from === workspaces && e.to === project);
  const log = files.log.filter(between);
  const last = (to: string): LastMessage | null => {
    const e = log.filter((x) => x.to === to).at(-1);
    const verdict = VERDICTS.find((v) => v === e?.verdict);
    return e && verdict ? { id: idText(e.id), verdict } : null;
  };
  const released = new Set(log.filter((e) => e.verdict === 'released').map((e) => e.id));
  const done = new Set(files.log.map((e) => e.id));
  const failing = [
    ...files.output.matchAll(/^\[relay\] delivery of (\S+) to (\S+) failed; will retry$/gm),
  ].filter(([, id = '', to]) => {
    const from = id.split(':')[0];
    return between({ from, to }) && !done.has(id);
  });
  return {
    toProject: last(project),
    toWorkspaces: last(workspaces),
    held: files.held.filter((h) => between(h) && !released.has(h.id)).map((h) => idText(h.id)),
    failing: [...new Set(failing.map(([, id]) => idText(id)))],
  };
}

async function seatFacts(io: MacIo, c: RelayConfig, seat: RelaySeat): Promise<SeatFacts> {
  const server = c.servers.get(seat.server);
  const answered =
    server !== undefined &&
    (await readOutbox(io.fetch, server, seat.board, seat.outboxDoc)) !== null;
  return { id: seat.id, board: seat.board, agentId: seat.agentId, answered };
}

async function readRelay(io: MacIo, project: string): Promise<RelayFacts> {
  const paths = relayPaths(io.home);
  if (textIfAny(paths.config) === null) return { state: 'absent' };
  const c = loadRelayConfig(paths.config);
  if ('error' in c) return { state: 'refused' };
  applySavedBearers(c, paths.stateDir);
  const mine = [...c.seats.values()].find((s) => s.server === project);
  const theirs = c.seats.get(WORKSPACES_SEAT);
  const output = (textIfAny(paths.log) ?? '').slice(-LOG_TAIL);
  return {
    state: 'ok',
    running: io.relayRunning(),
    project: mine ? await seatFacts(io, c, mine) : null,
    workspaces: theirs ? await seatFacts(io, c, theirs) : null,
    ...messagesBetween(mine?.id ?? '', theirs?.id ?? '', {
      log: jsonLines(join(paths.stateDir, 'relay-log.jsonl')),
      held: jsonLines(join(paths.stateDir, 'relay-held.jsonl')),
      output,
    }),
  };
}

async function newestRelease(io: MacIo): Promise<MacFacts['release']> {
  try {
    const res = await io.fetch(`${DEFAULT_CHANNEL_URL}/channel.json`, {
      signal: AbortSignal.timeout(REQUEST_MS),
    });
    if (!res.ok) return null;
    const m = verifyChannel(await res.text(), io.publicKey());
    return { commit: m.commit, serial: m.serial, bun: m.bun, lock: m.lockSha256 };
  } catch {
    return null;
  }
}

/** The repos `git-relay.json` lists for the project; none when there is no such file. */
function gitRelayRepos(io: MacIo, project: string): string[] | null {
  const path = join(io.home, GIT_RELAY_CONFIG);
  if (textIfAny(path) === null) return [];
  const projects = loadGitRelayConfig(path);
  if ('error' in projects) return null;
  return projects.find((p) => p.name === project)?.repos.map((r) => r.repo) ?? [];
}

async function readHome(
  io: MacIo,
  board: string | null,
): Promise<Pick<MacFacts, 'homeConfig' | 'publicPage'>> {
  if (!io.homeRemotes) return { homeConfig: { state: 'unset' }, publicPage: null };
  if (textIfAny(io.homeRemotes) === null)
    return { homeConfig: { state: 'unread' }, publicPage: null };
  const config = homeRemotesFromEnv({ CW_HOME_REMOTES_FILE: io.homeRemotes });
  if (!config) return { homeConfig: { state: 'refused' }, publicPage: null };
  return {
    homeConfig: homeConfigFacts(config, board),
    publicPage: board ? await timePublic(io, config, board) : null,
  };
}

/** One read, or `otherwise` when it throws, so a bad file fails only its own check. */
async function attempt<T>(read: () => T | Promise<T>, otherwise: T): Promise<T> {
  try {
    return await read();
  } catch {
    return otherwise;
  }
}

/** Every read on the Mac, for the project whose lead is on `board`. */
export async function readMac(io: MacIo, project: string, board: string | null): Promise<MacFacts> {
  return {
    boards: await readBoards(io),
    ...(await attempt<Awaited<ReturnType<typeof readHome>>>(() => readHome(io, board), {
      homeConfig: { state: 'unread' },
      publicPage: null,
    })),
    relay: await attempt<RelayFacts>(() => readRelay(io, project), { state: 'unread' }),
    gitRepos: await attempt<string[] | null>(() => gitRelayRepos(io, project), null),
    release: await newestRelease(io),
  };
}

/** launchd's word on the relay's agent. */
function launchdRunsRelay(): boolean | null {
  const r = Bun.spawnSync(['launchctl', 'print', `gui/${process.getuid?.()}/${ORG_RELAY_LABEL}`]);
  if (r.exitCode === 113) return false;
  if (r.exitCode !== 0) return null;
  return /^\s*state = running$/m.test(r.stdout.toString());
}

export const realMacIo = (homeRemotes: string | undefined): MacIo => ({
  fetch: (url, init) => fetch(url, init),
  home: homedir(),
  homeRemotes,
  clock: () => performance.now(),
  relayRunning: launchdRunsRelay,
  publicKey: () => readFileSync(BAKED_KEY, 'utf8'),
});
