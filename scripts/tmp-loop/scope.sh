#!/bin/bash
# Temporary. loop-scope.ts over shapes, awaits and JIT settings, 8 runs each.
bun --version
one() {
  local name=$1 o=$RUNNER_TEMP/o; rm -rf "$o"; mkdir -p "$o"
  seq 8 | xargs -P 4 -I{} sh -c "timeout 80 bun scripts/tmp-loop/loop-scope.ts > $o/{} 2>&1; echo \$? > $o/{}.code"
  echo "RESULT $name shape=${SHAPE:-loop} looks=${LOOKS:-400} awaits=${AWAITS:-0} ok=$(grep -lx 0 "$o"/*.code | wc -l)/8 $(cat "$o"/? | grep -E 'WRONG|HUNG|rror' | sort | uniq -c | head -2 | cut -c1-260 | tr '\n' ' ')"
}
for l in 40 200 1000; do for a in 20 100 400 1500; do LOOKS=$l AWAITS=$a one plain; done; done
for a in 100 400 1500; do
  SHAPE=function LOOKS=400 AWAITS=$a one plain
  BUN_JSC_useDFGJIT=0 LOOKS=400 AWAITS=$a one no-dfg
  BUN_JSC_useFTLJIT=0 LOOKS=400 AWAITS=$a one no-ftl
  BUN_JSC_useConcurrentJIT=0 LOOKS=400 AWAITS=$a one no-concurrent
done
