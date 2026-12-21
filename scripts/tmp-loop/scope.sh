#!/bin/bash
# Temporary. loop-scope.ts over shapes, rests and JIT settings, 8 runs each.
bun --version
one() {
  local name=$1 o=$RUNNER_TEMP/o; rm -rf "$o"; mkdir -p "$o"
  seq 8 | xargs -P 4 -I{} sh -c "timeout 80 bun scripts/tmp-loop/loop-scope.ts > $o/{} 2>&1; echo \$? > $o/{}.code"
  echo "RESULT $name shape=${SHAPE:-loop} looks=${LOOKS:-400} rest=${REST:-0} ok=$(grep -lx 0 "$o"/*.code | wc -l)/8 $(cat "$o"/? | grep -E 'WRONG|HUNG|rror' | sort | uniq -c | head -2 | cut -c1-260 | tr '\n' ' ')"
}
export GC=1
export BUN_JSC_useEagerCodeBlockJettisonTiming=1
for l in 100 400 1500; do LOOKS=$l REST=1000 one eager; SHAPE=function LOOKS=$l REST=1000 one eager; done
BUN_JSC_useDFGJIT=0 LOOKS=400 REST=1000 one eager-no-dfg
BUN_JSC_useFTLJIT=0 LOOKS=400 REST=1000 one eager-no-ftl
unset BUN_JSC_useEagerCodeBlockJettisonTiming
for l in 100 400; do LOOKS=$l REST=0 one plain; LOOKS=$l REST=1000 one plain; LOOKS=$l REST=10000 one plain; done
SHAPE=function LOOKS=400 REST=10000 one plain
BUN_JSC_useDFGJIT=0 LOOKS=400 REST=10000 one plain-no-dfg
