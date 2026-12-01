import Foundation

public enum ForgeError: Error, Equatable, Sendable {
    /// The device cookie is not accepted: this device was unpaired from the board.
    case unpaired
    /// A pairing code that is wrong, used or expired.
    case codeRejected
    case tooManyAttempts
    /// The server answered something this app does not expect.
    case badResponse
    case unreachable
    case fileTooLarge
    /// A folder, or something that cannot be read.
    case notAFile
    /// Any other refusal, with the server's short machine reason when it gave one.
    case server(status: Int, reason: String)
}

/// A request/response client with no cookie jar of its own: the device cookie is set by hand on each request, and
/// redirects are refused so the cookie can never follow one to another host.
public final class HTTPClient: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    private var session: URLSession!

    public override init() {
        super.init()
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieAcceptPolicy = .never
        config.httpCookieStorage = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.urlCache = nil
        config.timeoutIntervalForRequest = 60
        session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
    }

    deinit { session.invalidateAndCancel() }

    public func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest) async -> URLRequest? { nil }

    func send(_ method: String, _ path: String, host: DeviceHost, token: String?, body: Data? = nil, type: String = "application/json") async throws -> (Data, HTTPURLResponse) {
        var request = URLRequest(url: host.api(path))
        request.httpMethod = method
        request.httpShouldHandleCookies = false
        request.setValue(host.origin, forHTTPHeaderField: "Origin")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let token { request.setValue("\(DeviceCredentials.cookieName)=\(token)", forHTTPHeaderField: "Cookie") }
        if method != "GET" { request.setValue(type, forHTTPHeaderField: "Content-Type") }
        if let body { request.httpBody = body }
        do {
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse else { throw ForgeError.badResponse }
            return (data, http)
        } catch let error as ForgeError { throw error } catch let error as URLError {
            if error.code == .cancelled { throw CancellationError() }
            throw ForgeError.unreachable
        }
    }

    static func reason(_ data: Data) -> String {
        struct Body: Decodable { let error: String? }
        return (try? JSONDecoder().decode(Body.self, from: data))?.error ?? ""
    }
}
