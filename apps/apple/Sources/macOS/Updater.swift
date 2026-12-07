import AppKit
import OSLog
import Sparkle
import ForgeCore

private let updateLog = Logger(subsystem: "ai.example.forge", category: "updater")

/// Forge for Mac updates itself (Sparkle 2): it asks the Forge it is paired with for a newer build every 15 minutes,
/// downloads it in the background and installs it when the app quits, or sooner when nobody has touched the Mac for
/// five minutes and the page holds nothing a restart would lose (thirty minutes when the page does not answer, as a
/// hidden window can keep it asleep); then it opens again on the same page. It never asks anything.
/// The appcast and the archive come from `/api/app-updates/mac/` on the paired host, with the device's cookie, and the
/// archive must carry the EdDSA signature of the key in `SUPublicEDKey`.
@MainActor
final class AppUpdater: NSObject, SPUUpdaterDelegate {
    static let checkEvery: TimeInterval = 15 * 60
    static let quietBeforeRestart: TimeInterval = 5 * 60
    static let quietWhenPageSilent: TimeInterval = 30 * 60

    private weak var model: AppModel?
    private var controller: SPUStandardUpdaterController?
    private var pendingInstall: (() -> Void)?
    private var timer: Timer?
    private var lastCheck = Date.distantPast
    private var askingPage = false

    init(model: AppModel) {
        self.model = model
        super.init()
    }

    /// A build without the public key (a debug build, the demo) never updates itself.
    static var configured: Bool {
        !ForgeEnvironment.isDemo && !((Bundle.main.object(forInfoDictionaryKey: "SUPublicEDKey") as? String) ?? "").isEmpty
    }

    func start() {
        guard Self.configured, timer == nil else { return }
        timer = Timer.scheduledTimer(withTimeInterval: 60, repeats: true) { [weak self] _ in MainActor.assumeIsolated { self?.tick() } }
        tick()
    }

    var canCheck: Bool { controller?.updater.canCheckForUpdates ?? false }

    /// "Check for Updates…": the same check with Sparkle's own window, for when he wants it now.
    func checkNow() {
        tick()
        controller?.checkForUpdates(nil)
    }

    private func tick() {
        guard let device = model?.device else { return }
        if controller == nil {
            // Sparkle needs the feed address when it starts, so it starts once the app is paired
            let made = SPUStandardUpdaterController(startingUpdater: false, updaterDelegate: self, userDriverDelegate: nil)
            made.updater.automaticallyChecksForUpdates = true
            made.updater.automaticallyDownloadsUpdates = true
            made.updater.httpHeaders = headers(device)
            do { try made.updater.start() } catch { updateLog.error("did not start: \(error.localizedDescription, privacy: .public)"); return }
            controller = made
            updateLog.notice("started")
        }
        guard let updater = controller?.updater else { return }
        updater.httpHeaders = headers(device)
        if pendingInstall != nil { installIfQuiet(); return }
        if Date().timeIntervalSince(lastCheck) >= Self.checkEvery, updater.canCheckForUpdates, !updater.sessionInProgress {
            lastCheck = Date()
            updateLog.notice("checking")
            updater.checkForUpdatesInBackground()
        }
    }

    private func headers(_ device: DeviceCredentials) -> [String: String] {
        ["Cookie": "\(DeviceCredentials.cookieName)=\(device.token)"]
    }

    /// Seconds since the last key, click or mouse move anywhere on the Mac.
    static func quietSeconds() -> TimeInterval {
        CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: CGEventType(rawValue: ~0)!)
    }

    private func installIfQuiet() {
        let quiet = Self.quietSeconds()
        guard pendingInstall != nil, !askingPage, quiet >= Self.quietBeforeRestart, let model else { return }
        askingPage = true
        model.web.unsent { [weak self] unsent in
            guard let self else { return }
            self.askingPage = false
            let quiet = Self.quietSeconds()
            let ready = unsent == false ? quiet >= Self.quietBeforeRestart : unsent == nil && quiet >= Self.quietWhenPageSilent
            updateLog.notice("ready to install: quiet \(Int(quiet), privacy: .public) s, page unsent \(String(describing: unsent), privacy: .public), installing \(ready, privacy: .public)")
            guard ready, let install = self.pendingInstall else { return }
            self.pendingInstall = nil
            model.web.rememberPage()
            install()
        }
    }

    // MARK: SPUUpdaterDelegate

    nonisolated func updater(_ updater: SPUUpdater, didAbortWithError error: Error) {
        updateLog.notice("update cycle stopped: \(error.localizedDescription, privacy: .public)")
    }

    nonisolated func feedURLString(for updater: SPUUpdater) -> String? {
        MainActor.assumeIsolated { model?.device.map { $0.host.url.appendingPathComponent("api/app-updates/mac/appcast.xml").absoluteString } }
    }

    /// The update is downloaded and will install when the app quits; Forge also installs it once the Mac is quiet.
    nonisolated func updater(_ updater: SPUUpdater, willInstallUpdateOnQuit item: SUAppcastItem, immediateInstallationBlock: @escaping () -> Void) -> Bool {
        MainActor.assumeIsolated {
            updateLog.notice("update \(item.displayVersionString, privacy: .public) (\(item.versionString, privacy: .public)) downloaded; installs on quit or when quiet")
            pendingInstall = immediateInstallationBlock
            installIfQuiet()
        }
        return true
    }
}
