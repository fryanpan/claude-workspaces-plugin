#!/usr/bin/env bun
/**
 * The same switch for the Mac's own server, whose settings are its launchd
 * agent's environment.
 *
 *   bun infra/signin-broker/mac.ts broker|google [--plist <path>] [--dry-run]
 *
 * It edits the agent's plist and restarts nothing: the two `launchctl` lines
 * that make launchd read the file again are printed for whoever runs it. The
 * values reach PlistBuddy on stdin, because its arguments would show in `ps`.
 * Before it changes anything it asks the running server whether it knows the
 * sign-in service, as `project.ts` does.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { keychainHas, keychainRead } from '../project-machine/mac-ops.ts';
import { ONE_ADDRESS } from './src/request.ts';
import { ASK_SERVER, type Way, entriesFor, isWay, settingNames, valuesFor, wayOf } from './way.ts';

const LABEL = 'com.fryanpan.claude-workspaces';

export interface MacIo {
  has: (entry: string) => boolean;
  read: (entry: string) => string;
  /** PlistBuddy on the plist, `commands` on stdin. Its exit status. */
  edit: (commands: string) => number;
  /** One environment variable in the plist, or null. */
  get: (name: string) => string | null;
  ask: () => string;
  out: (s: string) => void;
}

/** Exit code: 0 edited (or would), 1 refused. */
export function switchMac(way: Way, dryRun: boolean, plist: string, io: MacIo): number {
  const say = (s: string) => io.out(`[signin] ${s}\n`);
  const missing = entriesFor(way).filter((e) => !io.has(e));
  if (missing.length > 0) {
    say(`the Keychain has no ${missing.join(', ')}. Nothing was changed.`);
    return 1;
  }
  const running = wayOf(io.ask());
  if (running === null || running === 'too-old') {
    say('the running server does not know the sign-in service; deploy first. Nothing was changed.');
    return 1;
  }
  const { set, unset } = settingNames(way);
  const gone = unset.filter((n) => io.get(n) !== null);
  const what = `set ${set.join(', ')}${gone.length ? ` and remove ${gone.join(', ')}` : ''} in ${plist}`;
  if (dryRun) {
    say(`would ${what}`);
    return 0;
  }
  const values = valuesFor(way, ONE_ADDRESS, io.read);
  const at = (name: string) => `:EnvironmentVariables:${name}`;
  // PlistBuddy reads a double-quoted value as it stands but for these two.
  const quoted = (v: string) => `"${v.replace(/[\\"]/g, '\\$&')}"`;
  const commands = [
    ...[...values.keys()].filter((n) => io.get(n) !== null).map((n) => `Delete ${at(n)}`),
    ...[...values].map(([n, v]) => `Add ${at(n)} string ${quoted(v)}`),
    ...gone.map((n) => `Delete ${at(n)}`),
    'Save',
    'Exit',
  ];
  const status = io.edit(`${commands.join('\n')}\n`);
  const wrong = [...values].filter(([n, v]) => io.get(n) !== v).map(([n]) => n);
  const left = gone.filter((n) => io.get(n) !== null);
  if (status !== 0 || wrong.length > 0 || left.length > 0) {
    say(
      `the plist does not hold what it should (${[...wrong, ...left].join(', ')}); do not restart`,
    );
    return 1;
  }
  say(what.replace(/^set/, 'done: set'));
  say('now make launchd read it again:');
  io.out(`launchctl bootout gui/$(id -u)/${LABEL}\n`);
  io.out(`launchctl bootstrap gui/$(id -u) "${plist}"\n`);
  return 0;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const at = args.indexOf('--plist');
  const named = at >= 0 ? args[at + 1] : undefined;
  const plist = named ?? join(homedir(), 'Library/LaunchAgents', `${LABEL}.plist`);
  const way = args[0];
  if (!isWay(way) || (at >= 0 && !named) || !existsSync(plist)) {
    process.stderr.write(
      'usage: bun infra/signin-broker/mac.ts broker|google [--plist <path>] [--dry-run]\n',
    );
    process.exit(2);
  }
  const buddy = (commandArgs: string[], input?: string) =>
    spawnSync('/usr/libexec/PlistBuddy', [...commandArgs, plist], {
      encoding: 'utf8',
      ...(input === undefined ? {} : { input }),
    });
  process.exit(
    switchMac(way, dryRun, plist, {
      has: keychainHas,
      read: keychainRead,
      edit: (commands) => {
        // It holds a secret from here on.
        chmodSync(plist, 0o600);
        return buddy([], commands).status ?? 1;
      },
      get: (name) => {
        const r = buddy(['-c', `Print :EnvironmentVariables:${name}`]);
        return r.status === 0 ? r.stdout.replace(/\n$/, '') : null;
      },
      ask: () => spawnSync('/bin/sh', ['-c', ASK_SERVER], { encoding: 'utf8' }).stdout ?? '',
      out: (s) => process.stdout.write(s),
    }),
  );
}
