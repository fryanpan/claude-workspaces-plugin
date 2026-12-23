/**
 * The pushes a board server was asked for, kept in
 * `<dataDir>/git-push/pushes.json` (mode 600), with each waiting push's
 * bundle beside them in `bundles/`.
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tracked } from '../held-sizes.ts';
import type { WorkflowApprovers } from './policy.ts';
import type { PullRequestText } from './proxy-jobs.ts';

export type PushState =
  | 'pushed'
  | 'up-to-date'
  | 'awaiting-approval'
  /** A person approved it; the Mac that sends it is not connected. */
  | 'approved'
  | 'rejected'
  | 'refused'
  | 'failed';

export interface PushRecord {
  id: string;
  boardId: string;
  repo: string;
  branch: string;
  state: PushState;
  /** Why it was refused or failed, in words a lead can act on. No credential. */
  error?: string;
  message?: string;
  sha?: string;
  taskId?: string;
  reviewItemId?: string;
  /** The paths under `.github/` a held push changes; empty when none. */
  github?: string[];
  /** Sent through the Mac's GitHub proxy rather than with a key held here. */
  viaProxy?: true;
  /** The Mac's rule for who approves a `.github/` change, as it last said. */
  workflowApprovers?: WorkflowApprovers;
  /** The pull request to open once the branch is there. */
  pr?: PullRequestText;
  prUrl?: string;
  prError?: string;
  requestedBy: string;
  at: number;
  updatedAt: number;
}

/** Finished pushes kept. One still waiting is never dropped, whatever its age. */
const MAX_FINISHED = 500;

const isWaiting = (r: PushRecord) => r.state === 'awaiting-approval' || r.state === 'approved';

export class PushRecords {
  private readonly records = tracked('git-push/records.records', new Map<string, PushRecord>());

  /** @param root `<dataDir>/git-push`. */
  constructor(private readonly root: string) {
    mkdirSync(join(root, 'bundles'), { recursive: true, mode: 0o700 });
    try {
      const rows = JSON.parse(readFileSync(this.file, 'utf8')) as PushRecord[];
      if (Array.isArray(rows)) for (const r of rows) if (r?.id) this.records.set(r.id, r);
    } catch {}
  }

  bundlePath(id: string): string {
    return join(this.root, 'bundles', `${id}.bundle`);
  }

  get(id: string): PushRecord | undefined {
    return this.records.get(id);
  }

  all(): PushRecord[] {
    return [...this.records.values()];
  }

  put(record: PushRecord): void {
    this.records.set(record.id, record);
    this.save();
  }

  /** A push that is over: its bundle goes (transient, so a hard delete). */
  finish(record: PushRecord): void {
    // A pull request's text can be 64 KiB, and nothing reads it after this.
    record.pr = undefined;
    rmSync(this.bundlePath(record.id), { force: true });
    this.put(record);
  }

  private get file(): string {
    return join(this.root, 'pushes.json');
  }

  private save(): void {
    const all = this.all().sort((a, b) => a.at - b.at);
    const over = all.filter((r) => !isWaiting(r));
    for (const old of over.slice(0, Math.max(0, over.length - MAX_FINISHED))) {
      rmSync(this.bundlePath(old.id), { force: true });
      this.records.delete(old.id);
    }
    const rows = all.filter((r) => this.records.has(r.id));
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(rows), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}
