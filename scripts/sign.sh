#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [ -z "${AMO_JWT_ISSUER:-}" ] || [ -z "${AMO_JWT_SECRET:-}" ]; then
  echo "Error: set AMO_JWT_ISSUER and AMO_JWT_SECRET (get them at https://addons.mozilla.org/developers/addon/api/key/)." >&2
  exit 1
fi
npx --yes web-ext sign --channel unlisted --source-dir extension \
  --api-key="$AMO_JWT_ISSUER" --api-secret="$AMO_JWT_SECRET"
echo "Signed .xpi is in: $PWD/web-ext-artifacts/"
