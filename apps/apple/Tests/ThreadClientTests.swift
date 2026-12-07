import XCTest
@testable import ForgeCore

final class ThreadClientTests: XCTestCase {
    func thread(_ extra: [String: Any] = [:]) throws -> ForgeThread {
        let data = try JSONSerialization.data(withJSONObject: ["id": "card 1", "name": "Precios"].merging(extra) { $1 })
        return try JSONDecoder().decode(ForgeThread.self, from: data)
    }

    func file(_ name: String, _ text: String) throws -> URL {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let url = dir.appendingPathComponent(name)
        try Data(text.utf8).write(to: url)
        return url
    }

    func testUploadsInOrderThenSendsOnce() async throws {
        let mock = try MockForge()
        let files = [try file("a.txt", "0123456789abcdefXYZ"), try file("b.txt", "short"), try file("empty.txt", "")]
        let client = ThreadClient(device: mock.device, retryDelays: [0, 0, 0])
        try await client.send(text: "mira", files: files, to: thread())
        XCTAssertEqual(mock.files["up-1"], Data("0123456789abcdefXYZ".utf8))
        XCTAssertEqual(mock.files["up-2"], Data("short".utf8))
        XCTAssertTrue(mock.requests.allSatisfy { $0.path.hasPrefix("/api/cards/card%201/") })
        let sends = mock.requests.filter { $0.path.hasSuffix("/send") }
        XCTAssertEqual(sends.count, 1)
        XCTAssertEqual(sends[0].json["text"] as? String, "mira")
        XCTAssertEqual(sends[0].json["uploadIds"] as? [String], ["up-1", "up-2", "up-3"])
        XCTAssertEqual(sends[0].json["requireComposer"] as? Bool, true)
        let starts = mock.requests.filter { $0.path.hasSuffix("/uploads") }
        XCTAssertTrue(starts.allSatisfy { $0.json["composeOnly"] as? Bool == true })
        XCTAssertFalse(mock.requests.contains { $0.path.hasSuffix("/wake") })
    }

    func testTextOnly() async throws {
        let mock = try MockForge()
        try await ThreadClient(device: mock.device).send(text: "hola", files: [], to: thread())
        XCTAssertEqual(mock.requests.count, 1)
        XCTAssertNil(mock.requests[0].json["uploadIds"])
    }

    func testWakesASleepingThreadFirst() async throws {
        let mock = try MockForge()
        try await ThreadClient(device: mock.device).send(text: "hola", files: [], to: thread(["asleep": true, "canWake": true]))
        XCTAssertEqual(mock.requests.map(\.path), ["/api/cards/card%201/wake", "/api/cards/card%201/send"])
        XCTAssertEqual(mock.requests[0].json["ready"] as? Bool, true)
    }

    func testAChunkIsRetriedAndArrivesWhole() async throws {
        let mock = try MockForge()
        mock.failChunks = 2
        try await ThreadClient(device: mock.device, retryDelays: [0, 0, 0]).send(text: "", files: [try file("a", "0123456789")], to: thread())
        XCTAssertEqual(mock.files["up-1"], Data("0123456789".utf8))
    }

    func testAFailedUploadIsCancelledAndNothingIsSent() async throws {
        let mock = try MockForge()
        mock.failChunks = 99
        do {
            try await ThreadClient(device: mock.device, retryDelays: [0], sendDelays: []).send(text: "x", files: [try file("a", "0123456789")], to: thread())
            XCTFail("expected a failure")
        } catch { XCTAssertEqual(error as? ForgeError, .server(status: 503, reason: "busy")) }
        XCTAssertTrue(mock.requests.contains { $0.method == "DELETE" && $0.path == "/api/cards/card%201/uploads/up-1" })
        XCTAssertFalse(mock.requests.contains { $0.path.hasSuffix("/send") })
    }

    func testASendDuringARestartIsTriedAgainWithTheSameKey() async throws {
        let mock = try MockForge()
        mock.failSends = 2
        try await ThreadClient(device: mock.device, sendDelays: [0, 0, 0]).send(text: "hola", files: [], to: thread())
        let sends = mock.requests.filter { $0.path.hasSuffix("/send") }
        XCTAssertEqual(sends.count, 3)
        let keys = Set(sends.compactMap { $0.json["idempotencyKey"] as? String })
        XCTAssertEqual(keys.count, 1, "every try carries the same key, so the board delivers it once")
        XCTAssertFalse(keys.first?.isEmpty ?? true)
    }

    func testUploadsForgottenByARestartAreUploadedAgainUnderTheSameKey() async throws {
        let mock = try MockForge()
        mock.staleSends = 1
        try await ThreadClient(device: mock.device, sendDelays: [0]).send(text: "mira", files: [try file("a", "0123456789")], to: thread())
        let sends = mock.requests.filter { $0.path.hasSuffix("/send") }
        XCTAssertEqual(sends.map { $0.json["uploadIds"] as? [String] ?? [] }, [["up-1"], ["up-2"]])
        XCTAssertEqual(Set(sends.compactMap { $0.json["idempotencyKey"] as? String }).count, 1)
        XCTAssertEqual(mock.files["up-2"], Data("0123456789".utf8))
    }

    func testARestartThatLastsTooLongEndsWithItsReason() async throws {
        let mock = try MockForge()
        mock.failSends = 99
        do {
            try await ThreadClient(device: mock.device, sendDelays: [0, 0]).send(text: "x", files: [], to: thread())
            XCTFail("expected a failure")
        } catch { XCTAssertEqual(error as? ForgeError, .server(status: 503, reason: "request failed")) }
        XCTAssertEqual(mock.requests.filter { $0.path.hasSuffix("/send") }.count, 3)
    }

    func testARefusedSendKeepsTheServersReason() async throws {
        let mock = try MockForge()
        mock.sendReply = .json(["error": "screen blocked"], 409)
        do {
            try await ThreadClient(device: mock.device).send(text: "x", files: [], to: thread())
            XCTFail("expected a failure")
        } catch { XCTAssertEqual(error as? ForgeError, .server(status: 409, reason: "screen blocked")) }
        XCTAssertEqual(mock.requests.filter { $0.path.hasSuffix("/send") }.count, 1)
    }

    func testBoardListsThreadsNewestFirstAndCountsWhatNeedsHim() async throws {
        let mock = try MockForge()
        mock.state = [
            "cards": [
                ["id": "old", "kind": "session", "title": "prog-viejo", "activityAt": "2026-11-01T00:00:00Z"],
                ["id": "new", "kind": "session", "title": "prog-nuevo", "name": "Nuevo", "activityAt": "2026-11-30T10:00:00.123Z"],
                ["id": "note", "kind": "note", "title": "nota"],
                ["id": "closed", "kind": "session", "title": "x", "closedAt": "2026-11-30T10:00:00Z"],
                ["id": "moved", "kind": "session", "title": "y", "movedTo": ["host": "mac", "id": "y"]],
                ["id": "cust", "kind": "session", "title": "t", "customer": ["name": "Café Ñandú"], "updatedAt": "2026-11-15T00:00:00Z"],
                ["broken": true],
            ],
            "inbox": [
                ["id": "q", "cardId": "new", "title": "Nuevo", "priority": "decision", "line": "¿Va?", "questions": [["id": "1"], ["id": "2"]]],
                ["id": "d", "cardId": "old", "title": "Viejo", "priority": "decision", "line": "Listo", "questions": []],
                ["id": "n", "cardId": NSNull(), "title": "Aviso", "priority": "notice", "line": "", "questions": []],
                ["id": "a", "cardId": "old", "title": "Antigua", "priority": "decision", "old": true, "questions": [["id": "3"]]],
            ],
        ]
        let board = try await ThreadClient(device: mock.device).board()
        XCTAssertEqual(board.threads.map(\.id), ["new", "cust", "old"])
        XCTAssertEqual(board.threads.map(\.name), ["Nuevo", "Café Ñandú", "prog-viejo"])
        XCTAssertEqual(board.needsCount, 4)
        XCTAssertEqual(board.needs.map(\.threadId), ["new", "old", nil])
        XCTAssertEqual(board.thread(forKey: "prog-nuevo")?.id, "new")
        XCTAssertEqual(board.thread(forKey: "cafe-nandu")?.id, "cust")
        XCTAssertEqual(board.thread(forKey: "old")?.id, "old")
        XCTAssertNil(board.thread(forKey: "nope"))
    }
}
