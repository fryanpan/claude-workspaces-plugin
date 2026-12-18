#!/usr/bin/env bun
/**
 * The sign-in service's three secrets, from the Mac's Keychain to where its
 * deploy reads them (README.md beside this file).
 *
 *   bun infra/signin-broker/keys.ts make-master [--dry-run]
 *   bun infra/signin-broker/keys.ts send [--dry-run]
 *
 * `make-master` makes the master key once, in the Keychain. `send` writes the
 * Google client and the master key to the GitHub environment
 * `cloudflare-prod`, which only a run on main can read. It asks GitHub first
 * that this is still so, and writes nothing otherwise.
 *
 * Each value goes to `gh secret set` on stdin: never an argument, a file or a
 * printed line. Not `bun run cf:app-secrets`, whose Terraform state holds the
 * values it writes. A dry run reads no value and writes nothing.
 */
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { CI_ENVIRONMENT, CI_REPO } from '../../packages/server/src/provisioning/github-ci.ts';
import { keychainCreate, keychainHas, keychainRead } from '../project-machine/mac-ops.ts';
import { BROKER_MASTER_ENTRY } from '../project-machine/settings.ts';

export interface Sent {
  /** The Keychain entry, as a secret card stores it. */
  entry: string;
  /** The secret in `cloudflare-prod`, which the workflow hands to deploy.ts. */
  github: string;
  /** The Worker's own name for it. */
  worker: string;
  shape: RegExp;
}

export const SENT: readonly Sent[] = [
  {
    entry: 'signin-broker-google-client-id',
    github: 'SIGNIN_BROKER_GOOGLE_CLIENT_ID',
    worker: 'GOOGLE_CLIENT_ID',
    shape: /^[A-Za-z0-9-]+\.apps\.googleusercontent\.com$/,
  },
  {
    entry: 'signin-broker-google-client-secret',
    github: 'SIGNIN_BROKER_GOOGLE_CLIENT_SECRET',
    worker: 'GOOGLE_CLIENT_SECRET',
    shape: /^[\x21-\x7e]{16,256}$/,
  },
  {
    entry: BROKER_MASTER_ENTRY,
    github: 'SIGNIN_BROKER_MASTER_KEY',
    worker: 'MASTER_KEY',
    shape: /^[A-Za-z0-9_-]{43,}$/,
  },
];

/** Why a value cannot be what its name says, without quoting it, or null. */
export const badValue = (s: Sent, value: string): string | null =>
  s.shape.test(value) ? null : `${s.github} does not look like one`;

export interface KeysIo {
  has: (entry: string) => boolean;
  read: (entry: string) => string;
  create: (entry: string, value: string) => void;
  random: () => string;
  /** `gh <args>`, `input` on stdin. */
  gh: (args: string[], input?: string) => { status: number; stdout: string; stderr: string };
  out: (s: string) => void;
}

const USAGE = 'usage: bun infra/signin-broker/keys.ts make-master|send [--dry-run]\n';

/** Exit code: 0 done, 1 refused or failed, 2 bad usage. */
export function keys(argv: string[], io: KeysIo): number {
  const [command, ...flags] = argv;
  const dryRun = flags.includes('--dry-run');
  if (flags.some((f) => f !== '--dry-run')) {
    io.out(USAGE);
    return 2;
  }
  if (command === 'make-master') return makeMaster(io, dryRun);
  if (command === 'send') return send(io, dryRun);
  io.out(USAGE);
  return 2;
}

function makeMaster(io: KeysIo, dryRun: boolean): number {
  if (io.has(BROKER_MASTER_ENTRY)) {
    io.out(`The Keychain already has ${BROKER_MASTER_ENTRY}; it stays as it is.\n`);
    return 0;
  }
  if (dryRun) {
    io.out(`Would make ${BROKER_MASTER_ENTRY} in the Keychain: 32 random bytes.\n`);
    return 0;
  }
  io.create(BROKER_MASTER_ENTRY, io.random());
  io.out(`Made ${BROKER_MASTER_ENTRY} in the Keychain.\n`);
  return 0;
}

function send(io: KeysIo, dryRun: boolean): number {
  const missing = SENT.filter((s) => !io.has(s.entry)).map((s) => s.entry);
  if (missing.length > 0) {
    io.out(`The Keychain has no ${missing.join(', ')}. Nothing was written.\n`);
    return 1;
  }
  const open = environmentProblem(io);
  if (open) {
    io.out(`${open}. Nothing was written.\n`);
    return 1;
  }
  if (dryRun) {
    for (const s of SENT) io.out(`Would set ${s.github} in ${CI_ENVIRONMENT} from ${s.entry}.\n`);
    return 0;
  }
  // Every value is read and checked before the first is sent.
  const values = SENT.map((s) => ({ s, value: io.read(s.entry).trim() }));
  const bad = values.flatMap(({ s, value }) => badValue(s, value) ?? []);
  if (bad.length > 0) {
    io.out(`${bad.join('; ')}. Nothing was written.\n`);
    return 1;
  }
  for (const { s, value } of values) {
    const args = ['secret', 'set', s.github, '--repo', CI_REPO, '--env', CI_ENVIRONMENT];
    const r = io.gh(args, value);
    if (r.status !== 0) {
      io.out(`gh secret set ${s.github} failed: ${r.stderr.trim()}\n`);
      return 1;
    }
    io.out(`Set ${s.github} in ${CI_ENVIRONMENT}.\n`);
  }
  return 0;
}

/** Null when only `main` may deploy to the environment, else what is wrong. */
function environmentProblem(io: KeysIo): string | null {
  const base = `repos/${CI_REPO}/environments/${CI_ENVIRONMENT}`;
  const policy = read(io, base, (body) => {
    const p = (body as { deployment_branch_policy?: Record<string, unknown> | null })
      .deployment_branch_policy;
    return p?.custom_branch_policies === true && p.protected_branches !== true;
  });
  const main = read(io, `${base}/deployment-branch-policies`, (body) => {
    const found = (body as { branch_policies?: { name?: unknown; type?: unknown }[] })
      .branch_policies;
    return (
      found?.length === 1 && found[0]?.name === 'main' && (found[0].type ?? 'branch') === 'branch'
    );
  });
  if (policy === null || main === null)
    return `Could not read ${CI_ENVIRONMENT}'s rules from GitHub`;
  return policy && main ? null : `${CI_ENVIRONMENT} must allow deployments from main alone`;
}

function read(io: KeysIo, path: string, judge: (body: unknown) => boolean): boolean | null {
  const r = io.gh(['api', path]);
  if (r.status !== 0) return null;
  try {
    return judge(JSON.parse(r.stdout));
  } catch {
    return null;
  }
}

if (import.meta.main) {
  process.exit(
    keys(process.argv.slice(2), {
      has: keychainHas,
      read: keychainRead,
      create: keychainCreate,
      random: () => randomBytes(32).toString('base64url'),
      gh: (args, input) => {
        const r = spawnSync('gh', args, {
          encoding: 'utf8',
          ...(input === undefined ? {} : { input }),
        });
        return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
      },
      out: (s) => process.stdout.write(s),
    }),
  );
}
