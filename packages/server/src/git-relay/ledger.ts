/**
 * The pushes this Mac sent, by job id, so a job the project server offers
 * again (its answer was lost, or the server restarted) is answered from here
 * and not sent to GitHub a second time.
 *
 * One file per project, `<state>/<project>/pushed.json`, mode 600. A push
 * that was judged and not sent is not recorded: judging again is free.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type PushVerdict, parsePushAnswer } from '../git-push/proxy-jobs.ts';

const MAX_ROWS = 500;

export class PushLedger {
  private readonly rows = new Map<string, PushVerdict>();

  constructor(private readonly dir: string) {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.file, 'utf8'));
    } catch {
      return;
    }
    if (!Array.isArray(raw)) return;
    for (const row of raw) {
      const [id, verdict] = Array.isArray(row) ? row : [];
      const v = parsePushAnswer(verdict);
      if (typeof id === 'string' && v?.ok) this.rows.set(id, v);
    }
  }

  /** The answer already given for this job, if the branch it names was the same. */
  get(key: string): PushVerdict | null {
    return this.rows.get(key) ?? null;
  }

  put(key: string, verdict: PushVerdict): void {
    this.rows.set(key, verdict);
    for (const old of [...this.rows.keys()].slice(0, Math.max(0, this.rows.size - MAX_ROWS)))
      this.rows.delete(old);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify([...this.rows]), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  private get file(): string {
    return join(this.dir, 'pushed.json');
  }
}
