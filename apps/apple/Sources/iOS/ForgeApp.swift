import SwiftUI
import UIKit
import ForgeCore

@main
struct ForgeApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        WindowGroup {
            RootView(model: delegate.model)
                .onOpenURL { delegate.model.open(link: $0) }
                .modifier(SettingsSheet(model: delegate.model))
        }
        .onChange(of: phase, initial: true) { _, now in
            let model = delegate.model
            model.away = now != .active
            if now == .background { model.lock() }
            if now == .active {
                if case .unavailable = model.phase { model.reload() }
                model.refresh()
                Task { await model.unlock() }
            }
        }
    }
}

private struct SettingsSheet: ViewModifier {
    @ObservedObject var model: AppModel
    func body(content: Content) -> some View {
        content.sheet(isPresented: $model.settingsShown) {
            NavigationStack {
                Form { DeviceSettings(model: model) }
                    .navigationTitle("Settings").navigationBarTitleDisplayMode(.inline)
                    .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { model.settingsShown = false } } }
            }
            .modifier(LockCover(model: model))
        }
    }
}

final class AppDelegate: NSObject, UIApplicationDelegate {
    static let settingsAction = ForgeIdentity.base + ".settings"
    private(set) static weak var current: AppDelegate?
    let model = AppModel()
    private var receiver: NotificationReceiver?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        Self.current = self
        receiver = NotificationReceiver(model: model)
        application.shortcutItems = [UIApplicationShortcutItem(type: Self.settingsAction, localizedTitle: String(localized: "App settings"), localizedSubtitle: nil, icon: UIApplicationShortcutIcon(systemImageName: "gearshape"))]
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken token: Data) { model.received(pushToken: token) }

    func application(_ application: UIApplication, configurationForConnecting session: UISceneSession, options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        if options.shortcutItem?.type == Self.settingsAction { model.settingsShown = true }
        let config = UISceneConfiguration(name: nil, sessionRole: session.role)
        config.delegateClass = SceneDelegate.self
        return config
    }
}

final class SceneDelegate: NSObject, UIWindowSceneDelegate {
    func windowScene(_ scene: UIWindowScene, performActionFor item: UIApplicationShortcutItem, completionHandler done: @escaping (Bool) -> Void) {
        let mine = item.type == AppDelegate.settingsAction
        if mine { AppDelegate.current?.model.settingsShown = true }
        done(mine)
    }
}
