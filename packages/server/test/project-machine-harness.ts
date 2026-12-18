/**
 * Stand-ins for running the project machine's shell scripts with no
 * container, shared by `project-machine-entrypoint.test.ts` and
 * `project-machine-lead.test.ts`.
 *
 * `id`, `setpriv`, `bun`, `cloudflared`, `claude`, `tmux`, `git` and the
 * file-ownership commands are stubs on PATH. The `setpriv` stub records the
 * user it was asked for, and every program it starts records that user, its
 * arguments and its whole environment.
 */
import { type ChildProcess, spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { waitFor } from './wait-for.ts';

export const repoRoot = join(import.meta.dir, '..', '..', '..');
export const machineDir = join(repoRoot, 'infra', 'project-machine');

/** Fixture secrets: obviously fake, and distinct, so a leak names itself. */
export const SECRETS = {
  CLOUDFLARE_TUNNEL_TOKEN: 'tunnel-token-riverbend',
  BACKUP_S3_ACCESS_KEY_ID: 'access-key-harborlight',
  BACKUP_S3_SECRET_ACCESS_KEY: 'secret-key-saltmarsh',
};
export const SERVER_OWN = { CW_ORG_ANTHROPIC_API_KEY: 'org-key-riverbend' };

/** A bash that has `wait -n` (4.3+): macOS's /bin/bash is 3.2. */
function modernBash(): string | null {
  const bash = Bun.which('bash');
  if (!bash) return null;
  const v = spawnSync(bash, ['-c', 'echo "${BASH_VERSINFO[0]}.${BASH_VERSINFO[1]}"'], {
    encoding: 'utf8',
  }).stdout.trim();
  const [major = 0, minor = 0] = v.split('.').map(Number);
  return major > 4 || (major === 4 && minor >= 3) ? bash : null;
}
export const BASH: string | null = modernBash();

/**
 * `sleep` and `date +%s` on a pretend clock: the file `$CLOCK` holds the
 * time, and each sleep moves it on by its length, so a ten-minute wait takes
 * no real time. The new time is moved into place, so a reader never sees the
 * clock half written, and the read, add and move hold a lock (`set -C` makes
 * the lock file's creation exclusive): the supervisor's poll and its prompt
 * watcher sleep at the same time, and two unlocked steps could lose one or
 * move the clock back. Builtins only, apart from the move and the unlock:
 * the supervisor calls `sleep` every poll, and a supervisor test runs a few
 * hundred polls, so each program started here is paid hundreds of times per
 * test. A real `sleep 0.01` here cost about 85ms per poll on macOS.
 */
export const PRETEND_SLEEP = `set -C; until { : > "$CLOCK.lock"; } 2>/dev/null; do :; done
echo "$1" >> "$CLOCK.sleeps"; read -r c < "$CLOCK"; echo $(( c + $1 )) > "$CLOCK.$$"; /bin/mv -f "$CLOCK.$$" "$CLOCK"
/bin/rm -f "$CLOCK.lock"`;
export const PRETEND_DATE = `if [ "$1" = +%s ]; then read -r c < "$CLOCK"; echo "$c"; else exec /bin/date "$@"; fi`;

/**
 * Kills each child's process group. For an `afterEach`: a supervisor left
 * running after its test keeps polling, and starting programs, through every
 * later test in the file.
 */
export function killGroups(children: ChildProcess[]): void {
  for (const c of children.splice(0)) {
    try {
      // A group whose every process has gone answers ESRCH.
      if (c.pid) process.kill(-c.pid, 'SIGKILL');
    } catch {}
  }
}

export interface Rec {
  uid: string;
  argv: string;
  env: Map<string, string>;
}

export interface Stubs {
  root: string;
  bin: string;
  log: string;
  volume: string;
}

/**
 * Stubs under a fresh folder in `scratch`. `real` names stubs to leave out,
 * so the real program on PATH runs; `bodies` replaces a stub's body.
 */
export function stubs(
  scratch: string,
  idOutput: string,
  real: string[] = [],
  bodies: Record<string, string> = {},
): Stubs {
  const root = mkdtempSync(join(scratch, 'run-'));
  // The volume's root: the test user's, 0700, so only its owner writes it.
  const volume = join(root, 'data');
  mkdirSync(volume, { mode: 0o700 });
  const bin = join(root, 'bin');
  const log = join(root, 'log');
  mkdirSync(bin);
  mkdirSync(log);
  const write = (name: string, body: string) => {
    if (real.includes(name)) return;
    writeFileSync(join(bin, name), `#!/bin/bash\n${bodies[name] ?? body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  // Every program a child runs as records who it is, then a long-lived one
  // stays up so the supervisor does not see it exit.
  // Written aside and moved in, so a reader never sees half a record.
  const record = `f=$(/usr/bin/mktemp "${log}/.part.XXXXXX")
{ echo "uid=\${STUB_UID:-root}"; echo "argv=$(basename "$0") $*"; /usr/bin/env; } > "$f"
/bin/mv "$f" "${log}/rec.$$.$RANDOM"`;
  // Root until setpriv has run; after it, the user it was asked for.
  write('id', `if [ -n "$STUB_UID" ]; then echo 10001; else echo ${idOutput}; fi`);
  write(
    'setpriv',
    `f=$(/usr/bin/mktemp "${log}/setpriv.XXXXXX"); echo "argv=setpriv $*" > "$f"
while [ $# -gt 0 ]; do
  case $1 in --reuid=*) export STUB_UID=\${1#--reuid=};; --) shift; break;; esac
  shift
done
exec "$@"`,
  );
  // The release check answers nothing, so the machine runs the image's app.
  // The lead's network wall (lead-egress.ts) applies, its proxy stays up and
  // its probe holds,
  // unless a test leaves `.egress-apply` (the reason it fails) or
  // `.egress-probe` (an exit code, then the probe's line) in the log folder:
  // the entrypoint gives bun only PATH, so a file is how a test reaches it.
  write(
    'bun',
    `${record}
case "$*" in
  *bin.ts*) exec /bin/sleep 1000;;
  *"lead-egress.ts apply"*)
    if [ -e "${log}/.egress-apply" ]; then cat "${log}/.egress-apply"; exit 1; fi
    echo "allowed: stub"; exit 0;;
  *"lead-egress.ts probe"*)
    if [ -e "${log}/.egress-probe" ]; then { read -r c; cat; } < "${log}/.egress-probe"; exit "$c"; fi
    echo "stub probe held"; exit 0;;
  *"lead-proxy.ts serve"*) echo "[lead-proxy] listening (stub)"; exec /bin/sleep 1000;;
esac
exit 0`,
  );
  // The health probe: no answer, unless a test says otherwise. Never the
  // real curl: port 8787 on a developer's machine is somebody's server.
  write('curl', 'printf 000');
  write('cloudflared', `${record}\nexec /bin/sleep 1000`);
  // Claude Code: records itself and its pid, then stays up, or exits at once
  // while the file .claude-exits exists. A number in the file is how many
  // more times it exits, so a test can ask for exactly n quick ends without
  // racing the supervisor to remove the file.
  write(
    'claude',
    `${record}\necho $$ >> "${log}/.claude-pids"
if [ -e "${log}/.claude-exits" ]; then
  read -r n < "${log}/.claude-exits"
  [ -z "$n" ] && exit 1
  [ "$n" -gt 0 ] && { echo $((n - 1)) > "${log}/.claude-exits"; exit 1; }
fi
exec /bin/sleep 1000`,
  );
  // tmux, as far as lead.sh uses it: a session is its one command, and it
  // exists while that command runs. As in tmux, a command given as one word
  // runs through the user's shell ($SHELL, else the login shell, which for
  // the machine's users is nologin), and one given as several words runs
  // directly.
  write(
    'tmux',
    `state="${log}/.tmux"; /bin/mkdir -p "$state"
cmd=$1; shift
case $cmd in
  new-session)
    name=""
    while [ $# -gt 0 ]; do case $1 in -d) shift;; -s) name=$2; shift 2;; -x|-y|-c) shift 2;; *) break;; esac; done
    if [ $# -eq 1 ]; then
      # Bash fills in SHELL when the environment has none; tmux would not.
      sh=$(/usr/bin/printenv SHELL || echo /usr/sbin/nologin)
      ( exec "$sh" -c "$1" ) </dev/null >/dev/null 2>&1 &
    else
      ( exec "$@" ) </dev/null >/dev/null 2>&1 &
    fi
    echo $! > "$state/$name.pid" ;;
  has-session)
    p=$(cat "$state/$2.pid" 2>/dev/null) && kill -0 "$p" 2>/dev/null ;;
  list-panes)
    cat "$state/$2.pid" 2>/dev/null ;;
  kill-session)
    p=$(cat "$state/$2.pid" 2>/dev/null) && kill "$p" 2>/dev/null; exit 0 ;;
  kill-server)
    for f in "$state"/*.pid; do kill "$(cat "$f")" 2>/dev/null; done; exit 0 ;;
  # The screen is the file .pane, which a test writes; keys sent are
  # recorded in .keys, and Enter clears the screen, as answering a prompt
  # would, unless .pane-sticks exists (a prompt that ignores its answer).
  # While .pane-box exists, an empty screen shows Claude Code's input box,
  # typed text (-l) shows in it, and C-u empties it. Typed text also puts .pane-on-type on the screen, if a
  # test left one: a menu that opens while a line is being typed.
  capture-pane)
    if ! cat "${log}/.pane" 2>/dev/null && [ -e "${log}/.pane-box" ]; then
      printf '────────\\n❯\\302\\240\\n────────\\n  ? for shortcuts\\n'
    fi
    exit 0 ;;
  send-keys)
    # .keys-fail: tmux refuses, as it does for a session that just ended.
    [ -e "${log}/.keys-fail" ] && exit 1
    while [ $# -gt 0 ]; do case $1 in -t) shift 2;; *) break;; esac; done
    # On a test's pretend clock, each key's time as well, written first so a
    # test that has seen a key in .keys finds its time.
    [ -n "$CLOCK" ] && echo "$(cat "$CLOCK") $*" >> "${log}/.keys-at"
    echo "$*" >> "${log}/.keys"
    if [ -e "${log}/.pane-box" ]; then
      [ "$1" = -l ] && printf '● Done.\\n────────\\n❯\\302\\240%s\\n────────\\n  ? for shortcuts\\n' "$2" > "${log}/.pane"
      [ "$1" = C-u ] && /bin/rm -f "${log}/.pane"
    fi
    [ "$1" = -l ] && [ -e "${log}/.pane-on-type" ] && /bin/mv "${log}/.pane-on-type" "${log}/.pane"
    [ "$*" = Enter ] && [ ! -e "${log}/.pane-sticks" ] && /bin/rm -f "${log}/.pane"; exit 0 ;;
esac`,
  );
  // The first backup waits an hour, and root's wait before it starts the
  // lead's supervisor again is 10s: both pass at once. Everything else that
  // sleeps waits long.
  write(
    'sleep',
    'case $1 in 3600) exit 0;; 10) exec /bin/sleep 0.2;; *) exec /bin/sleep 1000;; esac',
  );
  // git, as far as lead.sh uses it: its arguments, one line per call.
  write('git', `echo "\${STUB_UID:-root} $*" >> "${log}/.git"`);
  for (const name of ['mkdir', 'ln']) write(name, 'exit 0');
  // Each line is the user it ran as and its arguments; a symlink among them
  // adds a line of its own.
  write(
    'chown',
    `for a in "$@"; do if [ -L "$a" ]; then echo "link $a" >> "${log}/.chown"; fi; done
echo "\${STUB_UID:-root} $*" >> "${log}/.chown"`,
  );
  // Recorded, for the mode the snapshot is handed to the uploader with.
  write('chmod', `echo "\${STUB_UID:-root} $*" >> "${log}/.chmod"`);
  // A body for a program with no stub above is a stub of its own.
  for (const [name, body] of Object.entries(bodies)) write(name, body);
  return { root, bin, log, volume };
}

export function readRecords(log: string): { recs: Rec[]; setprivArgv: string[] } {
  const recs: Rec[] = [];
  const setprivArgv: string[] = [];
  for (const name of readdirSync(log)) {
    if (name.startsWith('.')) continue;
    const text = readFileSync(join(log, name), 'utf8');
    if (name.startsWith('setpriv.')) {
      setprivArgv.push(text.trim());
      continue;
    }
    const [uidLine = '', argvLine = '', ...envLines] = text.split('\n');
    const env = new Map<string, string>();
    for (const line of envLines) {
      const i = line.indexOf('=');
      if (i > 0) env.set(line.slice(0, i), line.slice(i + 1));
    }
    recs.push({ uid: uidLine.replace(/^uid=/, ''), argv: argvLine.replace(/^argv=/, ''), env });
  }
  return { recs, setprivArgv };
}

export function lines(log: string, name: string): string[] {
  try {
    return readFileSync(join(log, name), 'utf8').trim().split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

export function machineEnv(bin: string, volume: string): Record<string, string> {
  return {
    PATH: `${bin}:${dirname(BASH ?? '/bin/bash')}:/usr/bin:/bin`,
    CW_MACHINE_DATA_ROOT: volume,
    ...SECRETS,
    ...SERVER_OWN,
    BACKUP_RECIPIENT: 'age1harborlight',
    BACKUP_S3_BUCKET: 'harborlight-backups',
    BACKUP_S3_ENDPOINT: 'https://storage.riverbend.test',
  };
}

/**
 * Wait until a script's output holds `needle`, `times` times over. A script
 * that logs and then writes a file or starts a process can be seen to do the
 * second before its log line comes through the pipe, so a line is waited for,
 * never read the moment something else was seen.
 */
export function waitForLine(text: () => string, needle: string, times = 1): Promise<true> {
  return waitFor(() => text().split(needle).length - 1 >= times || null, {
    timeout: 10_000,
    describe: times === 1 ? `the line "${needle}"` : `the line "${needle}" ${times} times`,
  }) as Promise<true>;
}
