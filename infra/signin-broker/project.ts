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
 * knows the service at all (an older one would refuse to boot), checks the
 * same of the image the machine falls back to, and that no new release is on
 * trial (the restart would end the trial and boot the one before). Then it
 * asks the service whether it accepts this board's secret. Going back to Google
 * needs none of that, nor Terraform's outputs, because it is what repairs a
 * server that does not answer.
 * Afterwards it asks the server which way it uses. Accounts and sessions are
 * untouched either way: both lead to the same Google account id.
 *
 * Values go to `fly secrets import` on stdin. Nothing prints one; a dry run
 * reads none and changes nothing.
 */
import { SIGNIN_BROKER_ORIGIN } from '../../packages/server/src/auth/signin-broker-client.ts';
import { isBoardHost } from '../board-router-worker/board-host.ts';
import type { TfOutputs } from '../cloudflare/outputs.ts';
import { PROJECT_NAME } from '../project-machine/deploy-plan.ts';
import { machines } from '../project-machine/deploy.ts';
import {
  asCw,
  flyJson,
  flyOk,
  keychainHas,
  keychainRead,
  onMachine,
} from '../project-machine/mac-ops.ts';
import { macOutputs } from '../project-machine/mac-outputs.ts';
import { imageKnowsService, signInHost } from '../project-machine/settings.ts';
import {
  ASK_SERVER,
  type Way,
  brokerReady,
  entriesFor,
  isWay,
  secretProblem,
  settingNames,
  signInHostOf,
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
  /** Start the app's stopped machines: an update leaves a crashed one stopped. */
  start: (app: string) => void;
  /** The machine's release state (`release-store.ts`), `null` when it has none. */
  releases: (app: string) => string;
  /** The commits the app's machines' images were built from. */
  images: (app: string) => string[];
  /** Can an image built from this commit sign in through the service? */
  imageKnows: (commit: string) => boolean;
  /** Why the service would refuse this board's secret, or null. */
  secretProblem: (host: string, secret: string) => Promise<string | null>;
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

  // The board's address: what its secret is for. The Google client needs none.
  let host = '';
  let off = false;
  if (way === 'broker') {
    const answer = attempt(() => io.ask(app)) ?? '';
    const running = wayOf(answer);
    off = running === 'none';
    const found = signInHost(io.outputs(), project);
    if ('error' in found) return refuse(found.error);
    host = found.host;
    if (running === null) return refuse(`${app}'s server did not say which sign-in it uses`);
    if (running === 'too-old') {
      return refuse(
        `${app} runs a server older than the sign-in service; deploy or restart it first`,
      );
    }
    const at = signInHostOf(answer);
    if (at !== null && at !== host) {
      return refuse(`${app} signs in at ${at}, not ${host}: set CW_SIGNIN_ORIGIN first`);
    }
    if (!isBoardHost(host)) return refuse(`the sign-in service does not serve ${host}`);
    const images = io.images(app);
    if (images.length === 0 || !images.every(io.imageKnows)) {
      return refuse(
        `${app}'s image predates the sign-in service, or is a commit this checkout does not have; run git fetch, or machine:deploy`,
      );
    }
    const trial = attempt(() => onTrial(io.releases(app)));
    if (trial === null) return refuse(`could not read ${app}'s release state`);
    if (trial) {
      return refuse(`${app} has a new release on trial; try again in a minute`);
    }
    if (!(await io.brokerReady())) return refuse(`${SIGNIN_BROKER_ORIGIN} is not ready`);
  }

  const { set, unset } = settingNames(way);
  const held = attempt(() => io.secretNames(app));
  if (held === null) {
    if (way === 'broker') return refuse(`could not list ${app}'s settings`);
    say(
      `could not list ${app}'s settings, so ${unset.join(', ')} stays if it is there. The server uses the Google client when both are set; run this again later to remove it`,
    );
  }
  const gone = unset.filter((n) => held?.includes(n));
  const what = `set ${set.join(', ')}${host ? ` for ${host}` : ''}${gone.length ? `, remove ${gone.join(', ')}` : ''}, and restart ${app} once`;
  if (dryRun) {
    say(`would ${what}`);
    return 0;
  }
  const values = valuesFor(way, host, io.read);
  if (way === 'broker') {
    const problem = await io.secretProblem(host, values.get('CW_SIGNIN_BROKER_SECRET') ?? '');
    if (problem) return refuse(problem);
  }
  say(what);
  const lines = [...values].map(([n, v]) => `${n}=${v}\n`);
  let step = `set ${set.join(', ')}`;
  try {
    io.fly(['secrets', 'import', '--app', app, '--stage'], lines.join(''));
    step = `remove ${gone.join(', ')}`;
    if (gone.length > 0) {
      try {
        io.fly(['secrets', 'unset', ...gone, '--app', app, '--stage']);
      } catch (e) {
        // The Google client wins when both are set, so the way back goes on.
        if (way === 'broker') throw e;
        say(`could not ${step}; that is harmless. Run this again later to remove it`);
      }
    }
    step = 'apply them';
    io.fly(['secrets', 'deploy', '--app', app]);
    step = 'start its machine';
    io.start(app);
  } catch (e) {
    say(`Fly failed to ${step}: ${e instanceof Error ? e.message : String(e)}`);
    say(
      `Some changes may be staged, and ${app}'s next deploy applies them. Run this again to finish, or with ${way === 'broker' ? 'google' : 'broker'} to go back`,
    );
    return 1;
  }

  const signInOff = () => {
    say(`done. ${app} has CW_SIGNIN off, so neither way is used until that is set`);
    if (host) say(`the secret works only while it signs in at ${host}`);
    return 0;
  };
  if (off) return signInOff();
  for (let i = 0; i < CONFIRM_TRIES; i++) {
    if (i > 0) await io.sleep(CONFIRM_WAIT_MS);
    const now = attempt(() => wayOf(io.ask(app)));
    if (now === 'none' && way === 'google') return signInOff();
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

/** A machine that never took a release has no file; any other failure is one. */
const READ_RELEASES =
  'if [ -e /data/releases/state.json ]; then cat /data/releases/state.json; else echo null; fi';

/** Is a release installed that the machine has not yet made its current one? */
function onTrial(state: string): boolean {
  // `fly ssh` may print lines of its own before the file.
  const lines = state.split(/\r?\n/);
  const from = lines.findIndex((l) => /^(\{|null$)/.test(l));
  return Boolean((JSON.parse(lines.slice(from).join('\n')) as { trial?: unknown } | null)?.trial);
}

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
    start: (app) => {
      for (const m of machines(app)) {
        if (m.state === 'stopped') flyOk(['machine', 'start', m.id, '--app', app]);
      }
    },
    releases: (app) => onMachine(app, asCw(READ_RELEASES)),
    images: (app) => machines(app).map((m) => m.imageTag),
    imageKnows: (commit) => imageKnowsService(commit),
    secretProblem: (host, secret) => secretProblem(host, secret),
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
