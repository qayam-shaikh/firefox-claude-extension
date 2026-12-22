#!/usr/bin/env bash
# Get a Mozilla-signed XPI so the extension survives restarts.
# Needs a free addons.mozilla.org account: https://addons.mozilla.org/developers/addon/api/key/
# Takes AMO_JWT_ISSUER and AMO_JWT_SECRET from the environment, or asks for them in a terminal.
# Re-signing needs a new "version" in extension/manifest.json each time.
# "sign.sh listed" is for the project's owner: it puts the version on addons.mozilla.org,
# with the texts in amo-listing.json, where anyone can install it with one click.
set -euo pipefail
cd "$(dirname "$0")/.."
channel=${1:-unlisted}
case "$channel" in listed | unlisted) ;; *) echo "Usage: scripts/sign.sh [listed]" >&2; exit 1 ;; esac

if [[ -z "${AMO_JWT_ISSUER:-}" || -z "${AMO_JWT_SECRET:-}" ]]; then
  if [[ ! -t 0 ]]; then
    echo "Set AMO_JWT_ISSUER and AMO_JWT_SECRET, or run this in a terminal. Get them at https://addons.mozilla.org/developers/addon/api/key/" >&2
    exit 1
  fi
  echo "Get your key and secret at https://addons.mozilla.org/developers/addon/api/key/"
  [[ -n "${AMO_JWT_ISSUER:-}" ]] || read -rp "JWT issuer: " AMO_JWT_ISSUER
  [[ -n "${AMO_JWT_SECRET:-}" ]] || { read -rsp "JWT secret (not shown): " AMO_JWT_SECRET; echo; }
  [[ -n "$AMO_JWT_ISSUER" && -n "$AMO_JWT_SECRET" ]] || { echo "Both are needed." >&2; exit 1; }
fi

# web-ext reads these from the environment, which keeps the secret out of the process list.
export WEB_EXT_API_KEY="$AMO_JWT_ISSUER" WEB_EXT_API_SECRET="$AMO_JWT_SECRET"

if [[ "$channel" == listed ]]; then
  npx --yes web-ext sign --channel=listed --amo-metadata=scripts/amo-listing.json --approval-timeout=0 --source-dir extension
  echo "Sent to Mozilla. It sends an e-mail when the page is public:"
  echo "https://addons.mozilla.org/firefox/addon/claude-extension-for-firefox/"
  exit
fi
npx --yes web-ext sign --channel=unlisted --source-dir extension

# A fixed name, so that a release can always link to it.
fixed=web-ext-artifacts/firefox-claude-extension.xpi
xpi=$(ls -t web-ext-artifacts/*.xpi | grep -vxF "$fixed" | head -1)
cp "$xpi" "$fixed"
echo "Signed XPI: $PWD/$fixed"
echo "Install it via about:addons -> gear icon -> Install Add-on From File."
