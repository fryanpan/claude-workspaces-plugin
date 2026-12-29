#!/usr/bin/env bash
# Temporary. The two rollbacks as an operator runs them, on a clone whose
# origin is a local bare repo, under a loop that relaunches as launchd does.
set -uo pipefail
W="$RUNNER_TEMP/dep"; mkdir -p "$W/home" "$W/data" "$W/client"
P=8790; B="http://127.0.0.1:$P"; bad=0
ok() { echo "  PASS  $1"; }
no() { echo "  FAIL  $1"; bad=$((bad + 1)); }
git config --global user.name rollback-test
git config --global user.email rollback-test@users.noreply.github.com
git config --global init.defaultBranch main
git clone -q --bare "$GITHUB_WORKSPACE" "$W/origin.git"
git -C "$W/origin.git" config --unset-all remote.origin.url || true
git -C "$W/origin.git" update-ref refs/heads/main "$OLD_SHA"
git -C "$W/origin.git" symbolic-ref HEAD refs/heads/main
git clone -q "$W/origin.git" "$W/prod"
git clone -q "$W/origin.git" "$W/author"
A="git -C $W/author"
$A fetch -q origin "$NEW_SHA" 2>/dev/null || $A fetch -q "$GITHUB_WORKSPACE" "$NEW_SHA"
export HOME_REAL="$HOME"
supervise() {
  while true; do
    echo "[loop] start $(date +%T) at $(git -C "$W/prod" rev-parse --short HEAD)"
    (cd "$W/prod" && HOME="$W/home" CW_CLIENT_ROOT="$W/client" CW_COLLAB_CORE=on CW_COLLAB_CORE_DEFAULT=on \
      CW_REQUIRE_SIGNIN_TO_WRITE=0 CW_SUMMARIES=0 CW_PLUGIN_REFRESH_MINUTES=0 CW_MACHINE_BURN_MINUTES=0 \
      bun scripts/serve.ts --no-watch --port $P --host 127.0.0.1 --data-dir "$W/data")
    c=$?
    echo "[loop] exit $c $(date +%T)"
    [ $c = 0 ] && return
    sleep 10
  done
}
supervise > "$W/sup.log" 2>&1 &
LOOP=$!
dep() { curl -s -m 5 "$B/api/deploy"; }
up() { for _ in $(seq 1 150); do dep | jq -e .liveness > /dev/null 2>&1 && return 0; sleep 2; done; return 1; }
# Up again after a deploy, and that deploy's boot confirmed.
healthy() { for _ in $(seq 1 150); do [ "$(dep | jq -r '.deploy.verification.state' 2>/dev/null)" = healthy ] && return 0; sleep 2; done; return 1; }
sw() { curl -s -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' -d '{}' "$B/workspaces/$WS/collab-core"; }
tasks() { curl -s "$B/workspaces/$WS/tasks?format=json" | jq -S . | sha256sum | cut -c1-16; }
src() { jq -r .sourceRef "$W/client/current/release.json"; }
show() { echo "    checkout $(git -C "$W/prod" rev-parse --short HEAD), release sourceRef $(src), switch route $(sw), tasks $(tasks)"; }
fail_out() { echo "stopped: $1"; tail -60 "$W/sup.log"; kill $LOOP; exit 1; }

echo "=== 1. main before the change, under the supervisor"
up || fail_out 'never up'
AU='{"id":"known-alice","name":"Alice","kind":"known","color":"#2e7dd7"}'
WS=$(curl -s -X POST -H 'content-type: application/json' -d "{\"name\":\"Harborlight\",\"author\":$AU}" "$B/workspaces" | jq -r .workspace.id)
curl -s -X POST -H 'content-type: application/json' -d "{\"title\":\"Alice can read the tide table\",\"author\":$AU}" "$B/workspaces/$WS/tasks" > /dev/null
sleep 2; show; T0=$(tasks); [ "$(sw)" != 404 ] && ok 'old code is serving' || no 'old code is serving'

echo "=== 2. the change lands and is deployed"
$A merge -q --squash "$NEW_SHA" > /dev/null && $A commit -qm 'The change, squashed' && $A push -q origin HEAD:main
curl -s -X POST -H 'content-type: application/json' -d '{}' "$B/api/deploy" | jq -c '{status:(.deploy.status//.status),message:(.deploy.message//.message)}'
healthy && ok 'verification healthy' || fail_out 'change never healthy'
show; [ "$(sw)" = 404 ] && ok 'new code is serving' || no 'new code is serving'
[ "$(tasks)" = "$T0" ] && ok 'the same tasks' || no 'the same tasks'

echo "=== 3. case one: the server answers. Revert on main, then POST /api/deploy"
$A revert --no-edit HEAD > /dev/null && $A push -q origin HEAD:main
t=$(date +%s)
curl -s -X POST -H 'content-type: application/json' -d '{}' "$B/api/deploy" | jq -c '{status:(.deploy.status//.status),message:(.deploy.message//.message)}'
sleep 3
healthy && ok "verification healthy after $(($(date +%s) - t))s on this runner" || fail_out 'revert never healthy'
show; [ "$(sw)" != 404 ] && ok 'old code is serving again' || no 'old code is serving again'
[ "$(tasks)" = "$T0" ] && ok 'the same tasks' || no 'the same tasks'
[ "$(git -C "$W/prod" rev-parse 'HEAD^{tree}')" = "$(git -C "$W/prod" rev-parse "$OLD_SHA^{tree}")" ] && ok "the checkout's tree is main's before the change" || no 'tree'

echo "=== 4. case two: a change that does not boot"
$A revert --no-edit HEAD > /dev/null
sed -i "2i throw new Error('does not boot');" "$W/author/packages/server/src/bin.ts"
$A commit -qam 'Does not boot' && $A push -q origin HEAD:main
curl -s -X POST -H 'content-type: application/json' -d '{}' "$B/api/deploy" | jq -c '{status:(.deploy.status//.status)}'
n0=$(grep -c '^\[loop\] start' "$W/sup.log"); t=$(date +%s)
until [ "$(grep -c '^\[loop\] start' "$W/sup.log")" -ge $((n0 + 3)) ] || [ $(($(date +%s) - t)) -gt 300 ]; do sleep 2; done
dep | grep -q . && no 'the server is down' || ok "the server is down after $(($(grep -c '^\[loop\] start' "$W/sup.log") - n0)) relaunches in $(($(date +%s) - t))s"
broken=$(git -C "$W/prod" rev-parse HEAD)
$A revert --no-edit HEAD~1..HEAD > /dev/null; $A revert --no-edit HEAD~2 > /dev/null; $A push -q origin HEAD:main
echo "    main now has the revert; waiting for two more relaunches with nobody acting"
n0=$(grep -c '^\[loop\] start' "$W/sup.log"); t=$(date +%s)
until [ "$(grep -c '^\[loop\] start' "$W/sup.log")" -ge $((n0 + 2)) ] || [ $(($(date +%s) - t)) -gt 200 ]; do sleep 2; done
[ "$(git -C "$W/prod" rev-parse HEAD)" = "$broken" ] && ok 'the supervisor did not pull the revert by itself' || no 'the supervisor pulled'
dep | grep -q . && no 'still down' || ok 'still down'
t=$(date +%s)
git -C "$W/prod" pull -q --ff-only origin main && ok 'git pull --ff-only in the deploy checkout' || no 'pull'
up && ok "serving again $(($(date +%s) - t))s after the pull, on the next relaunch" || fail_out 'never came back'
sleep 5
show; [ "$(sw)" != 404 ] && ok 'old code is serving again' || no 'old code is serving again'
[ "$(tasks)" = "$T0" ] && ok 'the same tasks' || no 'the same tasks'
[ "$(git -C "$W/prod" rev-parse 'HEAD^{tree}')" = "$(git -C "$W/prod" rev-parse "$OLD_SHA^{tree}")" ] && ok "the checkout's tree is main's before the change" || no 'tree'
echo "    GET /api/deploy now says: $(dep | jq -c '{status:.deploy.status,verification:.deploy.verification}')"

echo "=== supervisor's own lines"
grep -E '^\[loop\]|supervisor\]|does not boot|\[deploy\]' "$W/sup.log" | cut -c1-230 | awk '!seen[$0]++' | head -120
kill $LOOP; pkill -P $LOOP || true
echo "$bad failed checks"; exit $((bad > 0))
