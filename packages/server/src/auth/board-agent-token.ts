/**
 * The board-scoped agent bearer:
 * `Authorization: Bearer at2.<tokenId>.<agentId>.<boardId>.<mac>`.
 *
 * An agent on another machine — Team Lead, or the relay — reaches one board
 * on this server through the tunnel. The Access service token in front of the
 * hostname proves the caller was admitted to the hostname; it names no
 * person, no agent and no board. This token is the second half: it names the
 * one agent the request speaks for and the one board it may open.
 *
 * What it opens is decided in `request-admission.ts`, not here: the caller is
 * admitted as a visitor scoped to its board, judged by `collabScope` — the
 * same allowlist a board member is judged by, so Mac paths, mounts, deploy,
 * sharing and every other board stay refused by the lines that already refuse
 * a member — plus its own watch set, filtered to that board.
 *
 * Signed through `signed-token.ts` under its own key domain, so no other
 * protocol's value verifies as one and this one verifies as nothing else.
 *
 * Revocable one at a time. The MAC proves this server minted the id; the
 * record proves it still stands, and still names the same agent and board
 * the token does. The file holds no secret — an id without the key mints
 * nothing — and is still written mode 600. A revoked record is kept, marked,
 * never deleted.
 *
 * One kind of record is never written at all: the token the server mints for
 * a session opened on a board's own socket (`mintHeld`,
 * `connector/board-token-lease.ts`). Its value never leaves this process, so
 * its record lives only here too, and is gone when it is revoked or the
 * process ends, with the session it served. Records of that label which an
 * earlier release did write are dropped as the file is read.
 *
 * It expires (`BOARD_AGENT_TOKEN_TTL_MS`, carried in the value), and the
 * holder renews it from off the machine without anyone minting by hand:
 * `POST /api/board-tokens/refresh`, presenting the live token, answers a
 * fresh value for the same record (`routes/board-tokens.ts`). The relay does
 * that once half the life has gone (`org-relay/relay-bearers.ts`). So the
 * expiry bounds a token nobody is using, a copy left in an old config or a
 * log, and revocation stays the record: a revoked id refreshes nothing.
 *
 * A value minted before the expiry existed has four fields and no expiry. It
 * still verifies while its record stands, for one release, because the relay
 * holding one cannot be restarted onto a new value by this server; the
 * refresh route turns it into one that expires. `legacyBoardAgentToken` is
 * where that window is closed.
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tracked } from '../held-sizes.ts';
import { type TokenFormat, mintToken, tokenClaims, tokenKey } from './signed-token.ts';

const VERSION = 'at2';
const TOKEN_ID = /^[A-Za-z0-9_-]{16,64}$/;
/** An agent id, as `isValidAgentId` spells it. No dot, so the payload splits. */
const AGENT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** A board id. No dot, for the same reason. */
const BOARD_ID = /^[A-Za-z0-9_-]{1,64}$/;

export interface BoardAgentClaims {
  /** The record that must still stand for this token to verify. */
  tokenId: string;
  /** The one agent a write through this token is attributed to. */
  agentId: string;
  /** The one board this token opens. */
  boardId: string;
}

/** Seven days. The relay renews at half of it, so a relay that is down for
 *  more than three days still comes back to a live token. */
export const BOARD_AGENT_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** The claims the value carries: the grant, plus when it stops verifying.
 *  Null only for a value minted before the expiry existed. */
export interface BoardAgentTokenClaims extends BoardAgentClaims {
  expiresAt: number | null;
}

/**
 * `at2.<tokenId>.<agentId>.<boardId>.<expiresAt ms>`, or the four-field
 * shape with no expiry that values minted before 22 Oct 2026 carry.
 */
export const boardAgentToken: TokenFormat<BoardAgentTokenClaims> = {
  keyDomain: 'cw-board-agent-token-v1',
  tags: [VERSION],
  encode: (c) =>
    [VERSION, c.tokenId, c.agentId, c.boardId, ...(c.expiresAt === null ? [] : [c.expiresAt])].join(
      '.',
    ),
  decode(payload) {
    const [version, tokenId, agentId, boardId, expiresRaw, ...rest] = payload.split('.');
    if (version !== VERSION || rest.length > 0) return null;
    if (!tokenId || !TOKEN_ID.test(tokenId)) return null;
    if (!agentId || !AGENT_ID.test(agentId)) return null;
    if (!boardId || !BOARD_ID.test(boardId)) return null;
    if (expiresRaw === undefined) return { tokenId, agentId, boardId, expiresAt: null };
    const expiresAt = Number(expiresRaw);
    if (!/^\d{1,15}$/.test(expiresRaw) || !Number.isSafeInteger(expiresAt)) return null;
    return { tokenId, agentId, boardId, expiresAt };
  },
  expiresAt: (c) => c.expiresAt,
};

/** This format's key, derived from the one key file under its own domain. */
export function boardAgentTokenKey(cookieKey: string): string {
  return tokenKey(cookieKey, boardAgentToken);
}

/** Whether a board id has the shape a token can carry. */
export function isValidBoardId(id: unknown): id is string {
  return typeof id === 'string' && BOARD_ID.test(id);
}

/** Whether a token id has the shape the record keeps. */
export function isValidBoardTokenId(id: unknown): id is string {
  return typeof id === 'string' && TOKEN_ID.test(id);
}

/** The `at2` or `at3` bearer this request carries, or null. Shape-matched,
 *  so a bearer for another protocol is never offered to the board door. An
 *  `at3` (`agent-grant-token.ts`) is the same door's next version; the
 *  server's verifier tells the two apart by the tag. */
export function boardAgentBearerOf(headers: Headers): string | null {
  const raw = headers.get('authorization');
  const m = raw?.match(/^Bearer\s+(at[23]\.[^\s]+)$/i);
  return m?.[1] ?? null;
}

/**
 * The key stamped on every socket and stream an `at2` request opens, in the
 * `shareMember` field a membership key uses. The board comes first, so the
 * board lock's sweep (`memberKeyOnBoard`) hangs these up with the members';
 * the token id comes last, so revoking one token hangs up only its own.
 */
export function boardAgentMemberKey(boardId: string, tokenId: string): string {
  return `${boardId}\u0000at2\u0000${tokenId}`;
}

export interface BoardTokenRecord {
  id: string;
  agentId: string;
  boardId: string;
  /** Who asked for it, as the mint request said. Informational. */
  label: string;
  createdAt: number;
  /** When the holder last renewed it (`refresh`). Informational. */
  refreshedAt?: number;
  revokedAt?: number;
}

/** The label on a token held for a board socket session (`mintHeld`). */
export const BOARD_SOCKET_SESSION_LABEL = 'board socket session';

export function boardTokensPath(dataDir: string): string {
  return join(dataDir, 'board-agent-tokens.json');
}

export class BoardAgentTokens {
  private records: BoardTokenRecord[] | null = null;
  /** The tokens held for board socket sessions, in this process only. */
  private readonly held = tracked(
    'auth/board-agent-token.held',
    new Map<string, BoardTokenRecord>(),
  );

  constructor(
    private readonly path: string,
    private readonly key: () => string,
    private readonly now: () => number = Date.now,
    private readonly newId: () => string = () => randomBytes(18).toString('base64url'),
  ) {}

  private load(): BoardTokenRecord[] {
    if (this.records) return this.records;
    try {
      const raw = existsSync(this.path) ? JSON.parse(readFileSync(this.path, 'utf8')) : null;
      const list: unknown[] = Array.isArray(raw?.tokens) ? raw.tokens : [];
      // 0.1.327 wrote one record per board socket session, and revoked it
      // when the session ended; the value is gone with that process.
      this.records = list.filter(isRecord).filter((r) => r.label !== BOARD_SOCKET_SESSION_LABEL);
    } catch {
      this.records = [];
    }
    return this.records;
  }

  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify({ tokens: this.load() }, null, 2), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.path);
  }

  /** A new token. The value is returned once and never stored. */
  mint(
    agentId: string,
    boardId: string,
    label: string,
  ): { record: BoardTokenRecord; token: string; expiresAt: number } {
    if (!AGENT_ID.test(agentId)) throw new Error('bad agentId');
    if (!BOARD_ID.test(boardId)) throw new Error('bad boardId');
    const record: BoardTokenRecord = {
      id: this.newId(),
      agentId,
      boardId,
      label: label.trim().slice(0, 80),
      createdAt: this.now(),
    };
    this.load().push(record);
    this.save();
    return { record: { ...record }, ...this.sign(record) };
  }

  /**
   * A token for a board socket session: the same format and the same checks,
   * with its record kept in this process and never written. Revoking it
   * deletes it.
   */
  mintHeld(
    agentId: string,
    boardId: string,
  ): { record: BoardTokenRecord; token: string; expiresAt: number } {
    if (!AGENT_ID.test(agentId)) throw new Error('bad agentId');
    if (!BOARD_ID.test(boardId)) throw new Error('bad boardId');
    const record: BoardTokenRecord = {
      id: this.newId(),
      agentId,
      boardId,
      label: BOARD_SOCKET_SESSION_LABEL,
      createdAt: this.now(),
    };
    this.held.set(record.id, record);
    return { record: { ...record }, ...this.sign(record) };
  }

  /** Whether a token id is one `mintHeld` minted and still holds. */
  isHeld(tokenId: string): boolean {
    return this.held.has(tokenId);
  }

  private find(id: string): BoardTokenRecord | undefined {
    return this.held.get(id) ?? this.load().find((x) => x.id === id);
  }

  /**
   * A fresh value for the record a live token names, with a new expiry. The
   * caller has already verified the token it was handed (`verify`), so this
   * only re-reads the record: one revoked in between refreshes nothing.
   */
  refresh(grant: BoardAgentClaims): { token: string; expiresAt: number } | null {
    const r = this.find(grant.tokenId);
    if (!r || r.revokedAt !== undefined) return null;
    if (r.agentId !== grant.agentId || r.boardId !== grant.boardId) return null;
    r.refreshedAt = this.now();
    if (!this.held.has(r.id)) this.save();
    return this.sign(r);
  }

  private sign(r: BoardTokenRecord): { token: string; expiresAt: number } {
    const expiresAt = this.now() + BOARD_AGENT_TOKEN_TTL_MS;
    const claims = { tokenId: r.id, agentId: r.agentId, boardId: r.boardId, expiresAt };
    return { token: mintToken(boardAgentToken, claims, this.key()), expiresAt };
  }

  /** Every record, the held ones included, so the operator can revoke any. */
  list(): BoardTokenRecord[] {
    return [...this.load(), ...this.held.values()].map((r) => ({ ...r }));
  }

  /** The record, or null when there is none. Revoking twice keeps the first
   *  time. A held token is deleted. */
  revoke(id: string): BoardTokenRecord | null {
    const kept = this.held.get(id);
    if (kept) {
      this.held.delete(id);
      return { ...kept, revokedAt: this.now() };
    }
    const r = this.load().find((x) => x.id === id);
    if (!r) return null;
    if (r.revokedAt === undefined) {
      r.revokedAt = this.now();
      this.save();
    }
    return { ...r };
  }

  /**
   * The claims a bearer attests to, or null. Null for a forged, tampered or
   * malformed value, for an id the record never issued, for a revoked one, and
   * for a token whose agent or board disagrees with its record — every one the
   * same answer, so a caller learns nothing about which check refused.
   */
  verify(bearer: string | null): BoardAgentClaims | null {
    const claims = tokenClaims(boardAgentToken, bearer, this.key(), this.now());
    if (!claims) return null;
    if (claims.expiresAt === null && !legacyBoardAgentToken.accepted) return null;
    const r = this.find(claims.tokenId);
    if (!r || r.revokedAt !== undefined) return null;
    if (r.agentId !== claims.agentId || r.boardId !== claims.boardId) return null;
    if (claims.expiresAt === null) legacyBoardAgentToken.warn(r.id);
    return { tokenId: claims.tokenId, agentId: claims.agentId, boardId: claims.boardId };
  }
}

/**
 * The one-release window for a value with no expiry. `accepted` turns false
 * in the release after this one; until then each such id is logged once, so
 * the operator can see which holders have not yet refreshed.
 */
export const legacyBoardAgentToken = {
  accepted: true,
  seen: new Set<string>(),
  warn(tokenId: string): void {
    if (this.seen.has(tokenId)) return;
    this.seen.add(tokenId);
    console.warn(
      `[claude-workspaces] board token ${tokenId} has no expiry; its holder should ` +
        'POST /api/board-tokens/refresh for one that does. Values without one stop verifying next release.',
    );
  },
};

function isRecord(r: unknown): r is BoardTokenRecord {
  if (!r || typeof r !== 'object') return false;
  const x = r as Partial<BoardTokenRecord>;
  return (
    typeof x.id === 'string' &&
    TOKEN_ID.test(x.id) &&
    typeof x.agentId === 'string' &&
    AGENT_ID.test(x.agentId) &&
    typeof x.boardId === 'string' &&
    BOARD_ID.test(x.boardId)
  );
}
