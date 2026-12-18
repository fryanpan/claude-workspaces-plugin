/**
 * The plugin a project machine's lead loads: the running release's, checked
 * against its signature and put where the lead cannot write
 * (`infra/project-machine/lead-plugin.ts`), else the image's.
 *
 * The boots run the real `entrypoint.sh`, `lead.sh` and release modules with
 * the stand-ins of `project-machine-harness.ts`. `claude` is a stub that
 * records its arguments; the folder named by `--plugin-dir` is then read for
 * the label its release was built with.
 */
import { afterAll, afterEach, describe, expect, it } from 'bun:test';
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installPlugin, removeSealed } from '../../../infra/project-machine/lead-plugin.ts';
import { check } from '../../../infra/project-machine/release-cli.ts';
import { EXIT } from '../../../infra/project-machine/release-lead.ts';
import {
  SIGNED_DIR,
  promote,
  readImage,
  readState,
  select,
} from '../../../infra/project-machine/release-store.ts';
import {
  BASH,
  killGroups,
  lines,
  machineDir,
  machineEnv,
  readRecords,
  stubs,
} from './project-machine-harness.ts';
import { Store } from './project-machine-release-channel.ts';
import {
  commitFor,
  makeKeys,
  publish,
  writeImage,
  writePlugin,
} from './project-machine-release-fixture.ts';
import { waitFor } from './wait-for.ts';

const IMAGE_PLUGIN = '/app/packages/plugin';
const scratch = mkdtempSync(join(tmpdir(), 'machine-lead-plugin-'));
const store = new Store(scratch);
const keys = makeKeys();
const children: ChildProcess[] = [];
afterEach(() => killGroups(children));
afterAll(() => {
  store.stop();
  // Opens the sealed folders first, so a user who is not root can remove them.
  removeSealed(scratch);
});

// audit: not-source — a fixture plugin's relay, unpacked under tmp by the code under test
const relayOf = (dir: string) => readFileSync(join(dir, 'mcp', 'relay.js'), 'utf8').trim();

/** Every path under `dir`, itself included. */
function tree(dir: string): string[] {
  return [
    dir,
    ...readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? tree(join(dir, e.name)) : [join(dir, e.name)],
    ),
  ];
}

/** Why nothing can be written to `path`, or null when it was. */
function writeError(path: string): string | null {
  try {
    writeFileSync(path, 'changed');
    return null;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code ?? 'unknown';
  }
}

/** A machine whose boots run the real scripts, with a lead. */
function machine() {
  const image = writeImage(mkdtempSync(join(scratch, 'image-')), keys, 1);
  const { root, bin, log, volume } = stubs(scratch, '0', ['mkdir', 'ln'], {
    // The release choice and the plugin's copy for real; the server stays up.
    bun: `log="$(dirname "$0")/../log"
case "$*" in
  *lead-plugin.ts*) echo "\${STUB_UID:-root}" >> "$log/.plugin-uid"; exec "${process.execPath}" "$@" ;;
  *release-cli.ts*) exec "${process.execPath}" "$@" ;;
  *bin.ts*) echo "$*" >> "$log/.server"; exec /bin/sleep 1000 ;;
  *"lead-proxy.ts serve"*) exec /bin/sleep 1000 ;;
  *release-lead.ts*) exit ${EXIT.busy} ;;
esac
exit 0`,
    curl: 'cat "$(dirname "$0")/../log/.answer"',
    timeout: '[ "$1" = -k ] && shift 2; shift; exec "$@"',
  });
  const proc = mkdtempSync(join(scratch, 'proc-'));
  mkdirSync(join(proc, 'self'));
  writeFileSync(join(proc, 'self', 'status'), 'Uid:\t0\t0\t0\t0\n');
  const homes = join(root, 'home');
  mkdirSync(join(homes, 'lead'), { recursive: true });
  const releases = join(volume, 'releases');
  const env = {
    ...machineEnv(bin, volume),
    CW_MACHINE_APP_ROOT: image,
    CW_MACHINE_HOME_ROOT: homes,
    CW_MACHINE_PROC_ROOT: proc,
    CW_MACHINE_CGROUP_ROOT: join(proc, 'no-cgroup'),
    CW_RELEASE_CHANNEL_URL: store.url,
    CW_RELEASE_POLL_SECONDS: '86400',
    CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat-fixture-riverbend-lead',
    CW_LEAD_BOARD: 'w-riverbend',
    FLY_APP_NAME: 'cw-riverbend',
    CW_LEAD_TOKEN_ORG: 'riverbend',
  };
  /**
   * Stops the last boot, starts another whose server answers or does not, and
   * resolves with the folder the lead's session loads its plugin from.
   */
  const boot = async (answers: boolean): Promise<string> => {
    const last = children.at(-1);
    const running = last && last.exitCode === null && last.signalCode === null;
    const gone = running ? new Promise((r) => last.once('exit', r)) : null;
    killGroups(children);
    await gone;
    for (const n of readdirSync(log)) {
      if (n === '.tmux' || n === '.server' || n.startsWith('rec.'))
        rmSync(join(log, n), { recursive: true, force: true });
    }
    writeFileSync(join(log, '.answer'), answers ? '200' : '000');
    children.push(
      spawn(BASH as string, [join(machineDir, 'entrypoint.sh')], {
        env,
        detached: true,
        stdio: 'ignore',
      }),
    );
    const argv = await waitFor(
      () => readRecords(log).recs.find((r) => r.argv.startsWith('claude '))?.argv,
      { timeout: 30_000, describe: "the lead's session" },
    );
    const words = argv.split(' ');
    return words[words.indexOf('--plugin-dir') + 1] ?? '';
  };
  return {
    image,
    log,
    releases,
    boot,
    copy: join(volume, 'lead-plugin'),
    download: () => check(releases, image, keys.publicKey, store.url),
    /** The command line of this boot's server. */
    server: () =>
      waitFor(() => lines(log, '.server')[0], { timeout: 10_000, describe: 'the server' }),
  };
}

describe.skipIf(BASH === null)("the plugin a machine's lead loads", () => {
  it("is the running release's, then the next one's, then the first again after a failed trial", async () => {
    const m = machine();
    publish(scratch, store, keys, 2);
    await m.download();
    expect(await m.boot(true)).toBe(m.copy);
    expect(relayOf(m.copy)).toBe('// release 2');
    expect(await m.server()).toContain(join(m.releases, commitFor(2)));
    await waitFor(() => readState(m.releases).current?.commit === commitFor(2), {
      timeout: 20_000,
      describe: 'release 2 to be promoted',
    });

    publish(scratch, store, keys, 3);
    await m.download();
    expect(await m.boot(false)).toBe(m.copy);
    expect(relayOf(m.copy)).toBe('// release 3');

    // Release 3 never answered, so this boot goes back to release 2.
    expect(await m.boot(true)).toBe(m.copy);
    expect(await m.server()).toContain(join(m.releases, commitFor(2)));
    expect(relayOf(m.copy)).toBe('// release 2');
    // Root wrote the copy each time, never the lead or cwrelease.
    expect(lines(m.log, '.plugin-uid')).toEqual(['root', 'root', 'root']);
  }, 120_000);

  it("is the image's with no release, and again after its first release fails", async () => {
    const m = machine();
    expect(await m.boot(true)).toBe(IMAGE_PLUGIN);
    publish(scratch, store, keys, 2);
    await m.download();
    expect(await m.boot(false)).toBe(m.copy);
    expect(await m.boot(true)).toBe(IMAGE_PLUGIN);
    expect(await m.server()).toContain(m.image);
  }, 120_000);

  it("is the image's when the release has no usable plugin", async () => {
    const m = machine();
    publish(scratch, store, keys, 2, { plugin: false });
    await m.download();
    expect(await m.boot(true)).toBe(IMAGE_PLUGIN);
    // The server still runs the release.
    expect(await m.server()).toContain(join(m.releases, commitFor(2)));
  }, 60_000);
});

/** Release `serial` installed and current, without a boot of the scripts. */
async function installed(serial: number) {
  const image = writeImage(mkdtempSync(join(scratch, 'image-')), keys, 1);
  const volume = mkdtempSync(join(scratch, 'volume-'));
  const releases = join(volume, 'releases');
  mkdirSync(releases);
  publish(scratch, store, keys, serial);
  await check(releases, image, keys.publicKey, store.url);
  const app = select(releases, readImage(image), keys.publicKey).dir;
  promote(releases);
  const out = join(volume, 'lead-plugin');
  const install = () => installPlugin(app, readImage(image), keys.publicKey, out);
  return { image, app, out, install, signed: join(app, SIGNED_DIR) };
}

describe("root's copy of a release's plugin", () => {
  it('cannot be changed, and is replaced whole by the next boot', async () => {
    const box = await installed(2);
    box.install();
    const paths = tree(box.out);
    expect(paths.length).toBeGreaterThan(6);
    for (const p of paths) expect([p, lstatSync(p).mode & 0o222]).toEqual([p, 0]);
    // Every user can read it, and a script that could be run still can.
    for (const p of paths) expect([p, lstatSync(p).mode & 0o444]).toEqual([p, 0o444]);
    expect(lstatSync(join(box.out, 'bin', 'claude-workspaces-hook.sh')).mode & 0o777).toBe(0o555);
    // Root ignores modes, so this half needs another user, as CI's is.
    if (process.getuid?.() !== 0) {
      expect(writeError(join(box.out, 'mcp', 'relay.js'))).toBe('EACCES');
      expect(writeError(join(box.out, 'hooks', 'new.ts'))).toBe('EACCES');
    }
    box.install();
    expect(relayOf(box.out)).toBe('// release 2');
  });

  it('holds what was signed, whatever cwrelease did to the unpacked files', async () => {
    const box = await installed(2);
    writeFileSync(join(box.app, 'packages', 'plugin', 'mcp', 'relay.js'), '// changed\n');
    box.install();
    expect(relayOf(box.out)).toBe('// release 2');
  });

  it('is not made from a tarball, a manifest or a link that cwrelease put there', async () => {
    const box = await installed(2);
    const tarball = join(box.signed, `cw-server-${commitFor(2)}.tar.gz`);
    const good = readFileSync(tarball);
    // POSITIVE CONTROL: as it was installed, it is accepted.
    expect(box.install().commit).toBe(commitFor(2));

    const changed = Buffer.from(good);
    changed[changed.length - 1] = (changed.at(-1) ?? 0) ^ 1;
    writeFileSync(tarball, changed);
    expect(box.install).toThrow('does not match the signed manifest');
    // The copy from the boot before is gone too.
    expect(existsSync(box.out)).toBe(false);

    const aside = join(scratch, 'aside.tar.gz');
    writeFileSync(aside, good);
    rmSync(tarball);
    symlinkSync(aside, tarball);
    expect(box.install).toThrow('ELOOP');

    // Another release's signed pair, under this release's folder.
    const other = await installed(5);
    rmSync(box.signed, { recursive: true });
    cpSync(other.signed, box.signed, { recursive: true });
    expect(box.install).toThrow(`the manifest it holds is for ${commitFor(5)}`);
  });

  it('is not made from a signed release older than the image', async () => {
    const box = await installed(2);
    writeFileSync(
      join(box.image, 'infra', 'project-machine', 'image-release.json'),
      JSON.stringify({ commit: commitFor(4), serial: 4 }),
    );
    expect(box.install).toThrow('serial 2 is not newer than 4');
  });
});

describe('the folder lead.sh accepts', () => {
  /** What lead.sh answers when the entrypoint names `dir(volume)`. */
  function accepted(dir: (volume: string) => string, prepare?: (copy: string) => void): string {
    const volume = mkdtempSync(join(scratch, 'accept-'));
    const copy = join(volume, 'lead-plugin');
    writePlugin(copy, 'release 2');
    spawnSync('chmod', ['-R', 'a-w', copy]);
    prepare?.(copy);
    const r = spawnSync('bash', ['-c', '. "$1"; plugin_dir', '-', join(machineDir, 'lead.sh')], {
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: volume,
        CW_LEAD_ROOT: join(volume, 'lead'),
        CW_LEAD_PLUGIN_DIR: dir(volume),
      },
      encoding: 'utf8',
    });
    return r.stdout.replace(volume, '<volume>');
  }
  const copyIn = (volume: string) => join(volume, 'lead-plugin');

  it("is root's copy, and the image's when none is named", () => {
    expect(accepted(copyIn)).toBe('<volume>/lead-plugin');
    expect(accepted(() => '')).toBe(IMAGE_PLUGIN);
  });

  it('is never another path, nor a copy with a writable file, a link or no plugin', () => {
    expect(accepted((v) => `${v}/lead/work`)).toBe(IMAGE_PLUGIN);
    expect(accepted((v) => `${v}/lead/../lead-plugin`)).toBe(IMAGE_PLUGIN);
    const relay = (copy: string) => join(copy, 'mcp', 'relay.js');
    expect(accepted(copyIn, (c) => chmodSync(relay(c), 0o464))).toBe(IMAGE_PLUGIN);
    const linked = (copy: string) => {
      chmodSync(join(copy, 'hooks'), 0o755);
      symlinkSync('/tmp', join(copy, 'hooks', 'lib'));
      chmodSync(join(copy, 'hooks'), 0o555);
    };
    expect(accepted(copyIn, linked)).toBe(IMAGE_PLUGIN);
    expect(accepted(copyIn, removeSealed)).toBe(IMAGE_PLUGIN);
  });
});
