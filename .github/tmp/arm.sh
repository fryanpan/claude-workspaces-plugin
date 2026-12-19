#!/usr/bin/env bash
# Temporary: one arm of the repeat runs. Removed before the PR is ready.
set -u
arm=$1; OLD=4bfd4aecc
G=packages/server/test/comment-in-bind-gap.test.ts
D=packages/server/test/deferred-bind-arbitration.test.ts
ALL="$G $D packages/server/test/dataless-bound-file.test.ts packages/server/test/file-stamp.test.ts packages/server/test/live-doc-fanout.test.ts packages/server/test/doc-origin-repo-binding.test.ts"
many() { # files, name filter, reruns, processes
  pids=(); for p in $(seq "$4"); do
    bun test $1 -t "$2" --rerun-each "$3" > "out.$p" 2>&1 & pids+=($!)
  done; wait "${pids[@]}"
  cat out.* | awk '/^ *[0-9]+ pass$/{p+=$1} /^ *[0-9]+ fail$/{f+=$1} END{print "RESULT pass="p+0" fail="f+0}'
  grep -h "^(fail)" out.* | sed 's/ \[.*//' | sort | uniq -c
  tail -n 4 out.1
}
once() {
  bun test $ALL > out.1 2>&1; echo "RESULT exit=$?"
  grep -E "^\(fail\)|^ *[0-9]+ (pass|fail)$" out.1
}
mutate() { python3 - "$@" <<'P'
import sys
p,a,b=sys.argv[1:4]
s=open(p).read(); assert s.count(a)==1,(p,a,s.count(a)); open(p,'w').write(s.replace(a,b)); print("MUTATED",a[:60])
P
}
S=packages/server/src
echo "== $arm"
case $arm in
  natural-old*) git checkout "$OLD" -- packages/server; many "$D" 'still lets disk win' 1500 4;;
  natural-new*) many "$D" 'whenever it was saved' 1500 4;;
  repeat-new*) many "$ALL" '' 40 2;;
  forced-old) git checkout "$OLD" -- $S; once;;
  new) once;;
  m-stamp) git checkout "$OLD" -- $S/file-stamp.ts; once;;
  m-nokeep) mutate $S/doc-store.ts "doc.meta.sourceUrl && !doc.textUnsaved" "false"; once;;
  m-comment-is-text) mutate $S/live-doc-fanout.ts "if (touchesText) doc.lastTextEditAt" "doc.lastTextEditAt"; once;;
  m-owed) mutate $S/doc-store.ts "return doc.lastTextEditAt !== undefined && doc.lastTextEditAt !== park.editedBefore" "return doc.lastContentChangeAt !== undefined"; once;;
  m-dirty) mutate $S/doc-store.ts "&& !doc.textUnsaved" ""; once;;
  m-noreset) mutate $S/doc-store.ts "      doc.textUnsaved = false;" ""; once;;
  m-home-live) mutate $S/file-binding.ts "{ liveWins: opts.liveWins === true }" "{ liveWins: !opts.force }"; once;;
  m-home-row) mutate $S/doc-store.ts "            this.catalog.entry(doc.docId)?.pendingFileWrite === true," "            false,"; once;;
  m-home-edit) mutate $S/doc-store.ts "            doc.lastTextEditAt !== undefined ||" ""; once;;
  m-stateat) mutate $S/doc-store.ts "kept && kept.stateAt === stateAt" "kept"; once;;
  m-unread) mutate $S/file-binding.ts "binding !== undefined && !binding.unreadAtAttach" "binding !== undefined"; once;;
esac
exit 0
