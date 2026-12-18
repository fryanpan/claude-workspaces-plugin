p() { bun scripts/zz/probe.ts "$@"; }
M=BUN_JSC_numberOfGCMarkers=1
p lane base 4 | grep -A3 LANE
p lane m1 4 1 $M
p lane m1-routes 4 1 $M ZZ_ON=noroutes
p lane m1-routes-keys 4 1 $M ZZ_ON=noroutes,keys
p lane m1-rk-shm 4 1 $M ZZ_ON=noroutes,keys TMPDIR=/dev/shm
p lane m1-rk-noftl 4 1 $M ZZ_ON=noroutes,keys BUN_JSC_useFTLJIT=0
p lane m1-rk-dfg10k 4 1 $M ZZ_ON=noroutes,keys BUN_JSC_thresholdForOptimizeAfterWarmUp=10000 BUN_JSC_thresholdForOptimizeSoon=10000 BUN_JSC_thresholdForOptimizeAfterLongWarmUp=10000
p lane m1-rk-nodfg 4 1 $M ZZ_ON=noroutes,keys BUN_JSC_useDFGJIT=0
p lane m1-rk-dfg1thr 4 1 $M ZZ_ON=noroutes,keys BUN_JSC_numberOfDFGCompilerThreads=1 BUN_JSC_numberOfFTLCompilerThreads=1
mkdir -p /tmp/profs
ZZ_PROFDIR=/tmp/profs p lane m1-rk-prof 4 1 $M ZZ_ON=noroutes,keys
bun scripts/zz/prof.ts prof /tmp/profs/*.json
true
