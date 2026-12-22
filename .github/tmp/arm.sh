#!/usr/bin/env bash
# Temporary: one arm of the repeat runs. Removed before the PR is ready.
set -u
echo "== $1 $(nproc) cores"
case $1 in
  proof)
    bun test ./.github/tmp ./packages/server/test/{stop-pool-write,crash-before-write-back,stopped-store-stays-stopped}.test.ts 2>&1 | tail -n 120
    git checkout bde69118a -- packages/server/src
    echo "== the same stop, before the fix"
    bun test ./.github/tmp/stop-reopen.test.ts 2>&1 | grep -E 'PROOF|error|pass|fail'
    echo "== the stopped store, before the fix"
    T=packages/server/test/stopped-store-stays-stopped.test.ts
    bun test "./$T" 2>&1 | tail -n 25
    sed -i '/tickers).toBe(0)/d' "$T"
    bun test "./$T" 2>&1 | tail -n 40
    git checkout HEAD -- packages
    # Natural: the crash cases as they are, many processes at once.
    for p in $(seq 12); do
      bun test ./packages/server/test/{hydrate-clobber,sync-clobber,stop-pool-write,crash-before-write-back,stopped-store-stays-stopped}.test.ts --rerun-each 15 > "out.$p" 2>&1 &
    done
    wait
    cat out.* | awk '/^ *[0-9]+ pass$/{p+=$1} /^ *[0-9]+ fail$/{f+=$1} END{print "RESULT pass="p+0" fail="f+0}'
    grep -h '^(fail)' out.* | sed 's/ \[.*//' | sort | uniq -c
    ;;
  tries-*)
    bun packages/workspaces-app/scripts/build.ts --outdir "$RUNNER_TEMP/first-app" > /dev/null
    D=packages/workspaces-app/test/doc-save-race-browser-driver.ts
    # This arm waits for no pool write at stop: only the poll fix is on.
    [ "$1" = tries-2 ] && sed -i 's/landWaitMs = 2_000/landWaitMs = 0/' packages/server/src/file-binding.ts
    git diff --stat
    lane() {
      end=$((SECONDS + 1080))
      n=0
      while [ $SECONDS -lt $end ]; do
        n=$((n + 1))
        SAVE_RACE_TRIES=12 bun "$D" tries > "run.$1.$n.out" 2> "run.$1.$n.err"
        echo "lane $1 run $n exit $?"
      done
    }
    for l in 1 2 3 4; do lane "$l" & done
    wait
    bun .github/tmp/read.ts run.*.out
    for f in run.*.err; do grep -q 'gave up\|never happened\|Error' "$f" && { echo "--- $f"; tail -n 5 "$f"; }; done
    ;;
esac
exit 0
