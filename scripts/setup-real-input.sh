#!/usr/bin/env bash
# Give the logged-in seat user read/write access to /dev/uinput (for firefox-claude real input).
# Run once: pkexec /abs/path/scripts/setup-real-input.sh
set -euo pipefail

RULE=/etc/udev/rules.d/70-firefox-claude-uinput.rules

if [[ ${EUID} -ne 0 ]]; then
  echo "This script must run as root: pkexec $(readlink -f "$0")" >&2
  exit 1
fi

cat > "$RULE" <<'RULES'
KERNEL=="uinput", SUBSYSTEM=="misc", TAG+="uaccess", OPTIONS+="static_node=uinput"
RULES
chmod 0644 "$RULE"
echo "Installed udev rule: $RULE"

udevadm control --reload-rules
echo "Reloaded udev rules."

udevadm trigger --action=change /dev/uinput
udevadm settle --timeout=10
echo "Re-triggered /dev/uinput."

echo "Current access on /dev/uinput:"
acl=$(getfacl -p /dev/uinput)
printf '%s\n' "$acl"

# A named-user ACL entry (user:<name>:rw-) is what uaccess adds.
if grep -Eq '^user:[^:]+:rw' <<<"$acl"; then
  echo "OK: the seat user has read/write access to /dev/uinput."
else
  echo "Warning: no per-user rw ACL on /dev/uinput yet. Log out and back in, then check: getfacl /dev/uinput" >&2
  exit 1
fi
