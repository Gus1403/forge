import Foundation

/// The names this build uses for its keychain item, preferences, logs and the Mac host's LaunchAgent. They all come
/// from the bundle ID set in `Config/Local.xcconfig` (Info.plist `ForgeBundleBase`, `ForgeHostLabel`), so a build
/// with your own bundle ID never touches another build's data.
public enum ForgeIdentity {
    public static let fallback = "com.example.forge"

    public static var base: String { info("ForgeBundleBase") ?? fallback }

    public static var hostLabel: String { info("ForgeHostLabel") ?? base + "-host" }

    private static func info(_ key: String) -> String? {
        guard let value = Bundle.main.object(forInfoDictionaryKey: key) as? String, !value.isEmpty,
              !value.hasPrefix("$(") else { return nil }
        return value
    }
}
