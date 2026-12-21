#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
npx --yes web-ext build --source-dir extension --overwrite-dest
zip=$(ls -t "$PWD"/web-ext-artifacts/*.zip | head -1)
xpi="${zip%.zip}.xpi"
cp "$zip" "$xpi"
echo "XPI: $xpi"
