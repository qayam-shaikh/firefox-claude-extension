#!/usr/bin/env bash
# Run every headless browser test, two at a time, and print one line per test.
# The real cursor is never used here (that is real.mjs / run-when-idle.sh).
# Usage: test-e2e/run-all.sh [name ...]    e.g. run-all.sh forms gif   (default: all)
# LOG_DIR: where to keep the logs. JOBS: how many at a time.
set -uo pipefail
here=$(dirname -- "$(readlink -f -- "$0")")
export here LOG_DIR="${LOG_DIR:-$(mktemp -d)}"
mkdir -p "$LOG_DIR"
if [ $# -eq 0 ]; then
  set -- run $(cd "$here/features" && ls -- *.mjs | sed 's/\.mjs$//')
fi

one() {
  file="$here/features/$1.mjs"
  [ "$1" = run ] && file="$here/run.mjs"
  log="$LOG_DIR/$1.log"
  start=$SECONDS
  timeout --kill-after=10 420 node "$file" >"$log" 2>&1 </dev/null
  code=$?
  printf '%-4s %-12s passed=%-3s failed=%-3s %4ss  exit=%s\n' \
    "$([ $code -eq 0 ] && echo OK || echo FAIL)" "$1" \
    "$(grep -E '^ *PASS ' "$log" | sort -u | wc -l)" "$(grep -cE '^ *FAIL' "$log")" $((SECONDS - start)) $code
  return $code
}
export -f one

printf '%s\0' "$@" | xargs -0 -n1 -P "${JOBS:-2}" bash -c 'one "$1"' _
code=$?
echo "logs: $LOG_DIR"
exit $code
