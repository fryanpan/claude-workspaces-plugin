#!/usr/bin/env bash
# The project's lead agent: one long-lived Claude Code session in a tmux
# session named `lead`, run as the `lead` user. entrypoint.sh starts
# `lead.sh supervise` as that user, with an environment of its own: the
# Claude Code sign-in (CLAUDE_CODE_OAUTH_TOKEN) and its label on the central
# list (CW_LEAD_TOKEN_LABEL), its board's socket (CW_BOARD_SOCKET), the
# agent's name (CW_AGENT_NAME), the running release's plugin
# (CW_LEAD_PLUGIN_DIR, empty for the image's copy) and, when the project has
# one, the repo's deploy key (CW_LEAD_GITHUB_DEPLOY_KEY), and none of the
# machine's other secrets. Root starts this again if it exits.
#
#   lead.sh supervise   keep the session running; start it again when it ends
#   lead.sh session     what runs inside tmux: Claude Code itself
#
# A session that ends is started again, resuming its last conversation
# (`--continue`) once there is one, after a wait that doubles from 5s up
# to 50s, so with the 5s check a restart comes within a minute. A session
# that lasted 5 minutes resets the count of quick ends (each under 5
# minutes); the sixth in a row means the session cannot start, and the
# supervisor stops starting it (below).
#
# A stuck session is ended and started again at once. Stuck is judged by
# lead-stuck.ts from the lead's own transcript, every 30s: the session was
# handed something to answer (a prompt, a channel event, a tool's result) and
# has written no reply for CW_LEAD_STUCK_AFTER seconds (default 1800). An
# idle lead, or one waiting on a tool or on a person to allow one, is never
# stuck. Three stuck ends in a row, with no reply in any of them, also stop
# the supervisor starting it.
#
# Stopping is the bound on a crash loop, and it reports itself: the log says
# `DOWN: <why>`, and $LEAD_ROOT/lead-health.json, which every start, restart
# and stop rewrites, says `"state":"down"` with the reason
# (`bun run machine:lead status` reads it from the Mac). The supervisor stays
# up and answers only a restart requested through the relay (below); a
# machine restart (`bun run machine:lead restart`, through the Fly API) or a
# deploy starts a fresh supervisor, which tries again.
#
# Team Lead can restart the session through the org relay: every 30s the
# supervisor runs lead-restart.ts, which prints `restart` only for a request
# the relay's own board token delivered onto this lead's inbox doc, naming
# this lead (CW_LEAD_INBOX_DOC and CW_RELAY_AGENT_ID: Fly secrets, which
# whoever installs the relay sets by hand; without them nothing is checked).
# The check is cut off after RESTART_CHECK_TIMEOUT seconds, so a board server
# that hangs cannot stop the supervisor watching the session. It then ends the
# session and starts it again at once, with `--continue`, and the restart
# does not count as a quick end. Attach to it with (env -i, so root's secrets
# stay root's):
#
#   fly ssh console --pty --app cw-<project> -C "env -i TERM=xterm-256color setpriv --reuid=lead --regid=lead --init-groups tmux attach -t lead"

HOME="${HOME:?}"
APP=/app
LEAD_ROOT="${CW_LEAD_ROOT:?set by entrypoint.sh}"
WORK="$LEAD_ROOT/work"
# Beside the lead's own folder, in the volume's root, which only root writes.
PLUGIN_COPY="${LEAD_ROOT%/*}/lead-plugin"
SESSION=lead
POLL=5
QUICK=300
CAP=50
GIVE_UP_AFTER=6
STUCK_GIVE_UP=3
# Seconds a reply may be owed before the session counts as stuck; 0 turns the
# check off.
STUCK_AFTER="${CW_LEAD_STUCK_AFTER:-1800}"
STUCK_CHECK_TIMEOUT=20
HEALTH="$LEAD_ROOT/lead-health.json"
# Polls between two restart checks: 6 x 5s.
RESTART_EVERY=6
# Seconds; the test suite shortens it, which nothing on the machine does.
RESTART_CHECK_TIMEOUT="${CW_LEAD_RESTART_CHECK_TIMEOUT:-20}"
# The plugin whose channel the session listens on (session, below).
CHANNEL_PLUGIN=claude-workspaces@inline
# The development channel prompt: its title, the choice Enter confirms, and
# how long to look for it (seconds; the test suite shortens it, which nothing
# on the machine does).
DIALOG_TEXT='Loading development channels'
DIALOG_CHOICE='I am using this for local development'
DIALOG_WAIT="${CW_LEAD_DIALOG_WAIT:-60}"
# Board events the relay kept for the session (pane-wake.ts), the folder they
# wait in until it is known whether the channel delivered them, and the folder
# the undelivered ones are moved to for the session to read (lead-wake.ts).
# The folders are outside the working folder, so a repository checked out
# there never holds a comment's words, and the session is given EVENTS with
# --add-dir, so it reads there with no one to allow the read. The line typed
# to wake the session is fixed: board text never reaches the terminal, only
# the files the session reads. WAKE_OWED exists while that line is owed, so a
# supervisor that starts again still types it.
INBOX="$LEAD_ROOT/board-inbox.md"
QUEUE="$LEAD_ROOT/board-queue"
EVENTS="$LEAD_ROOT/board-events"
WAKE_OWED="$LEAD_ROOT/board-wake-owed"
WAKE_LINE="New board activity: read each file in $EVENTS you have not read yet, oldest first, and act on each event in it."
# Text on the screen that means a menu is waiting for a person: a tool's
# permission prompt, a question, or any numbered choice. A key typed there
# would choose for them.
# The selected line of a numbered choice, and the question a permission prompt
# asks.
CURSOR_TEXT='^ *❯ *[0-9]+[.]'
ASK_TEXT='Do you want to'
MENU_TEXT="$ASK_TEXT|Esc to cancel|Enter to select|$CURSOR_TEXT"
# Seconds after which a wake the transcript never showed is typed again.
# A wake owed this long to a session that is not idle is reported, and a
# transcript that could not be read for this long no longer holds one back.
WAKE_RETYPE=120
# Seconds between two looks at an event whose turn is still running, and how
# long such a turn may run before lead-health.json says so.
TAKEN_EVERY=30
TAKEN_REPORT=1800
IDLE_CHECK_TIMEOUT=10

log() { echo "[lead] $(date -u +%FT%TZ) $*"; }
# In the background, so a TERM is handled at once rather than after the sleep.
pause() {
  sleep "$1" &
  wait $!
}

# The first run of Claude Code asks about its theme and whether to trust the
# folder, and nobody is at the terminal to answer. The home directory is the
# image's and starts fresh on every boot, so this is written each time.
prepare() {
  mkdir -p "$WORK" "$LEAD_ROOT/claude-projects" "$HOME/.claude" || return 1
  # Transcripts go to the volume, so they survive a restart.
  ln -sfn "$LEAD_ROOT/claude-projects" "$HOME/.claude/projects" || return 1
  if [ ! -e "$HOME/.claude.json" ]; then
    printf '{"hasCompletedOnboarding":true,"projects":{"%s":{"hasTrustDialogAccepted":true}}}\n' \
      "$WORK" >"$HOME/.claude.json" || return 1
  fi
  deploy_key || return 1
  usage_report
}

# What machine:tokens reads (token-usage.ts): the token's label, which this
# run only has if the entrypoint accepted the marker, and the status line
# command that keeps the session's rate limits (lead-usage.ts). A failure here
# costs a reading, not the lead.
usage_report() {
  printf '%s\n' "${CW_LEAD_TOKEN_LABEL:-}" >"$LEAD_ROOT/token-label" ||
    log "could not record the token's label"
  printf '{"statusLine":{"type":"command","command":"bun %s/infra/project-machine/lead-usage.ts"}}\n' \
    "$APP" >"$HOME/.claude/settings.json" || log "could not set the status line"
}

# The project repo's read-only deploy key, for git over SSH. It arrives
# BASE64 in the environment and is written to a file only this user can
# read; GitHub's host keys are pinned in the image (/etc/ssh/ssh_known_hosts).
# ssh does not read HTTPS_PROXY, and behind the network wall this user
# reaches only loopback, so there it goes out through the machine's proxy
# with a CONNECT (lead-proxy.ts). The entrypoint sets HTTPS_PROXY only then.
deploy_key() {
  [ -n "${CW_LEAD_GITHUB_DEPLOY_KEY:-}" ] || return 0
  local key="$HOME/.ssh/github_deploy_key"
  mkdir -p "$HOME/.ssh" && chmod 0700 "$HOME/.ssh" || return 1
  (umask 077 && printf '%s' "$CW_LEAD_GITHUB_DEPLOY_KEY" | base64 -d >"$key") || return 1
  local via=""
  [ -z "${HTTPS_PROXY:-}" ] ||
    via=" -o 'ProxyCommand=bun $APP/infra/project-machine/lead-proxy.ts connect %h %p'"
  git config --global core.sshCommand \
    "ssh -i $key -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes$via" || return 1
}

# Where Claude Code keeps the conversations of the working folder: under
# ~/.claude/projects, in a folder named for it with every character but
# letters and digits turned to -.
convo_dir() { printf '%s' "$HOME/.claude/projects/${WORK//[^a-zA-Z0-9]/-}"; }

# Whether the relay asked for this lead to be restarted (lead-restart.ts).
# Its errors go to this log; a failed check is never a restart.
restart_requested() {
  [ -n "${CW_LEAD_INBOX_DOC:-}" ] && [ -n "${CW_RELAY_AGENT_ID:-}" ] || return 1
  [ "$(timeout "$RESTART_CHECK_TIMEOUT" bun "$APP/infra/project-machine/lead-restart.ts")" = restart ]
}

# The plugin folder the session loads: the running release's, which root puts
# in $PLUGIN_COPY (lead-plugin.ts), else the image's. Any other path is
# refused, and so is a folder with a link in it or anything with a write bit,
# since the plugin's hooks and relay run with this user's sign-in.
plugin_dir() {
  local dir="${CW_LEAD_PLUGIN_DIR:-}" why=""
  if [ -n "$dir" ]; then
    if [ "$dir" != "$PLUGIN_COPY" ]; then
      why="it is not $PLUGIN_COPY"
    elif [ ! -f "$dir/.claude-plugin/plugin.json" ] || [ ! -f "$dir/mcp/relay.js" ]; then
      why="it holds no plugin"
    elif [ -n "$(find "$dir" \( -type l -o -perm -200 -o -perm -020 -o -perm -002 \) 2>&1 | head -n 1)" ]; then
      why="it holds a link or something that can be written"
    else
      printf '%s' "$dir"
      return
    fi
    log "not loading the plugin in $dir: $why" >&2
  fi
  printf '%s' "$APP/packages/plugin"
}

session() {
  cd "$WORK" || exit 1
  # The deploy key is in its file (deploy_key); the session's tools need
  # never see it in their environment.
  unset CW_LEAD_GITHUB_DEPLOY_KEY
  # From the same commit as the server.
  local args=(--plugin-dir "$(plugin_dir)")
  unset CW_LEAD_PLUGIN_DIR
  # A restart, a deploy included, resumes the last conversation in this
  # folder (convo_dir) rather than costing the lead its context; the first
  # boot has none and starts fresh.
  local convo
  convo=$(convo_dir)
  if compgen -G "$convo/*.jsonl" >/dev/null; then args+=(--continue); fi
  if [ "${CW_LEAD_REMOTE_CONTROL:-}" = 1 ]; then args+=(--remote-control "$CW_AGENT_NAME"); fi
  # The board events folder (wake_if_news), readable with no prompt.
  mkdir -m 700 -p "$EVENTS" && args+=(--add-dir "$EVENTS")
  # The board reaches the lead as channel events from the plugin's relay, and
  # Claude Code drops them unless the plugin is named here. A plugin loaded
  # with --plugin-dir has the id <name>@inline. Last, because the flag takes
  # every word after it.
  args+=(--dangerously-load-development-channels "plugin:$CHANNEL_PLUGIN")
  exec claude "${args[@]}"
}

# That flag makes Claude Code ask, on every start, whether this is local
# development, and nothing records the answer; the session sits on the
# question until somebody answers it. So once a session is started, this
# watches its screen for the question and confirms it, the first choice.
# In the background, so the supervisor goes on watching the session, and
# given up after DIALOG_WAIT seconds or when the session ends. It is bound
# to the session's process: a session started again under the same name has
# a watcher of its own, and an older one must not answer for it.
pane_pid() { tmux list-panes -t "$SESSION" -F '#{pane_pid}' 2>/dev/null | head -n 1; }

# Whether the question is the prompt waiting at the bottom of the screen, and
# nothing else on the screen is a choice. Its words alone are not enough: a
# resumed conversation (`--continue`) or a file the session shows can put them
# on the screen above a live permission prompt, where Enter approves the tool.
# So, counting non-blank lines: the selected choice is the dialog's own and is
# within the last 4, its title is within the 12 above it, no other numbered
# choice is selected anywhere on the screen, and no permission prompt asks.
dialog_active() {
  tmux capture-pane -p -t "$SESSION" 2>/dev/null | awk \
    -v title="$DIALOG_TEXT" -v choice="$DIALOG_CHOICE" -v cursor="$CURSOR_TEXT" -v ask="$ASK_TEXT" '
    /^[ \t]*$/ { next }
    { n++ }
    index($0, ask) { bad = 1 }
    $0 ~ cursor { if (index($0, choice)) at = n; else bad = 1 }
    index($0, title) { top = n }
    END { exit !(!bad && at && top && top < at && at - top <= 12 && n - at < 4) }'
}

answer_channel_prompt() {
  local i pid sent=0
  pid=$(pane_pid)
  [ -n "$pid" ] || return 0
  for ((i = 0; i < DIALOG_WAIT; i++)); do
    [ "$(pane_pid)" = "$pid" ] || return 0
    if dialog_active; then
      # Again each round while the question stays: an answer sent before
      # Claude Code reads keys is lost.
      tmux send-keys -t "$SESSION" Enter
      sent=$((sent + 1))
    elif [ "$sent" -gt 0 ]; then
      log "confirmed the development channel prompt"
      return 0
    fi
    pause 1
  done
  if [ "$sent" -gt 0 ]; then
    # It writes no transcript while it waits, so the stuck check cannot see it.
    log "the development channel prompt is still on screen after $sent answers; the session is waiting on it"
    health running "the development channel prompt was not answered"
  else
    log "no development channel prompt within ${DIALOG_WAIT}s; the board's events may not reach the session"
  fi
}

# Automatic restarts since this supervisor started, for lead-health.json.
restarts=0

# lead-health.json: running or down, when, why, and the restart count. Moved
# into place, so a reader never sees half of it. The reasons are this
# script's own words, so nothing in them needs escaping.
health() {
  local tmp="$HEALTH.$$"
  printf '{"state":"%s","at":%s,"why":"%s","restarts":%s}\n' \
    "$1" "$(date +%s)" "$2" "$restarts" >"$tmp" && mv -f "$tmp" "$HEALTH" ||
    log "could not record the lead's health"
}

# What lead-stuck.ts says of the session that started at $1: stuck,
# answered, waiting or quiet. Nothing when the check is off or fails, and
# a failed check is never stuck. Cut off like the restart check.
stuck_verdict() {
  [[ $STUCK_AFTER =~ ^[0-9]+$ ]] && [ "$STUCK_AFTER" -gt 0 ] || return 0
  timeout "$STUCK_CHECK_TIMEOUT" bun "$APP/infra/project-machine/lead-stuck.ts" \
    "$(convo_dir)" "$1" "$(date +%s)" "$STUCK_AFTER" 2>/dev/null
}

# Wake the session for board events its channel did not deliver. The relay's
# channel frames reach the session by themselves, and each costs one turn. The
# typed line is the fallback for when they do not: channels switched off for
# the account, a Claude Code that stopped taking them, a dropped stream.
#
# Once the relay's inbox has read the same size on two polls, so a burst is
# one batch, it is moved into $QUEUE. lead-wake.ts looks for each queued event
# in the session's transcript. One the session has taken and answered is
# settled. The rest are released into $EVENTS, and the line is typed, once two
# polls in a row find them missing and the session idle: a frame waiting for
# a busy session's next step shows up by then, and an idle one starts its turn
# on a frame in well under a second. In doubt the line is typed, because a
# second turn costs less than a lost event.
#
# The line is typed only when the session is idle at its input, and checked
# again between the typing and the Enter that submits it. It stays owed until
# the transcript shows it answered; one that was not is typed again after
# WAKE_RETYPE seconds, then less and less often. So an API failure, or a
# session that ends halfway, leaves it owed. Nothing is typed without an
# event, and no event is ever deleted.
#
# The line holds no digit on the machine (/data/lead/board-events), because a
# digit typed into a numbered choice can select it.
inbox_size=""
wakes=0
# What is waited for, since when, and whether lead-health.json says so:
# missing (the session must go idle), taken (a turn must end) or typed (the
# line must be answered).
owed_as=""
owed_since=0
owed_reported=0
typed_at=0
# Seconds until a line the transcript has not shown is typed again: doubled
# each time, so a transcript that never shows it does not cost a turn every
# two minutes for ever.
retype_after=$WAKE_RETYPE
UNANSWERED="a board wake was typed and has not been answered"
# When a line was last cleared unsent because a check gave no answer, the state
# it was typed in, and how long to wait before the next, doubled like
# retype_after. A change of state ends the wait.
hold_from=0
hold_state=""
hold_for=0
# 1 when the last look found events missing and the session idle.
missing_idle=0
next_look=0
# Since when the transcript has given no answer; 0 while it does.
unsure_since=0

# Nothing on the screen that a key would answer: no menu, and no development
# channel prompt.
screen_clear() {
  tmux has-session -t "$SESSION" 2>/dev/null || return 1
  ! tmux capture-pane -p -t "$SESSION" 2>/dev/null | grep -q -E "$DIALOG_TEXT|$MENU_TEXT"
}

# Whether the screen ends in the normal input box and the box holds $1 and
# nothing else, wrapped or not; "" for an empty one, whose faint example
# (Try "...") is not a draft. The box is a ❯ line between two rules. Below it
# only the footer lines known here may follow: this lead's status line
# (lead-usage.ts) and Claude Code's own hints. A prompt is none of those, so a
# screen that has one under the box, or that this does not know, fails. So does
# a word that asks in the 3 lines above, in case a prompt has such a box.
# Text is compared as bytes (LC_ALL=C), so any awk reads it as the machine's
# mawk does.
input_box_holds() {
  tmux capture-pane -p -t "$SESSION" 2>/dev/null | LC_ALL=C awk \
    -v want="$1" -v label="${CW_LEAD_TOKEN_LABEL:-}" -v nbsp=$'\xc2\xa0' '
    function asks(s) { return tolower(s) ~ /allow|approve|permission:|y\/n|enter|confirm|proceed/ }
    function footer(s) {
      if (s == "?forshortcuts" || s == "RemoteControlactive") return 1
      if (s == "⏵⏵automodeon(shift+tabtocycle)") return 1
      if (s == "⏵⏵accepteditson(shift+tabtocycle)" || s == "⏸planmodeon(shift+tabtocycle)") return 1
      if (label != "" && index(s, label) == 1) s = substr(s, length(label) + 1)
      return s ~ /^(5h[0-9]+%)?(7d[0-9]+%)?$/
    }
    function holds(s) { return s == want || (want == "" && index(s, "Try\"") == 1) }
    BEGIN { gsub(/[ \t]/, "", want); gsub(/[ \t]/, "", label) }
    { gsub(nbsp, ""); gsub(/[ \t]/, "") }
    $0 == "" { next }
    index($0, "───") == 1 {
      ok = open && holds(got) && !asks(a1 a2 a3)
      open = 0; rule = 1; next
    }
    index($0, "❯") == 1 && rule { ok = 0; open = 1; rule = 0; got = substr($0, length("❯") + 1); next }
    open { got = got $0; next }
    { if (!footer($0)) ok = 0
      rule = 0; a1 = a2; a2 = a3; a3 = $0 }
    END { exit !(ok && !open) }'
}

# Whether the session that started at $1 is still as it was found, $2: idle,
# or unknown, with a clear screen. The screen is read last, so it is the
# newest of the two readings. A failed or slow check is unknown. What the
# transcript said is left in $found.
found=""
still_idle() {
  found=$(timeout "$IDLE_CHECK_TIMEOUT" bun "$APP/infra/project-machine/lead-idle.ts" \
    "$(convo_dir)" "$1" 2>/dev/null)
  found=${found:-unknown}
  [ "$found" = idle ] || [ "$found" = "$2" ] || return 1
  screen_clear
}

# Type the line into a session found idle (or unknown for long enough), $2,
# that started at $1. Fails when it was not sent. With the state unknown only
# the screen is left to tell a prompt from the input box, so Enter also needs
# the box to show the line, read just before. What that does not cover is a
# prompt that opens in the few milliseconds between that read and the Enter.
type_wake() {
  local now
  now=$(date +%s)
  if ! tmux send-keys -t "$SESSION" -l "$WAKE_LINE"; then
    log "could not type the wake line; trying again at the next poll"
    return 1
  fi
  # The session may have moved on while the line was typed: a channel event
  # it took, or a menu that opened. Enter then would submit into a turn, or
  # approve a tool. So the whole check runs again, and if it fails the line is
  # cleared unsent with Ctrl-U, and the wake stays owed. Ctrl-U deletes the
  # input line back to its start, and selects nothing in a menu. Not Escape:
  # Escape interrupts a working model. Not Ctrl-C: Ctrl-C interrupts too, and
  # on an empty prompt a second one exits the session.
  if still_idle "$1" "$2" && { [ "$2" = idle ] || input_box_holds "$WAKE_LINE"; } &&
    tmux send-keys -t "$SESSION" Enter; then
    log "woke the session for board events its channel did not deliver"
    if [ "$typed_at" -gt 0 ]; then
      [ "$retype_after" -ge 3600 ] || retype_after=$((retype_after * 2))
      owed_reported=typed
      health running "$UNANSWERED"
    elif [ "$owed_reported" != 0 ]; then
      owed_reported=0
      health running "the owed board wake was typed"
    fi
    typed_at=$now
    hold_for=0
  else
    tmux send-keys -t "$SESSION" C-u
    log "the session was no longer idle after the wake line was typed; cleared it unsent, and the wake stays owed"
    # Not every poll, when the check may go on failing.
    if [ "$2" = unknown ] || [ "$found" = unknown ]; then
      hold_state=$2
      hold_from=$now
      if [ "$hold_for" = 0 ]; then hold_for=$WAKE_RETYPE; elif [ "$hold_for" -lt 3600 ]; then hold_for=$((hold_for * 2)); fi
    fi
    return 1
  fi
}

# Move the relay's inbox into the queue once it has stopped growing.
queue_inbox() {
  local size name
  # 2>/dev/null first: redirections apply left to right, so after the <
  # a missing inbox (the usual case) would print an error every poll.
  size=$(wc -c 2>/dev/null <"$INBOX") || size=0
  size=${size//[^0-9]/}
  if [ "${size:-0}" -gt 0 ] && [ "$size" = "$inbox_size" ]; then
    inbox_size=""
    wakes=$((wakes + 1))
    name="$QUEUE/$(date -u +%Y%m%dT%H%M%SZ)-$(printf '%06d' "$wakes").md"
    if mkdir -m 700 -p "$QUEUE" && mv -f "$INBOX" "$name"; then
      next_look=0
    else
      log "could not queue the board events for the session"
    fi
  elif [ "${size:-0}" -gt 0 ]; then
    inbox_size=$size
  else
    inbox_size=""
  fi
}

# Release every queued event undecided: what lead-wake.ts does, for when it
# cannot run. The marker first, as there.
release_all() {
  mkdir -m 700 -p "$EVENTS" && : >"$WAKE_OWED" && mv -f "$QUEUE"/*.md "$EVENTS/"
}

# One poll's work for a session that started at $1.
wake_if_news() {
  local now release queued=0 events line state
  queue_inbox
  if ! compgen -G "$QUEUE/*.md" >/dev/null && [ ! -e "$WAKE_OWED" ]; then
    missing_idle=0
    unsure_since=0
    wake_settled
    return 0
  fi
  now=$(date +%s)
  # Neither time may lie ahead of a clock that was set back.
  if [ "$now" -lt "$next_look" ] && [ $((next_look - now)) -le "$TAKEN_EVERY" ]; then return 0; fi
  next_look=0
  if [ "$typed_at" -gt "$now" ]; then typed_at=$now; fi

  release=0
  if [ "$unsure_since" -gt 0 ] && [ $((now - unsure_since)) -ge "$WAKE_RETYPE" ]; then
    release=force
  elif [ "$missing_idle" = 1 ]; then
    release=1
  fi
  missing_idle=0
  ! compgen -G "$QUEUE/*.md" >/dev/null || queued=1
  [ "$release" = 0 ] || screen_clear || release=0
  read -r events line state < <(timeout "$IDLE_CHECK_TIMEOUT" \
    bun "$APP/infra/project-machine/lead-wake.ts" \
    "$LEAD_ROOT" "$(convo_dir)" "$1" "$typed_at" "$release" "$WAKE_LINE" 2>/dev/null)
  if [ -z "$state" ]; then
    events=failed line=unseen state=unknown
    # It may have released some events before it failed, and a line typed
    # before that did not ask for them: only one typed from now on counts.
    if [ "$queued" = 1 ] && [ "$release" != 0 ] && [ "$typed_at" -gt 0 ]; then typed_at=$now; fi
    if [ "$release" = force ] && [ "$queued" = 1 ] && release_all; then
      events=released
      log "could not check the transcript for board events; handing them all over"
    fi
  fi
  if [ "$state" != unknown ]; then
    unsure_since=0
  elif [ "$unsure_since" = 0 ]; then
    unsure_since=$now
  fi
  # A fresh wake for these events, even if an earlier one was typed.
  if [ "$events" = released ]; then
    typed_at=0
    retype_after=$WAKE_RETYPE
  fi
  if [ "$events" = missing ] && [ "$state" = idle ]; then missing_idle=1; fi

  # A line already seen asked for what was in $EVENTS before this release.
  if [ "$line" = seen ] && [ "$events" != released ]; then
    rm -f "$WAKE_OWED"
    typed_at=0
  fi
  if [ "$events" = none ] && [ ! -e "$WAKE_OWED" ]; then
    wake_settled
    return 0
  fi
  if [[ $events =~ ^(none|taken)$ ]] && { [ "$line" = taken ] || [ ! -e "$WAKE_OWED" ]; }; then
    # A turn is at work on it: nothing to type unless that turn dies.
    waiting taken "$now" "$TAKEN_REPORT" "board events wait on a turn that has not ended"
    next_look=$((now + TAKEN_EVERY))
    return 0
  fi
  if [ -e "$WAKE_OWED" ]; then
    if [ "$typed_at" -gt 0 ] && [ $((now - typed_at)) -lt "$retype_after" ]; then
      waiting typed "$now" "$WAKE_RETYPE" "$UNANSWERED"
      return 0
    fi
    if [ "$hold_from" -gt "$now" ]; then hold_from=$now; fi
    [ "$hold_state" = "$state" ] || hold_for=0
    # With the state unknown, only into an empty input box: the Ctrl-U that
    # clears an unsent line would take a person's draft with it.
    if [ $((now - hold_from)) -ge "$hold_for" ] && { { [ "$state" = idle ] && screen_clear; } ||
      { [ "$state" = unknown ] && [ "$release" = force ] &&
        still_idle "$1" unknown && input_box_holds ""; }; }; then
      if type_wake "$1" "$state"; then return 0; fi
    fi
  fi
  # A session that never reads idle (a stop reason other than end_turn, or a
  # screen that keeps a menu) would hold the wake with no sign of it.
  waiting missing "$now" "$WAKE_RETYPE" "a board wake is owed and the session is not idle"
}

# Waiting for $1 at the time $2: after $3 seconds of it, say $4 once.
waiting() {
  if [ "$owed_as" != "$1" ]; then
    owed_as=$1
    owed_since=$2
  fi
  if [ "$owed_reported" != "$1" ] && [ $(($2 - owed_since)) -ge "$3" ]; then
    owed_reported=$1
    log "$4, for ${3}s"
    health running "$4"
  fi
}

# Nothing is owed any more: the events reached the session.
wake_settled() {
  owed_as=""
  if [ "$owed_reported" != 0 ]; then
    owed_reported=0
    health running "the owed board events reached the session"
  fi
}

# End the session, and its process with it: tmux's hangup is lost on a
# process whose event loop is stuck, so one that outlives it by 5 seconds is
# killed, with the process group it leads.
end_session() {
  local pid i
  pid=$(pane_pid)
  tmux kill-session -t "$SESSION" 2>/dev/null
  [[ $pid =~ ^[0-9]+$ ]] || return 0
  for i in 1 2 3 4 5; do
    kill -0 "$pid" 2>/dev/null || return 0
    pause 1
  done
  log "the session's process outlived its session; killing it"
  kill -KILL -- "-$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null
}

# Stop starting the session, and say so, until the relay asks for a restart.
go_down() {
  log "DOWN: $1; not starting the session again until a restart is requested through the relay or the machine restarts"
  health down "$1"
  local polls=0
  while :; do
    pause "$POLL"
    polls=$((polls + 1))
    if [ $((polls % RESTART_EVERY)) -eq 0 ] && restart_requested; then
      log "restart requested through the relay; starting the session"
      return
    fi
  done
}

supervise() {
  # end_session first, so a process that ignores tmux's hangup does not
  # outlive its supervisor and run beside the next one's session.
  trap 'end_session; tmux kill-server 2>/dev/null; exit 0' TERM INT
  local fails=0 stuck_row=0 started turns_from now delay polls ended
  mkdir -p "$LEAD_ROOT" 2>/dev/null
  health running "supervisor started"
  log "the session loads the plugin in $(plugin_dir)"
  while :; do
    started=$(date +%s)
    turns_from=$started
    polls=0
    ended=""
    # A session left by a supervisor that was killed is kept, not doubled.
    if tmux has-session -t "$SESSION" 2>/dev/null; then
      log "session already running; watching it"
      # The stuck check counts records from when the session started, not
      # from when this supervisor took it over.
      local was
      was=$(head -c 20 "$LEAD_ROOT/session-started" 2>/dev/null)
      # With no start on record, every turn in the transcript may be this
      # session's, so none is taken for an earlier one's.
      turns_from=1
      if [[ $was =~ ^[0-9]+$ ]] && [ "$was" -le "$started" ]; then
        started=$was turns_from=$was
      else
        log "no record of when the session started; counting every turn in its transcript"
      fi
    elif prepare &&
      # The command as separate words, so tmux runs it itself rather than
      # through a shell, and the lead's login shell (nologin) is never asked.
      tmux new-session -d -s "$SESSION" -x 200 -y 50 bash "$0" session; then
      echo "$started" >"$LEAD_ROOT/session-started" 2>/dev/null
      log "session started"
      answer_channel_prompt &
    else
      log "the session could not be started"
    fi
    while tmux has-session -t "$SESSION" 2>/dev/null; do
      pause "$POLL"
      polls=$((polls + 1))
      wake_if_news "$turns_from"
      [ $((polls % RESTART_EVERY)) -eq 0 ] || continue
      if restart_requested; then
        log "restart requested through the relay; ending the session"
        end_session
        ended=requested
        break
      fi
      # A session that ended on its own since the last look is not stuck.
      tmux has-session -t "$SESSION" 2>/dev/null || break
      case $(stuck_verdict "$started") in
        answered) stuck_row=0 ;;
        stuck)
          log "the session owes a reply and has written none for ${STUCK_AFTER}s; ending it"
          end_session
          ended=stuck
          break
          ;;
      esac
    done
    now=$(date +%s)
    case $ended in
      requested)
        fails=0
        stuck_row=0
        restarts=$((restarts + 1))
        log "session ended for a requested restart; starting it again"
        health running "restarted on request"
        continue
        ;;
      stuck)
        fails=0
        stuck_row=$((stuck_row + 1))
        if [ "$stuck_row" -ge "$STUCK_GIVE_UP" ]; then
          go_down "stuck $stuck_row times in a row"
          stuck_row=0
          health running "restarted on request"
        else
          restarts=$((restarts + 1))
          log "session ended stuck; starting it again"
          health running "restarted after it was stuck"
        fi
        continue
        ;;
    esac
    if [ $((now - started)) -ge "$QUICK" ]; then fails=0; fi
    fails=$((fails + 1))
    if [ "$fails" -ge "$GIVE_UP_AFTER" ]; then
      go_down "the session ended $fails times in a row, each within ${QUICK}s"
      fails=0
      stuck_row=0
      health running "restarted on request"
      continue
    fi
    delay=$((5 << (fails - 1)))
    if [ "$delay" -gt "$CAP" ]; then delay=$CAP; fi
    restarts=$((restarts + 1))
    log "session ended after $((now - started))s; starting it again in ${delay}s"
    health running "restarted after the session ended"
    pause "$delay"
  done
}

# Sourced by a test, this only defines the functions above.
[ "${BASH_SOURCE[0]}" = "$0" ] || return 0

case "${1:-}" in
  supervise) supervise ;;
  session) session ;;
  *)
    echo "usage: lead.sh supervise|session" >&2
    exit 64
    ;;
esac
