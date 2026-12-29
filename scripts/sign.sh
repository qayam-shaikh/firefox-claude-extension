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

# Mozilla gives an ID to the first account that signs it, for good. So a personal copy gets
# an ID of its own, kept in .extension-id for updates. The project's ID is for "listed".
[[ -s .extension-id ]] || node -p '`firefox-claude-${crypto.randomUUID()}@local`' > .extension-id
copy=web-ext-artifacts/personal
mkdir -p "$copy"
find "$copy" -mindepth 1 ! -name .amo-upload-uuid -delete # that file lets web-ext resume
cp -r extension/. "$copy"
node -e '
  const fs = require("fs"), [, file, id] = process.argv;
  const manifest = JSON.parse(fs.readFileSync(file));
  manifest.browser_specific_settings.gecko.id = id;
  fs.writeFileSync(file, JSON.stringify(manifest, null, 2));
' "$copy/manifest.json" "$(cat .extension-id)"
npx --yes web-ext sign --channel=unlisted --source-dir "$copy"

# A fixed name, so that the guide can tell which file to pick.
fixed=web-ext-artifacts/firefox-claude-extension.xpi
xpi=$(ls -t web-ext-artifacts/*.xpi | grep -vxF "$fixed" | head -1)
cp "$xpi" "$fixed"
echo "Signed XPI: $PWD/$fixed"
echo "Turn off or remove any other copy of the extension, then install this file:"
echo "about:addons -> gear icon -> Install Add-on From File."
