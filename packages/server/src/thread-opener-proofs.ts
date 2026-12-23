/**
 * Which threads were opened by a request carrying the opener's own agent
 * token, and for which agent and board. Two tokens count: a board agent token
 * (`at2`, kind `board-token`), which names its agent and its board; and a
 * session's own agent token (`at1`, kind `agent-token`) presented from this
 * machine, which names only the agent, so the board recorded is the one the
 * doc is filed on. An `at1` is minted only to a process the operating system
 * says runs under that agent's session (`auth/agent-caller.ts`), which is
 * how a Mac seat that reaches its own board on loopback proves itself.
 *
 * A thread's author is a field in the doc, and the doc can be written two
 * ways that never present a token: a loopback caller is trusted-local, so
 * the body's author stands; and any writable editing socket can put a
 * thread into the doc's map directly. So "the opener's author id is the
 * lead's" says only that somebody wrote that id. The org relay needs the
 * stronger fact, that the lead's own token opened the thread, and this
 * record is where the server keeps it: outside the doc, written only by the
 * thread-create routes, and only when the author came from the token.
 *
 * The record also holds a hash of the opening comment's words. A socket
 * that can write the doc can rewrite those words after the lead posted
 * them, so the proof is shown only while the opener still reads as it did
 * when the token posted it.
 *
 * The thread list carries each record back as `openerProof`. Nothing else
 * reads it, and no attribution changes because of it.
 *
 * A REPLY gets the same record, under its comment's own id, when the thread
 * it is on was opened by another agent's board token. That is the shape of a
 * message the org relay delivered, whose replies the relay carries back. A
 * reply on any other thread is not recorded, since nothing reads it. Recorded
 * replies count toward the cap with the openers. The thread
 * list carries it back on the comment as `authorProof`, under the same rule
 * as the opener's: only while the comment still reads as it was posted.
 */
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { heldSizes } from './held-sizes.ts';

export type OpenerProofKind = 'board-token' | 'agent-token';

export interface OpenerProof {
  kind: OpenerProofKind;
  agentId: string;
  boardId: string;
}

interface ProofRow {
  docId: string;
  threadId: string;
  /** Set on a reply's row; absent on the row for a thread's opener. */
  commentId?: string;
  /** Absent on rows written before `agent-token` existed: all `board-token`. */
  kind?: OpenerProofKind;
  agentId: string;
  boardId: string;
  /** sha256 of the comment's text, hex. */
  textHash: string;
  ts: number;
}

/** The most rows kept, openers and replies together. The oldest go first. A
 *  relay reads a new thread or reply within seconds, but a reply also needs
 *  its thread's opener row: one posted after that row is gone is not proved,
 *  and the relay refuses it. */
export const MAX_OPENER_PROOFS = 20_000;

export function threadOpenerProofsPath(dataDir: string): string {
  return join(dataDir, 'thread-opener-proofs.json');
}

const keyOf = (docId: string, threadId: string, commentId?: string) =>
  `${docId}\u0000${threadId}${commentId === undefined ? '' : `\u0000${commentId}`}`;
const hashOf = (text: string) => createHash('sha256').update(text).digest('hex');

const pick = (g: { agentId: string; boardId: string }) => ({
  agentId: g.agentId,
  boardId: g.boardId,
});

function isRow(r: unknown): r is ProofRow {
  if (!r || typeof r !== 'object') return false;
  const x = r as Partial<ProofRow>;
  return (
    typeof x.docId === 'string' &&
    typeof x.threadId === 'string' &&
    (x.commentId === undefined || typeof x.commentId === 'string') &&
    typeof x.agentId === 'string' &&
    typeof x.boardId === 'string' &&
    typeof x.textHash === 'string' &&
    typeof x.ts === 'number' &&
    (x.kind === undefined || x.kind === 'board-token' || x.kind === 'agent-token')
  );
}

export class ThreadOpenerProofs {
  private rows: Map<string, ProofRow> | null = null;

  constructor(
    private readonly path: string,
    private readonly now: () => number = Date.now,
    private readonly max: number = MAX_OPENER_PROOFS,
  ) {
    heldSizes.register('thread-opener-proofs.rows', this, (s) => s.rows?.size ?? 0);
  }

  private load(): Map<string, ProofRow> {
    if (this.rows) return this.rows;
    this.rows = new Map();
    try {
      const raw = existsSync(this.path) ? JSON.parse(readFileSync(this.path, 'utf8')) : null;
      const list: unknown[] = Array.isArray(raw?.proofs) ? raw.proofs : [];
      for (const r of list) if (isRow(r)) this.rows.set(keyOf(r.docId, r.threadId, r.commentId), r);
    } catch {
      // An unreadable file proves nothing, which is the safe reading.
    }
    return this.rows;
  }

  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify({ proofs: [...this.load().values()] }), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.path);
  }

  /** Record that `grant`'s token opened this thread with `text`. */
  record(
    docId: string,
    threadId: string,
    grant: { agentId: string; boardId: string },
    text: string,
    kind: OpenerProofKind = 'board-token',
  ): void {
    this.add({ docId, threadId, kind, ...pick(grant), textHash: hashOf(text) });
  }

  /**
   * Record that `grant`'s token posted `comment` on `thread`, when another
   * agent's board token opened that thread (the module header says why only
   * then). The opener's proof must still hold, so a rewritten opener ends it.
   */
  recordReply(
    docId: string,
    thread: { id: string; comments: ReadonlyArray<{ text: string }> },
    comment: { id: string; text: string },
    grant: { agentId: string; boardId: string },
    kind: OpenerProofKind,
  ): void {
    const opener = this.get(docId, thread.id, thread.comments[0]?.text);
    if (opener?.kind !== 'board-token' || opener.agentId === grant.agentId) return;
    this.add({
      docId,
      threadId: thread.id,
      commentId: comment.id,
      kind,
      ...pick(grant),
      textHash: hashOf(comment.text),
    });
  }

  /** The first record for a comment stands; a later one is ignored. */
  private add(row: Omit<ProofRow, 'ts'>): void {
    const rows = this.load();
    const key = keyOf(row.docId, row.threadId, row.commentId);
    if (rows.has(key)) return;
    rows.set(key, { ...row, ts: this.now() });
    // A Map iterates in insertion order, so the first keys are the oldest.
    for (const k of rows.keys()) {
      if (rows.size <= this.max) break;
      rows.delete(k);
    }
    this.save();
  }

  /** The proof for a thread whose opener now reads `openerText`, or null. */
  get(docId: string, threadId: string, openerText: string | undefined): OpenerProof | null {
    return this.proofAt(keyOf(docId, threadId), openerText);
  }

  /** The proof for a reply that now reads `text`, or null. */
  getReply(docId: string, threadId: string, commentId: string, text: string): OpenerProof | null {
    return this.proofAt(keyOf(docId, threadId, commentId), text);
  }

  private proofAt(key: string, text: string | undefined): OpenerProof | null {
    const r = this.load().get(key);
    if (!r || text === undefined || hashOf(text) !== r.textHash) return null;
    return { kind: r.kind ?? 'board-token', agentId: r.agentId, boardId: r.boardId };
  }

  /** A thread payload with each proof that still holds: the opener's on the
   *  thread, a reply's on its comment. A thread whose opener has none has no
   *  recorded reply either (`recordReply`), so its comments are not looked up. */
  decorate<T extends { id: string; comments: ReadonlyArray<{ id?: string; text: string }> }>(
    docId: string,
    t: T,
  ): T & { openerProof?: OpenerProof } {
    const proof = this.get(docId, t.id, t.comments[0]?.text);
    if (!proof) return t;
    const comments = t.comments.map((c) => {
      const own = c.id === undefined ? null : this.getReply(docId, t.id, c.id, c.text);
      return own ? { ...c, authorProof: own } : c;
    });
    return { ...t, comments, openerProof: proof };
  }
}
