import Foundation

public enum MacHostState: Equatable, Sendable {
    case running(pid: Int32)
    /// Loaded in launchd without a live process (it is restarting, or it exited).
    case loaded
    case stopped
    /// This Mac has no LaunchAgent for the host.
    case notInstalled
}

/// The Mac host's LaunchAgent (`ForgeIdentity.hostLabel`), only through launchctl: bootstrap to start, bootout to stop, print to read.
public struct MacHost: Sendable {
    public struct Output: Sendable {
        public let status: Int32
        public let text: String
        public init(status: Int32, text: String) { self.status = status; self.text = text }
    }
    public typealias Run = @Sendable ([String]) async throws -> Output
    public struct Failure: Error, Equatable { public let message: String }

    public static var label: String { ForgeIdentity.hostLabel }
    private let uid: uid_t
    private let plist: URL
    private let run: Run

    public init(uid: uid_t = getuid(), plist: URL, run: @escaping Run) {
        self.uid = uid
        self.plist = plist
        self.run = run
    }

    var target: String { "gui/\(uid)/\(Self.label)" }

    public func state() async throws -> MacHostState {
        let out = try await run(["print", target])
        if out.status == 0 { return Self.parse(out.text) }
        return FileManager.default.fileExists(atPath: plist.path) ? .stopped : .notInstalled
    }

    public func start() async throws {
        let out = try await run(["bootstrap", "gui/\(uid)", plist.path])
        guard out.status == 0 else { throw Failure(message: out.text.trimmingCharacters(in: .whitespacesAndNewlines)) }
    }

    public func stop() async throws {
        let out = try await run(["bootout", target])
        guard out.status == 0 else { throw Failure(message: out.text.trimmingCharacters(in: .whitespacesAndNewlines)) }
    }

    /// `launchctl print`: the service's own lines are one tab in; deeper ones belong to its sub-blocks.
    static func parse(_ text: String) -> MacHostState {
        var running = false
        var pid: Int32?
        for line in text.split(separator: "\n") where line.hasPrefix("\t") && !line.hasPrefix("\t\t") {
            let parts = line.trimmingCharacters(in: .whitespaces).components(separatedBy: " = ")
            guard parts.count == 2 else { continue }
            if parts[0] == "state" { running = parts[1] == "running" }
            if parts[0] == "pid" { pid = Int32(parts[1]) }
        }
        if running, let pid { return .running(pid: pid) }
        return .loaded
    }

    #if os(macOS)
    public static func local() -> MacHost {
        let plist = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/LaunchAgents/\(label).plist")
        return MacHost(plist: plist, run: launchctl)
    }

    @Sendable private static func launchctl(_ arguments: [String]) async throws -> Output {
        try await withCheckedThrowingContinuation { done in
            DispatchQueue.global(qos: .userInitiated).async {
                let process = Process()
                let pipe = Pipe()
                process.executableURL = URL(fileURLWithPath: "/bin/launchctl")
                process.arguments = arguments
                process.standardOutput = pipe
                process.standardError = pipe
                do {
                    try process.run()
                    let data = pipe.fileHandleForReading.readDataToEndOfFile()
                    process.waitUntilExit()
                    done.resume(returning: Output(status: process.terminationStatus, text: String(decoding: data, as: UTF8.self)))
                } catch { done.resume(throwing: error) }
            }
        }
    }
    #endif
}
