/**
 * The board agent token (`at2`) a session's relay carries to a board that
 * moved to a project machine.
 *
 * Through the tunnel the relay cannot mint its agent token: `GET
 * /api/agent-token` answers only this machine's loopback, so the server
 * refuses it and `/mcp` refuses the session. The credential for a remote
 * agent is a board agent token, minted on the machine's own loopback for one
 * agent and one board and kept in this Mac's Keychain
 * (docs/process/project-machine.md, "Moving a board onto the machine"). The
 * server admits it at `/mcp` and holds the session to its board.
 *
 *   CW_BOARD_TOKEN_SERVICE  the Keychain service holding the token
 *
 * Read the way the Access secret is read (access-headers.ts): from Keychain,
 * at the first request that needs it, with a timeout, tried again after
 * RETRY_AFTER_MS when it fails. Never from argv or a plain variable, and the
 * value is never logged, thrown or returned in a tool result: every message
 * names the variable or the service only. It goes on requests to the
 * configured base URL alone, and only when that is https or loopback.
 *
 * Renewal follows the bound-file sync (`server/src/bound-file-sync/
 * board-sync.ts`). A token expires seven days after it was minted or
 * renewed, so the relay renews it through `POST /api/board-tokens/refresh`
 * when it starts and every 12 hours, and keeps the renewed value in
 * `~/.claude/claude-workspaces/board-tokens/<service>.json` (mode 600, folder
 * 700), never in the Keychain, which holds what a person put there. A saved
 * value is used only while the Keychain still holds the value it was renewed
 * from (a SHA-256 of it is saved beside it), so a person who stores a new
 * token gets that one.
 */
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { readSmallFile, replaceFile } from '@claude-workspaces/core/safe-file';
import { type Fetch, RETRY_AFTER_MS, type SecretReader } from '../access-headers.ts';

const SERVICE = /^[A-Za-z0-9._-]{1,128}$/;
/** `at2.` or `at3.`, then the dotted payload and its MAC: no space, no quote. */
const TOKEN = /^at[23]\.[A-Za-z0-9._-]{16,1024}$/;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
export const RENEW_EVERY_MS = 12 * 60 * 60 * 1000;

export interface BoardTokenSource {
  /** The value to send to `base`, or null (said once per kind of failure). */
  current(base: string): string | null;
  /** Read the store again at the next `current`: the server refused the value. */
  reset(): void;
  /** Keep a value the server renewed. */
  renewed(value: string): void;
}

export interface BoardTokenDeps {
  readSecret: SecretReader;
  /** Where renewed values are kept. */
  stateDir: string;
  log: (line: string) => void;
  now?: () => number;
}

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');

/** The source `CW_BOARD_TOKEN_SERVICE` names, or null when it names none. */
export function boardTokenSource(
  env: Record<string, string | undefined>,
  deps: BoardTokenDeps,
): BoardTokenSource | null {
  const service = env.CW_BOARD_TOKEN_SERVICE?.trim() ?? '';
  if (!service) return null;
  const now = deps.now ?? Date.now;
  const said = new Set<string>();
  const say = (line: string) => {
    if (said.has(line)) return;
    said.add(line);
    deps.log(line);
  };
  const statePath = join(deps.stateDir, `${service}.json`);
  let held: string | null = null;
  /** SHA-256 of the Keychain value `held` came from. */
  let from = '';
  let retryAt = 0;

  const fail = (why: string): null => {
    retryAt = now() + RETRY_AFTER_MS;
    say(`board token off: ${why}`);
    return null;
  };

  const load = (): string | null => {
    if (!SERVICE.test(service)) return fail('CW_BOARD_TOKEN_SERVICE must name a Keychain service');
    let stored: string;
    try {
      stored = deps.readSecret(service).trim();
    } catch {
      return fail(`the Keychain service ${service} could not be read`);
    }
    if (!TOKEN.test(stored)) {
      return fail(`the Keychain service ${service} does not hold a board agent token`);
    }
    from = sha(stored);
    try {
      const saved = JSON.parse(readSmallFile(statePath, 8192) ?? '') as {
        value?: unknown;
        from?: unknown;
      };
      if (saved.from === from && typeof saved.value === 'string' && TOKEN.test(saved.value)) {
        return saved.value;
      }
    } catch {
      // No renewed value yet, or an unreadable one: the Keychain's is the one.
    }
    return stored;
  };

  return {
    current(base) {
      let u: URL;
      try {
        u = new URL(base);
      } catch {
        return null;
      }
      if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOOPBACK.has(u.hostname))) {
        say('board token not sent: the base URL is plain http on a host that is not loopback');
        return null;
      }
      if (held || now() < retryAt) return held;
      held = load();
      if (held) say(`sending the board agent token from the Keychain service ${service}`);
      return held;
    },
    reset() {
      held = null;
      retryAt = 0;
    },
    renewed(value) {
      if (!TOKEN.test(value) || !from) return;
      held = value;
      try {
        mkdirSync(deps.stateDir, { recursive: true, mode: 0o700 });
        chmodSync(deps.stateDir, 0o700);
        replaceFile(statePath, JSON.stringify({ value, from }), 0o600);
      } catch {
        say(`could not keep the renewed board token under ${deps.stateDir}`);
      }
    },
  };
}

/**
 * Renew now and every RENEW_EVERY_MS. Returns the stop. A refusal or an
 * unreachable server is said and left: the next tick tries again, and the
 * value held keeps working until it expires.
 */
export function startBoardTokenRenewal(opts: {
  source: BoardTokenSource;
  fetch: Fetch;
  baseUrl: () => string;
  log: (line: string) => void;
  every?: number;
}): () => void {
  const renew = async () => {
    let base: string;
    try {
      base = opts.baseUrl().replace(/\/+$/, '');
    } catch {
      return;
    }
    const token = opts.source.current(base);
    if (!token) return;
    try {
      const res = await opts.fetch(`${base}/api/board-tokens/refresh`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
        signal: AbortSignal.timeout(15_000),
      });
      const body = res.ok ? ((await res.json()) as { token?: unknown }) : {};
      if (typeof body.token === 'string' && TOKEN.test(body.token)) {
        opts.source.renewed(body.token);
        return;
      }
      opts.log(`could not renew the board token (${res.status})`);
    } catch {
      opts.log('could not renew the board token: the server is unreachable');
    }
  };
  void renew();
  const timer = setInterval(() => void renew(), opts.every ?? RENEW_EVERY_MS);
  (timer as { unref?: () => void }).unref?.();
  return () => clearInterval(timer);
}
