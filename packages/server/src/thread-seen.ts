/**
 * When each person last OPENED each thread — the server's one per-person
 * read record for comments.
 *
 * "For you" needs it twice: a reply row leaves when its reader opens the
 * thread, and a team tag's copy leaves for the one person who opened it
 * while staying for everyone else (`for-you.ts`). Scrolling past a comment
 * records nothing; opening its thread does (decided 29 Oct). Stored per
 * person rather than in the browser because a row cleared on the iPad has
 * to be cleared on the laptop too.
 *
 * One small JSON file in the data dir, rewritten whole on each mark. Marks
 * are human-paced — one per thread a person opens — and a person's record is
 * capped at `MAX_PER_PERSON`, oldest dropped first, so the file stays small.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const THREAD_SEEN_FILE = 'thread-seen.json';
/** The most threads remembered per person; the oldest marks go first. */
export const MAX_PER_PERSON = 2000;

type Record_ = Record<string, Record<string, number>>;

const key = (docId: string, threadId: string): string => `${docId} ${threadId}`;

export class ThreadSeenStore {
  private readonly path: string;
  private state: Record_;

  /** `maxPerPerson` is lower only in a test: reaching 2000 marks one whole-file
   *  write at a time took a CI runner 2-6s. */
  constructor(
    dataDir: string,
    private readonly maxPerPerson = MAX_PER_PERSON,
  ) {
    this.path = join(dataDir, THREAD_SEEN_FILE);
    this.state = this.load();
  }

  /** When this person last opened this thread, or 0. */
  seenAt(person: string, docId: string, threadId: string): number {
    return this.state[person]?.[key(docId, threadId)] ?? 0;
  }

  /** Record that this person opened this thread at `at`. Never moves a mark
   *  backwards. Answers whether anything changed. */
  markSeen(person: string, docId: string, threadId: string, at: number): boolean {
    const mine = this.state[person] ?? {};
    const k = key(docId, threadId);
    if ((mine[k] ?? 0) >= at) return false;
    mine[k] = at;
    const entries = Object.entries(mine);
    this.state[person] =
      entries.length > this.maxPerPerson
        ? Object.fromEntries(entries.sort((a, b) => b[1] - a[1]).slice(0, this.maxPerPerson))
        : mine;
    this.save();
    return true;
  }

  private load(): Record_ {
    if (!existsSync(this.path)) return {};
    try {
      const raw = JSON.parse(readFileSync(this.path, 'utf8')) as unknown;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
      const out: Record_ = {};
      for (const [person, marks] of Object.entries(raw as Record<string, unknown>)) {
        if (!marks || typeof marks !== 'object') continue;
        const kept: Record<string, number> = {};
        for (const [k, v] of Object.entries(marks as Record<string, unknown>)) {
          if (typeof v === 'number' && Number.isFinite(v)) kept[k] = v;
        }
        out[person] = kept;
      }
      return out;
    } catch {
      // An unreadable file reads as "nothing opened yet": every reply row
      // shows until opened again, which is the safe direction.
      return {};
    }
  }

  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state));
    renameSync(tmp, this.path);
  }
}
