#!/bin/bash
# Releases Forge for Mac and iPhone from the committed code (docs/apps.md):
#   Mac:    Developer ID archive, notarized and stapled, zipped and EdDSA-signed for Sparkle, plus the appcast. With
#           --publish both go to a GitHub release `apps-v<version>` of the repository named by FORGE_SPARKLE_FEED
#           (https://github.com/<owner>/<repo>/releases/latest/download/appcast.xml), where every installed Mac app finds
#           the update within 15 minutes. Without --publish they stay in the output folder, with release.env (tag,
#           version, build, commit, repository) for whoever publishes them.
#   iPhone: archived and uploaded to TestFlight.
# Version and build follow the published appcast: the next build number and the next patch version. Nothing under
# apps/apple changed since the commit the last release was built from: exits 0 unless --force.
#
#   scripts/release.sh [--publish] [--force] [--version X.Y.Z] [--mac-only | --ios-only] [--out DIR] [--dry-run]
#
# Needs Config/Local.xcconfig (bundle ID, team, profiles, Sparkle feed and public key) and, never in git:
#   ~/.config/forge-apple/asc.json          {"key_id": …, "issuer_id": …, "team_id": …} of an App Store Connect API key,
#                                           whose .p8 is in ~/.appstoreconnect/private_keys/AuthKey_<key_id>.p8
#   ~/.config/forge-apple/sparkle-ed25519.key  the Sparkle private key (generate_keys -x)
#   ~/.config/forge-apple/keychain-pass     optional: unlocks ~/Library/Keychains/forge-signing.keychain-db
# Logs to ~/Library/Logs/forge-release/. Secrets are never printed.
set -euo pipefail
# the system tools first: Xcode's export breaks on Homebrew's rsync ("Copy failed")
export PATH=/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin
# Xcode itself, not the command line tools: DEVELOPER_DIR, else the selected one, else the newest in /Applications
if [ -z "${DEVELOPER_DIR:-}" ] && [ ! -d "$(xcode-select -p 2>/dev/null)/Platforms" ]; then
  DEVELOPER_DIR=$(ls -d /Applications/Xcode*.app 2>/dev/null | sort -V | tail -1)/Contents/Developer; export DEVELOPER_DIR
fi
cd "$(dirname "$0")/.."
CONF="$HOME/.config/forge-apple"
FORCE=0; DRY=0; PUBLISH=0; MAC=1; IOS=1; WANT_VERSION=; OUT=
while [ $# -gt 0 ]; do
  case "$1" in
    --force) FORCE=1 ;; --dry-run) DRY=1 ;; --publish) PUBLISH=1 ;; --mac-only) IOS=0 ;; --ios-only) MAC=0 ;;
    --version) WANT_VERSION=$2; shift ;;
    --out) OUT=$2; shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done
say() { printf '%s %s\n' "$(date -u +%H:%M:%SZ)" "$*"; }
json() { python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]])' "$1" "$2"; }
# a value from Config/Local.xcconfig, else Config/Base.xcconfig
setting() {
  local f v
  for f in Config/Local.xcconfig Config/Base.xcconfig; do
    [ -f "$f" ] || continue
    v=$(sed -nE "s#^[[:space:]]*$1[[:space:]]*=[[:space:]]*(.*[^[:space:]])[[:space:]]*\$#\1#p" "$f" | tail -1)
    v=${v//\$()/}   # xcconfig writes // in a URL as /$()/ (// starts a comment there)
    [ -n "$v" ] && { printf '%s' "${v//\$(FORGE_BUNDLE_ID)/$BUNDLE}"; return 0; }
  done
  return 0
}
BUNDLE=; BUNDLE=$(setting FORGE_BUNDLE_ID)
FEED=$(setting FORGE_SPARKLE_FEED)
case "$FEED" in
  https://github.com/*/*/releases/latest/download/appcast.xml) ;;
  *) [ $MAC = 0 ] || { echo "FORGE_SPARKLE_FEED must be https://github.com/<owner>/<repo>/releases/latest/download/appcast.xml" >&2; exit 2; } ;;
esac
REPO_SLUG=$(sed -E 's#^https://github.com/([^/]+/[^/]+)/.*#\1#' <<<"$FEED")
[ -z "$(git status --porcelain -- .)" ] || { echo "apps/apple has uncommitted changes: commit them first" >&2; exit 3; }
HEAD_SHA=$(git rev-parse HEAD)

# the last published release: its build, version and source commit come from the live appcast. No appcast yet (404)
# is a first release; any other failure stops here, so a release never reuses a number.
LAST_BUILD=; LAST_VERSION=; LAST_SHA=
if [ -n "$FEED" ]; then
  CAST=$(mktemp); CODE=$(curl -sSL --max-time 30 -o "$CAST" -w '%{http_code}' "$FEED" || echo 000)
  case "$CODE" in
    200)
      LAST_BUILD=$(sed -nE 's#.*<sparkle:version>([0-9]+)</sparkle:version>.*#\1#p' "$CAST" | head -1)
      LAST_VERSION=$(sed -nE 's#.*<sparkle:shortVersionString>([0-9.]+)</sparkle:shortVersionString>.*#\1#p' "$CAST" | head -1)
      LAST_SHA=$(sed -nE 's#.*Source commit ([0-9a-f]{40}).*#\1#p' "$CAST" | head -1)
      [ -n "$LAST_BUILD" ] && [ -n "$LAST_VERSION" ] || { echo "the published appcast has no version or build: $FEED" >&2; exit 9; } ;;
    404) ;;
    *) echo "could not read the published appcast ($CODE): $FEED" >&2; exit 9 ;;
  esac
  rm -f "$CAST"
fi
if [ -n "$LAST_SHA" ] && [ $FORCE = 0 ] && git cat-file -e "$LAST_SHA^{commit}" 2>/dev/null && git diff --quiet "$LAST_SHA" HEAD -- .; then
  say "nothing to release: apps/apple is unchanged since Forge $LAST_VERSION ($LAST_BUILD)"; exit 0
fi
BASE_VERSION=$(sed -nE 's/^ *MARKETING_VERSION: "([0-9.]+)"/\1/p' project.yml)
BASE_BUILD=$(sed -nE 's/^ *CURRENT_PROJECT_VERSION: "([0-9]+)"/\1/p' project.yml)
# the newest build already uploaded to App Store Connect counts too, so an iPhone-only run or a retry after an upload
# never repeats a build number
ASC_BUILD=0
if [ -f "$CONF/asc.json" ] && [ -n "$BUNDLE" ]; then
  APP_ID=$(ruby scripts/asc.rb GET "/v1/apps?filter[bundleId]=$BUNDLE" | python3 -c 'import json,sys; d=json.load(sys.stdin).get("data") or []; print(d[0]["id"] if d else "")')
  [ -z "$APP_ID" ] || ASC_BUILD=$(ruby scripts/asc.rb GET "/v1/builds?filter[app]=$APP_ID&sort=-uploadedDate&limit=20" |
    python3 -c 'import json,sys; print(max([int(b["attributes"]["version"]) for b in json.load(sys.stdin).get("data", []) if b["attributes"]["version"].isdigit()] or [0]))')
fi
LAST=${LAST_BUILD:-$BASE_BUILD}; [ "$ASC_BUILD" -gt "$LAST" ] && LAST=$ASC_BUILD
BUILD=$(( LAST + 1 ))
VERSION=${WANT_VERSION:-$(echo "${LAST_VERSION:-$BASE_VERSION}" | awk -F. '{ printf "%d.%d.%d", $1, $2, $3 + 1 }')}
TAG="apps-v$VERSION"
say "release Forge $VERSION ($BUILD) from $(git rev-parse --short HEAD)$([ $PUBLISH = 1 ] && echo " to $REPO_SLUG $TAG")"
[ $DRY = 1 ] && { say "dry run: stop before building"; exit 0; }

LOCK=/tmp/forge-release.lock
mkdir "$LOCK" 2>/dev/null || { echo "another release is running ($LOCK)" >&2; exit 8; }
trap 'rmdir "$LOCK"' EXIT
LOGS="$HOME/Library/Logs/forge-release"; mkdir -p "$LOGS"
OUT=${OUT:-"$PWD/build/release/$BUILD"}; mkdir -p "$OUT"; WORK=$(mktemp -d "/tmp/forge-release-$BUILD.XXXX")
KC="$HOME/Library/Keychains/forge-signing.keychain-db"
[ -f "$CONF/keychain-pass" ] && security unlock-keychain -p "$(cat "$CONF/keychain-pass")" "$KC"
KID=$(json "$CONF/asc.json" key_id); ISS=$(json "$CONF/asc.json" issuer_id); TEAM=$(json "$CONF/asc.json" team_id)
KEY="$HOME/.appstoreconnect/private_keys/AuthKey_$KID.p8"
xcodegen generate >/dev/null
VERSIONS=(MARKETING_VERSION="$VERSION" CURRENT_PROJECT_VERSION="$BUILD")
xcb() { local log="$LOGS/$BUILD-$1.log"; shift; if ! xcodebuild "$@" >"$log" 2>&1; then tail -30 "$log" >&2; echo "failed: see $log" >&2; exit 4; fi; }
plist() { # $1 file, $2 method, $3 extra keys
  cat > "$1" <<PL
<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict>
<key>method</key><string>$2</string><key>teamID</key><string>$TEAM</string><key>signingStyle</key><string>manual</string>$3
</dict></plist>
PL
}
profile() { printf '<key>%s</key><string>%s</string>' "$1" "$2"; }

if [ $MAC = 1 ]; then
  say "mac: archive"
  xcb mac-archive -project Forge.xcodeproj -scheme Forge-macOS -configuration Release -destination 'generic/platform=macOS' -archivePath "$WORK/mac.xcarchive" archive "${VERSIONS[@]}"
  SPARKLE_BIN=$(find "$HOME/Library/Developer/Xcode/DerivedData" -path '*SourcePackages/artifacts/sparkle/Sparkle/bin' -type d 2>/dev/null | head -1)
  [ -n "$SPARKLE_BIN" ] || { echo "Sparkle tools not found (resolve the package once with xcodebuild)" >&2; exit 5; }
  plist "$WORK/devid.plist" developer-id "<key>provisioningProfiles</key><dict>$(profile "$BUNDLE" "$(setting FORGE_PROFILE_MAC)")</dict>"
  xcb mac-export -exportArchive -archivePath "$WORK/mac.xcarchive" -exportPath "$WORK/mac" -exportOptionsPlist "$WORK/devid.plist"
  APP="$WORK/mac/Forge.app"
  say "mac: notarize"
  ditto -c -k --keepParent "$APP" "$WORK/notarize.zip"
  xcrun notarytool submit "$WORK/notarize.zip" --key "$KEY" --key-id "$KID" --issuer "$ISS" --wait --output-format json > "$WORK/notary.json"
  STATUS=$(json "$WORK/notary.json" status)
  [ "$STATUS" = Accepted ] || { echo "notarization: $STATUS ($(json "$WORK/notary.json" id))" >&2; exit 6; }
  xcrun stapler staple "$APP" >/dev/null
  spctl -a -t exec "$APP"
  ZIP="Forge-$VERSION.zip"
  ditto -c -k --sequesterRsrc --keepParent "$APP" "$OUT/$ZIP"
  SIG=$("$SPARKLE_BIN/sign_update" --ed-key-file "$CONF/sparkle-ed25519.key" "$OUT/$ZIP")
  case "$SIG" in *'sparkle:edSignature="'*'length="'*) ;; *) echo "sign_update gave no signature" >&2; exit 7 ;; esac
  MIN=$(sed -nE 's/.*macOS: "([0-9.]+)".*/\1/p' project.yml | head -1)
  cat > "$OUT/appcast.xml" <<XML
<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">
  <channel>
    <title>Forge</title>
    <item>
      <title>Forge $VERSION</title>
      <description>Source commit $HEAD_SHA</description>
      <pubDate>$(LC_ALL=C date -u '+%a, %d %b %Y %H:%M:%S +0000')</pubDate>
      <sparkle:version>$BUILD</sparkle:version>
      <sparkle:shortVersionString>$VERSION</sparkle:shortVersionString>
      <sparkle:minimumSystemVersion>${MIN:-14.0}</sparkle:minimumSystemVersion>
      <enclosure url="https://github.com/$REPO_SLUG/releases/download/$TAG/$ZIP" type="application/octet-stream" $SIG/>
    </item>
  </channel>
</rss>
XML
  say "mac: $OUT/$ZIP and $OUT/appcast.xml"
fi

if [ $PUBLISH = 1 ] && [ $MAC = 1 ]; then
  gh api "repos/$REPO_SLUG/commits/$HEAD_SHA" --silent || { echo "commit $HEAD_SHA is not on $REPO_SLUG: push it first" >&2; exit 10; }
  say "mac: publish $TAG to $REPO_SLUG"
  gh release create "$TAG" --repo "$REPO_SLUG" --target "$HEAD_SHA" --title "Forge for Mac $VERSION" \
    --notes "Forge for Mac $VERSION (build $BUILD). Download $ZIP, unzip it and move Forge to Applications; it updates itself. Built from $HEAD_SHA." \
    "$OUT/$ZIP" "$OUT/appcast.xml"
fi

if [ $IOS = 1 ]; then
  say "ios: archive"
  xcb ios-archive -project Forge.xcodeproj -scheme Forge-iOS -configuration Release -destination 'generic/platform=iOS' -archivePath "$WORK/ios.xcarchive" archive "${VERSIONS[@]}"
  plist "$WORK/asc.plist" app-store-connect "<key>destination</key><string>upload</string><key>manageAppVersionAndBuildNumber</key><false/><key>uploadSymbols</key><true/><key>provisioningProfiles</key><dict>$(profile "$BUNDLE" "$(setting FORGE_PROFILE_IOS)")$(profile "$BUNDLE.share" "$(setting FORGE_PROFILE_IOS_SHARE)")</dict>"
  say "ios: upload to TestFlight"
  xcb ios-upload -exportArchive -archivePath "$WORK/ios.xcarchive" -exportPath "$WORK/ios" -exportOptionsPlist "$WORK/asc.plist" -authenticationKeyPath "$KEY" -authenticationKeyID "$KID" -authenticationKeyIssuerID "$ISS"
  say "ios: uploaded build $BUILD (TestFlight processes it in a few minutes)"
fi

# what a caller needs to publish the folder itself (for example from another machine)
printf 'TAG=%s\nVERSION=%s\nBUILD=%s\nCOMMIT=%s\nREPO=%s\n' "$TAG" "$VERSION" "$BUILD" "$HEAD_SHA" "$REPO_SLUG" > "$OUT/release.env"
say "released Forge $VERSION ($BUILD)"
rm -rf "$WORK"
