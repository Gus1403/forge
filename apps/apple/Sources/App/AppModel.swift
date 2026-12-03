import SwiftUI
import UserNotifications
import ForgeCore

/// The app's state, the same on both platforms: the paired device, the lock, what is on screen and what needs him.
@MainActor
final class AppModel: ObservableObject {
    enum Phase: Equatable {
        case unpaired
        case paired(DeviceCredentials)
        /// The keychain did not answer (a Mac build without its entitlements, a phone not unlocked since it started).
        case unavailable(String)
    }

    @Published private(set) var phase: Phase = .unpaired
    /// A link to confirm before its code is spent.
    @Published var pendingLink: PairingLink?
    @Published var notice: String?
    @Published private(set) var locked: Bool
    /// The app is not in front: its content is covered, so the app switcher does not show it.
    @Published var away = false
    @Published private(set) var needsCount = 0 { didSet { if needsCount != oldValue { badge() } } }
    @Published private(set) var needs: [NeedsYou] = []
    @Published private(set) var currentThread: (id: String, title: String)?
    /// A page of the board that asked for its own tab.
    @Published var page: PageRequest?
    @Published var sending: SendModel?
    @Published var settingsShown = false
    @Published var lockEnabled = Preferences.lockEnabled

    let web: WebModel
    /// Brings the main window forward (macOS).
    var showWindow: () -> Void = {}
    var openPageWindow: ((PageRequest) -> Void)?

    private let store: CredentialStore
    private let devices = DeviceClient()
    private var pushToken: PushToken?
    private var board: Board?
    private var unlocking = false
    private var routeKey: String?
    /// Dropped while locked: they wait for the unlock.
    private var waitingFiles: [URL] = []
    private var verifying = false
    private var refreshing: Task<Void, Never>?

    init(store: CredentialStore = ForgeEnvironment.store) {
        self.store = store
        web = WebModel()
        locked = Preferences.lockEnabled
        web.model = self
        reload()
    }

    var device: DeviceCredentials? { if case .paired(let device) = phase { return device } else { return nil } }
    var covered: Bool { device != nil && (locked || (away && lockEnabled)) }

    func reload() {
        do {
            guard let device = try store.load() else { phase = .unpaired; locked = false; return }
            enter(device)
        } catch { phase = .unavailable(error.forgeMessage) }
    }

    private func enter(_ device: DeviceCredentials) {
        phase = .paired(device)
        web.start(device)
        refresh()
        askForPush()
    }

    // MARK: pairing

    /// A `forge://` link from the camera, the pasted field or another app.
    func open(link: URL) {
        switch link.host?.lowercased() {
        case "pair": propose(link.absoluteString)
        case "settings": settingsShown = true
        case "thread": if let id = link.pathComponents.dropFirst().first { open(thread: id) }
        default: notice = PairingLink.Failure.notAForgeLink.forgeMessage
        }
    }

    /// Never claims by itself: the person sees which host the code is for first.
    func propose(_ text: String) {
        do { pendingLink = try PairingLink.parse(text) } catch { notice = error.forgeMessage }
    }

    func claim(_ link: PairingLink) async {
        pendingLink = nil
        do {
            let device = try await devices.claim(link, name: deviceName, platform: devicePlatform, push: pushToken)
            if self.device != nil { await web.wipe() }
            try store.save(device)
            locked = false
            enter(device)
        } catch { notice = error.forgeMessage }
    }

    /// Takes this device off the board, then forgets it here even when the board cannot be reached.
    func unpair() async {
        if let device { try? await devices.revoke(device) }
        await forget()
    }

    private func forget() async {
        do { try store.clear() } catch { notice = error.forgeMessage; return }
        Preferences.forgetDevice()
        sending = nil; page = nil; settingsShown = false; waitingFiles = []
        needs = []; needsCount = 0; board = nil; currentThread = nil; routeKey = nil
        phase = .unpaired
        locked = false
        await web.wipe()
    }

    /// The page or a call answered 401. Asked once more before forgetting the device.
    func sessionRejected() {
        guard let device, !verifying else { return }
        verifying = true
        Task {
            defer { verifying = false }
            do { _ = try await ThreadClient(device: device).board(); web.reload() } catch ForgeError.unpaired {
                await forget()
                notice = ForgeError.unpaired.forgeMessage
            } catch { web.failure = error.forgeMessage }
        }
    }

    // MARK: lock

    func lock() {
        guard lockEnabled, device != nil else { return }
        locked = true
        endEditing() // a keyboard must not keep writing in the page behind the lock
    }

    func unlock() async {
        guard locked, !unlocking else { return }
        unlocking = true
        defer { unlocking = false }
        guard await Unlock.ask(String(localized: "Open Forge")) == .unlocked else { return }
        locked = false
        let files = waitingFiles
        waitingFiles = []
        send(files: files)
    }

    func setLock(_ on: Bool) async {
        if !on, await Unlock.ask(String(localized: "Turn off the lock")) == .refused { lockEnabled = true; return }
        Preferences.lockEnabled = on
        lockEnabled = on
    }

    // MARK: the board

    func refresh() {
        guard let device, refreshing == nil else { return }
        refreshing = Task {
            defer { refreshing = nil }
            do {
                let board = try await ThreadClient(device: device).board()
                guard self.device == device else { return }
                self.board = board
                needs = board.needs
                needsCount = board.needsCount
                resolveRoute()
            } catch ForgeError.unpaired { sessionRejected() } catch { /* offline: the page says so itself */ }
        }
    }

    func received(_ message: BridgeMessage) {
        switch message {
        case .needs(let count):
            if count != needsCount { needsCount = count; refresh() }
        case .thread(let id, let title):
            routeKey = nil
            show(thread: id.map { ($0, title ?? board?.thread(id: $0)?.name ?? $0) })
        case .route(let hash):
            routeKey = Bridge.threadKey(inHash: hash)
            guard routeKey != nil else { return show(thread: nil) }
            if !resolveRoute() { refresh() }
        }
    }

    @discardableResult private func resolveRoute() -> Bool {
        guard let key = routeKey else { return true }
        guard let thread = board?.thread(forKey: key) else { show(thread: nil); return false }
        show(thread: (thread.id, thread.name))
        return true
    }

    private func show(thread: (id: String, title: String)?) {
        currentThread = thread
        if let thread { Preferences.touch(thread: thread.id) }
    }

    func open(thread id: String) {
        showWindow()
        page = nil
        web.run(Bridge.openThread(id))
    }

    func open(_ need: NeedsYou) {
        if let thread = need.threadId { return open(thread: thread) }
        showWindow()
        web.run(Bridge.openInbox(need.id))
    }

    func openPage(_ url: URL) {
        let request = PageRequest(url: url)
        if let openPageWindow { openPageWindow(request) } else { page = request }
    }

    /// Files dropped on the Dock icon: they go to the thread on screen, after one confirmation in the send sheet.
    func send(files: [URL]) {
        guard let device, !files.isEmpty else { return }
        showWindow()
        if covered { waitingFiles += files; return }
        if let sending, !sending.busy { return sending.add(files: files) }
        guard sending == nil else { return }
        sending = SendModel(device: device, files: files, thread: currentThread?.id) { [weak self] in self?.sessionRejected() }
    }

    // MARK: push

    private func askForPush() {
        guard !ForgeEnvironment.isDemo else { return }
        Task {
            let center = UNUserNotificationCenter.current()
            guard (try? await center.requestAuthorization(options: [.alert, .sound, .badge])) == true else { return }
            registerForRemoteNotifications()
        }
    }

    func received(pushToken data: Data) {
        let token = PushToken(data: data)
        pushToken = token
        guard let device else { return }
        Task {
            do { try await devices.register(token, with: device) } catch ForgeError.unpaired { sessionRejected() } catch { /* sent again on the next launch */ }
        }
    }

    func opened(notification userInfo: [AnyHashable: Any]) {
        guard let device else { return }
        switch PushTarget.parse(userInfo, host: device.host) {
        case .thread(let id): open(thread: id)
        case .page(let url): showWindow(); web.load(url)
        case nil: showWindow()
        }
    }

    /// A notification for the thread already on screen says nothing new.
    func presentation(for userInfo: [AnyHashable: Any]) -> UNNotificationPresentationOptions {
        refresh()
        guard let device, !covered, case .thread(let key)? = PushTarget.parse(userInfo, host: device.host),
              let current = currentThread?.id, key == current || board?.thread(forKey: key)?.id == current, isFrontmost else { return [.banner, .list, .sound] }
        return [.list]
    }

    private func badge() {
        guard !ForgeEnvironment.isDemo else { return }
        setBadge(needsCount)
    }
}

struct PageRequest: Identifiable, Hashable, Codable { let url: URL; var id: URL { url } }

/// Notification taps and banners, for both platforms' delegates.
final class NotificationReceiver: NSObject, UNUserNotificationCenterDelegate {
    private let model: AppModel
    @MainActor init(model: AppModel) {
        self.model = model
        super.init()
        guard !ForgeEnvironment.isDemo else { return }
        UNUserNotificationCenter.current().delegate = self
    }

    // Completion handlers, always called on the main thread: the async forms call back from another one and UIKit traps.
    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler done: @escaping () -> Void) {
        let info = response.notification.request.content.userInfo
        DispatchQueue.main.async { [model] in
            model.opened(notification: info)
            done()
        }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler done: @escaping (UNNotificationPresentationOptions) -> Void) {
        let info = notification.request.content.userInfo
        DispatchQueue.main.async { [model] in done(model.presentation(for: info)) }
    }
}
