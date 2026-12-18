#!/usr/bin/env bun
/**
 * Create or update one project's Fly machine and everything it needs.
 *
 *   bun run machine:deploy --project <name> [--dry-run] [--ref <commit>]
 *       [--region sjc] [--memory 512] [--volume-gb 1] [--tunnel quick|named]
 *       [--lead-board <boardId>] [--seed-board <name> [--seed-owner-only]]
 *       [--github-deploy-key <keychain entry>] [--refresh-lead]
 *       [--claude-token <label>]
 *       [--push-repo <owner/name>]... [--refresh-push-keys]
 *       [--refresh-tunnel-token] [--tf-env prod|staging] [--no-terraform-outputs]
 *
 * A project machines.json lists takes that entry's tunnel, memory, lead
 * board, push repos and seed board (`listedArgs`): a flag left out is
 * filled in, and one that differs is refused.
 *
 * Each run reads what exists and does only what is missing, so a second run
 * over a finished project changes nothing:
 *
 *   the app `cw-<name>`, on a private network of its own
 *   its volume `cw_data`
 *   the backup key pair (identity in the Keychain; the machine gets the public half)
 *   the Tigris bucket `cw-<name>-backups` (admin credential in the Keychain)
 *   a write-only credential for it (put objects under snapshots/, nothing else)
 *   a rule that expires snapshots after 30 days, since the machine cannot delete
 *   the machine's secrets, then the image built from <ref> by Fly's builder
 *   the org's Anthropic key as CW_ORG_ANTHROPIC_API_KEY, only when the
 *   Keychain holds `cw-<name>-anthropic-api-key`; without it the server
 *   refuses every Claude call
 *   the lead agent, when the machine has a board to lead (`--lead-board`,
 *   as CW_LEAD_BOARD): a Claude Code sign-in, as CLAUDE_CODE_OAUTH_TOKEN
 *   beside CW_LEAD_TOKEN_ORG, the first time the org's app holds no token
 *   set for it. It is the central list's token `--claude-token` names, or
 *   its first (`token-list.ts`), with no sign-in; with an empty list it is
 *   one made for this org alone by a browser approval of Bryan's
 *   (`claude setup-token`, `org-signin.ts`), kept nowhere on the Mac. And the repo's deploy key as CW_LEAD_GITHUB_DEPLOY_KEY from the Keychain entry
 *   `--github-deploy-key` names, only once GitHub lists it read-only on the
 *   `--lead-repo` or a `--push-repo` (`lead-key-check.ts`). A machine with a lead needs `--memory 2048`.
 *   Each is set once, like every secret, except that a run naming its source
 *   sets it again, and `--refresh-lead` sets all of them again, the sign-in
 *   with a new approval
 *   the server's push keys, one write deploy key per `--push-repo`, made
 *   in fly-provision.yml and set as CW_GITHUB_PUSH_KEYS (`push-keys.ts`); a
 *   classic CW_GITHUB_PUSH_TOKEN found on the app is unset
 *   the owner's address, the public address and the Access settings
 *   (`settings.ts`), from the Keychain and the Terraform outputs; each one
 *   whose source is missing is skipped with a line saying why; with
 *   `--seed-board`, the board the server starts with and the collaborators
 *   it lets in, from the Keychain's `cw-test-collaborator-email`, or nobody
 *   but the owner with `--seed-owner-only`
 *
 * With `--tunnel named` it gives the machine the token of the tunnel
 * `cw-<name>` as CLOUDFLARE_TUNNEL_TOKEN. Terraform makes the tunnel, its
 * ingress and its origin hostname (`infra/cloudflare/modules/tunnel`). This
 * token is read in fly-provision.yml's `cloudflare-prod` job, the one
 * holder of a Cloudflare token that can, and sealed to its `fly-org` job,
 * which hands it in as a preset (`provision.ts`); it is kept out of the
 * state. A tunnel Terraform remade has a new token: dispatch fly-provision
 * again with refresh_tunnel_token.
 *
 * Every run finds the app by its own status, not the org's app list, so it
 * works with a token for that one app: CI's (`ci-tokens.ts`) or the Mac's
 * (`mac-ops.ts`). With CW_SECRETS_FROM_ENV=1 Keychain entries come from the
 * environment. Only fly-provision.yml, which holds the org token and a
 * handoff sink, makes an app, a volume, a bucket or a credential; what it
 * makes for the Mac is sealed to it (`infra/handoff/`). The outputs come
 * from the state when the run holds its credential, and on the Mac, which
 * holds none, from the newest sealed wall read (`mac-outputs.ts`); a read
 * older than 36 hours stops the run. `--no-terraform-outputs` (CI's jobs hold no key to the state) reads
 * no outputs: a named tunnel's id is not looked up, and a setting whose
 * source is an output is left as it is. The image records its serial
 * (`image-release.json`) so it beats an older release on the volume.
 *
 * The image is built from `git archive <ref>`, never the working tree, so no
 * local data dir, node_modules or uncommitted file reaches Fly. Every
 * credential comes out of the Keychain (or the environment) into a
 * child's environment or stdin.
 * Why Tigris: README.md.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TfOutputs } from '../cloudflare/outputs.ts';
import { type TfEnv, isEnv } from '../cloudflare/terraform.ts';
import { recipientKey } from '../handoff/items.ts';
import {
  type Action,
  LEAD_BOARD_SECRET,
  LEAD_DEPLOY_KEY_SECRET,
  LEAD_TOKEN_ORG_SECRET,
  LEAD_TOKEN_SECRET,
  type ObservedMachine,
  type ProjectConfig,
  type TunnelMode,
  leadMemoryError,
  leadSecrets,
  leadTokenDue,
  parseStorageCreate,
  plan,
  projectConfig,
  quickTunnelUrl,
  renderFlyToml,
  writeOnlyPolicy,
} from './deploy-plan.ts';
import { bucketAdmin, secretValue } from './deploy-secrets.ts';
import {
  ghPersist,
  makeStoreWriter,
  markWriterStored,
  revokeUnstoredWriters,
  setupStore,
  storeReady,
} from './deploy-store.ts';
import {
  fly,
  flyJson,
  flyLive,
  flyOk,
  handoffSink,
  keychainCreate,
  keychainHas,
  keychainRead,
  secretsFromEnv,
} from './mac-ops.ts';
import { macOutputs } from './mac-outputs.ts';
import { type Machine, listedArgs, readMachines } from './machines.ts';
import { type ApprovalIo, approveOrgSignIn } from './org-signin.ts';
import { flushMacHandoff, provisionPresets } from './provision.ts';
import { makePushKeys } from './push-keys.ts';
import { writeImageRelease } from './release-publish.ts';
import { GOOGLE_PAIR, type Setting, imageKnowsService, readSettings } from './settings.ts';
import { generateSnapshotKeys } from './snapshot.ts';
import { STORE_SECRETS, STORE_WRITER_SECRET } from './store-plan.ts';
import {
  attachPolicy,
  createAccessKey,
  deleteLifecycle,
  enableSnapshots,
  ensurePolicy,
  hasLifecycle,
  hasSnapshots,
} from './tigris.ts';
import {
  type ListedToken,
  imageHasTokenList,
  pinnedToken,
  readTokenList,
  tokenMarker,
} from './token-list.ts';
import { type AppliedTunnel, TUNNEL_TOKEN_SECRET, appliedTunnel } from './tunnel-plan.ts';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PREFIX = 'snapshots/';

function arg(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

function num(v: string | undefined): number | undefined {
  return v === undefined ? undefined : Number(v);
}

function resolveRef(ref: string): string {
  const r = spawnSync('git', ['-C', REPO, 'rev-parse', '--verify', `${ref}^{commit}`], {
    encoding: 'utf8',
  });
  if (r.status !== 0) throw new Error(`no commit ${ref}`);
  return r.stdout.trim();
}

type Named = { Name?: string; name?: string };
const nameOf = (x: Named) => x.Name ?? x.name ?? '';

interface FlyVolume {
  name: string;
  region: string;
  state: string;
}
interface FlyMachine {
  id: string;
  state: string;
  image_ref?: { tag?: string };
  config?: { guest?: { memory_mb?: number } };
  ImageRef?: { Tag?: string };
}

export function machines(app: string): ObservedMachine[] {
  return flyJson<FlyMachine[]>(['machines', 'list', '--app', app]).map((m) => ({
    id: m.id,
    state: m.state,
    imageTag: m.image_ref?.tag ?? m.ImageRef?.Tag ?? '',
    memoryMb: m.config?.guest?.memory_mb ?? 0,
  }));
}

/** The Fly secret each made-once Keychain entry was the source of. */
const madeFrom = (cfg: ProjectConfig): Record<string, string> => ({
  [cfg.keychain.identity]: 'BACKUP_RECIPIENT',
  [cfg.keychain.bucketAdmin]: 'BACKUP_S3_ENDPOINT',
  [cfg.keychain.writer]: 'BACKUP_S3_ACCESS_KEY_ID',
});

/**
 * Whether the app exists: the app's own status, which Fly answers "not
 * found" for an app that does not exist. A token for this one app may not
 * list the org, and only CI holds the org token.
 */
function appExists(app: string): boolean {
  const r = fly(['status', '--app', app, '--json']);
  if (r.status === 0) return true;
  if (/could not find|not found/i.test(`${r.stderr}\n${r.stdout}`)) return false;
  throw new Error(`fly status --app ${app} failed: ${r.stderr.trim() || `exit ${r.status}`}`);
}

async function observe(cfg: ProjectConfig) {
  const app = appExists(cfg.app);
  const volumes = app
    ? flyJson<FlyVolume[]>(['volumes', 'list', '--app', cfg.app]).filter(
        (v) => v.name === cfg.volumeName && v.region === cfg.region && v.state !== 'destroyed',
      ).length
    : 0;
  const secrets = new Set(
    app ? flyJson<Named[]>(['secrets', 'list', '--app', cfg.app]).map(nameOf) : [],
  );
  // Off the Mac, a made-once entry counts as made when the secret it was the
  // source of is set: the Mac made it, and CI never needs its value.
  const made = madeFrom(cfg);
  const inferred = (n: string) => secretsFromEnv() && secrets.has(made[n] ?? '');
  const keychain = new Set(
    Object.values(cfg.keychain).filter(
      (n): n is string => n !== undefined && (keychainHas(n) || inferred(n)),
    ),
  );
  // The bucket's type and lifecycle rule are read with its admin credential,
  // which CI does not hold; the Mac made it a snapshot bucket when it made
  // the bucket, or on its first run since, and removed the rule then.
  const admin = keychainHas(cfg.keychain.bucketAdmin);
  const snapshots = admin
    ? await hasSnapshots(bucketAdmin(cfg), cfg.bucket)
    : inferred(cfg.keychain.bucketAdmin);
  // A snapshot bucket holds no rule, so it is not read again.
  const lifecycle = admin && !snapshots ? await hasLifecycle(bucketAdmin(cfg), cfg.bucket) : false;
  return {
    app,
    volumes,
    keychain,
    snapshots,
    lifecycle,
    secrets,
    machines: app ? machines(cfg.app) : [],
    browser: !secretsFromEnv(),
    store: {
      ready: storeReady({ keychainHas }),
      canMake: secretsFromEnv() && handoffSink() !== null,
    },
  };
}

function deploy(cfg: ProjectConfig): void {
  const ctx = mkdtempSync(join(tmpdir(), `${cfg.app}-build-`));
  try {
    const archive = spawnSync(
      'sh',
      ['-c', `git -C "$REPO" archive --format=tar "$REF" | tar -x -C "$CTX"`],
      { stdio: 'inherit', env: { ...process.env, REPO, REF: cfg.imageLabel, CTX: ctx } },
    );
    if (archive.status !== 0) throw new Error('git archive failed');
    writeImageRelease(ctx, REPO, cfg.imageLabel);
    const dir = join(ctx, 'infra', 'project-machine');
    const toml = join(dir, 'fly.toml');
    writeFileSync(toml, renderFlyToml(readFileSync(toml, 'utf8'), cfg));
    flyLive([
      'deploy',
      ctx,
      '--app',
      cfg.app,
      '--config',
      join(dir, 'fly.toml'),
      '--dockerfile',
      join(dir, 'Dockerfile'),
      '--remote-only',
      '--ha=false',
      '--no-public-ips',
      '--image-label',
      cfg.imageLabel,
      '--yes',
    ]);
  } finally {
    rmSync(ctx, { recursive: true, force: true });
  }
}

interface RunContext {
  /** The Fly org, read only by the steps that make something. */
  org: () => string;
  /** The per-project settings this run found a source for, by name. */
  settings: ReadonlyMap<string, Setting>;
  /** The tunnel token, when this run has a named tunnel. */
  tunnelToken?: () => string;
  /** The lead's sign-in: a listed token, or one browser approval asked for when first needed. */
  leadToken: () => Promise<string>;
  /** The marker for a listed token; an approved token's is the org's name (`secretValue`). */
  leadMarker?: string;
}

async function act(cfg: ProjectConfig, a: Action, ctx: RunContext): Promise<void> {
  switch (a.kind) {
    case 'create-app':
      flyOk(['apps', 'create', cfg.app, '--org', ctx.org(), '--network', cfg.network]);
      return;
    case 'create-volume':
      flyOk([
        'volumes',
        'create',
        cfg.volumeName,
        '--app',
        cfg.app,
        '--region',
        cfg.region,
        '--size',
        String(cfg.volumeGb),
        '--yes',
      ]);
      return;
    case 'make-backup-key':
      keychainCreate(cfg.keychain.identity, generateSnapshotKeys().identity);
      return;
    case 'create-bucket': {
      // Not flyOk: this command's output holds the admin credential, so
      // on failure only its error stream is shown.
      const r = fly(['storage', 'create', '--org', ctx.org(), '--name', cfg.bucket, '--yes']);
      if (r.status !== 0) throw new Error(`fly storage create failed: ${r.stderr.trim()}`);
      keychainCreate(cfg.keychain.bucketAdmin, JSON.stringify(parseStorageCreate(r.stdout)));
      return;
    }
    case 'make-writer-key': {
      const admin = bucketAdmin(cfg);
      const key = await createAccessKey(admin);
      const arn = await ensurePolicy(
        admin,
        `${cfg.app}-backup-writer`,
        writeOnlyPolicy(cfg.bucket, PREFIX),
      );
      await attachPolicy(admin, key.accessKeyId, arn);
      keychainCreate(cfg.keychain.writer, JSON.stringify(key));
      return;
    }
    case 'setup-store':
      for (const line of await setupStore({
        keychainHas,
        keychainRead,
        keychainCreate,
        createBucket: async (name) => {
          // Not flyOk: the output holds the admin credential.
          const r = fly(['storage', 'create', '--org', ctx.org(), '--name', name, '--yes']);
          if (r.status !== 0) throw new Error(`fly storage create failed: ${r.stderr.trim()}`);
          return parseStorageCreate(r.stdout);
        },
        persist: ghPersist,
      }))
        console.log(`[deploy]   ${line}`);
      return;
    case 'make-store-writer':
      await makeStoreWriter(cfg, { keychainRead });
      return;
    case 'remove-lifecycle':
      await deleteLifecycle(bucketAdmin(cfg), cfg.bucket);
      return;
    case 'enable-snapshots':
      await enableSnapshots(bucketAdmin(cfg), cfg.bucket);
      return;
    case 'set-secrets': {
      const lines = new Map<string, string>();
      for (const n of a.names) {
        const setting = ctx.settings.get(n);
        if (setting) {
          lines.set(n, setting.value());
        } else if (n === LEAD_TOKEN_SECRET) {
          // Asked for last, so a refusal below never spends Bryan's approval.
        } else if (n !== TUNNEL_TOKEN_SECRET) {
          lines.set(n, secretValue(cfg, n));
        } else if (ctx.tunnelToken) {
          lines.set(n, ctx.tunnelToken());
        } else {
          throw new Error(`no source for secret ${n}`);
        }
      }
      if (ctx.leadMarker) lines.set(LEAD_TOKEN_ORG_SECRET, ctx.leadMarker);
      if (a.names.includes(LEAD_TOKEN_SECRET)) lines.set(LEAD_TOKEN_SECRET, await ctx.leadToken());
      const input = a.names.map((n) => `${n}=${lines.get(n)}\n`).join('');
      flyOk(['secrets', 'import', '--app', cfg.app, '--stage'], { input });
      if (a.names.includes(STORE_WRITER_SECRET)) markWriterStored(cfg.app);
      return;
    }
    case 'make-push-keys':
      for (const line of await makePushKeys(cfg.app, a.repos)) console.log(`[deploy]   ${line}`);
      return;
    case 'unset-secrets':
      flyOk(['secrets', 'unset', ...a.names, '--app', cfg.app, '--stage']);
      return;
    case 'deploy':
      deploy(cfg);
      // Fly leaves a machine that was stopped before the update stopped
      // after it (a crash loop that hit the restart limit, say).
      for (const m of machines(cfg.app)) {
        if (m.state === 'stopped') flyOk(['machine', 'start', m.id, '--app', cfg.app]);
      }
      return;
    case 'start-machine':
      flyOk(['machine', 'start', a.id, '--app', cfg.app]);
      return;
  }
}

function describe(a: Action): string {
  return a.kind === 'set-secrets' || a.kind === 'unset-secrets'
    ? `${a.kind} ${a.names.join(',')}`
    : a.kind === 'start-machine'
      ? `start-machine ${a.id}`
      : a.kind;
}

export interface DeployOptions {
  /** The Terraform outputs; a test's stand-in. Default: `macOutputs(tfEnv)`. */
  outputs?: () => TfOutputs;
  /** Which Terraform environment's outputs to read. Default prod. */
  tfEnv?: TfEnv;
  /** Set CLOUDFLARE_TUNNEL_TOKEN again, after Terraform remade the tunnel. */
  refreshTunnelToken?: boolean;
  /** Where the browser approval's screen is shown, redacted. Default: this terminal. */
  signInOutput?: ApprovalIo['show'];
  /** Read no Terraform output: CI's jobs hold no key to the state. */
  noOutputs?: boolean;
  /**
   * Secrets `cloudflare-prod` read for this app and sealed to `fly-org`
   * (`provision.ts`): the tunnel's token and the Access settings, by name.
   */
  presets?: Record<string, string>;
  /** The project list whose `leadToken` pins say which org takes which listed token. Default: machines.json. */
  machines?: Machine[];
}

const NO_OUTPUTS = 'this run reads no Terraform outputs (--no-terraform-outputs)';

/** The steps that make an app, a volume or a credential: fly-provision.yml's alone. */
const MAKES = new Set([
  'create-app',
  'create-volume',
  'make-backup-key',
  'create-bucket',
  'make-writer-key',
  'setup-store',
  'make-store-writer',
  'make-push-keys',
]);

export async function deployProject(
  cfg: ProjectConfig,
  dryRun: boolean,
  opts: DeployOptions = {},
): Promise<Action[]> {
  let cached: TfOutputs | undefined;
  const outputs = () => {
    if (opts.noOutputs) throw new Error(NO_OUTPUTS);
    cached ??= (opts.outputs ?? (() => macOutputs(opts.tfEnv ?? 'prod')))();
    return cached;
  };
  // fly-provision.yml reads no outputs; the token it sets again comes sealed.
  const presetTunnel = opts.presets?.[TUNNEL_TOKEN_SECRET];
  if (opts.noOutputs && opts.refreshTunnelToken && !presetTunnel) {
    throw new Error(`--refresh-tunnel-token needs the tunnel's id, and ${NO_OUTPUTS}`);
  }
  // The outputs are read first: a named tunnel Terraform has not made stops
  // the run before Fly is touched.
  const tunnel: AppliedTunnel | undefined =
    cfg.tunnel === 'named' && !opts.noOutputs ? appliedTunnel(outputs(), cfg) : undefined;
  const seen = await observe(cfg);
  const found = readSettings(
    cfg.project,
    { outputs, keychainHas, keychainRead },
    {
      ...(cfg.seedBoard !== undefined ? { seedBoard: cfg.seedBoard } : {}),
      ...(cfg.seedOwnerOnly ? { seedOwnerOnly: true } : {}),
      deployed: seen.secrets,
    },
  );
  const settings = new Map<string, Setting>(found.settings.map((s) => [s.name, s]));
  const presets = { ...opts.presets };
  delete presets[TUNNEL_TOKEN_SECRET];
  for (const [name, v] of Object.entries(presets)) {
    settings.set(name, {
      name: name as Setting['name'],
      from: 'fly-provision.yml',
      value: () => v,
    });
  }
  // A remade tunnel has a new token, so an existing secret holds the old one.
  const refresh = (tunnel || presetTunnel) && opts.refreshTunnelToken ? [TUNNEL_TOKEN_SECRET] : [];
  // Before anything is changed: a label that is not listed stops the run.
  const tokens = leadTokenDue(cfg, seen) ? readTokenList() : [];
  const listed: ListedToken | undefined = leadTokenDue(cfg, seen)
    ? pinnedToken(tokens, cfg.project, opts.machines ?? readMachines(), cfg.claudeToken)
    : undefined;
  if (cfg.claudeToken !== undefined && !leadTokenDue(cfg, seen)) {
    throw new Error(`--claude-token signs in a lead, and ${cfg.app} has no board to lead`);
  }
  // A project moved to a token must not fall back to the first by accident.
  if (tokens.length > 0 && !cfg.claudeToken && cfg.leadRefresh.includes(LEAD_TOKEN_SECRET)) {
    throw new Error('--refresh-lead replaces the sign-in: name a listed token with --claude-token');
  }
  if (listed && !imageHasTokenList(cfg.imageLabel)) {
    throw new Error(`${cfg.imageLabel.slice(0, 9)} cannot start a lead on a listed token`);
  }
  const viaService =
    (settings.has('CW_SIGNIN_BROKER_SECRET') || seen.secrets.has('CW_SIGNIN_BROKER_SECRET')) &&
    !GOOGLE_PAIR.some((n) => seen.secrets.has(n));
  if (viaService && !imageKnowsService(cfg.imageLabel)) {
    throw new Error(
      `${cfg.imageLabel.slice(0, 9)} predates the shared sign-in service, so ${cfg.app}'s server would not boot: deploy a newer commit`,
    );
  }
  const observed = { ...seen, listedToken: listed !== undefined };
  const actions = plan(cfg, observed, refresh, [...settings.keys()]);
  if (tunnel) console.log(`[deploy] tunnel ${tunnel.name} is ${tunnel.id}, from Terraform`);
  console.log(
    actions.length === 0
      ? `[deploy] ${cfg.app} is up to date at ${cfg.imageLabel.slice(0, 9)}: nothing to do`
      : `[deploy] ${cfg.app}: ${actions.map(describe).join(', ')}`,
  );
  for (const a of actions) {
    if (a.kind !== 'set-secrets') continue;
    for (const n of a.names) {
      const s = settings.get(n);
      if (s) console.log(`[deploy]   ${n} from ${s.from}`);
    }
  }
  for (const line of found.skipped) console.log(`[deploy] not set: ${line}`);
  if (!observed.store?.canMake && !observed.secrets.has(STORE_WRITER_SECRET))
    console.log(
      `[deploy] not set: ${STORE_SECRETS.join(', ')}: only fly-provision.yml mints the machine's transcript store writer`,
    );
  for (const line of found.notes) console.log(`[deploy] ${line}`);
  const tooSmall = leadMemoryError(cfg, observed);
  if (tooSmall) throw new Error(tooSmall);
  const lead = leadSecrets(cfg, observed);
  if (cfg.leadBoard === undefined && !observed.secrets.has(LEAD_BOARD_SECRET))
    console.log(
      `[deploy] not set: ${LEAD_BOARD_SECRET}: no --lead-board, so no lead agent runs on the machine`,
    );
  else if (lead.includes(LEAD_TOKEN_SECRET) && listed)
    console.log(`[deploy]   ${LEAD_TOKEN_SECRET} from the token list: ${listed.label}`);
  else if (lead.includes(LEAD_TOKEN_SECRET))
    console.log(
      `[deploy]   ${LEAD_TOKEN_SECRET} from one browser approval (claude setup-token): ${cfg.project}'s own sign-in, kept nowhere on this Mac`,
    );
  else if (leadTokenDue(cfg, observed))
    console.log(
      `[deploy] not set: ${LEAD_TOKEN_SECRET}: ${cfg.project}'s own sign-in needs one browser approval, which only a run on the Mac can ask for, so no lead agent runs on the machine`,
    );
  if (
    cfg.leadRefresh.includes(LEAD_DEPLOY_KEY_SECRET) &&
    cfg.keychain.deployKey === undefined &&
    observed.secrets.has(LEAD_DEPLOY_KEY_SECRET)
  )
    console.log(
      `[deploy] not set again: ${LEAD_DEPLOY_KEY_SECRET}: no --github-deploy-key names its source`,
    );
  if (cfg.keychain.deployKey !== undefined && !lead.includes(LEAD_DEPLOY_KEY_SECRET))
    console.log(
      `[deploy] not set: ${LEAD_DEPLOY_KEY_SECRET}: the Keychain has no ${cfg.keychain.deployKey}`,
    );
  const makes = actions.filter((a) => MAKES.has(a.kind)).map((a) => a.kind);
  // Only fly-provision.yml holds the org token and hands what it makes to the Mac.
  if (makes.length > 0 && !(secretsFromEnv() && handoffSink())) {
    throw new Error(
      `${cfg.app} needs ${makes.join(', ')}, which only fly-provision.yml makes; dispatch it for ${cfg.project} (docs/process/project-machine.md)`,
    );
  }
  // Checked before anything is made: what is made for the Mac must be sealable to it.
  if (makes.length > 0) recipientKey('mac');
  const needsToken = actions.some(
    (a) => a.kind === 'set-secrets' && a.names.includes(TUNNEL_TOKEN_SECRET),
  );
  // Only cloudflare-prod's token can read a tunnel's token, so it comes from
  // fly-provision.yml's sealed presets and from nowhere else.
  if (needsToken && !presetTunnel) {
    throw new Error(
      `${cfg.app} needs ${TUNNEL_TOKEN_SECRET}, which only fly-provision.yml sets; dispatch it for ${cfg.project}`,
    );
  }
  if (dryRun) return actions;
  let approval: Promise<string> | undefined;
  const ctx: RunContext = {
    org: () => keychainRead('fly-org-slug').trim(),
    settings,
    ...(listed ? { leadMarker: tokenMarker(cfg.project, listed.label, listed.token) } : {}),
    leadToken: () => {
      if (listed) return Promise.resolve(listed.token);
      if (!approval)
        console.log(
          `[deploy] ${cfg.project}'s lead needs a Claude sign-in of its own: approve it in the browser window that opens`,
        );
      approval ??= approveOrgSignIn(cfg.project, {
        show: opts.signInOutput ?? ((t) => process.stdout.write(t)),
      });
      return approval;
    },
  };
  if (needsToken && presetTunnel) ctx.tunnelToken = () => presetTunnel;
  try {
    for (const a of actions) {
      console.log(`[deploy] ${describe(a)}`);
      await act(cfg, a, ctx);
    }
  } catch (err) {
    // A store writer minted and never set as a secret is a live key that
    // can put and that nothing holds: delete it before giving up.
    const revoked = await revokeUnstoredWriters({ keychainRead }).catch((e: unknown) => {
      console.error(`[deploy] could not revoke this run's store writer: ${String(e)}`);
      return 0;
    });
    if (revoked > 0) console.error(`[deploy] revoked ${revoked} store writer(s) this run minted`);
    throw err;
  }
  return actions;
}

/**
 * The quick tunnel's address, read from the running machine's own logs once
 * cloudflared prints it. The app's logs also hold the addresses of machines
 * a drill destroyed, so they are filtered to the live one.
 */
export async function tunnelAddress(app: string): Promise<string | null> {
  const id = machines(app).find((m) => m.state === 'started')?.id;
  if (!id) return null;
  for (let i = 0; i < 15; i++) {
    const url = quickTunnelUrl(fly(['logs', '--app', app, '--machine', id, '--no-tail']).stdout);
    if (url) return url;
    await Bun.sleep(2000);
  }
  return null;
}

async function main(): Promise<void> {
  // A listed project deploys with its machines.json entry, whoever runs it.
  const listed = listedArgs(process.argv.slice(2), readMachines());
  const args = listed.args;
  if (listed.added.length > 0)
    console.log(`[deploy] from machines.json: ${listed.added.join(', ')}`);
  const project = arg(args, 'project');
  if (!project) {
    console.error('[deploy] --project <name> is required');
    process.exit(2);
  }
  if (args.includes('--claude-account')) {
    console.error(
      "[deploy] --claude-account is gone: each org's lead gets a sign-in of its own, made with one browser approval",
    );
    process.exit(2);
  }
  const cfg = projectConfig({
    project,
    imageLabel: resolveRef(arg(args, 'ref') ?? 'HEAD'),
    region: arg(args, 'region'),
    volumeGb: num(arg(args, 'volume-gb')),
    vmMemoryMb: num(arg(args, 'memory')),
    tunnel: arg(args, 'tunnel') as TunnelMode | undefined,
    githubDeployKey: arg(args, 'github-deploy-key'),
    leadBoard: arg(args, 'lead-board'),
    refreshLead: args.includes('--refresh-lead'),
    claudeToken: arg(args, 'claude-token'),
    leadRepos: args.flatMap((a, i) => (a === '--lead-repo' ? [args[i + 1] ?? ''] : [])),
    pushRepos: args.flatMap((a, i) => (a === '--push-repo' ? [args[i + 1] ?? ''] : [])),
    refreshPushKeys: args.includes('--refresh-push-keys'),
    seedBoard: arg(args, 'seed-board'),
    seedOwnerOnly: args.includes('--seed-owner-only'),
  });
  const tfEnv = arg(args, 'tf-env') ?? 'prod';
  if (!isEnv(tfEnv)) throw new Error(`--tf-env is prod or staging, not ${tfEnv}`);
  let done: Action[];
  try {
    done = await deployProject(cfg, args.includes('--dry-run'), {
      tfEnv,
      refreshTunnelToken: args.includes('--refresh-tunnel-token'),
      noOutputs: args.includes('--no-terraform-outputs'),
      presets: provisionPresets(process.env, cfg.app),
    });
  } finally {
    // What a provisioning run made reaches the Mac even when a later step failed.
    flushMacHandoff(handoffSink());
  }
  if (args.includes('--dry-run')) return;
  const state = machines(cfg.app).map(
    (m) => `${m.id} ${m.state} ${m.imageTag.slice(0, 9)} ${m.memoryMb}MB`,
  );
  console.log(`[deploy] machines: ${state.join('; ') || 'none'}`);
  if (cfg.tunnel === 'quick' && (done.length > 0 || state.length > 0))
    console.log(`[deploy] tunnel: ${(await tunnelAddress(cfg.app)) ?? 'not in the logs yet'}`);
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    console.error(`[deploy] FAILED: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
