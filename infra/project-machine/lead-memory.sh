#!/usr/bin/env bash
# The lead's memory ceiling where the machine has no cgroup v2 memory
# controller to enforce one (entrypoint.sh, lead_cgroup). Run as root.
#
#   lead-memory.sh bytes <size>          1280M, 2G, 512K or a byte count, in bytes
#   lead-memory.sh total <uid>           the memory every process of <uid> holds, in bytes
#   lead-memory.sh watch <size> <uid>    every CW_LEAD_MEMORY_POLL seconds (2 unless
#                                        set), kill every process of <uid> once
#                                        their total passes <size>. While they hold
#                                        under half of it, look every
#                                        CW_LEAD_MEMORY_CALM seconds (10)
#
# A process's memory is its PSS from /proc/<pid>/smaps_rollup, so a page the
# lead's processes share (the claude binary, a library) counts once across
# them, divided among its users; a kernel without smaps_rollup gives VmRSS
# from /proc/<pid>/status instead, which counts a shared page in every process
# and so kills sooner, never later. PSS is read only once the VmRSS total is
# over the cap, because it can only be lower and costs the kernel far more. A process belongs to <uid> when its real
# or effective uid is <uid>, so a child the lead starts is counted whatever it
# is called, and a lead process cannot leave the count except by becoming
# another user, which it has no way to do.
#
# Killing is every process of the user at once, with SIGKILL: the session,
# its tools and the lead's own supervisor. Root's loop in entrypoint.sh
# starts the supervisor again 10s later, and the session resumes its last
# conversation (lead.sh). Between two polls the lead can outgrow the cap;
# entrypoint.sh also sets the lead's oom_score_adj to 1000, so if the machine
# itself runs out first the kernel kills the lead before the server.
set -uo pipefail

PROC="${CW_MACHINE_PROC_ROOT:-/proc}"
# Only so a test can watch a kill without sending one.
KILL="${CW_LEAD_MEMORY_KILL:-kill}"

log() { echo "[machine] $(date -u +%FT%TZ) $*"; }

bytes() {
  local v=$1
  if [[ $v =~ ^([0-9]+)([KkMmGg]?)$ ]]; then
    local n=${BASH_REMATCH[1]}
    case ${BASH_REMATCH[2]} in
      K | k) echo $((n * 1024)) ;;
      M | m) echo $((n * 1024 * 1024)) ;;
      G | g) echo $((n * 1024 * 1024 * 1024)) ;;
      *) echo "$n" ;;
    esac
  else
    return 1
  fi
}

# A byte count as the cap is usually written: M, or K under a megabyte.
human() {
  if [ "$1" -ge 1048576 ]; then echo "$(($1 / 1048576))M"; else echo "$(($1 / 1024))K"; fi
}

# Sets rss_kb to the resident memory of every process of uid $1, in KB, and
# pids to those processes. Builtins only, one read per process: this runs
# every few seconds for the life of a machine whose shared CPU
# guarantees 6.25% of one core, so a fork or a line-by-line read here is taken
# from the board server.
UID_LINE=$'\nUid:[ \t]+([0-9]+)[ \t]+([0-9]+)'
RSS_LINE=$'\nVmRSS:[ \t]+([0-9]+)'
PSS_LINE=$'\nPss:[ \t]+([0-9]+)'
rss_kb=0 pss_kb=0 pids=() kbs=()
scan() {
  local want=$1 d text kb
  rss_kb=0 pids=() kbs=()
  for d in "$PROC"/[0-9]*; do
    text=""
    # read answers false at the end of the file, with the text in hand. A
    # process that ended since the folder was listed leaves text empty.
    { IFS= read -r -d '' text <"$d/status"; } 2>/dev/null
    [[ $text =~ $UID_LINE ]] || continue
    [ "${BASH_REMATCH[1]}" = "$want" ] || [ "${BASH_REMATCH[2]}" = "$want" ] || continue
    kb=0
    [[ $text =~ $RSS_LINE ]] && kb=${BASH_REMATCH[1]}
    rss_kb=$((rss_kb + kb))
    pids+=("${d##*/}")
    kbs+=("$kb")
  done
}

# Sets pss_kb to the same processes' memory with each shared page counted once.
# The kernel walks a process's whole page table to answer this, so it is asked
# only when the cheap total could be over the cap: a process's PSS is never
# more than its RSS.
share() {
  local i text kb
  pss_kb=0
  for i in "${!pids[@]}"; do
    kb=${kbs[i]} text=""
    { IFS= read -r -d '' text <"$PROC/${pids[i]}/smaps_rollup"; } 2>/dev/null
    [[ $text =~ $PSS_LINE ]] && kb=${BASH_REMATCH[1]}
    pss_kb=$((pss_kb + kb))
  done
}

watch() {
  local limit uid=$2 poll="${CW_LEAD_MEMORY_POLL:-2}" calm="${CW_LEAD_MEMORY_CALM:-10}" cap
  limit=$(bytes "$1") || {
    log "the lead's memory is NOT capped: $1 is not a size"
    exit 2
  }
  if ! [ -r "$PROC/self/status" ] && ! compgen -G "$PROC/[0-9]*/status" >/dev/null; then
    log "the lead's memory is NOT capped: cannot read $PROC"
    exit 2
  fi
  cap=$(human "$limit")
  log "watching the lead's processes against a $cap cap"
  while :; do
    scan "$uid"
    if [ $((rss_kb * 1024)) -gt "$limit" ]; then
      share
      if [ $((pss_kb * 1024)) -gt "$limit" ]; then
        log "the lead's processes hold $(human $((pss_kb * 1024))), over their $cap cap: killing all ${#pids[@]} of them"
        $KILL -KILL "${pids[@]}" 2>/dev/null || true
      fi
    fi
    if [ $((rss_kb * 2048)) -lt "$limit" ]; then sleep "$calm"; else sleep "$poll"; fi
  done
}

case "${1:-}" in
  bytes) bytes "${2:-}" ;;
  total)
    scan "${2:?uid}"
    share
    echo $((pss_kb * 1024))
    ;;
  watch) watch "${2:?size}" "${3:?uid}" ;;
  *)
    echo "usage: lead-memory.sh bytes <size> | total <uid> | watch <size> <uid>" >&2
    exit 64
    ;;
esac
