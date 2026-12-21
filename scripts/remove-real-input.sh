#!/usr/bin/env bash
# Undo scripts/setup-real-input.sh.
# Run: pkexec /abs/path/scripts/remove-real-input.sh
set -euo pipefail

RULE=/etc/udev/rules.d/70-firefox-claude-uinput.rules

if [[ ${EUID} -ne 0 ]]; then
  echo "This script must run as root: pkexec $(readlink -f "$0")" >&2
  exit 1
fi

if [[ -e $RULE ]]; then
  rm -f -- "$RULE"
  echo "Removed udev rule: $RULE"
else
  echo "Udev rule not present: $RULE"
fi

udevadm control --reload-rules
echo "Reloaded udev rules."

udevadm trigger --action=change /dev/uinput
udevadm settle --timeout=10
echo "Re-triggered /dev/uinput."
echo "Current access on /dev/uinput (an already-granted ACL may persist until reboot or re-login):"
getfacl -p /dev/uinput
