/**
 * `bun run github-relay:install` (`infra/github-relay/install.ts`) over a temp
 * HOME. launchctl is a fake that records its argv and writes the line the
 * relay logs when it starts; the Keychain is a fake reader. Nothing here
 * reaches launchd, the Keychain or a board.
 *
 * What this proves: a first run writes the config at mode 600 where the
 * agent reads it, writes a KeepAlive LaunchAgent that runs this repo's
 * relay-bin.ts from prod's checkout with prod's bun and logs under
 * Application Support, and loads it; a second run with nothing changed
 * changes nothing and restarts nothing; a changed config restarts the relay;
 * `--restart` restarts it; `--dry-run` writes and starts nothing; a config
 * the relay would refuse is refused before anything is written; and no
 * secret value is printed.
 */
import { describe, expect, it } from 'bun:test';
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from '../../../infra/github-relay/install-cli.ts';
import { GITHUB_RELAY_LABEL, githubRelayPaths } from '../../../infra/github-relay/install-plan.ts';
import {
  type GithubRelayInstallIo,
  runGithubRelayInstall,
} from '../../../infra/github-relay/install.ts';
import type { LaunchctlResult } from '../src/deploy-relays.ts';
import { loadGithubRelayConfig } from '../src/github-relay/relay-config.ts';

const REPO_ROOT = join(import.meta.dir, '..', '..', '..');
const PUSH_KEY = 'gp1.riverbend-fixture-key';
const ACCESS_SECRET = 'riverbend-fixture-access-secret';
const secret = (service: string) => {
  if (service === 'cw-riverbend-github-push') return PUSH_KEY;
  if (service === 'cw-riverbend-access-secret') return ACCESS_SECRET;
  throw new Error(`no Keychain entry ${service}`);
};

function configText(repos: string[]): string {
  return `${JSON.stringify({
    broker: 'http://127.0.0.1:7902',
    boards: {
      riverbend: {
        baseUrl: 'https://riverbend-workspaces.example.test',
        workspaceId: 'board-riverbend',
        pushKeyService: 'cw-riverbend-github-push',
        serviceToken: {
          clientId: 'riverbend.access',
          secretService: 'cw-riverbend-access-secret',
        },
        repos,
      },
    },
  })}\n`;
}

function harness(home: string, startLine = '[github-relay] running: 1 board(s), broker x') {
  const calls: string[][] = [];
  const out: string[] = [];
  const paths = githubRelayPaths(home);
  let loaded = false;
  const io: GithubRelayInstallIo = {
    home,
    uid: 501,
    launchctl: (args): LaunchctlResult => {
      calls.push(args);
      if (args[0] === 'print') {
        return loaded
          ? { status: 0, stdout: '', stderr: '' }
          : { status: 113, stdout: '', stderr: '' };
      }
      if (args[0] === 'bootstrap' || args[0] === 'kickstart') {
        loaded = true;
        appendFileSync(paths.log, `${startLine}\n`);
      }
      if (args[0] === 'bootout') loaded = false;
      return { status: 0, stdout: '', stderr: '' };
    },
    secret,
    now: () => Date.now(),
    sleep: async () => {},
    out: (line) => out.push(line),
    startWaitMs: 50,
  };
  const verbs = () => calls.map((c) => c[0]).filter((v) => v !== 'print');
  return {
    io,
    calls,
    out,
    paths,
    verbs,
    setLoaded: (v: boolean) => {
      loaded = v;
    },
  };
}

const tmp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

function sourceConfig(repos = ['harborlight/app']): string {
  const path = join(tmp('github-relay-src-'), 'github-relay.local.json');
  writeFileSync(path, configText(repos), { mode: 0o600 });
  return path;
}

const plistValue = (plist: string, key: string) =>
  new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(plist)?.[1];

describe('github-relay:install', () => {
  it('a dry run writes and starts nothing', async () => {
    const home = tmp('github-relay-dry-');
    const h = harness(home);
    expect(await runGithubRelayInstall({ dryRun: true, config: sourceConfig() }, h.io)).toBe(0);
    expect(readdirSync(home)).toEqual([]);
    expect(h.calls).toEqual([]);
    expect(h.out.join('\n')).toContain(`would write ${h.paths.plist}`);
  });

  it('installs, then a second run changes nothing', async () => {
    const home = tmp('github-relay-home-');
    const src = sourceConfig();
    const h = harness(home);
    expect(await runGithubRelayInstall({ dryRun: false, config: src }, h.io)).toBe(0);
    expect(h.verbs()).toEqual(['bootstrap']);
    expect(h.calls.find((c) => c[0] === 'bootstrap')).toEqual([
      'bootstrap',
      'gui/501',
      h.paths.plist,
    ]);

    // The config, private, where the agent reads it, and accepted by the relay's own loader.
    expect(statSync(h.paths.config).mode & 0o777).toBe(0o600);
    const loaded = loadGithubRelayConfig(h.paths.config, secret);
    if ('error' in loaded) throw new Error(loaded.error);
    expect(loaded.boards.map((b) => b.repos)).toEqual([['harborlight/app']]);

    // The agent: prod's bun running this repo's relay-bin.ts from prod's checkout.
    const plist = readFileSync(h.paths.plist, 'utf8');
    expect(plistValue(plist, 'Label')).toBe(GITHUB_RELAY_LABEL);
    expect(plistValue(plist, 'WorkingDirectory')).toBe(h.paths.repo);
    expect(plistValue(plist, 'CW_GITHUB_RELAY_CONFIG')).toBe(h.paths.config);
    expect(plist).toMatch(/<key>KeepAlive<\/key>\s*<true\/>/);
    const args = [...plist.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1]);
    expect(args).toContain(h.paths.bun);
    const program = args.find((a) => a?.endsWith('relay-bin.ts')) ?? '';
    expect(program.startsWith(`${h.paths.repo}/`)).toBe(true);
    expect(existsSync(join(REPO_ROOT, program.slice(h.paths.repo.length)))).toBe(true);
    const support = join(home, 'Library', 'Application Support', 'claude-workspaces');
    expect(plistValue(plist, 'StandardErrorPath')?.startsWith(`${support}/`)).toBe(true);
    expect(h.out.join('\n')).toContain('logged "running: 1 board(s)"');

    // Second run, same input: nothing written, nothing restarted.
    const before = [statSync(h.paths.config).mtimeMs, statSync(h.paths.plist).mtimeMs];
    const again = harness(home);
    again.setLoaded(true);
    expect(await runGithubRelayInstall({ dryRun: false, config: src }, again.io)).toBe(0);
    expect(again.verbs()).toEqual([]);
    expect([statSync(h.paths.config).mtimeMs, statSync(h.paths.plist).mtimeMs]).toEqual(before);
    expect(again.out.join('\n')).toContain('not restarted');

    // With no --config, the installed copy is reused.
    const reuse = harness(home);
    reuse.setLoaded(true);
    expect(await runGithubRelayInstall({ dryRun: false }, reuse.io)).toBe(0);
    expect(reuse.verbs()).toEqual([]);

    // --restart: kickstart, the agent left loaded.
    const forced = harness(home);
    forced.setLoaded(true);
    expect(await runGithubRelayInstall({ dryRun: false, restart: true }, forced.io)).toBe(0);
    expect(forced.verbs()).toEqual(['kickstart']);

    // A changed config: written, and the relay restarted to read it.
    const changed = harness(home);
    changed.setLoaded(true);
    const src2 = sourceConfig(['harborlight/app', 'harborlight/site']);
    expect(await runGithubRelayInstall({ dryRun: false, config: src2 }, changed.io)).toBe(0);
    expect(changed.verbs()).toEqual(['kickstart']);
    expect(readFileSync(h.paths.config, 'utf8')).toBe(readFileSync(src2, 'utf8'));

    // No secret value in anything printed.
    const printed = [h, again, reuse, forced, changed].flatMap((x) => x.out).join('\n');
    expect(printed).not.toContain(PUSH_KEY);
    expect(printed).not.toContain(ACCESS_SECRET);
  });

  it('refuses a config the relay would refuse, writing nothing', async () => {
    const home = tmp('github-relay-bad-');
    const h = harness(home);
    h.io.secret = () => 'not-a-push-key';
    await expect(
      runGithubRelayInstall({ dryRun: false, config: sourceConfig() }, h.io),
    ).rejects.toThrow('is not a gp1 push key');
    expect(readdirSync(home)).toEqual([]);
    expect(h.calls).toEqual([]);
  });

  it('asks for --config when nothing is installed', async () => {
    const h = harness(tmp('github-relay-none-'));
    await expect(runGithubRelayInstall({ dryRun: false }, h.io)).rejects.toThrow('--config');
  });

  it('fails, naming the reason, when the relay refuses to start', async () => {
    const h = harness(
      tmp('github-relay-refused-'),
      '[github-relay] refusing to start: cannot read the config',
    );
    expect(await runGithubRelayInstall({ dryRun: false, config: sourceConfig() }, h.io)).toBe(1);
    expect(h.out.join('\n')).toContain('the relay did not start: refusing to start: cannot read');
    // The start the change owed did not happen, so the next run tries again.
    const retry = harness(h.io.home);
    retry.setLoaded(true);
    expect(await runGithubRelayInstall({ dryRun: false }, retry.io)).toBe(0);
    expect(retry.verbs()).toEqual(['kickstart']);
  });

  it('a restart launchctl refused is retried by the next run', async () => {
    const home = tmp('github-relay-retry-');
    const first = harness(home);
    expect(await runGithubRelayInstall({ dryRun: false, config: sourceConfig() }, first.io)).toBe(
      0,
    );
    // The config changes and the kickstart fails.
    const failing = harness(home);
    failing.setLoaded(true);
    const inner = failing.io.launchctl;
    failing.io.launchctl = (args) =>
      args[0] === 'kickstart'
        ? { status: 5, stdout: '', stderr: 'Input/output error' }
        : inner(args);
    const src2 = sourceConfig(['harborlight/app', 'harborlight/site']);
    await expect(
      runGithubRelayInstall({ dryRun: false, config: src2 }, failing.io),
    ).rejects.toThrow('kickstart failed');
    // Same input again: the files compare equal, and the restart is still owed.
    const retry = harness(home);
    retry.setLoaded(true);
    expect(await runGithubRelayInstall({ dryRun: false, config: src2 }, retry.io)).toBe(0);
    expect(retry.verbs()).toEqual(['kickstart']);
    const settled = harness(home);
    settled.setLoaded(true);
    expect(await runGithubRelayInstall({ dryRun: false, config: src2 }, settled.io)).toBe(0);
    expect(settled.verbs()).toEqual([]);
  });

  it('an old running line does not hide a relay that now refuses to start', async () => {
    const home = tmp('github-relay-stale-');
    const h = harness(home);
    expect(await runGithubRelayInstall({ dryRun: false, config: sourceConfig() }, h.io)).toBe(0);
    appendFileSync(h.paths.log, '[github-relay] refusing to start: cannot read the config\n');
    const again = harness(home);
    again.setLoaded(true);
    expect(await runGithubRelayInstall({ dryRun: false }, again.io)).toBe(1);
    expect(again.verbs()).toEqual([]);
  });

  it('parses its arguments', () => {
    expect(parseArgs(['--config', 'x.json', '--restart', '--dry-run'])).toEqual({
      dryRun: true,
      restart: true,
      config: 'x.json',
    });
    expect(() => parseArgs(['--config'])).toThrow('--config takes');
    expect(() => parseArgs(['--remint'])).toThrow('unknown argument');
  });
});
