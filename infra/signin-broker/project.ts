#!/usr/bin/env bun
/**
 * Switch one project's sign-in between the shared sign-in service and its own
 * copy of the Google client (README.md beside this file).
 *
 *   bun infra/signin-broker/project.ts <project> broker|google [--dry-run]
 *
 * `machine:deploy` never replaces a setting, so this does. It stages the new
 * way's settings, then the old way's removal, then applies both with one
 * restart. That order is safe to stop anywhere: with both set the server uses
 * the Google client, and says so in its log.
 *
 * Before it switches to the service it asks the running server whether it
 * knows the service at all (an older one would refuse to boot), whether a new
 * release is still on trial (the restart would end the trial and boot the one
 * before), and the service whether it is ready. Going back to Google asks
 * none of that, because it is what repairs a server that does not answer.
 * Afterwards it asks the server which way it uses. Accounts and sessions are
 * untouched either way: both lead to the same Google account id.
 *
 * Values go to `fly secrets import` on stdin. Nothing prints one; a dry run
 * reads none and changes nothing.
 */
import { SIGNIN_BROKER_ORIGIN } from '../../packages/server/src/auth/signin-broker-client.ts';
import type { TfOutputs } from '../cloudflare/outputs.ts';
import { PROJECT_NAME } from '../project-machine/deploy-plan.ts';
import {
  asCw,
  flyJson,
  flyOk,
  keychainHas,
  keychainRead,
  onMachine,
} from '../project-machine/mac-ops.ts';
import { macOutputs } from '../project-machine/mac-outputs.ts';
import { signInHost } from '../project-machine/settings.ts';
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

export interface ProjectIo {
  outputs: () => TfOutputs;
  has: (entry: string) => boolean;
  read: (entry: string) => string;
  /** The names of the app's Fly secrets. */
  secretNames: (app: string) => string[];
  /** `fly <args>`, `input` on stdin. Throws when it fails. */
  fly: (args: string[], input?: string) => void;
  /** The running server's answer to `ASK_SERVER`. Throws when unreachable. */
  ask: (app: string) => string;
  /** The machine's release state (`release-store.ts`). Throws when it has none. */
  releases: (app: string) => string;
  /** Does the sign-in service say it is ready? */
  brokerReady: () => Promise<boolean>;
  sleep: (ms: number) => Promise<void>;
  out: (s: string) => void;
}

/** How long a restarted server may take to say which way it uses. */
const CONFIRM_TRIES = 30;
const CONFIRM_WAIT_MS = 5_000;

/** Exit code: 0 switched (or would), 1 refused or not confirmed. */
export async function switchProject(
  project: string,
  way: Way,
  dryRun: boolean,
  io: ProjectIo,
): Promise<number> {
  const say = (s: string) => io.out(`[signin] ${s}\n`);
  const refuse = (why: string) => {
    say(`${why}. Nothing was changed.`);
    return 1;
  };
  if (!PROJECT_NAME.test(project)) return refuse(`${project} is not a project name`);
  const app = `cw-${project}`;
  const missing = entriesFor(way).filter((e) => !io.has(e));
  if (missing.length > 0) return refuse(`the Keychain has no ${missing.join(', ')}`);
  const found = signInHost(io.outputs(), project);
  if ('error' in found) return refuse(found.error);

  const running = attempt(() => wayOf(io.ask(app)));
  if (way === 'broker') {
    if (running === null) return refuse(`${app}'s server did not say which sign-in it uses`);
    if (running === 'too-old') {
      return refuse(
        `${app} runs a server older than the sign-in service; deploy or restart it first`,
      );
    }
    if (attempt(() => onTrial(io.releases(app))) === true) {
      return refuse(`${app} has a new release on trial; try again in a minute`);
    }
    if (!(await io.brokerReady())) return refuse(`${SIGNIN_BROKER_ORIGIN} is not ready`);
  }

  const { set, unset } = settingNames(way);
  const held = new Set(io.secretNames(app));
  const gone = unset.filter((n) => held.has(n));
  const what = `set ${set.join(', ')} for ${found.host}${gone.length ? `, remove ${gone.join(', ')}` : ''}, and restart ${app} once`;
  if (dryRun) {
    say(`would ${what}`);
    return 0;
  }
  say(what);
  const lines = [...valuesFor(way, found.host, io.read)].map(([n, v]) => `${n}=${v}\n`);
  io.fly(['secrets', 'import', '--app', app, '--stage'], lines.join(''));
  if (gone.length > 0) io.fly(['secrets', 'unset', ...gone, '--app', app, '--stage']);
  io.fly(['secrets', 'deploy', '--app', app]);

  if (running === 'none') {
    say(`done. ${app} has CW_SIGNIN off, so its sign-in is unchanged until that is set`);
    return 0;
  }
  for (let i = 0; i < CONFIRM_TRIES; i++) {
    if (i > 0) await io.sleep(CONFIRM_WAIT_MS);
    const now = attempt(() => wayOf(io.ask(app)));
    // A server older than the service can only be using Google.
    if (now === way || (way === 'google' && now === 'too-old')) {
      say(
        `done: ${app} says it signs in through ${way === 'broker' ? SIGNIN_BROKER_ORIGIN : 'Google directly'}`,
      );
      return 0;
    }
  }
  say(
    `the settings are in place, but ${app} has not said it uses them. Look at fly logs --app ${app}; to go back, run this again with ${way === 'broker' ? 'google' : 'broker'}`,
  );
  return 1;
}

/** Is a release installed that the machine has not yet made its current one? */
const onTrial = (state: string): boolean =>
  Boolean((JSON.parse(state) as { trial?: unknown } | null)?.trial);

/** A machine that is restarting answers nothing, which is not an error here. */
function attempt<T>(ask: () => T): T | null {
  try {
    return ask();
  } catch {
    return null;
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const [project, way, ...rest] = args.filter((a) => a !== '--dry-run');
  if (!project || !isWay(way) || rest.length > 0) {
    process.stderr.write(
      'usage: bun infra/signin-broker/project.ts <project> broker|google [--dry-run]\n',
    );
    process.exit(2);
  }
  switchProject(project, way, dryRun, {
    outputs: () => macOutputs('prod'),
    has: keychainHas,
    read: keychainRead,
    secretNames: (app) =>
      flyJson<{ Name?: string; name?: string }[]>(['secrets', 'list', '--app', app]).map(
        (s) => s.Name ?? s.name ?? '',
      ),
    fly: (a, input) => void flyOk(a, input === undefined ? {} : { input }),
    // As cw: the server answers no other user on its loopback.
    ask: (app) => onMachine(app, asCw(ASK_SERVER)),
    releases: (app) => onMachine(app, asCw('cat /data/releases/state.json')),
    brokerReady,
    sleep: (ms) => Bun.sleep(ms),
    out: (s) => process.stdout.write(s),
  }).then(
    (code) => process.exit(code),
    (e: unknown) => {
      process.stderr.write(`[signin] FAILED: ${e instanceof Error ? e.message : String(e)}\n`);
      process.exit(1);
    },
  );
}
