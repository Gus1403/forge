import Foundation

/// Reading the board and writing to a thread with the board's own routes (docs/ref-api.md §6).
public struct ThreadClient: Sendable {
    public static let maxFile = 2 * 1024 * 1024 * 1024
    private let http: HTTPClient
    public let device: DeviceCredentials
    private let retryDelays: [Double]
    /// Waits between whole sends while the board is restarting or unreachable: about 30 s in all.
    private let sendDelays: [Double]

    public init(device: DeviceCredentials, http: HTTPClient = HTTPClient(), retryDelays: [Double] = [0.5, 1, 2],
                sendDelays: [Double] = [0.5, 1, 2, 4, 8, 15]) {
        self.device = device
        self.http = http
        self.retryDelays = retryDelays
        self.sendDelays = sendDelays
    }

    public func board() async throws -> Board {
        let (data, response) = try await http.send("GET", "/api/state", host: device.host, token: device.token)
        try check(data, response)
        do { return try JSONDecoder().decode(Board.self, from: data) } catch { throw ForgeError.badResponse }
    }

    private struct Started: Decodable { let uploadId: String; let chunkSize: Int }
    private struct Start: Encodable { let name: String; let size: Int; let composeOnly = true }
    private struct Send: Encodable { let text: String; let uploadIds: [String]?; let idempotencyKey: String; let requireComposer = true }

    /// Wakes a sleeping thread, uploads each file in order, then sends the text and the files as one message.
    /// `progress` is 0...1 over all the bytes. While the board restarts or cannot be reached, the whole send is tried
    /// again with the same `key`, so the board delivers it once however many tries reach it; `retrying` says a new
    /// try is starting.
    public func send(text: String, files: [URL], to thread: ForgeThread, key: String = UUID().uuidString,
                     progress: @escaping @Sendable (Double) -> Void = { _ in }, retrying: @escaping @Sendable () -> Void = {}) async throws {
        var attempt = 0
        while true {
            do { return try await deliver(text: text, files: files, to: thread, key: key, progress: progress) }
            catch let error as ForgeError {
                guard attempt < sendDelays.count, Self.transient(error) else { throw error }
                try await Task.sleep(nanoseconds: UInt64(sendDelays[attempt] * 1_000_000_000))
                attempt += 1
                retrying()
            }
        }
    }

    /// A restart, a timeout or a busy board. A restart also forgets unfinished uploads ("stale upload"): the next try
    /// uploads the files again.
    static func transient(_ error: ForgeError) -> Bool {
        if case .server(let status, let reason) = error, status == 409 { return reason == "stale upload" }
        return retryable(error)
    }

    private func deliver(text: String, files: [URL], to thread: ForgeThread, key: String, progress: @escaping @Sendable (Double) -> Void) async throws {
        let route = "/api/cards/\(pathEncoded(thread.id))"
        if thread.asleep && thread.canWake { try await post("\(route)/wake", ["ready": true]) }
        let sizes = try files.map(Self.size)
        let total = max(1, sizes.reduce(0, +))
        var ids: [String] = []
        var before = 0
        do {
            for (file, size) in zip(files, sizes) {
                let base = before
                ids.append(try await upload(file, size: size, route: route) { progress(Double(base + $0) / Double(total)) })
                before += size
            }
            let body = try JSONEncoder().encode(Send(text: text, uploadIds: ids.isEmpty ? nil : ids, idempotencyKey: key))
            let (data, response) = try await http.send("POST", "\(route)/send", host: device.host, token: device.token, body: body)
            try check(data, response)
        } catch {
            // ids the server already consumed are unknown to it: cancelling them is harmless
            for id in ids { await cancel(id, route: route) }
            throw error
        }
        progress(1)
    }

    static func size(_ file: URL) throws -> Int {
        let values = try file.resourceValues(forKeys: [.fileSizeKey, .isDirectoryKey])
        guard values.isDirectory != true, let size = values.fileSize else { throw ForgeError.notAFile }
        guard size <= maxFile else { throw ForgeError.fileTooLarge }
        return size
    }

    private func upload(_ file: URL, size: Int, route: String, progress: @Sendable (Int) -> Void) async throws -> String {
        let body = try JSONEncoder().encode(Start(name: file.lastPathComponent, size: size))
        let (data, response) = try await http.send("POST", "\(route)/uploads", host: device.host, token: device.token, body: body)
        try check(data, response)
        guard let started = try? JSONDecoder().decode(Started.self, from: data), started.chunkSize > 0 else { throw ForgeError.badResponse }
        let upload = "\(route)/uploads/\(pathEncoded(started.uploadId))"
        do {
            // one chunk in memory at a time: the Share Extension has little of it
            let handle = try FileHandle(forReadingFrom: file)
            defer { try? handle.close() }
            var offset = 0
            while offset < size {
                try Task.checkCancellation()
                guard let chunk = try handle.read(upToCount: min(started.chunkSize, size - offset)), !chunk.isEmpty else { throw ForgeError.badResponse }
                try await put(chunk, to: "\(upload)?offset=\(offset)")
                offset += chunk.count
                progress(offset)
            }
            let (data, response) = try await http.send("POST", "\(upload)/finish", host: device.host, token: device.token, body: Data("{}".utf8))
            try check(data, response)
            return started.uploadId
        } catch {
            await cancel(started.uploadId, route: route)
            throw error
        }
    }

    /// Retries a network failure, 408, 429 and 5xx (a full disk, 507, is final).
    private func put(_ chunk: Data, to path: String) async throws {
        var attempt = 0
        while true {
            do {
                let (data, response) = try await http.send("PUT", path, host: device.host, token: device.token, body: chunk, type: "application/octet-stream")
                try check(data, response)
                return
            } catch let error as ForgeError {
                guard attempt < retryDelays.count, Self.retryable(error) else { throw error }
                try await Task.sleep(nanoseconds: UInt64(retryDelays[attempt] * 1_000_000_000))
                attempt += 1
            }
        }
    }

    static func retryable(_ error: ForgeError) -> Bool {
        switch error {
        case .unreachable: return true
        case .server(let status, _): return status == 408 || status == 429 || (status >= 500 && status != 507)
        default: return false
        }
    }

    private func cancel(_ uploadId: String, route: String) async {
        let http = http, device = device
        // its own task: the caller's may already be cancelled
        _ = await Task.detached { try? await http.send("DELETE", "\(route)/uploads/\(pathEncoded(uploadId))", host: device.host, token: device.token, body: Data("{}".utf8)) }.value
    }

    private func post(_ path: String, _ body: [String: Bool]) async throws {
        let (data, response) = try await http.send("POST", path, host: device.host, token: device.token, body: try JSONEncoder().encode(body))
        try check(data, response)
    }
}
