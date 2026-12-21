#!/bin/bash
# Temporary. Runs loop-scope.ts over poll counts, shapes and JIT settings.
bun --version
one() {
  local name=$1 shape=$2 polls=$3 bad=0 said=''
  for _ in $(seq 10); do
    out=$(timeout 60 bun scripts/tmp-loop/loop-scope.ts "$shape" "$polls" 2>&1) || { bad=$((bad + 1)); said=$out; }
  done
  echo "RESULT $name $shape polls=$polls bad=$bad/10 ${said:0:200}"
}
for p in 5 30 100 400 1500 6000 30000; do
  one default loop $p
  one default function $p
done
for p in 100 400 1500 6000 30000; do
  BUN_JSC_useDFGJIT=0 one no-dfg loop $p
  BUN_JSC_useFTLJIT=0 one no-ftl loop $p
  BUN_JSC_useConcurrentJIT=0 one no-concurrent loop $p
done
