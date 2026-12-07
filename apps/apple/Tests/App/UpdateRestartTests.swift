import XCTest

/// An update restarts the Mac app (Sources/macOS/Updater.swift): the page it was on is remembered just before and opened
/// once on the next start, then forgotten.
final class UpdateRestartTests: XCTestCase {
    override func tearDown() { _ = Preferences.takeResumePage() }

    func testThePageBeforeAnUpdateOpensOnceAfterIt() {
        let page = URL(string: "https://forge.example.test/#/card/prog-demo")!
        Preferences.resumePage = page
        XCTAssertEqual(Preferences.takeResumePage(), page)
        XCTAssertNil(Preferences.takeResumePage(), "a normal start after that opens the board")
    }
}
