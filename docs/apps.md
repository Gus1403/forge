# Forge for Mac and iPhone

Native apps around Forge's own web page: pairing by QR code, the board in a window, a menu bar item and Dock badge,
dropped and shared files sent to a thread, native push, Face ID lock, and (Mac) starting and stopping a Forge host on
that Mac. The code is in [`apps/apple`](../apps/apple); how the app talks to the page is in
[`apps/apple/docs/bridge.md`](../apps/apple/docs/bridge.md).

The apps need a Forge server you run yourself, reachable from the device over HTTPS, with a device host configured
(`devices.host` in your config; see [ref-api.md](ref-api.md), "Devices").

## Install

- **Mac (macOS 14 or later):** download `Forge-<version>.zip` from the latest
  [`apps-v…` release](https://github.com/Gus1403/forge/releases), unzip it and move `Forge.app` to Applications. It is
  signed with Developer ID and notarized. From then on it updates itself (below).
- **iPhone (iOS 17 or later):** the public TestFlight beta, [testflight.apple.com/join/aSxPJnmd](https://testflight.apple.com/join/aSxPJnmd),
  opens to everyone once Apple's beta review approves a build; then turn on automatic updates in TestFlight.

## Pair

In Forge on the web, open Settings → Devices → Add device. Scan the QR code with the iPhone app, or open the
`forge://pair` link on the Mac. The code lasts five minutes and works once; the app receives its own device cookie and
loads your Forge from the device host. Revoke a device from the same list.

Native push needs an APNs key for the app's bundle ID in your server config (`apns`, ref-api.md). The released apps use
the project's bundle ID, so push from your own server needs your own build (below); everything else works with the
released apps.

## Updates

- **The board** is a web page: every change to your Forge server reaches the apps the next time the page reloads, which
  happens on its own when you are not using it; text you were writing comes back after the reload.
- **The Mac app** updates itself with [Sparkle](https://sparkle-project.org): every 15 minutes it reads the appcast of
  the latest release (`https://github.com/Gus1403/forge/releases/latest/download/appcast.xml`), downloads a newer
  build in the background and installs it when you quit, or once the Mac has been idle for five minutes and nothing
  unsent is waiting; then it reopens on the same page. Each build is EdDSA-signed and must match the public key
  built into the app.
- **The iPhone app** updates through TestFlight (automatic updates on).

## Build from source

Needs Xcode 26 or later and [XcodeGen](https://github.com/yonaskolb/XcodeGen) (`brew install xcodegen`).

    cd apps/apple
    cp Config/Local.xcconfig.example Config/Local.xcconfig   # your Team ID and a bundle ID of your own
    xcodegen generate
    open Forge.xcodeproj

`Config/Local.xcconfig` (never in git) takes your Apple Team ID and a bundle ID you own (`FORGE_BUNDLE_ID`); the app
group (`group.<bundle ID>`), the keychain group, the LaunchAgent label and the log subsystem follow it. Register the
bundle IDs (`<bundle ID>`, `.share`) and the app group in your Apple developer account, or let Xcode's automatic
signing do it for a Debug build. For releases it also takes your provisioning profile names and Sparkle feed and
public key. A build without a
Sparkle feed and key never updates itself. Tests and a mock server: [`apps/apple/README.md`](../apps/apple/README.md).

The Mac app starts and stops a Forge host on that Mac through the LaunchAgent `FORGE_HOST_LABEL` (by default your
bundle ID plus `-host`); without that LaunchAgent the host controls say it is not installed.

## Release your own build

The GitHub releases of this repository are the apps' releases: the Mac app reads the appcast of the latest one.

`apps/apple/scripts/release.sh` archives the Mac app with Developer ID, notarizes and staples it, signs the zip for
Sparkle and writes the appcast; with `--publish` it creates the GitHub release `apps-v<version>` with both files, which
is where every installed Mac app looks. It also uploads the iPhone build to TestFlight. The next build number follows
the last published appcast and the newest build in App Store Connect, the version follows the appcast, and it does
nothing when `apps/apple` has not changed since that release.
The header of the script lists the local files it needs (an App Store Connect API key and the Sparkle private key);
none of them is ever in git.
