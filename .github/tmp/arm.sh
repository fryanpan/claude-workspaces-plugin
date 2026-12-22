#!/usr/bin/env bash
# Temporary: removed before the PR is ready.
set -u
T="./packages/server/test/stop-pool-write.test.ts ./packages/server/test/stopped-store-stays-stopped.test.ts ./packages/server/test/crash-before-write-back.test.ts"
echo "== with the fixes"; bun test $T 2>&1 | tail -n 60
echo "== no row mark after the flush"
python3 - <<'P'
import re
p='packages/server/src/doc-store.ts'; s=open(p).read()
n=s.replace("if (!this.catalog.entry(doc.docId)?.pendingFileWrite) this.persistDocNow(doc);","")
assert n!=s; open(p,'w').write(n)
P
bun test $T 2>&1 | grep -E '^\((pass|fail)\)|error:|pass$|fail$'
git checkout -q HEAD -- packages
echo "== a stopped store takes its poll's answers"
python3 - <<'P'
p='packages/server/src/file-binding.ts'; s=open(p).read()
n=s.replace("if (this.stopped || this.bindings.get(docId) !== binding) return;","if (this.bindings.get(docId) !== binding) return;").replace("        if (this.stopped) return;\n        if (res.status","        if (res.status").replace("      binding.readTimer = null;\n      if (this.stopped) return;","      binding.readTimer = null;")
assert n.count('this.stopped')==s.count('this.stopped')-3; open(p,'w').write(n)
P
bun test $T 2>&1 | grep -E '^\((pass|fail)\)|error:|pass$|fail$'
git checkout -q HEAD -- packages
for p in $(seq 12); do
  bun test $T ./packages/server/test/{hydrate-clobber,sync-clobber}.test.ts --rerun-each 15 > "out.$p" 2>&1 &
done
wait
cat out.* | awk '/^ *[0-9]+ pass$/{p+=$1} /^ *[0-9]+ fail$/{f+=$1} END{print "RESULT pass="p+0" fail="f+0}'
grep -h '^(fail)' out.* | sed 's/ \[.*//' | sort | uniq -c
exit 0
