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

DEV=/dev/uinput
TAG=/run/udev/static_node-tags/uaccess/uinput

udevadm control --reload-rules
echo "Reloaded udev rules."

# static_node= in our rule left this link behind. While it is there, the next
# login can give the access again. Keep it if another rule asks for the same.
if ! grep -qs 'static_node=uinput' /etc/udev/rules.d/*.rules /run/udev/rules.d/*.rules \
    /usr/local/lib/udev/rules.d/*.rules /usr/lib/udev/rules.d/*.rules; then
  rm -f -- "$TAG"
fi

if [[ ! -e $DEV ]]; then
  echo "$DEV does not exist, so no program can use it now."
  exit 0
fi

# Removing the rule does not take away an entry that was already given. Remove
# all entries; the trigger lets other packages' rules give theirs again.
if command -v setfacl >/dev/null; then
  setfacl -b "$DEV" || echo "setfacl could not remove the access entries on $DEV." >&2
else
  echo "setfacl is not installed (package: acl), so access already given cannot be removed now." >&2
fi

udevadm trigger --action=change "$DEV"
udevadm settle --timeout=10
echo "Re-triggered $DEV."

if ! acl=$(getfacl -p "$DEV"); then
  echo "Could not read the access list, so it is unknown whether access is gone. Restart the computer to be sure." >&2
  exit 1
fi
printf 'Current access on %s:\n%s\n' "$DEV" "$acl"
if grep -Eq '^user:[^:]+:' <<<"$acl"; then
  echo "Access is NOT gone: a user still has an entry on $DEV (see above)." >&2
  echo "Restart the computer. If the entry comes back, another package's rule gives it." >&2
  exit 1
fi
echo "Access is gone: no per-user entry is left on $DEV."
echo "A program that already has it open keeps it until that program closes."
