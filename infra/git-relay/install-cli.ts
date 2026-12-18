#!/usr/bin/env bun
/**
 * `bun run git-relay:install`: the arguments and the real IO for
 * `install.ts`, which says what each step does.
 *
 *   bun run git-relay:install --config <path>  install that config, or bring an install up to date
 *   bun run git-relay:install                  reuse the installed config
 *   bun run git-relay:install --restart        restart even if nothing changed (after a Keychain change)
 *   bun run git-relay:install --dry-run        print the plan; write and start nothing
 */
import { type GitRelayInstallOptions, runGitRelayInstall } from './install.ts';

export function parseArgs(argv: readonly string[]): GitRelayInstallOptions {
  const opts: GitRelayInstallOptions = { dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--restart') opts.restart = true;
    else if (a === '--config') {
      const path = argv[++i];
      if (!path) throw new Error('--config takes the path of the relay config to install');
      opts.config = path;
    } else throw new Error(`unknown argument ${a}`);
  }
  return opts;
}

if (import.meta.main) {
  const { resolve } = await import('node:path');
  const { homedir } = await import('node:os');
  const { spawnLaunchctl } = await import('../../packages/server/src/deploy-relays.ts');
  const { readKeychainPassword } = await import('../../packages/server/src/share/keychain.ts');
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.config) opts.config = resolve(opts.config);
    const code = await runGitRelayInstall(opts, {
      home: homedir(),
      uid: process.getuid?.() ?? 501,
      launchctl: spawnLaunchctl,
      secret: (service) => readKeychainPassword(service),
      now: () => Date.now(),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      out: (line) => console.log(line),
    });
    process.exit(code);
  } catch (e) {
    console.error(`[git-relay:install] ${(e as Error).message}`);
    process.exit(1);
  }
}
