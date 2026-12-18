#!/usr/bin/env bun
/**
 * The plugin the project's lead loads when the server runs from a release.
 * `entrypoint.sh` runs this as root, at boot, before it starts the lead:
 *
 *   bun lead-plugin.ts --app <release dir> --image <app dir> --public-key <pem> --out <dir>
 *
 * It writes the release's `packages/plugin` to --out and prints --out. On any
 * failure it prints nothing, exits 1, and the lead loads the image's copy.
 *
 * The unpacked release belongs to `cwrelease`, which could change it, so
 * nothing is copied from there. The release keeps the tarball and the signed
 * manifest it was installed from (SIGNED_DIR, release-store.ts). This reads
 * both, checks the manifest against the key baked into the image and the
 * tarball against the manifest, and unpacks the plugin from those checked
 * bytes. --out is in the volume's root, which only root writes; it is root's,
 * and no file or folder in it has a write bit.
 */
import { spawnSync } from 'node:child_process';
import {
  constants,
  chmodSync,
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { type ReleaseManifest, tarballName, verifyChannel } from './release-manifest.ts';
import { type ImageFacts, SIGNED_DIR, readImage, refusal, sha256Hex } from './release-store.ts';

const PLUGIN = join('packages', 'plugin');
/** What a session needs from the folder: its name, its relay, its hooks. */
const NEEDED = [
  join('.claude-plugin', 'plugin.json'),
  '.mcp.json',
  join('bin', 'claude-workspaces-mcp.sh'),
  join('bin', 'claude-workspaces-hook.sh'),
  join('hooks', 'hooks.json'),
  join('mcp', 'relay.js'),
];
/** lead.sh names the plugin's channel by this. */
const PLUGIN_NAME = 'claude-workspaces';

/**
 * A regular file's bytes, when it holds no more than `max`. Never follows a
 * link or waits on a pipe: `cwrelease` owns the folder these are read from.
 */
function readPlain(path: string, max: number): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`${basename(path)} is not a file`);
    if (st.size > max) throw new Error(`${basename(path)} is over ${max} bytes`);
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Takes the write bits off everything under `dir`. Throws on a link or a special file. */
function seal(dir: string): void {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = lstatSync(p);
    if (st.isDirectory()) seal(p);
    else if (st.isFile()) chmodSync(p, st.mode & 0o111 ? 0o555 : 0o444);
    else throw new Error(`${name} in the plugin is not a file or a folder`);
  }
  chmodSync(dir, 0o555);
}

/** Removes a sealed folder. Root needs no write bit for that; a test's user does. */
export function removeSealed(dir: string): void {
  const open = (d: string) => {
    const st = lstatSync(d, { throwIfNoEntry: false });
    if (!st?.isDirectory()) return;
    chmodSync(d, 0o755);
    for (const name of readdirSync(d)) open(join(d, name));
  };
  open(dir);
  rmSync(dir, { recursive: true, force: true });
}

function checkUsable(plugin: string): void {
  for (const f of NEEDED) {
    if (!lstatSync(join(plugin, f), { throwIfNoEntry: false })?.isFile())
      throw new Error(`its plugin has no ${f}`);
  }
  const { name } = JSON.parse(readFileSync(join(plugin, NEEDED[0] as string), 'utf8')) as {
    name?: unknown;
  };
  if (name !== PLUGIN_NAME) throw new Error(`its plugin is not named ${PLUGIN_NAME}`);
}

/** Writes the plugin of the release at `app` to `out`. Throws why it did not. */
export function installPlugin(
  app: string,
  image: ImageFacts,
  publicKey: string,
  out: string,
): ReleaseManifest {
  const next = `${out}.next`;
  removeSealed(out);
  removeSealed(next);
  const signed = join(app, SIGNED_DIR);
  const m = verifyChannel(
    readPlain(join(signed, 'channel.json'), 64 * 1024).toString('utf8'),
    publicKey,
  );
  if (m.commit !== basename(app)) throw new Error(`the manifest it holds is for ${m.commit}`);
  // `current` and `trial` are cwrelease's to write, so whether this release
  // may run here is asked again, of the signed manifest and the image alone.
  const why = refusal(m, { current: null, previous: null, trial: null, failed: [] }, image);
  if (why) throw new Error(why);
  const bytes = readPlain(join(signed, tarballName(m.commit)), m.size);
  if (bytes.length !== m.size || sha256Hex(bytes) !== m.sha256)
    throw new Error('its tarball does not match the signed manifest');
  try {
    mkdirSync(next, { mode: 0o700 });
    // tar reads root's own copy, not the file cwrelease could still change.
    const tarball = join(next, 'release.tar.gz');
    writeFileSync(tarball, bytes, { mode: 0o600 });
    const flags = ['--no-same-owner', '--no-same-permissions'];
    const tar = spawnSync('tar', ['-xzf', tarball, '-C', next, ...flags, PLUGIN], {
      encoding: 'utf8',
    });
    if (tar.status !== 0) throw new Error(`tar failed: ${(tar.stderr ?? '').trim().slice(0, 200)}`);
    const plugin = join(next, PLUGIN);
    checkUsable(plugin);
    renameSync(plugin, out);
    seal(out);
  } catch (e) {
    removeSealed(out);
    throw e;
  } finally {
    removeSealed(next);
  }
  return m;
}

function flag(args: string[], name: string): string {
  const i = args.indexOf(name);
  const v = i >= 0 ? args[i + 1] : undefined;
  if (!v) throw new Error(`${name} is required`);
  return v;
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    const out = flag(args, '--out');
    const key = readFileSync(flag(args, '--public-key'), 'utf8');
    installPlugin(flag(args, '--app'), readImage(flag(args, '--image')), key, out);
    console.log(out);
  } catch (e) {
    console.error(`[lead-plugin] ${(e as Error).message}`);
    process.exit(1);
  }
}
