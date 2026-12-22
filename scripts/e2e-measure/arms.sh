#!/usr/bin/env bash
# Temporary measurement: the browser suite once per named arm, one runner. Removed before merge.
set -u
shard=$1
shift
here=$(cd "$(dirname "$0")" && pwd)
fail=0
path0=$PATH
for arm in "$@"; do
  export CW_CHROME_ARGS="--no-sandbox --disable-dev-shm-usage --disable-features=BackForwardCache"
  export TMPDIR=/tmp E2E_CHROME_EXTRA="" E2E_PROF_OUT="" PATH="$path0"
  unset CW_CHROME_BIN CW_COLLAB_CORE_DEFAULT
  case "$arm" in *prof*) export E2E_PROF_OUT="$RUNNER_TEMP/prof.jsonl" E2E_PROF_TS="$here/prof.ts" REAL_BUN="$(command -v bun)" PATH="$here/bin:$path0" ;; esac
  case "$arm" in *shm*) export TMPDIR=/dev/shm/t; mkdir -p "$TMPDIR" ;; esac
  case "$arm" in *nogpu*) export CW_CHROME_BIN="$here/chrome.sh" E2E_CHROME_EXTRA="--disable-gpu" ;; esac
  case "$arm" in *core*) export CW_COLLAB_CORE_DEFAULT=on ;; esac
  python3 "$here/cpu.py" > "$RUNNER_TEMP/cpu.txt" &
  pid=$!
  bun run test:vitest --shard="$shard" > "$RUNNER_TEMP/out.txt" 2>&1
  code=$?
  kill "$pid"
  wait "$pid"
  sed "s/^/[$arm] /" "$RUNNER_TEMP/out.txt"
  echo "E2EARM $arm exit=$code $(grep -E '^.{0,12}   Duration|      Tests ' "$RUNNER_TEMP/out.txt" | tr '\n' ' ')"
  sed "s/^/[$arm] /" "$RUNNER_TEMP/cpu.txt"
  [ "$code" = 0 ] || fail=1
done
if [ -f "$RUNNER_TEMP/prof.jsonl" ]; then sed 's/^/E2EPROF /' "$RUNNER_TEMP/prof.jsonl"; fi
exit 0
