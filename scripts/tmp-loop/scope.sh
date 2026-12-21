#!/bin/bash
# Temporary. Repeats the fixed tests beside other files of their shards, and
# runs the old ones with the fault put in on purpose.
arm=$1; T=packages/workspaces-app/test; P=packages/server/test; O=$RUNNER_TEMP/o; mkdir -p "$O"
clean() { sed 's/\x1b\[[0-9;]*m//g' "$@"; }
case $arm in
browser-*)
  case $arm in *core*) export CW_COLLAB_CORE_DEFAULT=on ;; esac
  for i in $(seq 7); do
    CW_VITEST_KIND=browser timeout 400 bunx vitest run lead-chat-written-browser board-tabs-browser check-mock-render \
      follow-tour-browser lead-chat-voice-nav-browser presence-two-level-browser new-tab-click doc-first-load-browser > "$O/$i" 2>&1
    echo "RESULT $arm $i exit $? $(clean "$O/$i" | grep -E '^ +(Test Files|Tests|Duration) ' | tr -s ' ' | tr '\n' ' ')"
    clean "$O/$i" | grep -E '[✓❯✗×].*(lead-chat-written|board-tabs|check-mock)' | sed 's/^/RUN /'
    clean "$O/$i" | grep -E '^ *FAIL|relaunching it once' | sort -u | sed 's/^/FAILED /'
  done ;;
client)
  for i in $(seq 24); do
    timeout 200 bunx vitest run agent-do.test packages/app-kit packages/core > "$O/$i" 2>&1
    echo "RESULT client $i exit $? $(clean "$O/$i" | grep -E '^ +(Test Files|Tests) ' | tr -s ' ' | tr '\n' ' ') $(clean "$O/$i" | grep -E '[✓❯✗×].*agent-do' | tr -s ' ')"
    clean "$O/$i" | grep -E '^ *FAIL' | sort -u | sed 's/^/FAILED /'
  done ;;
server)
  { for i in $(seq 24); do echo "$P/one-writer-retired-write.test.ts $i"; echo "$P/one-writer-per-path.test.ts $i"
      ls $P/*.test.ts | sed -n "$((i * 9)),$((i * 9 + 5))p" | sed "s/$/ $i/"; done; } |
    xargs -P 8 -L 1 sh -c 'f=$(basename $0)-$1; timeout 200 bun test $0 > '"$O"'/$f 2>&1; echo $? > '"$O"'/$f.code'
  for t in one-writer-retired-write one-writer-per-path; do
    echo "RESULT server $t runs=$(ls "$O"/$t*.code | wc -l) red=$(grep -Lx 0 "$O"/$t*.code | wc -l) $(clean "$O"/$t.test.ts-1 | grep -E '^ +[0-9]+ pass')"
  done
  echo "RESULT server all=$(ls "$O"/*.code | wc -l) red: $(grep -Lx 0 "$O"/*.code | xargs -n1 basename 2>/dev/null | tr '\n' ' ')" ;;
old-written)
  git checkout -q e97507e12^ -- $T/lead-chat-written-browser-driver.ts
  python3 - <<'Q'
p='packages/workspaces-app/test/lead-chat-written-browser-driver.ts'; s=open(p).read()
a="        step(`  say it (listeners"
assert s.count(a)==1 and s.count("v.transcript === said) ?? null")==1
s=s.replace(a,"        firstSaid ||= said;\n        const stale = cases.length < 2 ? said : firstSaid;\n"+a)
s=s.replace("v.transcript === said) ?? null","v.transcript === stale) ?? null")
s=s.replace("    const cases: WrittenCase[] = [];","    const cases: WrittenCase[] = [];\n    let firstSaid = '';")
open(p,'w').write(s)
Q
  for i in 1 2 3; do CW_VITEST_KIND=browser bunx vitest run lead-chat-written-browser 2>&1 | clean | grep -E '^ *(FAIL|Tests)|^AssertionError' | cut -c1-200 | sort -u | sed "s/^/RESULT $i /"; done ;;
old-tabs)
  git checkout -q ba1c73a44^ -- $T/board-tabs-browser-driver.ts
  python3 - <<'Q'
p='packages/workspaces-app/test/follow-browser-kit.ts'; s=open(p).read()
a=s.index("    const v = await withTimeout(\n      Promise.resolve(read()),"); b=s.index("    if (v !== null",a)
open(p,'w').write(s[:a]+"    const v = await read();\n"+s[b:])
p='packages/workspaces-app/test/board-tabs-browser-driver.ts'; s=open(p).read()
i=s.index("      for (const tab of tabs) {"); j=s.index("firstPerson.evaluate(drawn(tab.shown))")
s=s[:j]+"(steps.length < 12 ? firstPerson : stale).evaluate(drawn(tab.shown))"+s[j+len("firstPerson.evaluate(drawn(tab.shown))"):]
s=s[:i]+"      stale ??= firstPerson;\n"+s[i:]
s=s.replace("    for (const [width, height] of SIZES) {","    let stale: any;\n    for (const [width, height] of SIZES) {")
open(p,'w').write(s)
Q
  for i in 1 2; do CW_VITEST_KIND=browser bunx vitest run board-tabs-browser 2>&1 | clean | grep -E '^ *(FAIL|Tests)|^AssertionError|430 |gave up' | cut -c1-200 | tail -8 | sed "s/^/RESULT $i /"; done ;;
old-rest)
  A=packages/app-kit/test/agent-do.test.ts
  cp $A "$O/new.ts"
  slow() { python3 - "$1" <<'Q'
import re,sys
p='packages/app-kit/test/agent-do.test.ts'; s=open(p).read()
s,n=re.subn(r"(for \(const (?:value of \[6, 7, 8\]|write of burst)\)) (await post\([^;]*;)", r"\1 { \2 await new Promise((r) => setTimeout(r, 400)); }", s)
assert n==1
open(p,'w').write(s)
Q
    for i in $(seq 5); do bunx vitest run agent-do.test 2>&1 | clean | grep -E '^ *(FAIL|Tests)|^Error' | cut -c1-200 | sort -u | sed "s/^/RESULT agent-do 400ms between posts, $1 $i /"; done; }
  git checkout -q origin/main -- $A; slow old
  cp "$O/new.ts" $A; slow new
  M=packages/plugin/skills/building-a-mock/check-mock-render.mjs
  git show origin/main:$M > "$O/old.mjs"
  printf '%s\n' '#!/bin/sh' "echo x >> $O/launches; exec sleep 300" > "$O/chrome"; chmod +x "$O/chrome"
  node "$O/old.mjs" --url http://127.0.0.1:1/ --chrome "$O/chrome" 2>&1 | sed 's/^/RESULT old check: /'
  echo "RESULT old check launches=$(wc -l < "$O/launches")" ;;
esac
