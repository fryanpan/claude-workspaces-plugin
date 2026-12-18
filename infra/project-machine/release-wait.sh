# Sourced by entrypoint.sh, which runs `release_loop` as root: the machine's
# release check, and the wait for the lead to be idle before a restart.
#
# Every CW_RELEASE_POLL_SECONDS (300) it asks the channel for a newer signed
# release (release-cli.ts check). One that is found is downloaded into
# incoming/, replacing an older one there. While one is there, the lead is
# looked at every 30s, and release_loop returns, which restarts the machine
# into the release, when the first of these holds:
#
#   - the lead is idle (release-lead.ts);
#   - no lead runs here, its session is not running, or three looks in a row
#     could not tell;
#   - the wait has lasted CW_RELEASE_MAX_WAIT_MINUTES (60; 0 never waits),
#     counted from the first release of this wait. cwrelease keeps that time
#     in waiting-since, so neither a newer release nor a restart of this loop
#     starts it again;
#   - somebody asked for it now: the file take-now in the releases folder,
#     which only cwrelease and root can write (`machine:lead take-release`).
#
# The lead can make itself look busy or idle and nothing more. The look runs
# as the lead, root takes only its exit code, and a root timeout ends it.
#
# Uses from entrypoint.sh: HERE, RELEASES, LEAD_ROOT, LEAD_RUNS, log,
# release_cli, and run-as.sh.

# A whole number $1 from $2 to $3.
whole_number() {
  [[ $1 =~ ^[0-9]{1,6}$ ]] && [ "$((10#$1))" -ge "$2" ] && [ "$((10#$1))" -le "$3" ]
}

release_staged() { [ -f "$RELEASES/incoming/channel.json" ]; }

# What the lead is doing: none, down, idle, busy, unreadable, or timed-out when
# the look was still running at its limit. Its output goes
# nowhere, so a process it leaves behind cannot hold this shell open.
release_lead() {
  local status=0
  if [ "$LEAD_RUNS" != 1 ]; then
    echo none
    return 0
  fi
  (
    only_env PATH
    export HOME="$HOMES/lead" USER=lead LOGNAME=lead
    exec timeout -k 5 20 setpriv --reuid=lead --regid=lead --init-groups -- \
      bun "$HERE/release-lead.ts" "$LEAD_ROOT"
  ) </dev/null >/dev/null 2>&1 || status=$?
  case $status in
    20) echo idle ;;
    21) echo busy ;;
    22) echo down ;;
    124 | 137) echo timed-out ;;
    *) echo unreadable ;;
  esac
}

# Whether the downloaded release is taken now; `why` says why. A wait whose
# start cannot be read, or is in the future, is over: the machine must not
# stay on old code.
release_due() {
  local since="" now
  why=""
  if [ "$take_now" = 1 ]; then
    why="it was asked for now"
    return 0
  fi
  now=$(date +%s)
  read -r since 2>/dev/null <"$RELEASES/waiting-since" || true
  if ! [[ $since =~ ^[0-9]{1,12}$ ]] || [ "$((10#$since))" -gt "$now" ]; then
    why="how long it has waited cannot be read"
    return 0
  fi
  if [ $((now - 10#$since)) -ge $((max_wait * 60)) ]; then
    why="it has waited the longest allowed, ${max_wait} min"
    return 0
  fi
  lead=$(release_lead)
  case $lead in
    unreadable | timed-out) unreadable=$((unreadable + 1)) ;;
    *) unreadable=0 ;;
  esac
  case $lead in
    idle) why="the lead is idle" ;;
    none) why="no lead runs here" ;;
    down) why="the lead's session is not running" ;;
    unreadable | timed-out)
      [ "$unreadable" -lt 3 ] || why="the lead could not be read $unreadable times in a row (last look: $lead)"
      ;;
  esac
  [ -n "$why" ]
}

release_loop() {
  local poll="${CW_RELEASE_POLL_SECONDS:-300}" max_wait="${CW_RELEASE_MAX_WAIT_MINUTES:-60}"
  local tick=10 ticks=0 since_poll=0 polled checked=0 status
  # release_due reads and sets these.
  local take_now=0 unreadable=0 lead="" why="" told=0
  if ! whole_number "$poll" 1 86400; then
    log "CW_RELEASE_POLL_SECONDS is not a whole number from 1 to 86400; using 300"
    poll=300
  fi
  if ! whole_number "$max_wait" 0 720; then
    log "CW_RELEASE_MAX_WAIT_MINUTES is not a whole number from 0 to 720; using 60"
    max_wait=60
  fi
  poll=$((10#$poll))
  max_wait=$((10#$max_wait))
  if [ "$poll" -lt "$tick" ]; then tick=$poll; fi
  while :; do
    sleep "$tick"
    ticks=$((ticks + 1))
    since_poll=$((since_poll + tick))
    polled=0
    if [ -f "$RELEASES/take-now" ]; then
      rm -f "$RELEASES/take-now" || true
      log "asked to take the newest release now"
      take_now=1
      since_poll=$poll
    fi
    # Asked for now, and the channel did not answer or a release is on trial:
    # ask again at the next look rather than the next poll.
    if [ "$since_poll" -ge "$poll" ] || { [ "$take_now" = 1 ] && [ $((ticks % 3)) = 0 ]; }; then
      since_poll=0
      polled=1
      checked=1
      status=0
      (release_cli check) || status=$?
      if [ "$take_now" = 1 ] && [ "$status" = 0 ] && ! release_staged; then
        log "there is no newer release to take"
        take_now=0
      fi
    fi
    # One left by the boot, which clears it, means the boot failed: no sooner
    # than the first check, so that cannot restart the machine every 30s.
    if [ "$checked" = 0 ] || ! release_staged; then
      told=0
      continue
    fi
    if [ "$polled" = 0 ] && [ $((ticks % 3)) != 0 ]; then continue; fi
    if ! release_due; then
      if [ "$told" = 0 ]; then
        log "a newer release is downloaded and the lead is $lead; restarting when it is idle, or after ${max_wait} min"
        told=1
      fi
      continue
    fi
    if [ "$polled" = 0 ]; then
      # A release published since the last poll replaces this one, so the
      # machine restarts once. No answer leaves this one in place.
      (release_cli check) || true
      since_poll=0
      release_staged || continue
      # The check took time, and the lead may have started a turn in it. A
      # look that cannot tell is left for the next one to count.
      if [ "$why" = "the lead is idle" ]; then
        case $(release_lead) in busy | unreadable | timed-out) continue ;; esac
      fi
    fi
    log "a newer release is downloaded and $why; restarting the machine to boot it"
    return 0
  done
}
