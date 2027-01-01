/**
 * When a project's mounts are walked again, and what a read answers between
 * walks (`mount-scan-cache.ts`). The clock is injected; the walks are stubs
 * that count their calls and resolve when the test says so.
 */
import { describe, expect, it } from 'bun:test';
import { DriveHeldError } from '../src/held-drives.ts';
import type { ScanResult } from '../src/mount-reconcile.ts';
import { MountScanCache, RECONCILE_TTL_MS } from '../src/mount-scan-cache.ts';

const scan = (...keys: string[]): ScanResult => ({ present: new Set(keys), truncated: false });

/** A walk the test finishes by hand, counting how often it was started. */
function heldWalk() {
  let calls = 0;
  let finish: (s: ScanResult) => void = () => {};
  let current: () => boolean = () => true;
  const walk = (isCurrent: () => boolean) => {
    calls++;
    current = isCurrent;
    return new Promise<ScanResult>((resolve) => {
      finish = resolve;
    });
  };
  return {
    walk,
    calls: () => calls,
    finish: (s: ScanResult) => finish(s),
    current: () => current(),
  };
}

describe('MountScanCache', () => {
  it('trusts a walk for the TTL and no longer', () => {
    let clock = 0;
    const cache = new MountScanCache(() => clock);
    expect(cache.fresh('harborlight')).toBeUndefined();
    cache.walkSync('harborlight', () => scan('a'));
    expect(cache.fresh('harborlight')?.present.has('a')).toBe(true);
    clock += RECONCILE_TTL_MS;
    expect(cache.fresh('harborlight')).toBeUndefined();
  });

  it('makes a cold read wait for one walk, shared by every reader', async () => {
    const cache = new MountScanCache(() => 0);
    const w = heldWalk();
    const first = cache.ready('riverbend', w.walk);
    const second = cache.ready('riverbend', w.walk);
    w.finish(scan('tide.txt'));
    expect((await first).present.has('tide.txt')).toBe(true);
    expect((await second).present.has('tide.txt')).toBe(true);
    expect(w.calls()).toBe(1);
  });

  it('answers a stale read with the last walk and walks once behind it', async () => {
    let clock = 0;
    const cache = new MountScanCache(() => clock);
    cache.walkSync('riverbend', () => scan('old.txt'));
    clock += RECONCILE_TTL_MS;
    const w = heldWalk();
    // The walk has not finished, and both reads answer anyway.
    expect((await cache.ready('riverbend', w.walk)).present.has('old.txt')).toBe(true);
    expect((await cache.ready('riverbend', w.walk)).present.has('old.txt')).toBe(true);
    expect(w.calls()).toBe(1);
    w.finish(scan('new.txt'));
    await new Promise((r) => setImmediate(r));
    // Control: once it lands, a read inside the TTL answers the new walk.
    expect(cache.fresh('riverbend')?.present.has('new.txt')).toBe(true);
  });

  it('drops a walk that began before the mounts changed', async () => {
    const cache = new MountScanCache(() => 0);
    const w = heldWalk();
    const before = cache.ready('saltmarsh', w.walk);
    expect(w.current()).toBe(true);
    cache.forget('saltmarsh');
    // The walk is told, so it stops writing the registry.
    expect(w.current()).toBe(false);
    w.finish(scan('pre-mount.txt'));
    await before;
    expect(cache.fresh('saltmarsh')).toBeUndefined();
    // Control: a walk begun after the change does land.
    const after = heldWalk();
    const next = cache.ready('saltmarsh', after.walk);
    after.finish(scan('post-mount.txt'));
    await next;
    expect(cache.fresh('saltmarsh')?.present.has('post-mount.txt')).toBe(true);
  });

  it('supersedes a sliced walk when a walk in a turn runs', async () => {
    const cache = new MountScanCache(() => 0);
    const w = heldWalk();
    const read = cache.ready('harborlight', w.walk);
    cache.walkSync('harborlight', () => scan('newer.txt'));
    expect(w.current()).toBe(false);
    w.finish(scan('older.txt'));
    // The reader gets the newer walk, and so does the cache.
    expect((await read).present.has('newer.txt')).toBe(true);
    expect(cache.fresh('harborlight')?.present.has('newer.txt')).toBe(true);
  });

  it("leaves one project's walk alone when another's mounts change", async () => {
    const cache = new MountScanCache(() => 0);
    const w = heldWalk();
    const read = cache.ready('riverbend', w.walk);
    cache.forget('harborlight');
    expect(w.current()).toBe(true);
    w.finish(scan('tide.txt'));
    expect((await read).present.has('tide.txt')).toBe(true);
    expect(cache.fresh('riverbend')?.present.has('tide.txt')).toBe(true);
  });

  it('a failed cold walk fails its reader and the next read walks again', async () => {
    const cache = new MountScanCache(() => 0);
    await expect(
      cache.ready('saltmarsh', async () => Promise.reject(new Error('EACCES'))),
    ).rejects.toThrow('EACCES');
    const again = await cache.ready('saltmarsh', async () => scan('gauge.txt'));
    expect(again.present.has('gauge.txt')).toBe(true);
  });

  it('answers the last walk while the drive is held, and refuses with none', () => {
    let clock = 0;
    const cache = new MountScanCache(() => clock);
    const held = () => {
      throw new DriveHeldError();
    };
    expect(() => cache.walkSync('saltmarsh', held)).toThrow(DriveHeldError);
    cache.walkSync('saltmarsh', () => scan('old.txt'));
    clock += RECONCILE_TTL_MS;
    expect(cache.walkSync('saltmarsh', held).present.has('old.txt')).toBe(true);
    // And it is fresh again, so the reads after it start no walk.
    expect(cache.fresh('saltmarsh')?.present.has('old.txt')).toBe(true);
    // Not for a caller that has just found the last walk out of date.
    expect(() => cache.walkSync('saltmarsh', held, true)).toThrow(DriveHeldError);
    // Any other failure is still the caller's to see.
    expect(() =>
      cache.walkSync('saltmarsh', () => {
        throw new Error('EIO');
      }),
    ).toThrow('EIO');
  });

  it('lets a first walk land when a walk in a turn was refused beside it', async () => {
    const cache = new MountScanCache(() => 0);
    const w = heldWalk();
    const read = cache.ready('riverbend', w.walk);
    expect(() =>
      cache.walkSync('riverbend', () => {
        throw new DriveHeldError();
      }),
    ).toThrow(DriveHeldError);
    expect(w.current()).toBe(true);
    w.finish(scan('tide.txt'));
    expect((await read).present.has('tide.txt')).toBe(true);
  });

  it('a failed rewalk keeps answering the last walk', async () => {
    let clock = 0;
    const cache = new MountScanCache(() => clock);
    cache.walkSync('saltmarsh', () => scan('old.txt'));
    clock += RECONCILE_TTL_MS;
    const read = await cache.ready('saltmarsh', async () => Promise.reject(new Error('EIO')));
    expect(read.present.has('old.txt')).toBe(true);
    await new Promise((r) => setImmediate(r));
    expect(cache.fresh('saltmarsh')?.present.has('old.txt')).toBe(true);
  });
});
