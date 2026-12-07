import Foundation
import ForgeCore

/// Where this device keeps things: the keychain item and the app group's preferences, shared with the Share Extension.
enum ForgeEnvironment {
    /// Debug builds only: `FORGE_DEMO=1` keeps everything in memory and asks the system for nothing (README.md).
    static let isDemo: Bool = {
        #if DEBUG
        return ProcessInfo.processInfo.environment["FORGE_DEMO"] == "1"
        #else
        return false
        #endif
    }()

    static let store: CredentialStore = isDemo ? MemoryStore(demoDevice) : KeychainStore()

    static let defaults: UserDefaults = {
        if isDemo {
            UserDefaults().removePersistentDomain(forName: ForgeIdentity.base + ".demo")
            return UserDefaults(suiteName: ForgeIdentity.base + ".demo") ?? .standard
        }
        #if os(iOS)
        if let group = Bundle.main.object(forInfoDictionaryKey: "ForgeAppGroup") as? String,
           let shared = UserDefaults(suiteName: group) { return shared }
        #endif
        return .standard
    }()

    private static var demoDevice: DeviceCredentials? {
        let env = ProcessInfo.processInfo.environment
        guard let host = env["FORGE_DEMO_HOST"].flatMap(DeviceHost.init), let token = env["FORGE_DEMO_TOKEN"] else { return nil }
        return DeviceCredentials(host: host, deviceId: "demo", token: token)
    }
}

enum Preferences {
    private static var defaults: UserDefaults { ForgeEnvironment.defaults }

    static var lockEnabled: Bool {
        get { !ForgeEnvironment.isDemo && (defaults.object(forKey: "lockEnabled") as? Bool ?? true) }
        set { defaults.set(newValue, forKey: "lockEnabled") }
    }

    /// The page to open once, on the next start (set just before an update restarts the app).
    static var resumePage: URL? {
        get { defaults.url(forKey: "resumePage") }
        set { defaults.set(newValue, forKey: "resumePage") }
    }

    static func takeResumePage() -> URL? {
        let url = resumePage
        defaults.removeObject(forKey: "resumePage")
        return url
    }

    /// The threads this device last opened or wrote to, newest first.
    static var recentThreads: [String] { defaults.stringArray(forKey: "recentThreads") ?? [] }

    static func touch(thread id: String) {
        guard recentThreads.first != id else { return }
        defaults.set(Array(([id] + recentThreads.filter { $0 != id }).prefix(12)), forKey: "recentThreads")
    }

    static func forgetDevice() { defaults.removeObject(forKey: "recentThreads") }
}
