import XCTest
@testable import ForgeCore

final class BridgeTests: XCTestCase {
    func testDecodesEachMessage() throws {
        XCTAssertEqual(try BridgeMessage.decode(["type": "needs", "count": 3]), .needs(count: 3))
        XCTAssertEqual(try BridgeMessage.decode(["type": "needs", "count": NSNumber(value: 0.0)]), .needs(count: 0))
        XCTAssertEqual(try BridgeMessage.decode(["type": "thread", "id": "prog-1", "title": "Precios"]), .thread(id: "prog-1", title: "Precios"))
        XCTAssertEqual(try BridgeMessage.decode(["type": "thread", "id": NSNull()]), .thread(id: nil, title: nil))
        XCTAssertEqual(try BridgeMessage.decode(["type": "thread"]), .thread(id: nil, title: nil))
        XCTAssertEqual(try BridgeMessage.decode(["type": "route", "hash": "#/card/x"]), .route(hash: "#/card/x"))
        XCTAssertEqual(try BridgeMessage.decode(#"{"type":"needs","count":7}"#), .needs(count: 7))
    }

    func testRefusesWhatItDoesNotUnderstand() {
        let malformed: [Any] = ["", "not json", 4, [1, 2], [:] as [String: Any], ["type": "needs"], ["type": "needs", "count": "3"],
                                ["type": "needs", "count": -1], ["type": "needs", "count": 1.5], ["type": "needs", "count": true],
                                ["type": "thread", "id": ""], ["type": "thread", "id": 9], ["type": "route"]]
        for body in malformed {
            XCTAssertThrowsError(try BridgeMessage.decode(body), "\(body)") { XCTAssertEqual($0 as? BridgeMessage.Failure, .malformed) }
        }
        XCTAssertThrowsError(try BridgeMessage.decode(["type": "run"])) { XCTAssertEqual($0 as? BridgeMessage.Failure, .unknownType) }
    }

    func testThreadKeyInAnAddress() {
        XCTAssertEqual(Bridge.threadKey(inHash: "#/card/prog-nuevo"), "prog-nuevo")
        XCTAssertEqual(Bridge.threadKey(inHash: "#/card/a%20b%2Fc/extra"), "a b/c")
        for other in ["", "#/", "#/inbox", "#/card", "#/card/", "#/pagina/x"] { XCTAssertNil(Bridge.threadKey(inHash: other), other) }
    }

    func testOpenThreadCannotBreakOutOfItsString() {
        let script = Bridge.openThread("a'\"];alert(1)//\n\u{2028}")
        XCTAssertTrue(script.contains(#"id: "a'\"];alert(1)\/\/\n\u2028""#), script)
        XCTAssertTrue(script.contains(#"#\/card\/a%27%22%5D%3Balert%281%29%2F%2F%0A%E2%80%A8"#), script)
    }

    func testPushTargets() {
        let host = DeviceHost("app.forge.example.com")!
        XCTAssertEqual(PushTarget.parse(["url": "/#/card/prog-1"], host: host), .thread("prog-1"))
        XCTAssertEqual(PushTarget.parse(["url": "https://app.forge.example.com/#/card/prog-1"], host: host), .thread("prog-1"))
        XCTAssertEqual(PushTarget.parse(["url": "https://forge.example.com/#/card/prog-1"], host: host), .thread("prog-1"))
        XCTAssertEqual(PushTarget.parse(["url": "/#/pagina/q1"], host: host), .page(URL(string: "https://app.forge.example.com/#/pagina/q1")!))
        XCTAssertEqual(PushTarget.parse(["aps": ["thread-id": "prog-2"]], host: host), .thread("prog-2"))
        XCTAssertEqual(PushTarget.parse(["url": "https://evil.example/x", "aps": ["thread-id": "prog-2"]], host: host), .thread("prog-2"))
        XCTAssertNil(PushTarget.parse(["url": "https://evil.example/x"], host: host))
        XCTAssertNil(PushTarget.parse([:], host: host))
    }
}
