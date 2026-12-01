import XCTest
@testable import ForgeCore

final class MacHostTests: XCTestCase {
    final class Calls: @unchecked Sendable { var list: [[String]] = [] }

    func host(_ out: MacHost.Output, plist: String = "/nonexistent/x.plist", calls: Calls = Calls()) -> MacHost {
        MacHost(uid: 501, plist: URL(fileURLWithPath: plist)) { calls.list.append($0); return out }
    }

    let printed = "gui/501/ai.example.forge-host = {\n\tactive count = 1\n\tstate = running\n\n\tprogram = /opt/homebrew/bin/node\n\tspawn = {\n\t\tstate = waiting\n\t\tpid = 9\n\t}\n\tpid = 4242\n}\n"

    func testReadsTheServicesOwnState() async throws {
        let running = try await host(.init(status: 0, text: printed)).state()
        XCTAssertEqual(running, .running(pid: 4242))
        let loaded = try await host(.init(status: 0, text: "x = {\n\tstate = spawn scheduled\n}\n")).state()
        XCTAssertEqual(loaded, .loaded)
        let missing = try await host(.init(status: 113, text: "Could not find service")).state()
        XCTAssertEqual(missing, .notInstalled)
        let stopped = try await host(.init(status: 113, text: ""), plist: "/etc/hosts").state()
        XCTAssertEqual(stopped, .stopped)
    }

    func testStartAndStopOnlyBootstrapAndBootout() async throws {
        let calls = Calls()
        let mac = host(.init(status: 0, text: ""), plist: "/p.plist", calls: calls)
        try await mac.start()
        try await mac.stop()
        XCTAssertEqual(calls.list, [["bootstrap", "gui/501", "/p.plist"], ["bootout", "gui/501/ai.example.forge-host"]])
    }

    func testAFailureCarriesLaunchctlsMessage() async {
        do { try await host(.init(status: 5, text: "Bootstrap failed: 5\n")).start(); XCTFail("expected a failure") }
        catch { XCTAssertEqual(error as? MacHost.Failure, .init(message: "Bootstrap failed: 5")) }
    }
}
