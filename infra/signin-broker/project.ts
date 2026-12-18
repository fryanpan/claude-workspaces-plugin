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
 * asks the service whether it accepts this board's secret. Going back to Google asks
 * none of that, because it is what repairs a server that does not answer.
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
  /** The machine's release state (`release-store.ts`). Throws when it has none. */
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
  const found = signInHost(io.outputs(), project);
  if ('error' in found) return refuse(found.error);

  const answer = attempt(() => io.ask(app)) ?? '';
  const running = wayOf(answer);
  if (way === 'broker') {
    if (running === null) return refuse(`${app}'s server did not say which sign-in it uses`);
    if (running === 'too-old') {
      return refuse(
        `${app} runs a server older than the sign-in service; deploy or restart it first`,
      );
    }
    const at = signInHostOf(answer);
    if (at !== null && at !== found.host) {
      return refuse(`${app} signs in at ${at}, not ${found.host}: set CW_SIGNIN_ORIGIN first`);
    }
    if (!isBoardHost(found.host)) return refuse(`the sign-in service does not serve ${found.host}`);
    const images = io.images(app);
    if (images.length === 0 || !images.every(io.imageKnows)) {
      return refuse(
        `${app}'s image predates the sign-in service, or is a commit this checkout does not have; run git fetch, or machine:deploy`,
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
  const values = valuesFor(way, found.host, io.read);
  if (way === 'broker') {
    const problem = await io.secretProblem(found.host, values.get('CW_SIGNIN_BROKER_SECRET') ?? '');
    if (problem) return refuse(problem);
  }
  say(what);
  const lines = [...values].map(([n, v]) => `${n}=${v}\n`);
  let step = `set ${set.join(', ')}`;
  try {
    io.fly(['secrets', 'import', '--app', app, '--stage'], lines.join(''));
    step = `remove ${gone.join(', ')}`;
    if (gone.length > 0) io.fly(['secrets', 'unset', ...gone, '--app', app, '--stage']);
    step = 'apply them';
    io.fly(['secrets', 'deploy', '--app', app]);
  } catch (e) {
    say(`Fly failed to ${step}: ${e instanceof Error ? e.message : String(e)}`);
    say(
      `Some changes may be staged, and ${app}'s next deploy applies them. Run this again to finish, or with ${way === 'broker' ? 'google' : 'broker'} to go back`,
    );
    return 1;
  }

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
