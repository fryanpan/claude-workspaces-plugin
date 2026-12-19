/**
 * A stand-in browser with the one habit of a real Chrome that leaves a profile
 * behind: a helper that outlives it and writes the profile back.
 *
 * The helper waits to SEE the profile removed and makes it again half a second
 * later, so a cleanup that removes the profile while a helper lives fails every
 * time, and so does one that only looks a second time soon after. It carries `--user-data-dir=`, as
 * Chrome's own helpers do.
 */
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface ChromeStandin {
  bin: string;
  /** The helper's pid, or null until it has started. */
  helperPid: () => number | null;
}

/** Write the stand-in into `dir`, which the caller owns and removes. */
export function chromeWithLateHelper(dir: string): ChromeStandin {
  const pidFile = join(dir, 'helper.pid');
  const helper = join(dir, 'helper');
  const bin = join(dir, 'chrome');
  const readProfile =
    'for a in "$@"; do case "$a" in --user-data-dir=*) prof="${a#--user-data-dir=}";; esac; done';
  writeFileSync(
    helper,
    [
      '#!/bin/sh',
      readProfile,
      `echo $$ > '${pidFile}'`,
      'while [ -d "$prof" ]; do sleep 0.02; done',
      'sleep 0.5',
      'mkdir -p "$prof/Default/Cache"',
      '',
    ].join('\n'),
  );
  writeFileSync(
    bin,
    [
      '#!/bin/sh',
      readProfile,
      `'${helper}' --type=utility "--user-data-dir=$prof" </dev/null >/dev/null 2>&1 &`,
      `while [ ! -s '${pidFile}' ]; do sleep 0.02; done`,
      `printf '4242\\n/devtools/browser/fake\\n' > "$prof/DevToolsActivePort"`,
      'while :; do sleep 1; done',
      '',
    ].join('\n'),
  );
  chmodSync(helper, 0o755);
  chmodSync(bin, 0o755);
  return {
    bin,
    helperPid: () => (existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) || null : null),
  };
}
