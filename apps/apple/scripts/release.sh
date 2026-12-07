#!/bin/bash
# Releases Forge for Mac and iPhone from the committed code, so every installed app updates itself:
#   Mac:    archive (Developer ID), notarize, staple, zip, EdDSA-sign for Sparkle, then publish the zip and the
#           appcast to the Forge server (`appUpdates.dir`/mac), where the installed app finds it within 15 minutes.
#   iPhone: archive and upload to TestFlight; the internal group "Owner" has access to every build.
# A build number is released once: if the current one was released (tag release/<build>), the next build and patch
# version are committed first. Nothing to release (HEAD is the last release) exits 0 unless --force.
#
#   scripts/release.sh [--force] [--version X.Y.Z] [--mac-only | --ios-only] [--dry-run]
#
# Needs: ~/.config/forge-apple/{asc.json,keychain-pass,sparkle-ed25519.key,release.json} and the App Store Connect key
# in ~/.appstoreconnect/private_keys/. release.json: {"feedHost": "<device host>", "publish": "<ssh host>:<appUpdates dir>"}.
# Logs to ~/Library/Logs/forge-release/. Secrets are never printed.
set -euo pipefail
export DEVELOPER_DIR=${DEVELOPER_DIR:-/Applications/Xcode-26.3.app/Contents/Developer}
# the system tools first: Xcode's export breaks on Homebrew's rsync ("Copy failed")
export PATH=/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin
cd "$(dirname "$0")/.."
REPO=$(pwd)
CONF="$HOME/.config/forge-apple"
FORCE=0; DRY=0; MAC=1; IOS=1; WANT_VERSION=
while [ $# -gt 0 ]; do
  case "$1" in
    --force) FORCE=1 ;; --dry-run) DRY=1 ;; --mac-only) IOS=0 ;; --ios-only) MAC=0 ;;
    --version) WANT_VERSION=$2; shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done
say() { printf '%s %s\n' "$(date -u +%H:%M:%SZ)" "$*"; }
json() { python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]])' "$1" "$2"; }

LOCK=/tmp/forge-release.lock
mkdir "$LOCK" 2>/dev/null || { echo "another release is running ($LOCK)" >&2; exit 8; }
trap 'rmdir "$LOCK"' EXIT
[ -z "$(git status --porcelain)" ] || { echo "forge-apple has uncommitted changes: commit them first" >&2; exit 3; }
LAST=$(git tag -l 'release/*' --sort=-v:refname | head -1)
if [ -n "$LAST" ] && [ "$(git rev-parse HEAD)" = "$(git rev-parse "$LAST^{commit}")" ] && [ $FORCE = 0 ]; then
  say "nothing to release: HEAD is $LAST"; exit 0
fi
VERSION=$(sed -nE 's/^ *MARKETING_VERSION: "([0-9.]+)"/\1/p' project.yml)
BUILD=$(sed -nE 's/^ *CURRENT_PROJECT_VERSION: "([0-9]+)"/\1/p' project.yml)
if git rev-parse -q --verify "refs/tags/release/$BUILD" >/dev/null || [ -n "$WANT_VERSION" ]; then
  git rev-parse -q --verify "refs/tags/release/$BUILD" >/dev/null && BUILD=$((BUILD + 1))
  VERSION=${WANT_VERSION:-$(echo "$VERSION" | awk -F. '{ printf "%d.%d.%d", $1, $2, $3 + 1 }')}
  if [ $DRY = 1 ]; then say "would commit version $VERSION, build $BUILD"
  else
    sed -i '' -E "s/^( *MARKETING_VERSION: )\"[0-9.]+\"/\1\"$VERSION\"/; s/^( *CURRENT_PROJECT_VERSION: )\"[0-9]+\"/\1\"$BUILD\"/" project.yml
    git commit -q -m "Version $VERSION, build $BUILD" project.yml
  fi
fi
say "release Forge $VERSION ($BUILD) from $(git rev-parse --short HEAD)"
[ $DRY = 1 ] && { say "dry run: stop before building"; exit 0; }

LOGS="$HOME/Library/Logs/forge-release"; mkdir -p "$LOGS"
OUT=$(mktemp -d "/tmp/forge-release-$BUILD.XXXX")
KC="$HOME/Library/Keychains/forge-signing.keychain-db"
security unlock-keychain -p "$(cat "$CONF/keychain-pass")" "$KC"
KID=$(json "$CONF/asc.json" key_id); ISS=$(json "$CONF/asc.json" issuer_id); TEAM=$(json "$CONF/asc.json" team_id)
KEY="$HOME/.appstoreconnect/private_keys/AuthKey_$KID.p8"
FEED_HOST=$(json "$CONF/release.json" feedHost); PUBLISH=$(json "$CONF/release.json" publish)
SPARKLE_BIN=$(find "$HOME/Library/Developer/Xcode/DerivedData" -path '*SourcePackages/artifacts/sparkle/Sparkle/bin' -type d 2>/dev/null | head -1)
xcodegen generate >/dev/null
xcb() { local log="$LOGS/$BUILD-$1.log"; shift; if ! xcodebuild "$@" >"$log" 2>&1; then tail -30 "$log" >&2; echo "failed: see $log" >&2; exit 4; fi; }
plist() { # $1 file, $2 method, $3 extra keys
  cat > "$1" <<PL
<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict>
<key>method</key><string>$2</string><key>teamID</key><string>$TEAM</string><key>signingStyle</key><string>manual</string>$3
</dict></plist>
PL
}

if [ $MAC = 1 ]; then
  [ -n "$SPARKLE_BIN" ] || { echo "Sparkle tools not found (resolve the package once with xcodebuild)" >&2; exit 5; }
  say "mac: archive"
  xcb mac-archive -project Forge.xcodeproj -scheme Forge-macOS -configuration Release -destination 'generic/platform=macOS' -archivePath "$OUT/mac.xcarchive" archive
  plist "$OUT/devid.plist" developer-id '<key>provisioningProfiles</key><dict><key>ai.example.forge</key><string>Forge macOS Developer ID</string></dict>'
  xcb mac-export -exportArchive -archivePath "$OUT/mac.xcarchive" -exportPath "$OUT/mac" -exportOptionsPlist "$OUT/devid.plist"
  APP="$OUT/mac/Forge.app"
  say "mac: notarize"
  ditto -c -k --keepParent "$APP" "$OUT/notarize.zip"
  xcrun notarytool submit "$OUT/notarize.zip" --key "$KEY" --key-id "$KID" --issuer "$ISS" --wait --output-format json > "$OUT/notary.json"
  STATUS=$(json "$OUT/notary.json" status)
  [ "$STATUS" = Accepted ] || { echo "notarization: $STATUS ($(json "$OUT/notary.json" id))" >&2; exit 6; }
  xcrun stapler staple "$APP" >/dev/null
  spctl -a -t exec "$APP"
  ZIP="Forge-$VERSION-$BUILD.zip"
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
      <pubDate>$(LC_ALL=C date -u '+%a, %d %b %Y %H:%M:%S +0000')</pubDate>
      <sparkle:version>$BUILD</sparkle:version>
      <sparkle:shortVersionString>$VERSION</sparkle:shortVersionString>
      <sparkle:minimumSystemVersion>${MIN:-14.0}</sparkle:minimumSystemVersion>
      <enclosure url="https://$FEED_HOST/api/app-updates/mac/$ZIP" type="application/octet-stream" $SIG/>
    </item>
  </channel>
</rss>
XML
  say "mac: publish to ${PUBLISH%%:*}"
  RHOST=${PUBLISH%%:*}; RDIR=${PUBLISH#*:}/mac
  ssh "$RHOST" "mkdir -p '$RDIR'"
  scp -q "$OUT/$ZIP" "$RHOST:$RDIR/.$ZIP.part"
  scp -q "$OUT/appcast.xml" "$RHOST:$RDIR/.appcast.xml.part"
  # the archive first, then the appcast that points at it; keep the three newest archives
  ssh "$RHOST" "cd '$RDIR' && mv -f '.$ZIP.part' '$ZIP' && mv -f .appcast.xml.part appcast.xml && ls -t Forge-*.zip | tail -n +4 | xargs -r rm -f"
  say "mac: published $ZIP"
fi

if [ $IOS = 1 ]; then
  say "ios: archive"
  xcb ios-archive -project Forge.xcodeproj -scheme Forge-iOS -configuration Release -destination 'generic/platform=iOS' -archivePath "$OUT/ios.xcarchive" archive
  plist "$OUT/asc.plist" app-store-connect '<key>destination</key><string>upload</string><key>manageAppVersionAndBuildNumber</key><false/><key>uploadSymbols</key><true/><key>provisioningProfiles</key><dict><key>ai.example.forge</key><string>Forge iOS App Store</string><key>ai.example.forge.share</key><string>Forge Share App Store</string></dict>'
  say "ios: upload to TestFlight"
  xcb ios-upload -exportArchive -archivePath "$OUT/ios.xcarchive" -exportPath "$OUT/ios" -exportOptionsPlist "$OUT/asc.plist" -authenticationKeyPath "$KEY" -authenticationKeyID "$KID" -authenticationKeyIssuerID "$ISS"
  say "ios: uploaded build $BUILD (TestFlight processes it in a few minutes; the Owner group gets every build)"
fi

git tag "release/$BUILD"
say "released Forge $VERSION ($BUILD); tagged release/$BUILD"
rm -rf "$OUT"
