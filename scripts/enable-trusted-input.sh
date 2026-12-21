#!/usr/bin/env bash
# Start this user's Firefox with the WebDriver BiDi server on 127.0.0.1.
# No root. Undo with disable-trusted-input.sh.
# Usage: enable-trusted-input.sh [port]   (default 47829)
set -euo pipefail
python3 -I "$(dirname -- "$(readlink -f -- "$0")")/trusted-input.py" enable "${1:-47829}"
