import XCTest
import WebKit
import ForgeCore

/// Where a dropped file goes on the Mac: on the window it is the page's (its composer attaches it with a thumbnail);
/// only the Dock icon opens the native send sheet.
@MainActor
final class DropTests: XCTestCase {
    func testTheWindowLeavesDroppedFilesToThePage() {
        let selectors = ["draggingEntered:", "draggingUpdated:", "draggingExited:", "prepareForDragOperation:",
                         "performDragOperation:", "concludeDragOperation:"]
        for name in selectors {
            let selector = NSSelectorFromString(name)
            XCTAssertEqual(class_getMethodImplementation(ForgeWebView.self, selector),
                           class_getMethodImplementation(WKWebView.self, selector),
                           "\(name) must be WebKit's own, so the page receives the drop")
        }
    }

    func testTheDockSheetShowsTheOpenThreadFirstAndChosen() throws {
        let device = DeviceCredentials(host: try XCTUnwrap(DeviceHost("forge.example.com")), deviceId: "mac", token: "t")
        let sheet = SendModel(device: device, files: [URL(fileURLWithPath: "/tmp/shot.png")], thread: "b")
        sheet.threads = try ["a", "b", "c"].map { id in
            try JSONDecoder().decode(ForgeThread.self, from: JSONSerialization.data(withJSONObject: ["id": id, "name": id.uppercased()]))
        }
        XCTAssertEqual(sheet.shown.map(\.id).first, "b")
        XCTAssertEqual(sheet.selected, "b")
        sheet.selected = "c"
        XCTAssertEqual(sheet.shown.map(\.id).first, "b", "choosing another thread does not move the list under the pointer")
        XCTAssertTrue(sheet.canSend)
    }

    func testOneMessageKeepsOneKeyUntilItChanges() throws {
        let device = DeviceCredentials(host: try XCTUnwrap(DeviceHost("forge.example.com")), deviceId: "mac", token: "t")
        let sheet = SendModel(device: device, files: [URL(fileURLWithPath: "/tmp/shot.png")], thread: "b")
        let first = sheet.key
        XCTAssertEqual(sheet.key, first, "a retry of the same message reuses its key")
        sheet.message = "otra cosa"
        XCTAssertNotEqual(sheet.key, first, "an edited message is a new message")
    }
}
