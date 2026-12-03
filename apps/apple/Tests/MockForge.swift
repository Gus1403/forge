import Foundation
import Network
@testable import ForgeCore

/// A small HTTP server on 127.0.0.1 with the device host's rules: claim is the only open route, one use per code, every
/// other request needs the `forge_device` cookie, mutations need a same-host Origin and the right content type.
final class MockForge: @unchecked Sendable {
    struct Request { let method, path, query: String; let headers: [String: String]; let body: Data
        var json: [String: Any] { (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] ?? [:] } }
    struct Reply { var status = 200; var headers: [String: String] = [:]; var body = Data()
        static func json(_ value: Any, _ status: Int = 200, _ headers: [String: String] = [:]) -> Reply {
            Reply(status: status, headers: headers.merging(["Content-Type": "application/json"]) { $1 }, body: try! JSONSerialization.data(withJSONObject: value)) } }

    static let token = "t0ken_-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
    private let listener: NWListener
    private let queue = DispatchQueue(label: "mock-forge")
    private let lock = NSLock()
    private var seen: [Request] = []
    var codes: Set<String> = ["ABCDEFGHIJKLMNOPQRSTUVWXYZ"]
    var revoked = false
    var claimReply: Reply?
    var failChunks = 0
    var sendReply: Reply?
    /// The next sends answer 503, like a board that is restarting.
    var failSends = 0
    /// The next send finds its uploads forgotten, like the first try after a restart.
    var staleSends = 0
    var state: [String: Any] = ["cards": [], "inbox": []]
    private var parts: [String: (name: String, size: Int, data: [Int: Data], done: Bool)] = [:]
    let chunkSize = 8

    var requests: [Request] { lock.withLock { seen } }
    var files: [String: Data] { lock.withLock { parts.mapValues { part in part.data.keys.sorted().reduce(Data()) { $0 + part.data[$1]! } } } }
    var host: DeviceHost { DeviceHost("127.0.0.1:\(listener.port!.rawValue)")! }
    var device: DeviceCredentials { DeviceCredentials(host: host, deviceId: "dev-1", token: Self.token) }

    init() throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: parameters)
        listener.newConnectionHandler = { [weak self] connection in
            guard let self else { return }
            connection.start(queue: self.queue)
            self.read(connection, Data())
        }
        let ready = DispatchSemaphore(value: 0)
        listener.stateUpdateHandler = { if case .ready = $0 { ready.signal() } }
        listener.start(queue: queue)
        guard ready.wait(timeout: .now() + 5) == .success else { throw CocoaError(.executableLoad) }
    }

    deinit { listener.cancel() }

    private func read(_ connection: NWConnection, _ before: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 1 << 20) { [weak self] data, _, ended, error in
            guard let self else { return }
            let buffer = before + (data ?? Data())
            if let request = Self.parse(buffer) {
                let reply = self.answer(request)
                var head = "HTTP/1.1 \(reply.status) X\r\nConnection: close\r\nContent-Length: \(reply.body.count)\r\n"
                for (key, value) in reply.headers { head += "\(key): \(value)\r\n" }
                connection.send(content: Data((head + "\r\n").utf8) + reply.body, completion: .contentProcessed { _ in connection.cancel() })
            } else if ended || error != nil { connection.cancel() } else { self.read(connection, buffer) }
        }
    }

    private static func parse(_ data: Data) -> Request? {
        guard let end = data.range(of: Data("\r\n\r\n".utf8)) else { return nil }
        let lines = String(decoding: data[..<end.lowerBound], as: UTF8.self).components(separatedBy: "\r\n")
        let first = lines[0].split(separator: " ")
        var headers: [String: String] = [:]
        for line in lines.dropFirst() { if let colon = line.firstIndex(of: ":") { headers[line[..<colon].lowercased()] = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces) } }
        let body = data[end.upperBound...]
        guard body.count >= Int(headers["content-length"] ?? "0")! else { return nil }
        let target = first[1].split(separator: "?", maxSplits: 1)
        return Request(method: String(first[0]), path: String(target[0]), query: target.count > 1 ? String(target[1]) : "", headers: headers, body: Data(body))
    }

    private func answer(_ request: Request) -> Reply {
        lock.withLock {
            seen.append(request)
            let unsafe = request.method != "GET"
            let chunk = request.method == "PUT" && request.path.contains("/uploads/")
            if unsafe {
                let type = request.headers["content-type"] ?? ""
                if request.headers["origin"] != "http://127.0.0.1:\(listener.port!.rawValue)" || type != (chunk ? "application/octet-stream" : "application/json") { return .json(["error": "forbidden"], 403) }
            }
            if request.path == "/api/devices/claim" {
                if let claimReply { return claimReply }
                guard let code = request.json["code"] as? String, codes.remove(code) != nil else { return .json(["error": "invalid code"], 404) }
                return .json(["deviceId": "dev-1"], 200, ["Set-Cookie": "forge_device=\(Self.token); Path=/; Max-Age=34560000; HttpOnly; SameSite=Lax"])
            }
            guard !revoked, request.headers["cookie"] == "forge_device=\(Self.token)" else { return Reply(status: 401) }
            if request.path == "/api/devices/me/apns" { return .json(["ok": true]) }
            if request.path == "/api/state" { return .json(state) }
            if request.method == "DELETE" { return Reply(status: 204) }
            let path = request.path.split(separator: "/").map(String.init)
            if request.path.hasSuffix("/wake") { return .json(["id": path[2]]) }
            if request.path.hasSuffix("/send") {
                if failSends > 0 { failSends -= 1; return .json(["error": "request failed"], 503) }
                if staleSends > 0 { staleSends -= 1; return .json(["error": "stale upload"], 400) }
                return sendReply ?? .json(["ok": true])
            }
            if request.path.hasSuffix("/uploads") {
                let id = "up-\(parts.count + 1)"
                parts[id] = (request.json["name"] as! String, request.json["size"] as! Int, [:], false)
                return .json(["uploadId": id, "chunkSize": chunkSize], 201)
            }
            if chunk {
                if failChunks > 0 { failChunks -= 1; return .json(["error": "busy"], 503) }
                let offset = Int(request.query.dropFirst("offset=".count))!
                let part = parts[path[4]]!
                guard offset % chunkSize == 0, request.body.count == min(chunkSize, part.size - offset) else { return .json(["error": "bad chunk"], 400) }
                parts[path[4]]!.data[offset] = request.body
                return .json(["ok": true])
            }
            if request.path.hasSuffix("/finish") {
                let part = parts[path[4]]!
                guard part.data.values.reduce(0, { $0 + $1.count }) == part.size else { return .json(["error": "missing"], 409) }
                return .json(["path": "/x", "uploadId": path[4], "composed": false])
            }
            return .json(["error": "not found"], 404)
        }
    }
}
