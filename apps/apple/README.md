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

The project, the Info.plists and the entitlements are generated from `project.yml`. Your own Team ID,
bundle ID and signing go in `Config/Local.xcconfig` (not in git); start from `Config/Local.xcconfig.example`.

Texts: English in the sources, Spanish in `scripts/es.json`; `python3 scripts/strings.py` writes the catalog and fails
on a text without Spanish.

## Run without a server

    node mock/server.mjs            # prints a forge://pair link

Debug builds with `FORGE_DEMO=1` in the environment keep everything in memory: no keychain, notifications, lock or
global shortcut, and the Mac host's state is made up. `FORGE_DEMO_HOST` and `FORGE_DEMO_TOKEN` (the mock's `MOCK_TOKEN`)
start it already paired.

## Distribution and updates

Installing from the releases, building with your own Apple account, pairing and how the apps update themselves:
[docs/apps.md](../../docs/apps.md). The Mac app is not sandboxed (it starts and stops a local Forge host with
`launchctl`), so it ships signed with Developer ID and notarized, outside the Mac App Store.
