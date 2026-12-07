import Foundation

public enum DevicePlatform: String, Codable, Sendable { case ios, macos }

public enum APNsEnvironment: String, Codable, Sendable {
    case sandbox, production
    /// A debug build gets development tokens; TestFlight and Developer ID builds get production ones.
    public static var current: APNsEnvironment {
        #if DEBUG
        return .sandbox
        #else
        return .production
        #endif
    }
}

public struct PushToken: Equatable, Sendable {
    public let hex: String
    public let environment: APNsEnvironment
    public init(hex: String, environment: APNsEnvironment = .current) { self.hex = hex; self.environment = environment }
    public init(data: Data, environment: APNsEnvironment = .current) {
        self.init(hex: data.map { String(format: "%02x", $0) }.joined(), environment: environment)
    }
}

/// Pairing and this device's own registration (contract §2 and §4).
public struct DeviceClient: Sendable {
    private let http: HTTPClient
    public init(http: HTTPClient = HTTPClient()) { self.http = http }

    private struct Claim: Encodable { let code: String; let name: String; let platform: DevicePlatform; let apnsToken: String?; let apnsEnv: APNsEnvironment? }
    private struct Claimed: Decodable { let deviceId: String }
    private struct APNs: Encodable { let apnsToken: String; let apnsEnv: APNsEnvironment }

    /// Spends the single-use code. The cookie comes only in `Set-Cookie`; the body has the device's id.
    public func claim(_ link: PairingLink, name: String, platform: DevicePlatform, push: PushToken? = nil) async throws -> DeviceCredentials {
        let body = try JSONEncoder().encode(Claim(code: link.code, name: name, platform: platform, apnsToken: push?.hex, apnsEnv: push?.environment))
        let (data, response) = try await http.send("POST", "/api/devices/claim", host: link.host, token: nil, body: body)
        switch response.statusCode {
        case 200, 201: break
        case 429: throw ForgeError.tooManyAttempts
        case 400, 401, 403, 404, 409, 410: throw ForgeError.codeRejected
        default: throw ForgeError.server(status: response.statusCode, reason: HTTPClient.reason(data))
        }
        guard let claimed = try? JSONDecoder().decode(Claimed.self, from: data), !claimed.deviceId.isEmpty,
              let token = Self.deviceToken(in: response, host: link.host) else { throw ForgeError.badResponse }
        return DeviceCredentials(host: link.host, deviceId: claimed.deviceId, token: token)
    }

    static func deviceToken(in response: HTTPURLResponse, host: DeviceHost) -> String? {
        var fields: [String: String] = [:]
        for (key, value) in response.allHeaderFields { if let key = key as? String, let value = value as? String { fields[key] = value } }
        return HTTPCookie.cookies(withResponseHeaderFields: fields, for: host.url)
            .first { $0.name == DeviceCredentials.cookieName && !$0.value.isEmpty }?.value
    }

    public func register(_ push: PushToken, with device: DeviceCredentials) async throws {
        let body = try JSONEncoder().encode(APNs(apnsToken: push.hex, apnsEnv: push.environment))
        let (data, response) = try await http.send("PUT", "/api/devices/me/apns", host: device.host, token: device.token, body: body)
        try check(data, response)
    }

    /// Revokes this device on the board. The local copy is cleared by the caller whatever this answers.
    public func revoke(_ device: DeviceCredentials) async throws {
        let (data, response) = try await http.send("DELETE", "/api/devices/\(pathEncoded(device.deviceId))", host: device.host, token: device.token)
        try check(data, response)
    }
}

func check(_ data: Data, _ response: HTTPURLResponse) throws {
    if response.statusCode == 401 { throw ForgeError.unpaired }
    guard (200..<300).contains(response.statusCode) else {
        throw ForgeError.server(status: response.statusCode, reason: HTTPClient.reason(data))
    }
}

func pathEncoded(_ part: String) -> String {
    var allowed = CharacterSet.alphanumerics
    allowed.insert(charactersIn: "-_.~")
    return part.addingPercentEncoding(withAllowedCharacters: allowed) ?? part
}
