/**
 * `mac.ts`, which switches the Mac's own server between the shared sign-in
 * service and its own Google client. The Keychain, PlistBuddy and the server
 * are fakes.
 */
import { describe, expect, it } from 'bun:test';
import { type MacIo, readArgs, switchMac } from '../../../infra/signin-broker/mac.ts';
import { brokerSecretFor } from '../src/auth/signin-broker-client.ts';
import { ENTRIES, HOST, MASTER, says } from './signin-broker-command-fixtures.ts';

describe('mac.ts', () => {
  function world(env: Record<string, string>, opts: Partial<MacIo> & { broken?: boolean } = {}) {
    const plist = new Map(Object.entries(env));
    let copy = new Map<string, string>();
    const edits: string[] = [];
    let printed = '';
    const io: MacIo = {
      has: (e) => e in ENTRIES,
      read: (e) => ENTRIES[e] ?? '',
      get: (n) => plist.get(n) ?? null,
      ask: () => says('client'),
      brokerReady: async () => true,
      secretProblem: async () => null,
      draft: (commands) => {
        edits.push(commands);
        copy = new Map(plist);
        for (const line of commands.split('\n')) {
          const name = /:EnvironmentVariables:(\w+)/.exec(line)?.[1] ?? '';
          if (line.startsWith('Delete')) copy.delete(name);
          // A broken edit removes what it should and adds nothing.
          if (line.startsWith('Add') && !opts.broken)
            copy.set(name, /string "(.*)"$/.exec(line)?.[1] ?? '');
        }
        return { status: 0, get: (n) => copy.get(n) ?? null };
      },
      keep: () => {
        plist.clear();
        for (const [n, v] of copy) plist.set(n, v);
      },
      drop: () => copy.clear(),
      out: (s) => {
        printed += s;
      },
      ...opts,
    };
    const run = (way: 'broker' | 'google', dryRun = false) =>
      switchMac(way, dryRun, '/fixture.plist', io);
    return { run, plist, edits, printed: () => printed };
  }
  const before = {
    CW_SIGNIN: 'better-auth',
    CW_GOOGLE_CLIENT_ID: 'old-client-Harborlight',
    CW_GOOGLE_CLIENT_SECRET: 'old-secret-Harborlight',
  };

  it('moves the plist over and back, and prints the restart but no value', async () => {
    const w = world(before);
    expect(await w.run('broker')).toBe(0);
    const secret = brokerSecretFor(MASTER, 'workspaces.fryanpan.com');
    expect(Object.fromEntries(w.plist)).toEqual({
      CW_SIGNIN: 'better-auth',
      CW_SIGNIN_BROKER_SECRET: secret,
    });
    expect(await w.run('google')).toBe(0);
    expect(Object.fromEntries(w.plist)).toEqual(before);
    expect(w.printed()).toContain('launchctl bootstrap');
    for (const value of [secret, MASTER, before.CW_GOOGLE_CLIENT_SECRET]) {
      expect(w.printed()).not.toContain(value);
    }
  });

  it('edits nothing on a dry run, or before the server and the service are ready for it', async () => {
    const dry = world(before);
    expect([await dry.run('broker', true), dry.edits.length]).toEqual([0, 0]);
    for (const opts of [
      { ask: () => says() },
      { ask: () => '' },
      { brokerReady: async () => false },
      { secretProblem: async () => 'the service refuses it' },
      { ask: () => says('client', `https://${HOST}`) },
    ]) {
      const w = world(before, opts);
      expect([await w.run('broker'), w.edits.length]).toEqual([1, 0]);
    }
  });

  it('says so when sign-in is off, and where the secret will work', async () => {
    const w = world(before, { ask: () => says(null) });
    expect(await w.run('broker')).toBe(0);
    expect(w.printed()).toContain('CW_SIGNIN is off here');
  });

  it('refuses a command line it does not know, so a mistyped dry run edits nothing', () => {
    expect(readArgs(['broker', '--dry-run'])).toEqual({ way: 'broker', dryRun: true });
    expect(readArgs(['google', '--plist', '/a.plist'])).toEqual({
      way: 'google',
      dryRun: false,
      plist: '/a.plist',
    });
    for (const argv of [
      [],
      ['broker', '--dryrun'],
      ['--dry-run', 'broker'],
      ['broker', 'google'],
      ['broker', '--plist'],
      ['broker', '--plist', '--dry-run'],
    ]) {
      expect(readArgs(argv)).toBeNull();
    }
  });

  it('goes back whatever the server and the service answer', async () => {
    const w = world(
      { CW_SIGNIN_BROKER_SECRET: 'fixture' },
      { ask: () => '', brokerReady: async () => false },
    );
    expect(await w.run('google')).toBe(0);
    expect([...w.plist.keys()].sort()).toEqual(['CW_GOOGLE_CLIENT_ID', 'CW_GOOGLE_CLIENT_SECRET']);
  });

  it('leaves the plist as it was when the edit did not take', async () => {
    const w = world(before, { broken: true });
    expect(await w.run('broker')).toBe(1);
    expect(Object.fromEntries(w.plist)).toEqual(before);
    expect(w.printed()).toContain('Nothing was changed');
    expect(w.printed()).not.toContain('launchctl');
  });
});
