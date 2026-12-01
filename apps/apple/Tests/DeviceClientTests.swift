import XCTest
@testable import ForgeCore

final class DeviceClientTests: XCTestCase {
    let code = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"

    func failure(_ work: () async throws -> Void) async -> ForgeError? {
        do { try await work(); return nil } catch { return error as? ForgeError }
    }

    func testClaimReturnsTheCookieAndSendsTheDevice() async throws {
        let mock = try MockForge()
        let push = PushToken(data: Data([0xAB, 0x01, 0xFF]), environment: .sandbox)
        let device = try await DeviceClient().claim(PairingLink(host: mock.host, code: code), name: "iPhone", platform: .ios, push: push)
        XCTAssertEqual(device, mock.device)
        let body = mock.requests[0].json as? [String: String]
        XCTAssertEqual(body, ["code": code, "name": "iPhone", "platform": "ios", "apnsToken": "ab01ff", "apnsEnv": "sandbox"])
        XCTAssertNil(mock.requests[0].headers["cookie"])
    }

    func testClaimWithoutAPushTokenLeavesItOut() async throws {
        let mock = try MockForge()
        _ = try await DeviceClient().claim(PairingLink(host: mock.host, code: code), name: "Mac", platform: .macos)
        XCTAssertEqual(mock.requests[0].json as? [String: String], ["code": code, "name": "Mac", "platform": "macos"])
    }

    func testACodeWorksOnce() async throws {
        let mock = try MockForge()
        let link = PairingLink(host: mock.host, code: code)
        _ = try await DeviceClient().claim(link, name: "a", platform: .ios)
        let error = await failure { _ = try await DeviceClient().claim(link, name: "b", platform: .ios) }
        XCTAssertEqual(error, .codeRejected)
    }

    func testClaimFailures() async throws {
        let mock = try MockForge()
        let link = PairingLink(host: mock.host, code: code)
        let cookie = ["Set-Cookie": "forge_device=x; Path=/"]
        let cases: [(MockForge.Reply, ForgeError)] = [
            (.json(["error": "slow down"], 429), .tooManyAttempts),
            (Reply401.reply, .codeRejected),
            (.json(["deviceId": "d"], 200), .badResponse),
            (.json([:] as [String: String], 200, cookie), .badResponse),
            (.json(["deviceId": "d"], 200, ["Set-Cookie": "forge_device=; Path=/"]), .badResponse),
            (.json(["error": "boom"], 500), .server(status: 500, reason: "boom")),
            // a login proxy in front: the redirect is not followed
            (MockForge.Reply(status: 302, headers: ["Location": "https://login.example/"]), .server(status: 302, reason: "")),
        ]
        for (reply, expected) in cases {
            mock.claimReply = reply
            let error = await failure { _ = try await DeviceClient().claim(link, name: "a", platform: .ios) }
            XCTAssertEqual(error, expected)
        }
    }

    private enum Reply401 { static let reply = MockForge.Reply(status: 401) }

    func testNoServer() async {
        let link = PairingLink(host: DeviceHost("127.0.0.1:1")!, code: code)
        let error = await failure { _ = try await DeviceClient().claim(link, name: "a", platform: .ios) }
        XCTAssertEqual(error, .unreachable)
    }

    func testRegistersThePushTokenWithTheCookie() async throws {
        let mock = try MockForge()
        try await DeviceClient().register(PushToken(hex: "beef", environment: .production), with: mock.device)
        let request = mock.requests[0]
        XCTAssertEqual(request.method + " " + request.path, "PUT /api/devices/me/apns")
        XCTAssertEqual(request.json as? [String: String], ["apnsToken": "beef", "apnsEnv": "production"])
        XCTAssertEqual(request.headers["cookie"], "forge_device=\(MockForge.token)")
    }

    func testARevokedDeviceIsUnpaired() async throws {
        let mock = try MockForge()
        mock.revoked = true
        let error = await failure { try await DeviceClient().register(PushToken(hex: "beef"), with: mock.device) }
        XCTAssertEqual(error, .unpaired)
        let board = await failure { _ = try await ThreadClient(device: mock.device).board() }
        XCTAssertEqual(board, .unpaired)
    }

    func testRevokeNamesThisDevice() async throws {
        let mock = try MockForge()
        try await DeviceClient().revoke(mock.device)
        XCTAssertEqual(mock.requests[0].method + " " + mock.requests[0].path, "DELETE /api/devices/dev-1")
    }

    func testTheWebViewCookieMatchesTheContract() throws {
        let device = DeviceCredentials(host: DeviceHost("app.forge.example.com")!, deviceId: "d", token: "abc")
        let cookie = try XCTUnwrap(device.cookie())
        XCTAssertEqual(cookie.name, "forge_device")
        XCTAssertEqual(cookie.value, "abc")
        XCTAssertEqual(cookie.path, "/")
        XCTAssertEqual(cookie.domain, "app.forge.example.com")
        XCTAssertTrue(cookie.isSecure)
        XCTAssertTrue(cookie.isHTTPOnly)
        XCTAssertGreaterThan(try XCTUnwrap(cookie.expiresDate), Date().addingTimeInterval(399 * 24 * 3600))
    }
}
