#!/usr/bin/env bash
# Runs the LIVE real-input test (moves the real mouse!) once you've been away for 3 minutes.
# Waits for up to 6 hours. Exit: the test's code; 3 = aborted 3 times by user activity; 2 = never idle.
set -u

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
log="$root/test-e2e/last-real-run.log"
IDLE_MS=180000

say() { printf '%s %s\n' "$(date '+%F %T')" "$*"; }
note() { notify-send -u critical "$1" "${2:-}"; }

# Milliseconds since the last input from any device; empty if unavailable.
idle_ms() {
  gdbus call --session --dest org.gnome.Mutter.IdleMonitor \
    --object-path /org/gnome/Mutter/IdleMonitor/Core \
    --method org.gnome.Mutter.IdleMonitor.GetIdletime 2>/dev/null |
    sed -n 's/.*uint64 \([0-9]*\).*/\1/p'
}

unlocked() {
  [[ "$(gdbus call --session --dest org.gnome.ScreenSaver --object-path /org/gnome/ScreenSaver \
    --method org.gnome.ScreenSaver.GetActive 2>/dev/null)" == "(false,)" ]]
}

ready() {
  local idle
  idle="$(idle_ms)"
  [[ -n "$idle" ]] && (( idle >= IDLE_MS )) && unlocked
}

# 15s warning; fails as soon as the idle time drops (or the screen locks).
countdown() {
  local prev now
  prev="$(idle_ms)"
  # A touch since ready() would leave a small value that every later one passes.
  [[ -n "$prev" ]] && (( prev >= IDLE_MS )) || return 1
  note "Claude: real mouse test starts in 15s" "Move the mouse to cancel."
  for _ in {1..15}; do
    sleep 1
    now="$(idle_ms)"
    [[ -n "$now" && -n "$prev" ]] && (( now >= prev )) && unlocked || return 1
    prev="$now"
  done
}

deadline=$(( SECONDS + 6 * 3600 ))
aborts=0
say "waiting until you're away (idle 3 min, screen unlocked)"
while (( SECONDS < deadline )); do
  if ! ready; then
    sleep 10
    continue
  fi
  say "idle: starting the 15s countdown"
  # real.mjs stops if there is any input after this, also while Firefox is still starting.
  away_since="$(date +%s%3N)"
  if ! countdown; then
    say "cancelled by activity or screen lock; waiting again"
    note "Cancelled — will retry when you're away"
    continue
  fi
  say "running test-e2e/real.mjs"
  (cd "$root" && FIREFOX_CLAUDE_AWAY_SINCE="$away_since" node test-e2e/real.mjs) 2>&1 | tee "$log"
  code=${PIPESTATUS[0]}
  say "test finished with exit code $code"
  if (( code == 3 )); then
    aborts=$(( aborts + 1 ))
    if (( aborts >= 3 )); then
      say "aborted $aborts times by user activity; giving up"
      note "Claude: real mouse test gave up" "Interrupted $aborts times."
      exit 3
    fi
    say "aborted by user activity; waiting again"
    continue
  fi
  if (( code == 0 )); then
    note "Claude: real mouse test PASSED"
  else
    note "Claude: real mouse test FAILED — see test-e2e/last-real-run.log"
  fi
  exit "$code"
done
say "you were never away long enough; giving up after 6 hours"
exit 2
