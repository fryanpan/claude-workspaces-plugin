/**
 * Which workspaces a row may name, and which agents may post rows.
 *
 * Two workspaces are built in: `email` (Gmail) and `texts` (Apple
 * Messages). Slack workspaces are configuration, because each one is a
 * real Slack team whose name and host belong to the owner, not to this
 * public repository. A row naming a workspace the config does not list is
 * refused, and a Slack link must be on the host its own workspace names,
 * so a row from one team cannot carry a link to another.
 *
 * The file is `<dataDir>/inbox/config.json`, written by hand:
 *
 *   { "readerAgentId": "<the reader session's agent id>",
 *     "readerConfined": true,
 *     "posterAgentIds": ["<another agent that posts its own picks>"],
 *     "slack": [{ "workspace": "harborlight", "label": "Harborlight", "host": "harborlight" }] }
 *
 * The reader and every `posterAgentIds` entry are posters: each may post
 * rows and dismiss one as handled elsewhere, proved by its own token. With
 * neither nobody may post. A file with `readerAgentId` alone reads exactly
 * as it did before `posterAgentIds` existed.
 *
 * The reader is CONFINED: it reads outside people's mail, so the server
 * refuses it every tool and route but its few
 * (`middleware/confined-agent-door.ts`). That is the default, so a file with
 * no `readerConfined` confines it, and only `"readerConfined": false` lifts
 * it; any other value is logged and confines. A poster is never confined.
 * What the file gets wrong never lifts it either: see `inboxConfigReader`.
 *
 * The server reads the file at boot and again whenever its mtime or size
 * changes (`inboxConfigReader`), so writing it takes effect on the next
 * post without a restart.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { InboxSource } from './types.ts';

export interface InboxWorkspace {
  /** The key a row names in `workspace`. */
  key: string;
  source: InboxSource;
  /** What the page shows beside the icon; empty for Email and Texts. */
  label: string;
  /** Slack only: the `<host>` of `<host>.slack.com`. */
  slackHost?: string;
}

export interface InboxConfig {
  readerAgentId: string | null;
  /** The posters beside the reader, in file order, without the reader. */
  posterAgentIds: readonly string[];
  workspaces: ReadonlyMap<string, InboxWorkspace>;
  /** The agents held to the confined list: the reader, unless the file
   *  lifts it. Two only while a file that is not JSON names a new reader. */
  confinedAgentIds: readonly string[];
}

const BUILT_IN: readonly InboxWorkspace[] = [
  { key: 'email', source: 'gmail', label: '' },
  { key: 'texts', source: 'messages', label: '' },
];

const SLACK_KEY = /^[a-z][a-z0-9-]{1,31}$/;
const SLACK_HOST = /^[a-z0-9][a-z0-9-]{0,62}$/;
const SLACK_LABEL = /^[\p{L}\p{N} ]{1,24}$/u;
const AGENT_ID = /^[A-Za-z0-9._-]{1,64}$/;

/** The config from its parsed JSON. An entry that does not pass its checks
 *  is left out and named in `problems`, rather than failing the whole file. */
export function parseInboxConfig(raw: unknown): { config: InboxConfig; problems: string[] } {
  const problems: string[] = [];
  const workspaces = new Map<string, InboxWorkspace>(BUILT_IN.map((w) => [w.key, w]));
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const reader = o.readerAgentId;
  const readerAgentId = typeof reader === 'string' && AGENT_ID.test(reader) ? reader : null;
  if (reader !== undefined && readerAgentId === null) problems.push('readerAgentId is not an id');
  const confine = o.readerConfined;
  if (confine !== undefined && typeof confine !== 'boolean')
    problems.push('readerConfined is not true or false, so the reader is confined');
  const confinedAgentIds = readerAgentId === null || confine === false ? [] : [readerAgentId];
  const posterAgentIds: string[] = [];
  const posters = o.posterAgentIds;
  if (posters !== undefined && !Array.isArray(posters))
    problems.push('posterAgentIds is not a list');
  for (const [i, p] of (Array.isArray(posters) ? posters : []).entries()) {
    if (typeof p !== 'string' || !AGENT_ID.test(p))
      problems.push(`posterAgentIds[${i}] is not an id`);
    else if (p !== readerAgentId && !posterAgentIds.includes(p)) posterAgentIds.push(p);
  }
  const slack = Array.isArray(o.slack) ? o.slack : [];
  for (const [i, entry] of slack.entries()) {
    const e = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : {};
    const { workspace, label, host } = e;
    if (
      typeof workspace !== 'string' ||
      !SLACK_KEY.test(workspace) ||
      workspaces.has(workspace) ||
      typeof host !== 'string' ||
      !SLACK_HOST.test(host) ||
      typeof label !== 'string' ||
      !SLACK_LABEL.test(label)
    ) {
      problems.push(`slack[${i}] is not a workspace, label and host`);
      continue;
    }
    workspaces.set(workspace, { key: workspace, source: 'slack', label, slackHost: host });
  }
  return { config: { readerAgentId, posterAgentIds, workspaces, confinedAgentIds }, problems };
}

/** Whether `agentId` may post rows: the reader, or a listed poster. */
export function isInboxPoster(config: InboxConfig, agentId: string): boolean {
  return agentId === config.readerAgentId || config.posterAgentIds.includes(agentId);
}

/** Whether anybody may post at all. */
export const hasInboxPoster = (config: InboxConfig): boolean =>
  config.readerAgentId !== null || config.posterAgentIds.length > 0;

export const INBOX_DIRNAME = 'inbox';

/** A file that is not JSON, and the reader its text still names. */
class BrokenFile {
  constructor(readonly readerAgentId: string | null) {}
}

/** The file's contents as JSON: `{}` when absent, a `BrokenFile` when not JSON,
 *  which is logged in one line ending with what follows from it. */
function readRaw(path: string, log: (line: string) => void, verdict: string): unknown {
  if (!existsSync(path)) return {};
  let text = '';
  try {
    text = readFileSync(path, 'utf8');
    return JSON.parse(text);
  } catch (e) {
    log(`[inbox] ${path} could not be read as JSON (${(e as Error).message}); ${verdict}`);
    const id = text.match(/"readerAgentId"\s*:\s*"([^"]*)"/)?.[1] ?? '';
    return new BrokenFile(AGENT_ID.test(id) ? id : null);
  }
}

function fromRaw(raw: unknown, log: (line: string) => void): InboxConfig {
  const { config, problems } = parseInboxConfig(raw);
  for (const p of problems) log(`[inbox] config: ${p}; left out`);
  return config;
}

const configPath = (dataDir: string) => join(dataDir, INBOX_DIRNAME, 'config.json');

const named = (file: BrokenFile): string[] =>
  file.readerAgentId === null ? [] : [file.readerAgentId];

/** The config on disk, or the built-ins alone with nobody allowed to post. */
export function loadInboxConfig(
  dataDir: string,
  log: (line: string) => void = (l) => console.warn(l),
): InboxConfig {
  const raw = readRaw(configPath(dataDir), log, 'nobody may post rows');
  if (!(raw instanceof BrokenFile)) return fromRaw(raw, log);
  return { ...fromRaw({}, log), confinedAgentIds: named(raw) };
}

/** Says whom the config confines, when there is a file. Called at each boot,
 *  because an id that is not the reader session's own confines nobody and
 *  nothing else would show it. */
export function logConfined(
  dataDir: string,
  config: InboxConfig,
  log: (line: string) => void = (l) => console.log(l),
): void {
  if (!existsSync(configPath(dataDir))) return;
  log(`[inbox] confined to the reader's tools: ${config.confinedAgentIds.join(', ') || 'nobody'}`);
}

/** What a stat says about the file: changes when it is written, created or
 *  removed. */
function stamp(path: string): string {
  try {
    const st = statSync(path);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return 'absent';
  }
}

/**
 * A getter for the current config, re-reading the file when its stamp
 * moves. The first read is `loadInboxConfig`'s, verdict included: a file
 * that is not JSON at boot lets nobody post. A later rewrite that is not
 * JSON keeps the last good config, and is logged once, since the stamp
 * does not move again until the file is next written. A removed file is
 * the built-ins alone, as at a boot with no file.
 *
 * While the server runs, a confined reader stays confined through every one
 * of those: only a file that names a reader lifts it, by naming another one
 * or by saying `"readerConfined": false` of this one. A file that is not
 * JSON also confines the reader its text names, at a boot too, so a typo
 * made before a restart does not lift it. A boot with no file, or with one
 * whose reader cannot be read, confines nobody: the server cannot know whom.
 */
export function inboxConfigReader(
  dataDir: string,
  log: (line: string) => void = (l) => console.warn(l),
): () => InboxConfig {
  const path = configPath(dataDir);
  let seen = stamp(path);
  let current = loadInboxConfig(dataDir, log);
  return () => {
    const now = stamp(path);
    if (now === seen) return current;
    seen = now;
    const raw = readRaw(path, log, 'keeping the last good config');
    const held = current.confinedAgentIds;
    if (raw instanceof BrokenFile) {
      current = { ...current, confinedAgentIds: [...new Set([...held, ...named(raw)])] };
      return current;
    }
    current = fromRaw(raw, log);
    if (current.readerAgentId === null) current = { ...current, confinedAgentIds: held };
    return current;
  };
}
