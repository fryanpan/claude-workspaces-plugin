/**
 * A downloaded release waits for the lead to be idle before the machine
 * restarts into it (`infra/project-machine/release-wait.sh`).
 *
 * The real `release_loop` runs with the real release check against a local
 * release store. Time is a file: `sleep` moves it on by its length and stops
 * at the time the test allows (`advance`), and `date` and the check read it,
 * so an hour's wait takes no real hour and nothing happens between two steps
 * of a test. `setpriv` records the user it was asked for, `timeout` records
 * its limits and runs its command, and the look at the lead answers with the
 * codes the test wrote.
 * What those codes mean is `project-machine-release-lead.test.ts`.
 *
 * `release_loop` returning is the machine restarting: the entrypoint stops
 * when it does (`project-machine-self-update.test.ts`).
 */
import { afterAll, afterEach, describe, expect, it } from 'bun:test';
import { type ChildProcess, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EXIT } from '../../../infra/project-machine/release-lead.ts';
import {
  promote,
  readImage,
  readState,
  select,
} from '../../../infra/project-machine/release-store.ts';
import {
  BASH,
  PRETEND_DATE,
  killGroups,
  lines,
  machineDir,
  stubs,
} from './project-machine-harness.ts';
import { Store } from './project-machine-release-channel.ts';
import { commitFor, makeKeys, publish, writeImage } from './project-machine-release-fixture.ts';
import { waitFor } from './wait-for.ts';

const scratch = mkdtempSync(join(tmpdir(), 'machine-release-wait-'));
const children: ChildProcess[] = [];
const stores: Store[] = [];
afterEach(() => killGroups(children));
afterAll(() => {
  for (const s of stores) s.stop();
  rmSync(scratch, { recursive: true, force: true });
});
const keys = makeKeys();

const START = 1_000_000;
const UNREADABLE = 1;
/** What `timeout` exits with when it ends a look. */
const TIMED_OUT = 124;
const POLL = 300;

/** One poll of the channel, at the pretend time. */
const CHECK = `import { readFileSync } from 'node:fs';
import { check } from '${join(machineDir, 'release-cli.ts')}';
const [root, image, key, url, clock] = process.argv.slice(2);
const text = (p) => readFileSync(p, 'utf8').trim();
process.exit(await check(root, image, readFileSync(key, 'utf8'), text(url), Number(text(clock)) * 1000));
`;

/** What entrypoint.sh gives release_loop, and the loop, under the same shell options. */
const DRIVER = `set -euo pipefail
# Shell variables there, not environment, so only_env leaves them alone.
export -n HERE RELEASES LEAD_ROOT LEAD_RUNS
. "$HERE/run-as.sh"
. "$HERE/release-wait.sh"
log() { echo "[machine] $*"; }
release_cli() { exec "$REAL_BUN" "$CHECK" "$RELEASES" "$IMAGE" "$KEY" "$URL_FILE" "$CLOCK"; }
release_loop
`;

/** Moves the clock on, but never past the time in $CLOCK.until; says in $CLOCK.at where it stopped. */
const STEPPED_SLEEP = `read -r c < "$CLOCK"; read -r until < "$CLOCK.until"
while [ "$c" -ge "$until" ]; do
  echo "$c" > "$CLOCK.at"; /bin/sleep 0.01; read -r until < "$CLOCK.until"
done
echo $((c + $1)) > "$CLOCK.new"; /bin/mv -f "$CLOCK.new" "$CLOCK"`;

/** The look at the lead: the next code in .lead, whose last line stays. */
const LEAD_CODES = `log="$(dirname "$0")/../log"
read -r code < "$log/.lead"
if [ "$(wc -l < "$log/.lead")" -gt 1 ]; then
  /usr/bin/tail -n +2 "$log/.lead" > "$log/.lead.new"; /bin/mv -f "$log/.lead.new" "$log/.lead"
fi
echo "$STUB_UID $code" >> "$log/.looks"
exit "$code"`;

/** Moved into place, so the shell never reads half of it. */
function put(path: string, text: string): void {
  writeFileSync(`${path}.part`, text);
  renameSync(`${path}.part`, path);
}

function machine(opts: { env?: Record<string, string>; leadRuns?: boolean } = {}) {
  const store = new Store(scratch);
  stores.push(store);
  const image = writeImage(mkdtempSync(join(scratch, 'image-')), keys, 1);
  const s = stubs(scratch, '0', [], {
    sleep: STEPPED_SLEEP,
    date: PRETEND_DATE,
    timeout: `echo "$1 $2 $3" >> "$(dirname "$0")/../log/.limits"; shift 3; exec "$@"`,
    setpriv: `while [ "$1" != -- ]; do
  case $1 in --reuid=*) export STUB_UID="\${1#--reuid=}";; esac; shift
done
shift; exec "$@"`,
    bun: LEAD_CODES,
  });
  const releases = join(s.volume, 'releases');
  mkdirSync(releases);
  const clock = join(s.log, '.clock');
  const files = { check: join(s.root, 'check.ts'), key: join(s.root, 'key.pub') };
  const driver = join(s.root, 'driver.sh');
  const url = join(s.root, 'url');
  writeFileSync(files.check, CHECK);
  writeFileSync(files.key, keys.publicKey);
  writeFileSync(driver, DRIVER);
  writeFileSync(url, store.url);
  put(clock, `${START}\n`);
  put(`${clock}.until`, `${START}\n`);

  let out: string[] = [];
  let child: ChildProcess;
  const run = () => {
    out = [];
    child = spawn(BASH as string, [driver], {
      env: {
        PATH: `${s.bin}:/usr/bin:/bin`,
        HERE: machineDir,
        RELEASES: releases,
        LEAD_ROOT: join(s.volume, 'lead'),
        LEAD_RUNS: opts.leadRuns === false ? '0' : '1',
        REAL_BUN: process.execPath,
        CHECK: files.check,
        IMAGE: image,
        KEY: files.key,
        URL_FILE: url,
        CLOCK: clock,
        ...opts.env,
      },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    child.stdout?.on('data', (d: Buffer) => out.push(d.toString()));
    child.stderr?.on('data', (d: Buffer) => out.push(d.toString()));
  };
  run();
  const now = () => Number(readFileSync(clock, 'utf8'));
  return {
    releases,
    publish: (n: number) => publish(scratch, store, keys, n),
    /** The codes the next looks answer with; the last one stays. */
    lead: (...codes: number[]) => put(join(s.log, '.lead'), `${codes.join('\n')}\n`),
    now,
    limits: () => new Set(lines(s.log, '.limits')),
    looks: () => lines(s.log, '.looks'),
    unreachable: () => writeFileSync(url, 'http://127.0.0.1:1/nothing'),
    /** Lets `seconds` pass, and resolves once the loop has nothing left to do in them. */
    advance: async (seconds: number) => {
      const to = Number(readFileSync(`${clock}.until`, 'utf8')) + seconds;
      put(`${clock}.until`, `${to}\n`);
      await waitFor(
        () => {
          if (child.exitCode !== null) throw new Error(`the loop returned early:\n${out.join('')}`);
          return lines(s.log, '.clock.at').at(-1) === String(to);
        },
        { timeout: 40_000, describe: `the clock to reach ${to}` },
      );
    },
    /** Lets time run until the loop returns. Resolves with the seconds since the start. */
    restart: async () => {
      put(`${clock}.until`, '999999999\n');
      await waitFor(() => child.exitCode !== null, {
        timeout: 40_000,
        describe: 'the machine to restart',
      });
      expect(child.exitCode).toBe(0);
      return now() - START;
    },
    /** The loop dies and is started again, at the same pretend time. */
    crash: async () => {
      killGroups(children);
      await waitFor(() => child.signalCode !== null, { describe: 'the loop to be gone' });
      run();
    },
    /** The loop of the next boot, with the clock held where it is. */
    reboot: () => {
      put(`${clock}.until`, `${now()}\n`);
      run();
    },
    said: (words: string) =>
      waitFor(() => out.join('').includes(words), { describe: `the log to say "${words}"` }),
    /** The boot that follows the restart. */
    boot: () => select(releases, readImage(image), keys.publicKey).dir,
    waiting: () => existsSync(join(releases, 'incoming', 'channel.json')),
    takeNow: () => writeFileSync(join(releases, 'take-now'), ''),
    asked: () => existsSync(join(releases, 'take-now')),
  };
}

describe.skipIf(BASH === null)('a release on a machine whose lead is at work', () => {
  it('waits while the lead is busy, and restarts the machine once it is idle', async () => {
    const m = machine();
    m.lead(EXIT.busy);
    m.publish(2);
    await m.advance(POLL);
    expect(m.waiting()).toBe(true);
    await m.said('the lead is busy');
    await m.advance(1200);
    // Looked at twice a minute, as the lead's own user.
    expect(m.looks().length).toBeGreaterThanOrEqual(40);
    expect(new Set(m.looks())).toEqual(new Set([`lead ${EXIT.busy}`]));
    // Root ends a look that hangs: TERM at 20s, KILL 5s later.
    expect(m.limits()).toEqual(new Set(['-k 5 20']));

    m.lead(EXIT.idle);
    expect(await m.restart()).toBeLessThanOrEqual(POLL + 1200 + 30);
    await m.said('the lead is idle; restarting');
    expect(m.boot()).toBe(join(m.releases, commitFor(2)));
  }, 60_000);

  it('restarts after the longest wait when the lead is never idle, counted from the first release', async () => {
    const m = machine({ env: { CW_RELEASE_MAX_WAIT_MINUTES: '20' } });
    m.lead(EXIT.busy);
    m.publish(2);
    await m.advance(POLL + 600);
    // Neither a newer release nor a restart of the loop begins the wait again.
    m.publish(3);
    await m.advance(POLL);
    await m.crash();
    const took = await m.restart();
    expect(took).toBeGreaterThanOrEqual(POLL + 1200);
    expect(took).toBeLessThanOrEqual(POLL + 1200 + 30);
    await m.said('the longest allowed, 20 min');
    expect(m.boot()).toBe(join(m.releases, commitFor(3)));
  }, 60_000);

  it('takes the release when the start of its wait cannot be read, or is in the future', async () => {
    for (const since of [null, 'soon\n', '', `${START * 2}\n`]) {
      const m = machine();
      m.lead(EXIT.busy);
      m.publish(2);
      await m.advance(POLL);
      const file = join(m.releases, 'waiting-since');
      if (since === null) rmSync(file);
      else put(file, since);
      expect(await m.restart()).toBe(POLL + 30);
      await m.said('how long it has waited cannot be read');
    }
  }, 60_000);

  it('waits an hour when the setting is not a number it accepts', async () => {
    const m = machine({ env: { CW_RELEASE_MAX_WAIT_MINUTES: '100000' } });
    await m.said('using 60');
    m.lead(EXIT.busy);
    m.publish(2);
    const took = await m.restart();
    expect(took).toBeGreaterThanOrEqual(POLL + 3600);
    expect(took).toBeLessThanOrEqual(POLL + 3600 + 30);
  }, 60_000);

  it('restarts once, to the newest, when several releases arrive in the wait', async () => {
    const m = machine();
    m.lead(EXIT.busy);
    for (const n of [2, 3]) {
      m.publish(n);
      await m.advance(POLL);
    }
    // Published after the last poll, just before the lead goes idle.
    m.publish(4);
    m.lead(EXIT.idle);
    await m.restart();
    expect(m.boot()).toBe(join(m.releases, commitFor(4)));
    promote(m.releases);
    const s = readState(m.releases);
    expect([s.current?.commit, s.previous, s.failed]).toEqual([commitFor(4), null, []]);
    expect(m.waiting()).toBe(false);
  }, 60_000);

  it('goes on waiting when the lead starts a turn during the last check', async () => {
    const m = machine();
    // Busy at the poll; then idle at a look, and busy, or no answer, right after the check.
    const codes = [EXIT.busy, EXIT.idle, EXIT.busy, EXIT.idle, UNREADABLE, EXIT.busy];
    m.lead(...codes);
    m.publish(2);
    await m.advance(POLL + 120);
    expect(m.looks().slice(0, codes.length)).toEqual(codes.map((c) => `lead ${c}`));
    m.lead(EXIT.idle);
    await m.restart();
  }, 60_000);

  it('takes the waiting release when the channel stops answering', async () => {
    const m = machine();
    m.lead(EXIT.busy);
    m.publish(2);
    await m.advance(POLL);
    m.unreachable();
    await m.advance(POLL);
    m.lead(EXIT.idle);
    await m.restart();
    expect(m.boot()).toBe(join(m.releases, commitFor(2)));
  }, 60_000);
});

describe.skipIf(BASH === null)('a release on a machine with no lead to wait for', () => {
  it('is taken at once when no lead runs here', async () => {
    const m = machine({ leadRuns: false });
    m.publish(2);
    expect(await m.restart()).toBe(POLL);
    await m.said('no lead runs here');
    expect(m.looks()).toEqual([]);
  }, 60_000);

  it('is not taken before the first check when a boot left it there', async () => {
    const m = machine({ leadRuns: false });
    m.publish(2);
    await m.restart();
    // The boot fails to clear the download, and the loop starts again.
    const from = m.now();
    m.reboot();
    expect((await m.restart()) + START - from).toBe(POLL);
  }, 60_000);

  it("is taken at once when the lead's session is not running", async () => {
    const m = machine();
    m.lead(EXIT.down);
    m.publish(2);
    expect(await m.restart()).toBe(POLL);
    await m.said("the lead's session is not running");
  }, 60_000);

  it('is taken after three unreadable looks in a row, and not after one', async () => {
    const m = machine();
    m.lead(UNREADABLE, UNREADABLE, EXIT.busy, UNREADABLE, UNREADABLE, TIMED_OUT);
    m.publish(2);
    await m.restart();
    await m.said('could not be read 3 times in a row (last look: timed-out)');
    expect(m.looks()).toHaveLength(6);
  }, 60_000);

  it('is taken at once where the longest wait is 0', async () => {
    const m = machine({ env: { CW_RELEASE_MAX_WAIT_MINUTES: '0' } });
    m.lead(EXIT.busy);
    m.publish(2);
    expect(await m.restart()).toBe(POLL);
  }, 60_000);
});

describe.skipIf(BASH === null)('asking for a release now', () => {
  it('checks at once and restarts while the lead is busy', async () => {
    const m = machine();
    m.lead(EXIT.busy);
    await m.advance(20);
    m.publish(2);
    m.takeNow();
    expect(await m.restart()).toBe(30);
    await m.said('it was asked for now');
    expect(m.asked()).toBe(false);
    expect(m.boot()).toBe(join(m.releases, commitFor(2)));
  }, 60_000);

  it('does nothing when there is no newer release, and the next one waits as usual', async () => {
    const m = machine();
    m.lead(EXIT.busy);
    m.publish(1);
    m.takeNow();
    await m.advance(10);
    await m.said('there is no newer release to take');
    m.publish(2);
    await m.advance(POLL + 60);
    expect(m.waiting()).toBe(true);
  }, 60_000);

  it('holds the request while a release is on trial', async () => {
    const m = machine();
    m.lead(EXIT.busy);
    m.publish(2);
    m.takeNow();
    await m.restart();
    expect(m.boot()).toBe(join(m.releases, commitFor(2)));

    // Release 2 is on trial, so release 3 is not looked at yet.
    m.publish(3);
    m.takeNow();
    m.reboot();
    await m.advance(60);
    expect(m.waiting()).toBe(false);
    promote(m.releases);
    await m.restart();
    expect(m.boot()).toBe(join(m.releases, commitFor(3)));
  }, 60_000);
});
