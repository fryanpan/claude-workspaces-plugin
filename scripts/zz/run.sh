p() { bun scripts/zz/probe.ts "$@"; }
p synthetic
p lane base 4
p lane base2 4
p lane noftl 4 1 BUN_JSC_useFTLJIT=0
p lane nodfg 4 1 BUN_JSC_useDFGJIT=0
p lane nobbq 4 1 BUN_JSC_useConcurrentJIT=0
p lane marker1 4 1 BUN_JSC_numberOfGCMarkers=1
p lane nogenconc 4 1 BUN_JSC_useConcurrentGC=0
p lane smol 4 1 --smol
bun --cpu-prof --cpu-prof-dir=/tmp/prof test packages/server/test/access-page.test.ts | tail -3; ls -la /tmp/prof || true
