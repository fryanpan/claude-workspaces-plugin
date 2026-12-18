import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DiskDocStateStore } from '../src/doc-state/disk.ts';
import { diffFiles } from '../src/git-diff.ts';
import { boundFiles } from '../src/slow-fs.ts';
import { SyncWaits, gitWait, syncWaits, waitsClause } from '../src/sync-waits.ts';

/** A recorder on a clock the test moves. */
function recorder() {
  let t = 0;
  const waits = new SyncWaits(() => t);
  const hold = (ms: number) => () => {
    t += ms;
  };
  return { waits, hold };
}

describe('SyncWaits', () => {
  it('adds up the calls of one label and forgets them once read', () => {
    const { waits, hold } = recorder();
    waits.time('bound file read', hold(3));
    waits.time('bound file read', hold(4));
    expect(waits.drain()).toEqual([{ label: 'bound file read', ms: 7, count: 2 }]);
    expect(waits.drain()).toEqual([]);
  });

  it('puts the label that held the loop longest first, by total', () => {
    const { waits, hold } = recorder();
    waits.time('doc state write', hold(50));
    for (let i = 0; i < 10; i++) waits.time('events log append', hold(9));
    expect(waits.drain().map((w) => w.label)).toEqual(['events log append', 'doc state write']);
  });

  it('returns what the call returned, and records one that threw', () => {
    const { waits, hold } = recorder();
    expect(waits.time('doc state read', () => 'bytes')).toBe('bytes');
    waits.drain();
    expect(() =>
      waits.time('doc state read', () => {
        hold(20)();
        throw new Error('EIO');
      }),
    ).toThrow('EIO');
    waits.time('doc state read', hold(5));
    expect(waits.drain()).toEqual([{ label: 'doc state read', ms: 25, count: 2 }]);
  });

  it('counts a call made inside another one once, under the outer label', () => {
    const { waits, hold } = recorder();
    waits.time('bound file read', () => waits.time('bound file check', hold(8)));
    expect(waits.drain()).toEqual([{ label: 'bound file read', ms: 8, count: 1 }]);
  });
});

describe('gitWait', () => {
  it('names the subcommand past any leading options', () => {
    expect(gitWait(['--literal-pathspecs', 'ls-files', '--', 'Riverbend.md'], 'provenance')).toBe(
      'git ls-files (provenance)',
    );
  });

  it('never prints an argument it does not know', () => {
    expect(gitWait(['-C', '/home/alice/harborlight', 'status'], 'deploy')).toBe('git (deploy)');
  });
});

describe('waitsClause', () => {
  it('names one long child process with its time', () => {
    expect(waitsClause([{ label: 'git status (doc copies)', ms: 1_910, count: 1 }], 1_950)).toBe(
      'waited on: git status (doc copies) 1.9s',
    );
  });

  it('shows many short waits as a total and a count', () => {
    expect(waitsClause([{ label: 'bound file check', ms: 1_200, count: 400 }], 1_300)).toBe(
      'waited on: bound file check 1.2s in 400 calls',
    );
  });

  it('names at most three labels and counts the rest', () => {
    const clause = waitsClause(
      [
        { label: 'doc state read', ms: 400, count: 1 },
        { label: 'doc state write', ms: 300, count: 1 },
        { label: 'doc state list', ms: 200, count: 1 },
        { label: 'doc state move', ms: 100, count: 1 },
      ],
      1_000,
    );
    expect(clause).toBe(
      'waited on: doc state read 400ms, doc state write 300ms, doc state list 200ms, +1 more',
    );
  });

  it('says how much of the block no recorded call explains', () => {
    expect(waitsClause([{ label: 'events log append', ms: 12, count: 3 }], 1_812)).toBe(
      'waited on: events log append 12ms in 3 calls, leaving 1.8s in no recorded call',
    );
  });

  it('treats calls under a millisecond as nothing recorded', () => {
    const nothing = 'no recorded child process or file call ran for 1ms or more';
    expect(waitsClause([], 1_800)).toBe(nothing);
    expect(waitsClause([{ label: 'bound file check', ms: 0.2, count: 9 }], 1_800)).toBe(nothing);
  });
});

describe('the call sites', () => {
  it('record git, a bound file and the doc state store under their labels', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sync-waits-'));
    try {
      syncWaits.drain();
      const store = new DiskDocStateStore(dir);
      store.write('d-1', new Uint8Array([1, 2]));
      expect(store.read('d-1')).toEqual(new Uint8Array([1, 2]));
      expect(boundFiles.guards.exists(join(dir, 'Saltmarsh.md'))).toBe(false);
      diffFiles(dir, 'HEAD', null);
      const labels = syncWaits.drain().map((w) => w.label);
      expect(labels).toContain('doc state write');
      expect(labels).toContain('doc state read');
      expect(labels).toContain('bound file check');
      expect(labels).toContain('git diff (diff review)');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
