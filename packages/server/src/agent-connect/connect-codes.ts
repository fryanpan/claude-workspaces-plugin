/**
 * The one-time codes behind a board's "Connect your agent" link.
 *
 * A signed-in member presses the banner and gets a link naming one board and
 * carrying one code. The code is the only thing the agent holding the link
 * has, so it works once and for 15 minutes, and only for the person and board
 * it was made for.
 *
 * It is a random value, not a signed one: the server keeps the record and
 * looks it up, so there is nothing for a signature to vouch for. Only its
 * SHA-256 is kept, in memory. A restart forgets every code, which costs a
 * member one press of the banner, and leaves nothing on disk that a later
 * read of the data directory could replay.
 *
 * A spent, expired or replaced code is remembered for an hour after it was
 * made, so the agent is told which of the three happened rather than
 * "unknown". Making a new link for the same person and board replaces the
 * old one, so at most one link per member per board works at a time.
 */
import { createHash, randomBytes } from 'node:crypto';
import { tracked } from '../held-sizes.ts';

/** How long a link works after it is made. */
export const CONNECT_CODE_TTL_MS = 15 * 60_000;
/** How long a dead code is remembered, for its error. */
const REMEMBER_MS = 60 * 60_000;
const PREFIX = 'cc1_';
/** The code's shape, checked before any lookup. */
export const CONNECT_CODE = /^cc1_[A-Za-z0-9_-]{43}$/;

export type ConnectCodeError = 'link_unknown' | 'link_expired' | 'link_used' | 'link_replaced';

interface CodeRecord {
  boardId: string;
  personId: string;
  createdAt: number;
  expiresAt: number;
  usedAt?: number;
  replacedAt?: number;
}

export type ConnectCodeLookup =
  | { ok: true; boardId: string; personId: string; expiresAt: number }
  | { ok: false; error: ConnectCodeError };

function hashOf(code: string): string {
  return createHash('sha256').update(code).digest('base64url');
}

export class ConnectCodes {
  private readonly byHash = tracked(
    'agent-connect/connect-codes.byHash',
    new Map<string, CodeRecord>(),
  );

  constructor(
    private readonly now: () => number = Date.now,
    private readonly random: () => Buffer = () => randomBytes(32),
  ) {}

  /** A new code for this person on this board, replacing any earlier one. */
  mint(boardId: string, personId: string): { code: string; expiresAt: number } {
    const now = this.now();
    this.sweep(now);
    for (const r of this.byHash.values()) {
      if (r.boardId === boardId && r.personId === personId && this.live(r, now)) {
        r.replacedAt = now;
      }
    }
    const code = `${PREFIX}${this.random().toString('base64url')}`;
    const expiresAt = now + CONNECT_CODE_TTL_MS;
    this.byHash.set(hashOf(code), { boardId, personId, createdAt: now, expiresAt });
    return { code, expiresAt };
  }

  /** What a code names, without spending it. */
  peek(code: string): ConnectCodeLookup {
    const now = this.now();
    const r = CONNECT_CODE.test(code) ? this.byHash.get(hashOf(code)) : undefined;
    if (!r || now - r.createdAt > REMEMBER_MS) return { ok: false, error: 'link_unknown' };
    if (r.usedAt !== undefined) return { ok: false, error: 'link_used' };
    if (r.replacedAt !== undefined) return { ok: false, error: 'link_replaced' };
    if (now >= r.expiresAt) return { ok: false, error: 'link_expired' };
    return { ok: true, boardId: r.boardId, personId: r.personId, expiresAt: r.expiresAt };
  }

  /** Spend a code. Synchronous, so two redemptions racing cannot both win. */
  redeem(code: string): ConnectCodeLookup {
    const seen = this.peek(code);
    if (!seen.ok) return seen;
    const r = this.byHash.get(hashOf(code));
    if (r) r.usedAt = this.now();
    return seen;
  }

  private live(r: CodeRecord, now: number): boolean {
    return r.usedAt === undefined && r.replacedAt === undefined && now < r.expiresAt;
  }

  private sweep(now: number): void {
    for (const [h, r] of this.byHash) if (now - r.createdAt > REMEMBER_MS) this.byHash.delete(h);
  }
}
