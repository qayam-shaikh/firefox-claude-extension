#!/usr/bin/env bash
# Undo enable-trusted-input.sh: removes only what it added.
set -euo pipefail
python3 -I "$(dirname -- "$(readlink -f -- "$0")")/trusted-input.py" disable
