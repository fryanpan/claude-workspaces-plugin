/**
 * Whether the release check (`infra/project-machine/release-lead.ts`) sees a
 * lead at work on a board event: one its channel delivered, and one the
 * supervisor has just queued. The other cases are in
 * `project-machine-release-lead.test.ts`.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QUIET_MS, leadState } from '../../../infra/project-machine/release-lead.ts';

const scratch = mkdtempSync(join(tmpdir(), 'machine-release-channel-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);
const MINUTE = 60_000;
const changedAt = (path: string, ms: number) => utimesSync(path, ms / 1000, ms / 1000);

/** A lead folder whose transcript holds `records` and last changed ten minutes before NOW. */
function lead(records: object[]): string {
  const root = mkdtempSync(join(scratch, 'lead-'));
  const convo = join(root, 'claude-projects', join(root, 'work').replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(convo, { recursive: true });
  writeFileSync(join(root, 'session-started'), `${(NOW - 60 * MINUTE) / 1000}\n`);
  const file = join(convo, 'session-riverbend.jsonl');
  const timestamp = new Date(NOW - 10 * MINUTE).toISOString();
  writeFileSync(file, records.map((r) => `${JSON.stringify({ ...r, timestamp })}\n`).join(''));
  changedAt(file, NOW - 10 * MINUTE);
  return root;
}
const state = (root: string, now = NOW) => leadState(root, now, () => true);

const frame = '<channel source="plugin:claude-workspaces">Bob answered</channel>';
const started = {
  type: 'user',
  isMeta: true,
  origin: { kind: 'channel' },
  message: { role: 'user', content: frame },
};
const joined = { type: 'attachment', attachment: { type: 'queued_command', prompt: frame } };
const ended = {
  type: 'assistant',
  message: {
    role: 'assistant',
    content: [{ type: 'text', text: 'Filed.' }],
    stop_reason: 'end_turn',
  },
};

describe('whether the lead is at work on a board event', () => {
  it('is busy from a channel event that started or joined a turn until the turn ends', () => {
    for (const event of [started, joined]) {
      expect(state(lead([ended, event]))).toBe('busy');
      expect(state(lead([ended, event, ended]))).toBe('idle');
    }
  });

  it('is busy just after the supervisor queued an event', () => {
    const root = lead([ended]);
    const queue = join(root, 'board-queue');
    mkdirSync(queue);
    writeFileSync(join(queue, '1.md'), 'Bob answered\n');
    changedAt(queue, NOW - 5000);
    expect(state(root)).toBe('busy');
    expect(state(root, NOW + QUIET_MS)).toBe('idle');
  });
});
