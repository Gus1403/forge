import SwiftUI
import ForgeCore

@main
struct ForgeMacApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate

    var body: some Scene {
        Window("Forge", id: "main") {
            RootView(model: delegate.model).frame(minWidth: 420, minHeight: 480)
        }
        .defaultSize(width: 1240, height: 840)
        .commands {
            CommandGroup(after: .appInfo) {
                Button("Check for Updates…") { delegate.updater.checkNow() }.disabled(!AppUpdater.configured)
            }
            CommandGroup(after: .toolbar) {
                Button("Reload") { delegate.model.web.reload() }.keyboardShortcut("r")
            }
        }

        WindowGroup("Forge", for: PageRequest.self) { $request in
            PageWindow(model: delegate.model, request: request)
        }
        .defaultSize(width: 980, height: 820)

        Settings { MacSettings(model: delegate.model, hotKeys: delegate.hotKeys, host: delegate.host) }

        MenuBarExtra {
            MenuBarPanel(model: delegate.model, host: delegate.host)
        } label: {
            MenuBarLabel(model: delegate.model)
        }
        .menuBarExtraStyle(.window)
    }
}

private struct PageWindow: View {
    @ObservedObject var model: AppModel
    let request: PageRequest?

    var body: some View {
        if let request, let device = model.device, device.host.owns(request.url) {
            PageWebView(url: request.url, host: device.host, locked: model.locked).modifier(LockCover(model: model))
        } else { Text("Not paired").foregroundStyle(.secondary).frame(maxWidth: .infinity, maxHeight: .infinity) }
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    let model = AppModel()
    let hotKeys = HotKeyCenter()
    let host = MacHostModel()
    lazy var updater = AppUpdater(model: model)
    private var receiver: NotificationReceiver?
    private var poll: Timer?

    func applicationDidFinishLaunching(_ notification: Notification) {
        receiver = NotificationReceiver(model: model)
        hotKeys.pressed = { [weak self] in self?.model.showWindow() }
        hotKeys.start()
        let model = model
        DistributedNotificationCenter.default().addObserver(forName: .init("com.apple.screenIsLocked"), object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { model.lock() }
        }
        // the page lets go of its stream while its window is hidden: the menu bar keeps its own count
        poll = Timer.scheduledTimer(withTimeInterval: 60, repeats: true) { _ in MainActor.assumeIsolated { model.refresh() } }
        Task { await model.unlock() }
        updater.start()
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        model.refresh()
        Task { await model.unlock() }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        if !hasVisibleWindows { model.showWindow() }
        return true
    }

    /// Links (`forge://`) and files dropped on the Dock icon.
    func application(_ application: NSApplication, open urls: [URL]) {
        for url in urls where url.scheme == "forge" { model.showWindow(); model.open(link: url) }
        let files = urls.filter(\.isFileURL)
        if !files.isEmpty { model.send(files: files) }
    }

    func application(_ application: NSApplication, didRegisterForRemoteNotificationsWithDeviceToken token: Data) { model.received(pushToken: token) }
}
