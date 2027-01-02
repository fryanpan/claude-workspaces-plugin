/**
 * This machine's tailnet name, read from what `tailscale status --json`
 * prints. No test run asks the installed program: every server of the suite
 * is on loopback (`CW_TEST_BIND_HOST`), which no tailnet name reaches.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  HostNames,
  tailnetHostname,
  tailscaleHost,
  tailscaleHostLater,
} from '../src/public-host.ts';
import { syncWaits } from '../src/sync-waits.ts';

const status = (DNSName?: string): string => JSON.stringify({ Self: { DNSName } });

describe('tailscaleHost', () => {
  it('is the MagicDNS name without its closing dot', () => {
    expect(tailscaleHost([status('harborlight.tail.example.')])).toBe('harborlight.tail.example');
  });

  it('takes the first status that has a name, past one that is not JSON or has none', () => {
    const statuses = ['', 'not running', '{}', status(''), status('riverbend.tail.example.')];
    expect(tailscaleHost(statuses)).toBe('riverbend.tail.example');
  });

  it('is null when no installed binary names this machine', () => {
    expect(tailscaleHost([])).toBeNull();
    expect(tailscaleHost([status()])).toBeNull();
  });

  it('is not looked up in a test run', () => {
    expect(process.env.CW_TEST_BIND_HOST).toBeTruthy();
    expect(tailscaleHost()).toBeNull();
    expect(tailnetHostname()).toBeNull();
  });
});

describe('tailscaleHostLater', () => {
  const bindHost = process.env.CW_TEST_BIND_HOST;
  const dirs: string[] = [];
  afterEach(() => {
    process.env.CW_TEST_BIND_HOST = bindHost;
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  /** A stand-in program, and the permission to start one in a test run. */
  const program = (script: string): string => {
    process.env.CW_TEST_BIND_HOST = '';
    const dir = mkdtempSync(join(tmpdir(), 'tailnet-'));
    dirs.push(dir);
    const bin = join(dir, 'tailscale');
    writeFileSync(bin, `#!/bin/sh\n${script}\n`);
    chmodSync(bin, 0o755);
    return bin;
  };

  it('reads the name past a program that is not installed, holding nothing', async () => {
    const bin = program(`echo '${status('saltmarsh.tail.example.')}'`);
    syncWaits.drain();
    expect(await tailscaleHostLater([`${bin}-not-installed`, bin])).toBe('saltmarsh.tail.example');
    expect(syncWaits.drain().map((t) => t.label)).not.toContain('tailscale status');
  });

  it('is null when the program answers without a name', async () => {
    expect(await tailscaleHostLater([program('echo not running')])).toBeNull();
  });

  it('rejects when the program had to be stopped', async () => {
    const bin = program('exec sleep 60');
    await expect(tailscaleHostLater([bin], 50)).rejects.toThrow('did not finish');
  });

  it('is not looked up in a test run', async () => {
    const bin = program(`echo '${status('saltmarsh.tail.example.')}'`);
    process.env.CW_TEST_BIND_HOST = bindHost;
    expect(await tailscaleHostLater([bin])).toBeNull();
  });
});

describe('HostNames', () => {
  const MINUTE = 60_000;

  /** Names whose clock and background answers the test holds. */
  const rig = () => {
    let now = 1_000_000;
    let firstReads = 0;
    const asked: { answer: (name: string | null) => void; fail: () => void }[] = [];
    const names = new HostNames({
      tailnetNow: () => {
        firstReads++;
        return 'harborlight.tail.example';
      },
      tailnetLater: () =>
        new Promise((answer, reject) => {
          asked.push({ answer, fail: () => reject(new Error('stopped')) });
        }),
      lan: () => ['192.0.2.7'],
      now: () => now,
    });
    return {
      names,
      asked,
      firstReads: () => firstReads,
      pass: (ms: number) => {
        now += ms;
      },
      /** Let a settled answer be taken in. */
      settle: () => new Promise((r) => setImmediate(r)),
    };
  };

  it('waits for the program once, then answers from that reading for a minute', () => {
    const r = rig();
    expect(r.names.current()).toEqual({ tailnet: 'harborlight.tail.example', lan: ['192.0.2.7'] });
    r.pass(MINUTE - 1);
    r.names.current();
    expect(r.firstReads()).toBe(1);
    expect(r.asked).toHaveLength(0);
  });

  it('answers from the old reading while one new reading runs, then from the new one', async () => {
    const r = rig();
    r.names.current();
    r.pass(MINUTE);
    expect(r.names.current().tailnet).toBe('harborlight.tail.example');
    r.pass(MINUTE);
    expect(r.names.current().tailnet).toBe('harborlight.tail.example');
    expect(r.firstReads()).toBe(1);
    expect(r.asked).toHaveLength(1);

    r.asked[0]?.answer('riverbend.tail.example');
    await r.settle();
    expect(r.names.current().tailnet).toBe('riverbend.tail.example');
    expect(r.asked).toHaveLength(1);
  });

  it('drops the name when the program answers that there is none', async () => {
    const r = rig();
    r.names.current();
    r.pass(MINUTE);
    r.names.current();
    r.asked[0]?.answer(null);
    await r.settle();
    expect(r.names.current().tailnet).toBeNull();
  });

  it('keeps the name when the program never answered, and asks again a minute later', async () => {
    const r = rig();
    r.names.current();
    r.pass(MINUTE);
    r.names.current();
    r.asked[0]?.fail();
    await r.settle();
    expect(r.names.current().tailnet).toBe('harborlight.tail.example');
    expect(r.asked).toHaveLength(1);
    r.pass(MINUTE);
    r.names.current();
    expect(r.asked).toHaveLength(2);
  });
});
