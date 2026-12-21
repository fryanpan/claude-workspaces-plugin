#!/bin/bash
# Temporary. The board-tabs driver's own loop, against pages that answer by
# themselves, over looks per wait and JIT settings.
bun --version
D=packages/workspaces-app/test/board-tabs-browser-driver.ts
sed 's#\./follow-browser-kit.ts#../../../scripts/tmp-loop/fake-kit.ts#' $D > packages/workspaces-app/test/tmp-tabs.ts
POLLS=5 bun packages/workspaces-app/test/tmp-tabs.ts 2>&1 | tail -3 | cut -c1-600
one() {
  local name=$1 p=$2 bad=0 other=0 said=''
  for _ in $(seq 10); do
    out=$(POLLS=$p timeout 60 bun packages/workspaces-app/test/tmp-tabs.ts 2>&1); c=$?
    if [ $c = 7 ]; then bad=$((bad + 1)); said=$(echo "$out" | grep -B1 WRONG | tr '\n' ' '); elif [ $c != 0 ]; then other="$c $(echo "$out" | tail -2 | tr '\n' ' ')"; fi
  done
  echo "RESULT $name looks=$p wrong=$bad/10 other=$other ${said:0:200}"
}
for p in 3 10 20 50 150 500; do one default $p; done
for p in 20 50 150; do
  BUN_JSC_useDFGJIT=0 one no-dfg $p
  BUN_JSC_useFTLJIT=0 one no-ftl $p
  BUN_JSC_useConcurrentJIT=0 one no-concurrent $p
done
