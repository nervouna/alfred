import XCTest

final class MacLinkTests: XCTestCase {
    func testOnlyWebAddressesOpen() throws {
        for link in ["https://example.com/a", "http://example.com", "HTTPS://EXAMPLE.COM"] {
            XCTAssertTrue(WebLink.opens(try XCTUnwrap(URL(string: link))), link)
        }
        for link in ["file:///Users/x/run.terminal", "x-apple.systempreferences:", "ssh://host", "javascript:alert(1)", "mailto:a@b.c", "relative/path.md"] {
            XCTAssertFalse(WebLink.opens(try XCTUnwrap(URL(string: link))), link)
        }
    }
}
