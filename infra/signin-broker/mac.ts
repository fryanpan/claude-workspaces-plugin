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
 * The edit is made to a copy, which replaces the plist only once it reads
 * back right, so a failed edit leaves the plist as it was. Before switching to
 * the service it asks the running server whether it knows the service, and the
 * service whether it is ready. Going back asks neither, as in `project.ts`.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { keychainHas, keychainRead } from '../project-machine/mac-ops.ts';
import { ONE_ADDRESS } from './src/request.ts';
import {
  ASK_SERVER,
  type Way,
  brokerReady,
  entriesFor,
  isWay,
  settingNames,
  valuesFor,
  wayOf,
} from './way.ts';

const LABEL = 'com.fryanpan.claude-workspaces';

export interface MacIo {
  has: (entry: string) => boolean;
  read: (entry: string) => string;
  /** One environment variable in the plist, or null. */
  get: (name: string) => string | null;
  /** PlistBuddy on a copy of the plist, `commands` on stdin. */
  draft: (commands: string) => { status: number; get: (name: string) => string | null };
  /** Put the copy in the plist's place, or throw it away. */
  keep: () => void;
  drop: () => void;
  ask: () => string;
  brokerReady: () => Promise<boolean>;
  out: (s: string) => void;
}

/** Exit code: 0 edited (or would), 1 refused. */
export async function switchMac(
  way: Way,
  dryRun: boolean,
  plist: string,
  io: MacIo,
): Promise<number> {
  const say = (s: string) => io.out(`[signin] ${s}\n`);
  const missing = entriesFor(way).filter((e) => !io.has(e));
  if (missing.length > 0) {
    say(`the Keychain has no ${missing.join(', ')}. Nothing was changed.`);
    return 1;
  }
  if (way === 'broker') {
    const running = wayOf(io.ask());
    if (running === null || running === 'too-old') {
      say(
        'the running server does not know the sign-in service; deploy first. Nothing was changed.',
      );
      return 1;
    }
    if (!(await io.brokerReady())) {
      say('the sign-in service is not ready. Nothing was changed.');
      return 1;
    }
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
  const draft = io.draft(`${commands.join('\n')}\n`);
  const wrong = [...values].filter(([n, v]) => draft.get(n) !== v).map(([n]) => n);
  const left = gone.filter((n) => draft.get(n) !== null);
  if (draft.status !== 0 || wrong.length > 0 || left.length > 0) {
    io.drop();
    say(`the edit did not take (${[...wrong, ...left].join(', ')}). Nothing was changed.`);
    return 1;
  }
  io.keep();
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
  const copy = `${plist}.signin-draft`;
  const buddy = (file: string, commandArgs: string[], input?: string) =>
    spawnSync('/usr/libexec/PlistBuddy', [...commandArgs, file], {
      encoding: 'utf8',
      ...(input === undefined ? {} : { input }),
    });
  const getFrom = (file: string) => (name: string) => {
    const r = buddy(file, ['-c', `Print :EnvironmentVariables:${name}`]);
    return r.status === 0 ? r.stdout.replace(/\n$/, '') : null;
  };
  switchMac(way, dryRun, plist, {
    has: keychainHas,
    read: keychainRead,
    get: getFrom(plist),
    draft: (commands) => {
      copyFileSync(plist, copy);
      // It holds a secret from here on.
      chmodSync(copy, 0o600);
      return { status: buddy(copy, [], commands).status ?? 1, get: getFrom(copy) };
    },
    keep: () => {
      chmodSync(copy, 0o600);
      renameSync(copy, plist);
    },
    drop: () => rmSync(copy, { force: true }),
    ask: () => spawnSync('/bin/sh', ['-c', ASK_SERVER], { encoding: 'utf8' }).stdout ?? '',
    brokerReady,
    out: (s) => process.stdout.write(s),
  }).then(
    (code) => process.exit(code),
    (e: unknown) => {
      rmSync(copy, { force: true });
      process.stderr.write(`[signin] FAILED: ${e instanceof Error ? e.message : String(e)}\n`);
      process.exit(1);
    },
  );
}
