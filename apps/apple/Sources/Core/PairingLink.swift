import Foundation

/// The address Forge answers on for this device: a host name, with a port only when it is not 443.
public struct DeviceHost: Equatable, Hashable, Codable, Sendable {
    public let name: String

    /// nil for anything that is not a plain `host` or `host:port` (no scheme, path, user or spaces).
    public init?(_ raw: String) {
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let pattern = #"^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:[0-9]{1,5})?$"#
        guard text.count <= 260, text.range(of: pattern, options: .regularExpression) != nil else { return nil }
        if let port = text.split(separator: ":").dropFirst().first, (Int(port) ?? 0) < 1 || (Int(port) ?? 0) > 65535 { return nil }
        name = text
    }

    public var isLoopback: Bool {
        let bare = name.split(separator: ":").first.map(String.init) ?? name
        return bare == "localhost" || bare == "127.0.0.1"
    }

    /// HTTPS always; plain HTTP only for the local mock, in debug builds.
    public var origin: String {
        #if DEBUG
        if isLoopback { return "http://\(name)" }
        #endif
        return "https://\(name)"
    }

    public var url: URL { URL(string: origin + "/")! }

    /// `path` is already percent-encoded and starts with "/".
    public func api(_ path: String) -> URL { URL(string: origin + path)! }

    /// Same scheme, host and port as this device host.
    public func owns(_ other: URL?) -> Bool {
        guard let other, let scheme = other.scheme?.lowercased(), let host = other.host?.lowercased() else { return false }
        let mine = url
        return scheme == mine.scheme && host == mine.host
            && (other.port ?? Self.defaultPort(scheme)) == (mine.port ?? Self.defaultPort(scheme))
    }

    /// The same, from the parts WebKit gives for a security origin (port 0 = the default one).
    public func owns(scheme: String, host: String, port: Int) -> Bool {
        owns(URL(string: "\(scheme)://\(host)" + (port > 0 ? ":\(port)" : "")))
    }

    private static func defaultPort(_ scheme: String) -> Int { scheme == "https" ? 443 : 80 }
}

/// `forge://pair?host=<device host>&code=<code>`
public struct PairingLink: Equatable, Sendable {
    public let host: DeviceHost
    public let code: String

    public enum Failure: Error, Equatable { case notAForgeLink, badHost, badCode }

    public static func parse(_ text: String) throws -> PairingLink {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let parts = URLComponents(string: trimmed), parts.scheme?.lowercased() == "forge",
              parts.host?.lowercased() == "pair", parts.path.isEmpty || parts.path == "/" else { throw Failure.notAForgeLink }
        func single(_ name: String) -> String? {
            let found = (parts.queryItems ?? []).filter { $0.name == name }
            return found.count == 1 ? found[0].value : nil
        }
        guard let host = single("host").flatMap(DeviceHost.init) else { throw Failure.badHost }
        // 128 bits in base32; sent back exactly as given
        guard let code = single("code"), code.range(of: "^[A-Za-z0-9]{16,64}$", options: .regularExpression) != nil else { throw Failure.badCode }
        return PairingLink(host: host, code: code)
    }
}
