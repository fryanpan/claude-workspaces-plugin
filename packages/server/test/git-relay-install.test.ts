/**
 * `bun run git-relay:install` (`infra/git-relay/install.ts`) over a temp
 * HOME, with a fake launchctl and Keychain. The steps it shares with the
 * GitHub relay's installer are `github-relay-install.test.ts`'s; here, what
 * is its own: the agent it writes, the two secrets it makes once, what it
 * prints, and what it refuses.
 */
import { describe, expect, it } from 'bun:test';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from '../../../infra/git-relay/install-cli.ts';
import {
  type GitRelayInstallIo,
  gitRelayPaths,
  runGitRelayInstall,
} from '../../../infra/git-relay/install.ts';
import { GIT_RELAY_LABEL } from '../src/deploy-relays.ts';
import { readProjectSecret } from '../src/git-relay/config.ts';

const SECRET = 'riverbend-fixture-access-secret';
const tmp = () => mkdtempSync(join(tmpdir(), 'git-relay-install-'));

function harness(home: string, loaded = false) {
  const paths = gitRelayPaths(home);
  const verbs: string[] = [];
  const out: string[] = [];
  const io: GitRelayInstallIo = {
    home,
    uid: 501,
    launchctl: (args) => {
      const verb = args[0] ?? '';
      if (verb === 'print') return { status: loaded ? 0 : 113, stdout: '', stderr: '' };
      verbs.push(verb);
      appendFileSync(paths.log, '[git-relay] running: 1 project(s)\n');
      return { status: 0, stdout: '', stderr: '' };
    },
    secret: (service) => {
      if (service !== 'cw-riverbend-access') throw new Error(`no Keychain entry ${service}`);
      return SECRET;
    },
    now: () => Date.now(),
    sleep: async () => {},
    out: (line) => out.push(line),
    startWaitMs: 50,
  };
  return { io, paths, verbs, out };
}

function source(secretService = 'cw-riverbend-access'): string {
  const path = join(tmp(), 'git-relay.json');
  const riverbend = {
    baseUrl: 'https://riverbend-workspaces.example.test',
    workspaceId: 'w-riverbend',
    serviceToken: { clientId: 'riverbend.access', secretService },
    repos: [{ repo: 'Harborlight/notes', approval: true }],
  };
  writeFileSync(path, JSON.stringify({ projects: { riverbend } }), { mode: 0o600 });
  return path;
}

describe('git-relay:install', () => {
  it('a dry run writes and starts nothing', async () => {
    const h = harness(tmp());
    expect(await runGitRelayInstall({ dryRun: true, config: source() }, h.io)).toBe(0);
    expect(readdirSync(h.io.home)).toEqual([]);
    expect(h.verbs).toEqual([]);
  });

  it('writes the agent and the secrets, prints neither, and keeps both on a second run', async () => {
    const h = harness(tmp());
    const config = source();
    expect(await runGitRelayInstall({ dryRun: false, config }, h.io)).toBe(0);
    expect(h.verbs).toEqual(['bootstrap']);
    const plist = readFileSync(h.paths.plist, 'utf8');
    expect(plist).toContain(`<string>${GIT_RELAY_LABEL}</string>`);
    expect(plist).toContain(`${h.paths.repo}/packages/server/src/git-relay/relay-bin.ts`);
    expect(plist).toContain(h.paths.secrets);
    const secrets = (['token', 'board-key'] as const).map(
      (w) => readProjectSecret(h.paths.secrets, 'riverbend', w) ?? '',
    );
    expect(secrets.every((s) => s.length === 43)).toBe(true);
    const again = harness(h.io.home, true);
    expect(await runGitRelayInstall({ dryRun: false, config }, again.io)).toBe(0);
    expect(again.verbs).toEqual([]);
    expect(readProjectSecret(h.paths.secrets, 'riverbend', 'board-key')).toBe(secrets[1] ?? '');
    const printed = [...h.out, ...again.out].join('\n');
    expect(printed).toContain('board-key.sha256');
    for (const s of [...secrets, SECRET]) expect(`${printed}${plist}`).not.toContain(s);
  });

  it('points the relay at the port the GitHub proxy is configured for', async () => {
    const h = harness(tmp());
    const dir = join(h.io.home, '.config/claude-workspaces');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'lead-sandbox.json'), JSON.stringify({ gitProxyPort: 8797 }));
    await runGitRelayInstall({ dryRun: false, config: source() }, h.io);
    expect(readFileSync(h.paths.plist, 'utf8')).toContain('http://127.0.0.1:8797');
  });

  it('refuses a config whose Access secret this Mac does not hold, writing nothing', async () => {
    const h = harness(tmp());
    const config = source('cw-saltmarsh-access');
    await expect(runGitRelayInstall({ dryRun: false, config }, h.io)).rejects.toThrow(
      'no Keychain entry',
    );
    expect(readdirSync(h.io.home)).toEqual([]);
  });

  it('parses its arguments', () => {
    expect(parseArgs(['--config', 'x.json', '--restart'])).toEqual({
      dryRun: false,
      restart: true,
      config: 'x.json',
    });
    expect(() => parseArgs(['--remint'])).toThrow('unknown argument');
  });
});
