p() { bun scripts/zz/probe.ts "$@"; }
p lane base2 4
p lane marker1 4 1 BUN_JSC_numberOfGCMarkers=1
p lane m1-noftl 4 1 BUN_JSC_numberOfGCMarkers=1 BUN_JSC_useFTLJIT=0
p lane m1-nodfg 4 1 BUN_JSC_numberOfGCMarkers=1 BUN_JSC_useDFGJIT=0
p lane m1-notimer 4 1 BUN_JSC_numberOfGCMarkers=1 BUN_GC_TIMER_DISABLE=1
p lane m1-bigheap 4 1 BUN_JSC_numberOfGCMarkers=1 BUN_JSC_forceRAMSize=34359738368
p lane m1-p6 6 1 BUN_JSC_numberOfGCMarkers=1
p lane m1-p8 8 1 BUN_JSC_numberOfGCMarkers=1
p lane nogc-quarter 2 0.25 BUN_JSC_useGC=0
p lane m1-quarter 2 0.25 BUN_JSC_numberOfGCMarkers=1
F=$(cat /tmp/chunk0.txt)
T="test --preload ./scripts/zz/prof.preload.ts"
ZZ_PROF=/tmp/prof.json bun $T $F > /tmp/o 2>&1; tail -4 /tmp/o; bun scripts/zz/prof.ts prof /tmp/prof.json
ZZ_HEAP=/tmp/heap.json bun $T $F > /tmp/o 2>&1; tail -4 /tmp/o; bun scripts/zz/prof.ts heap /tmp/heap.json
BUN_JSC_logGC=1 bun $T $F > /tmp/gc 2>&1; grep -ac 'GC END' /tmp/gc; grep -a 'GC' /tmp/gc | tail -5
sudo apt-get install -y -q linux-tools-$(uname -r) > /tmp/apt 2>&1 || tail -3 /tmp/apt
sudo sysctl -w kernel.perf_event_paranoid=-1 kernel.kptr_restrict=0
perf record -F 999 -g -o /tmp/perf.data bun $T $F > /tmp/o 2>&1; tail -2 /tmp/o
perf report -i /tmp/perf.data --no-children -g none --sort comm,dso --stdio 2>/dev/null | grep -v '^#' | head -25 | sed 's/^/PERF1 /'
perf report -i /tmp/perf.data --no-children -g none --sort dso,symbol --stdio 2>/dev/null | grep -v '^#' | head -70 | cut -c1-200 | sed 's/^/PERF2 /'
true
