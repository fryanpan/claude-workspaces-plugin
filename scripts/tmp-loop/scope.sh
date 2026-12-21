#!/bin/bash
# Temporary. The meeting driver as it was before each size got its own function
# (loop) and after (func), its browser and server replaced by fake-kit.ts.
T=packages/workspaces-app/test; O=$RUNNER_TEMP/o; mkdir -p "$O"
git checkout -q 8d2e5317b -- $T/lead-chat-meeting-page.ts $T/chrome-stall.ts $T/lead-chat-browser-reading.ts
K=../../../scripts/tmp-loop/fake-kit.ts
for f in loop:8d2e5317b^ func:8d2e5317b; do
  git show "${f#*:}:$T/lead-chat-meeting-browser-driver.ts" |
    sed -e "s#import { Cdp, launchChrome, sleep, stopBrowser } from.*#import { Cdp, sleep } from '../../../scripts/headless-chrome.ts'; import { launchChrome, stopBrowser, buildWidget, createServer, spawnSync } from '$K';#" \
      -e "s#import { type ChildProcess, spawnSync }#import { type ChildProcess }#" \
      -e "/^import { buildWidget }/d" \
      -e "s#import { type ServerHandle, createServer }#import { type ServerHandle }#" > "$T/tmp-${f%%:*}.ts"
done
LOOKS=3 timeout 60 bun $T/tmp-loop.ts 2>&1 | tail -30 | cut -c1-300
try() { # name form looks
  rm -f "$O"/*
  seq 8 | xargs -P 4 -I{} sh -c "LOOKS=$3 timeout 100 bun $T/tmp-$2.ts > $O/{} 2>&1; echo \$? > $O/{}.code"
  echo "RESULT $1 $2 looks=$3 ok=$(grep -lx 0 "$O"/*.code | wc -l)/8 $(grep -h '^looks' "$O"/* | sort | uniq -c | head -3 | tr '\n' ' ') $(grep -hE 'did not finish|never happened|^error' "$O"/* | sort | uniq -c | sort -rn | head -3 | cut -c1-160 | tr '\n' ' ')"
}
for l in 100 300 600; do try default loop $l; done
for l in 300 600; do try default func $l; done
export BUN_JSC_useDFGJIT=0; for l in 300 600; do try no-dfg loop $l; done
