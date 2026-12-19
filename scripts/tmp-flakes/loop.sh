#!/bin/bash
# TEMPORARY: loop.sh <seconds> <parallel> <command...>; counts exits.
secs=$1 par=$2; shift 2
out=$(mktemp -d)
end=$(( $(date +%s) + secs ))
for p in $(seq "$par"); do
  ( n=0; while [ "$(date +%s)" -lt "$end" ]; do n=$((n + 1))
      if "$@" >"$out/$p-$n.log" 2>&1; then echo pass >>"$out/$p.res"; else echo fail >>"$out/$p.res"; cp "$out/$p-$n.log" "$out/FAIL-$p-$n.txt"; fi
    done ) &
  pids="$pids $!"
done
wait $pids
echo "RESULT runs=$(cat "$out"/*.res | wc -l) pass=$(cat "$out"/*.res | grep -c pass) fail=$(cat "$out"/*.res | grep -c fail)"
echo "ERRORS"; cat "$out"/FAIL-*.txt 2>/dev/null | grep -E '^error|^Expected|^Received|waitFor|never happened|\(fail\)' | cut -c1-200 | sort | sed -E 's/[0-9.]+ms/Nms/' | uniq -c | sort -rn | head -20
cat "$out"/FAIL-*.txt 2>/dev/null | grep DRAWS | cut -c1-900 | head -8
echo "DOC SCROLLS"; cat "$out"/*.log | grep -o 'DOC scrollers=[0-9]*' | sort | uniq -c
cat "$out"/*.log | grep 'DOC scrollers=0' | head -20
f=$(ls "$out"/FAIL-*.txt 2>/dev/null | head -1); [ -z "$f" ] || { echo "FIRST FAILURE"; tail -60 "$f" | cut -c1-400; }
exit 0
