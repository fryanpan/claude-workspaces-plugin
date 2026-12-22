#!/usr/bin/env bash
# Temporary measurement: the browser suite once per named arm, one runner. Removed before merge.
set -u
shard=$1
shift
here=$(cd "$(dirname "$0")" && pwd)
head=$PWD
export CW_CHROME_ARGS="--no-sandbox --disable-dev-shm-usage --disable-features=BackForwardCache"
n=0
for arm in "$@"; do
  n=$((n + 1))
  unset CW_COLLAB_CORE_DEFAULT CW_CHROME_BIN BUN_JSC_useFTLJIT
  export E2E_FEATURES=BackForwardCache E2E_SHELL="" E2E_JS="" E2E_SITES=""
  case "$arm" in *sites*) export E2E_SITES=--site-per-process ;; esac
  case "$arm" in *wrap*) export CW_CHROME_BIN="$here/chrome.sh" ;; esac
  case "$arm" in *spare*) export E2E_FEATURES=BackForwardCache,SpareRendererForSitePerProcess ;; esac
  case "$arm" in *shell*) export E2E_SHELL="$(ls "$RUNNER_TEMP"/shell/*/chrome-headless-shell)" ;; esac
  case "$arm" in *v8*) export E2E_JS="--no-opt --no-maglev" ;; esac
  case "$arm" in *jsc*) export BUN_JSC_useFTLJIT=0 ;; esac
  case "$arm" in core*) export CW_COLLAB_CORE_DEFAULT=on ;; esac
  case "$arm" in *base) cd "$RUNNER_TEMP/base" ;; *) cd "$head" ;; esac
  export CW_TEST_APP_BUNDLE="$RUNNER_TEMP/bundle-head"
  bun packages/workspaces-app/scripts/build.ts --outdir "$RUNNER_TEMP/first-$n"
  python3 "$here/cpu.py" > "$RUNNER_TEMP/cpu.txt" &
  pid=$!
  bun run test:vitest --shard="$shard" > "$RUNNER_TEMP/out.txt" 2>&1
  code=$?
  kill "$pid"
  wait "$pid"
  sed "s/^/[$arm] /" "$RUNNER_TEMP/out.txt"
  echo "E2EARM $arm exit=$code $(grep -E '^.{0,12}   Duration|      Tests |  Test Files ' "$RUNNER_TEMP/out.txt" | tr '\n' ' ')"
  sed "s/^/[$arm] /" "$RUNNER_TEMP/cpu.txt"
done
exit 0
