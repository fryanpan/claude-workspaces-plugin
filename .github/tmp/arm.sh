#!/usr/bin/env bash
# Temporary: one arm of the repeat runs. Removed before the PR is ready.
set -u
echo "== $1 $(nproc) cores"
case $1 in
  proof)
    bun test ./.github/tmp/crash-proof.test.ts ./packages/server/test/stop-pool-write.test.ts 2>&1 | tail -n 80
    # Natural: the crash cases as they are, many processes at once.
    for p in $(seq 12); do
      bun test packages/server/test/hydrate-clobber.test.ts -t 'hydrating a dormant' --rerun-each 60 > "out.$p" 2>&1 &
    done
    wait
    cat out.* | awk '/^ *[0-9]+ pass$/{p+=$1} /^ *[0-9]+ fail$/{f+=$1} END{print "RESULT pass="p+0" fail="f+0}'
    grep -h '^(fail)' out.* | sed 's/ \[.*//' | sort | uniq -c
    ;;
  tries-*)
    bun packages/workspaces-app/scripts/build.ts --outdir "$RUNNER_TEMP/first-app" > /dev/null
    D=packages/workspaces-app/test/doc-save-race-browser-driver.ts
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
