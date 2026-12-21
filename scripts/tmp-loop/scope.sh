#!/bin/bash
# Temporary. The old drivers, whose loops over sizes make closures.
arm=$1; T=packages/workspaces-app/test; O=$RUNNER_TEMP/o; mkdir -p "$O"
low() { export BUN_JSC_thresholdForOptimizeAfterWarmUp=60 BUN_JSC_thresholdForJITAfterWarmUp=10 BUN_JSC_thresholdForOptimizeSoon=60; }
case $arm in
fake)
  git show ba1c73a44^:$T/board-tabs-browser-driver.ts | sed 's#\./follow-browser-kit.ts#../../../scripts/tmp-loop/fake-kit.ts#' > $T/tmp-tabs.ts
  POLLS=3 bun $T/tmp-tabs.ts 2>&1 | tail -1 | cut -c1-200
  try() {
    rm -f "$O"/*
    seq 12 | xargs -P 4 -I{} sh -c "POLLS=$2 timeout 60 bun $T/tmp-tabs.ts > $O/{} 2>&1; echo \$? > $O/{}.code"
    echo "RESULT $1 looks=$2 wrong=$(grep -lx 7 "$O"/*.code | wc -l)/12 ok=$(grep -lx 0 "$O"/*.code | wc -l) $(grep -h -B1 WRONG "$O"/* | head -2 | tr '\n' ' ')"
  }
  for p in 5 15 40 120; do try default $p; done
  for p in 5 15 40 120; do (low; try low-thresholds $p); done
  for p in 15 40; do (low; export BUN_JSC_useDFGJIT=0; try low-no-dfg $p); done
  ;;
written | written-low)
  git checkout -q e97507e12^ -- $T/lead-chat-written-browser-driver.ts
  [ $arm = written ] || low
  end=$(($(date +%s) + 660)); export end O T
  worker() { i=0; while [ "$(date +%s)" -lt $end ]; do i=$((i + 1)); timeout 200 bun $T/lead-chat-written-browser-driver.ts > "$O/$1-$i" 2> "$O/$1-$i.err"; echo "$?" > "$O/$1-$i.code"; done; }
  export -f worker; seq 4 | xargs -P 4 -I{} bash -c 'worker {}'
  echo "RESULT $arm runs=$(ls "$O"/*.code | wc -l) nonzero=$(grep -Lx 0 "$O"/*.code | wc -l) undelivered=$(grep -l '"delivered":false' "$O"/* | wc -l)"
  for f in $(grep -l '"delivered":false' "$O"/* | head -4); do echo "WRONG $(tail -1 "$f" | jq -c '.cases[]|select(.trace)|[.width,.way,.trace.frame.transcript,.trace.frame.held]' | cut -c1-400 | head -4)"; done
  grep -hE 'error:' "$O"/*.err | sort | uniq -c | head
  ;;
tabs | tabs-low)
  git checkout -q ba1c73a44^ -- $T/board-tabs-browser-driver.ts
  python3 - <<'P'
import re
p='packages/workspaces-app/test/follow-browser-kit.ts'; s=open(p).read()
a=s.index("    const v = await withTimeout(\n      Promise.resolve(read()),"); b=s.index("    if (v !== null",a)
s=s[:a]+"    const v = await read();\n"+s[b:]
s=s.replace("  cdp.close();\n  const browser","  (cdp as unknown as { gone?: boolean }).gone = true;\n  cdp.close();\n  const browser")
s=s.replace("  browserOf.set(cdp, b);","""  browserOf.set(cdp, b);
  const send = cdp.send.bind(cdp);
  cdp.send = async (m, p2, s2) => {
    if ((cdp as unknown as { gone?: boolean }).gone) {
      process.stderr.write(`WRONG the ${width} page was asked ${m} after it closed\\n`);
    }
    return send(m, p2, s2);
  };""")
open(p,'w').write(s)
P
  [ $arm = tabs ] || low
  end=$(($(date +%s) + 600)); export end O T
  worker() { i=0; while [ "$(date +%s)" -lt $end ]; do i=$((i + 1)); timeout 200 bun $T/board-tabs-browser-driver.ts > "$O/$1-$i" 2>&1; echo "$?" > "$O/$1-$i.code"; done; }
  export -f worker; seq 4 | xargs -P 4 -I{} bash -c 'worker {}'
  echo "RESULT $arm runs=$(ls "$O"/*.code | wc -l) nonzero=$(grep -Lx 0 "$O"/*.code | wc -l) wrong=$(grep -l WRONG "$O"/* | wc -l)"
  for f in $(grep -l WRONG "$O"/* | head -4); do echo "$(grep -m1 -B1 WRONG "$f" | tr '\n' ' ')"; done
  grep -hE 'error:' "$O"/* | sort | uniq -c | head
  ;;
esac
