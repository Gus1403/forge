# Forge for Mac and iPhone

Native shells around Forge's own web page. Contract with the server: the devices contract (QR pairing, the `forge_device`
cookie on the device host, APNs). Bridge with the page: `docs/bridge.md`.

| Folder | What |
|---|---|
| `Sources/Core` | Pairing, claim, keychain, uploads and send, bridge messages, push targets, launchctl. No UI. |
| `Sources/Shared` | The send sheet, messages and unlock, used by the apps and the Share Extension |
| `Sources/App` | The app on both platforms: web view, pairing, lock, settings |
| `Sources/iOS`, `Sources/macOS`, `Sources/Share` | What only one target has |
| `Tests` | XCTest, with an in-process mock of the device host |

## Build

    brew install xcodegen
    xcodegen generate
    xcodebuild -project Forge.xcodeproj -scheme Forge-macOS -destination 'generic/platform=macOS' build CODE_SIGNING_ALLOWED=NO
    xcodebuild -project Forge.xcodeproj -scheme Forge-iOS -destination 'generic/platform=iOS Simulator' build CODE_SIGNING_ALLOWED=NO
    xcodebuild -project Forge.xcodeproj -scheme ForgeTests-macOS -destination 'platform=macOS' test CODE_SIGNING_ALLOWED=NO

The project, the Info.plists and the entitlements are generated from `project.yml`. The Team ID goes in
`Config/Local.xcconfig` (not in git): `FORGE_TEAM_ID = XXXXXXXXXX`.

Texts: English in the sources, Spanish in `scripts/es.json`; `python3 scripts/strings.py` writes the catalog and fails
on a text without Spanish.

## Run without a server

    node mock/server.mjs            # prints a forge://pair link

Debug builds with `FORGE_DEMO=1` in the environment keep everything in memory: no keychain, notifications, lock or
global shortcut, and the Mac host's state is made up. `FORGE_DEMO_HOST` and `FORGE_DEMO_TOKEN` (the mock's `MOCK_TOKEN`)
start it already paired.

## Distribution of the Mac app

It is not sandboxed: starting and stopping the host with `launchctl` is part of it. TestFlight for Mac only takes
sandboxed apps, so this build is for Developer ID (signed and notarized).

## Releases and updates

    scripts/release.sh            # next build from the committed code; --mac-only, --ios-only, --dry-run, --force

- **Mac:** Developer ID archive, notarized and stapled, zipped and EdDSA-signed for Sparkle, then published with its
  appcast to the Forge server (`appUpdates.dir`/mac, served at `/api/app-updates/mac/`). The installed app checks every
  15 minutes with its device cookie, downloads in the background and installs on quit, or when the Mac has been quiet
  for five minutes and the page has nothing unsent (`window.forgeUnsent()`), reopening the same page
  (`Sources/macOS/Updater.swift`).
- **iPhone:** archived and uploaded to TestFlight; the internal group "Owner" has access to every build, so TestFlight
  with automatic updates installs it.
- A build number is released once (tag `release/<build>`); the script commits the next build and patch version when the
  current one was already released. Forge's publish runs it whenever this repo has commits after the last release tag.
- Local files it needs (never in git): `~/.config/forge-apple/` (`asc.json`, `keychain-pass`, `sparkle-ed25519.key`,
  `release.json` with `feedHost` and `publish`) and the App Store Connect key in `~/.appstoreconnect/private_keys/`.
  The Sparkle private key has a backup on the Forge server in `~/.config/forge-apple/`; without it no installed app can
  update itself until it is reinstalled by hand.
