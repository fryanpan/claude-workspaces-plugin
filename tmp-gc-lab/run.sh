#!/usr/bin/env bash
# Temporary.
set -uo pipefail
cd "$(dirname "$0")"
uname -a
bun stalled.ts
[ "${ONLY_STALLED:-}" = 1 ] && exit 0
for target in 300 700 1200; do
  for shape in live garbage; do
    [ "$target" = 300 ] && [ "$shape" = garbage ] && continue
    for method in gc-true gc-false fullGC; do
      bun pause.ts "$target" "$shape" "$method" 10 || echo "failed $target $shape $method"
    done
  done
done
export BUN_JSC_forceRAMSize=17179869184
arm() { # name, rate, extra env
  name=$1; rate=$2; shift 2
  env BUN_JSC_logGC=1 "$@" bun schedule.ts 300 "$rate" 200 >"$name.out" 2>"$name.err"
  echo "ARM $name $*"
  grep SCHEDULE "$name.out"
  echo "eden=$(grep -c EdenCollection "$name.err") full=$(grep -c FullCollection "$name.err")"
  grep FullCollection "$name.err" | cut -c1-220 | head -12
}
arm default10 10 A=1 &
arm default3 3 A=1 &
arm growth05 10 BUN_JSC_heapGrowthMaxIncrease=0.5 &
wait
