import XCTest
@testable import ForgeCore

final class PairingLinkTests: XCTestCase {
    let code = "ABCDEFGHIJKLMNOPQRSTUVWX23"

    func testReadsHostAndCode() throws {
        let link = try PairingLink.parse("  forge://pair?host=app.forge.example.com&code=\(code)\n")
        XCTAssertEqual(link.host.name, "app.forge.example.com")
        XCTAssertEqual(link.code, code)
        XCTAssertEqual(link.host.origin, "https://app.forge.example.com")
    }

    func testTheCodeIsKeptAsGiven() throws {
        XCTAssertEqual(try PairingLink.parse("forge://pair?code=abcdefghijklmnop234567&host=h.example").code, "abcdefghijklmnop234567")
    }

    func testRefusesOtherLinks() {
        for text in ["", "hello", "https://pair?host=a.b&code=\(code)", "forge://thread?host=a.b&code=\(code)", "forge://pair/x?host=a.b&code=\(code)"] {
            XCTAssertThrowsError(try PairingLink.parse(text), text) { XCTAssertEqual($0 as? PairingLink.Failure, .notAForgeLink) }
        }
    }

    func testRefusesHostsThatAreNotJustAHost() {
        for host in ["", "https://a.b", "a.b/path", "user@a.b", "a.b:99999", "a.b:0", "a b", "-a.b", "a..b", "a.b%2Fx", "a.b%23", "a.b%3Fx"] {
            XCTAssertThrowsError(try PairingLink.parse("forge://pair?host=\(host.replacingOccurrences(of: " ", with: "%20"))&code=\(code)"), host) { XCTAssertEqual($0 as? PairingLink.Failure, .badHost) }
        }
        XCTAssertThrowsError(try PairingLink.parse("forge://pair?host=a.b&host=evil.example&code=\(code)")) { XCTAssertEqual($0 as? PairingLink.Failure, .badHost) }
        XCTAssertThrowsError(try PairingLink.parse("forge://pair?code=\(code)")) { XCTAssertEqual($0 as? PairingLink.Failure, .badHost) }
    }

    func testRefusesBadCodes() {
        for bad in ["", "SHORT", "ABCDEFGHIJKLMNOP!!!!", String(repeating: "A", count: 65)] {
            XCTAssertThrowsError(try PairingLink.parse("forge://pair?host=a.b&code=\(bad)"), bad) { XCTAssertEqual($0 as? PairingLink.Failure, .badCode) }
        }
    }

    func testOwnsOnlyItsOwnOrigin() {
        let host = DeviceHost("app.forge.example.com")!
        XCTAssertTrue(host.owns(URL(string: "https://app.forge.example.com/#/card/x")))
        XCTAssertTrue(host.owns(URL(string: "https://APP.forge.example.com:443/")))
        XCTAssertTrue(host.owns(scheme: "https", host: "app.forge.example.com", port: 0))
        for other in ["http://app.forge.example.com/", "https://forge.example.com/", "https://app.forge.example.com.evil.example/", "https://app.forge.example.com:8443/", "about:blank"] {
            XCTAssertFalse(host.owns(URL(string: other)), other)
        }
        XCTAssertFalse(host.owns(nil))
    }
}
