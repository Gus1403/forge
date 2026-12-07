import Foundation
import Security

/// What claiming a code leaves on this device: the `forge_device` cookie's value is the device's identity.
public struct DeviceCredentials: Codable, Equatable, Sendable {
    public static let cookieName = "forge_device"
    public let host: DeviceHost
    public let deviceId: String
    public let token: String

    public init(host: DeviceHost, deviceId: String, token: String) {
        self.host = host
        self.deviceId = deviceId
        self.token = token
    }

    /// The same cookie the server set, to put in a web view's store: HttpOnly, Secure (except the local mock), Lax, 400 days.
    public func cookie(now: Date = Date()) -> HTTPCookie? {
        let maxAge = 400 * 24 * 3600
        let secure = host.origin.hasPrefix("https")
        let header = "\(Self.cookieName)=\(token); Path=/; Max-Age=\(maxAge); HttpOnly; SameSite=Lax" + (secure ? "; Secure" : "")
        return HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": header], for: host.url).first
    }
}

public protocol CredentialStore: Sendable {
    func load() throws -> DeviceCredentials?
    func save(_ credentials: DeviceCredentials) throws
    func clear() throws
}

public struct KeychainError: Error, Equatable { public let status: Int32 }

/// One item, in the shared access group (the first group of the target's `keychain-access-groups`), so the Share
/// Extension reads the same device. It stays on this device and is readable after the first unlock.
public struct KeychainStore: CredentialStore {
    private let service: String
    public init(service: String = ForgeIdentity.base + ".device") { self.service = service }

    private var query: [CFString: Any] {
        [kSecClass: kSecClassGenericPassword, kSecAttrService: service, kSecAttrAccount: "device",
         kSecUseDataProtectionKeychain: true]
    }

    public func load() throws -> DeviceCredentials? {
        var ask = query
        ask[kSecReturnData] = true
        var out: CFTypeRef?
        let status = SecItemCopyMatching(ask as CFDictionary, &out)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = out as? Data else { throw KeychainError(status: status) }
        return try? JSONDecoder().decode(DeviceCredentials.self, from: data)
    }

    public func save(_ credentials: DeviceCredentials) throws {
        let data = try JSONEncoder().encode(credentials)
        let attributes: [CFString: Any] = [kSecValueData: data, kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]
        var status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound {
            status = SecItemAdd(query.merging(attributes) { $1 } as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw KeychainError(status: status) }
    }

    public func clear() throws {
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw KeychainError(status: status) }
    }
}

/// Tests and local demo runs.
public final class MemoryStore: CredentialStore, @unchecked Sendable {
    private let lock = NSLock()
    private var value: DeviceCredentials?
    public init(_ value: DeviceCredentials? = nil) { self.value = value }
    public func load() -> DeviceCredentials? { lock.withLock { value } }
    public func save(_ credentials: DeviceCredentials) { lock.withLock { value = credentials } }
    public func clear() { lock.withLock { value = nil } }
}
