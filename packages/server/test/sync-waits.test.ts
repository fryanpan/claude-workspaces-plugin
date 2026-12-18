import { afterEach, describe, expect, it } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readDeploySource } from '../src/deploy-source.ts';
import { DiskDocStateStore } from '../src/doc-state/disk.ts';
import { statStampSync } from '../src/file-stamp.ts';
import { scanFolderPaths } from '../src/fs-scan.ts';
import { diffFiles } from '../src/git-diff.ts';
import { tailscaleHost, tailscaleStatuses } from '../src/public-host.ts';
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
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const tempDir = () => {
    const dir = mkdtempSync(join(tmpdir(), 'sync-waits-'));
    dirs.push(dir);
    return dir;
  };
  /** The labels `fn` alone records. */
  const labelsOf = (fn: () => unknown): string[] => {
    syncWaits.drain();
    fn();
    return syncWaits.drain().map((w) => w.label);
  };

  it('record every doc state store call', () => {
    const store = new DiskDocStateStore(tempDir());
    expect(labelsOf(() => store.write('d-1', new Uint8Array([1])))).toEqual(['doc state write']);
    expect(labelsOf(() => store.read('d-1'))).toEqual(['doc state read']);
    expect(labelsOf(() => store.has('d-1'))).toEqual(['doc state check']);
    expect(labelsOf(() => store.savedAt('d-1'))).toEqual(['doc state check']);
    expect(labelsOf(() => store.list())).toEqual(['doc state list']);
    expect(labelsOf(() => store.stageDelete('d-1'))).toEqual(['doc state move']);
    expect(labelsOf(() => store.unstageDelete('d-1'))).toEqual(['doc state move']);
    expect(labelsOf(() => store.move('d-1', 'live', 'archive'))).toEqual(['doc state move']);
    expect(labelsOf(() => store.dropStaged('d-1'))).toEqual(['doc state remove']);
    expect(labelsOf(() => store.remove('d-1'))).toEqual(['doc state remove']);
  });

  it('record the synchronous bound-file calls', () => {
    const dir = tempDir();
    const path = join(dir, 'Saltmarsh.md');
    const { guards } = boundFiles;
    expect(labelsOf(() => guards.mkdirSync(join(dir, 'sub')))).toEqual(['bound file write']);
    expect(labelsOf(() => guards.writeSync(path, 'tide', 'flush'))).toEqual(['bound file write']);
    expect(labelsOf(() => guards.readSync(path))).toEqual(['bound file read']);
    expect(labelsOf(() => guards.readBoundedSync(path, 100))).toEqual(['bound file read']);
    expect(labelsOf(() => guards.exists(path))).toEqual(['bound file check']);
    expect(labelsOf(() => guards.statSync(path))).toEqual(['bound file check']);
    expect(labelsOf(() => guards.statBigSync(path))).toEqual(['bound file check']);
    expect(labelsOf(() => guards.landsAllowedSync(path))).toEqual(['bound file check']);
    expect(labelsOf(() => statStampSync(path))).toEqual(['bound file check']);
  });

  it('record git under its subcommand and caller', () => {
    const dir = tempDir();
    // Outside any repository the server starts no git, so there is nothing to
    // record: an empty `.git` is enough for it to ask.
    mkdirSync(join(dir, '.git'));
    expect(labelsOf(() => diffFiles(dir, 'HEAD', null))).toContain('git diff (diff review)');
    expect(labelsOf(() => scanFolderPaths(dir))).toContain('git rev-parse (folder scan)');
    expect(labelsOf(() => readDeploySource(dir))).toContain('git describe (deploy source)');
  });

  it('record the tailscale lookup, which a test run does not make', () => {
    // A stand-in program, so this proves the same on a machine without
    // tailscale. No record is no start: `labelsOf` is the mark.
    const bin = join(tempDir(), 'tailscale');
    writeFileSync(bin, '#!/bin/sh\necho \'{"Self":{"DNSName":"saltmarsh.example."}}\'\n');
    chmodSync(bin, 0o755);
    let name: string | null = null;
    const lookUp = () => {
      name = tailscaleHost(tailscaleStatuses([`${bin}-not-installed`, bin]));
    };
    expect(labelsOf(lookUp)).toEqual([]);
    expect(name).toBeNull();

    const bindHost = process.env.CW_TEST_BIND_HOST;
    process.env.CW_TEST_BIND_HOST = '';
    try {
      expect(labelsOf(lookUp)).toEqual(['tailscale status']);
      expect<string | null>(name).toBe('saltmarsh.example');
    } finally {
      process.env.CW_TEST_BIND_HOST = bindHost;
    }
  });
});
